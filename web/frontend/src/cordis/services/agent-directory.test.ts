import { afterEach, expect, it, vi } from "vitest";
import type { AgentCatalogResponse, AgentConnectionView, AgentTerminalCatalogSnapshot } from "@woohaa3/contracts";
import { encodeTerminalConnectionId } from "@woohaa3/contracts";
import { agentDirectory, cacheAgentDirectoryReads, preloadAgentDirectory, projectAgentCatalogConnections } from "./agent-directory.js";

const connection = { connectionId: "one", adapterId: "adapter", name: "助手", models: [] } as unknown as AgentConnectionView;
const catalog = { models: [], capabilities: { targets: ["canvas-group"], tools: true } } as unknown as AgentCatalogResponse;
function fixture() {
  let namespace: string | null = "space";
  const raw = {
    listConnections: vi.fn(async () => ({ ok: true as const, value: [connection] })),
    catalog: vi.fn(async () => ({ ok: true as const, value: catalog }))
  };
  const service = cacheAgentDirectoryReads(raw, () => namespace);
  return { raw, service, setSpace: (value: string | null) => { namespace = value; } };
}
afterEach(() => vi.restoreAllMocks());

it("prewarming shares connections and capabilities with every service consumer and deduplicates in-flight reads", async () => {
  const { raw, service } = fixture();
  const store = agentDirectory(service, "space");
  const warm = store.load();
  expect(store.load()).toBe(warm);
  const first = service.listConnections();
  expect(service.listConnections()).toBe(first);
  await warm;
  await service.catalog("adapter");
  await service.listConnections("adapter");
  await service.listConnections("other");
  expect(raw.listConnections).toHaveBeenCalledTimes(1);
  expect(raw.catalog).toHaveBeenCalledTimes(1);
  expect(await service.listConnections("other")).toEqual({ ok: true, value: [] });
  expect(store.getSnapshot().ready).toBe(true);
  await store.load();
  expect(store.getSnapshot().loadingMessage).toBe("");
});

it("expired data stays usable while the directory refreshes in the background", async () => {
  let now = 1000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { raw, service } = fixture();
  const store = agentDirectory(service, "space");
  await store.load();
  now += 60_001;
  const refresh = store.load();
  expect(store.getSnapshot().ready).toBe(true);
  expect(store.getSnapshot().connections).toEqual([connection]);
  await refresh;
  expect(raw.listConnections).toHaveBeenCalledTimes(2);
  expect(raw.catalog).toHaveBeenCalledTimes(2);
});

it("configuration refresh supersedes pending reads and cannot be overwritten by late responses", async () => {
  const { raw, service } = fixture();
  let resolveOld!: (value: { ok: true; value: AgentConnectionView[] }) => void;
  raw.listConnections.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
  const store = agentDirectory(service, "space");
  const old = store.load();
  await vi.waitFor(() => expect(raw.listConnections).toHaveBeenCalledTimes(1));
  await store.load(true);
  resolveOld({ ok: true, value: [{ ...connection, name: "旧连接" }] });
  await old;
  expect(store.getSnapshot().connections[0]?.name).toBe("助手");
  expect((await service.listConnections()).ok).toBe(true);
  expect(raw.listConnections).toHaveBeenCalledTimes(2);
  service.invalidateDirectory();
  expect(store.getSnapshot().ready).toBe(false);
  await store.load();
  expect(raw.listConnections).toHaveBeenCalledTimes(3);
});

it("isolates data spaces and never caches a failed read or an unresolved identity", async () => {
  let namespace: string | null = "one";
  const listConnections = vi.fn()
    .mockResolvedValueOnce({ ok: false, error: "暂时不可用", code: "unavailable" })
    .mockResolvedValue({ ok: true, value: [connection] });
  const service = cacheAgentDirectoryReads({ listConnections, catalog: async () => ({ ok: true, value: catalog }) }, () => namespace);
  expect((await service.listConnections()).ok).toBe(false);
  await service.listConnections();
  await service.listConnections();
  expect(listConnections).toHaveBeenCalledTimes(2);
  namespace = "two";
  await service.listConnections();
  expect(listConnections).toHaveBeenCalledTimes(3);
  expect(agentDirectory(service, "one")).not.toBe(agentDirectory(service, "two"));
  namespace = null;
  await service.listConnections();
  await service.listConnections();
  expect(listConnections).toHaveBeenCalledTimes(5);
});

it("waits for a ready canvas and known identity, warms once, and unsubscribes on page disposal", async () => {
  const { raw, service } = fixture();
  let namespace: string | null = null;
  let phase = "loading";
  const userListeners = new Set<() => void>();
  const sessionListeners = new Set<() => void>();
  const subscribe = (listeners: Set<() => void>) => (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const stop = preloadAgentDirectory(service, {
    subscribe: subscribe(userListeners), getSnapshot: () => namespace ? { dataScopeId: namespace } as never : null
  }, {
    subscribe: listener => subscribe(sessionListeners)(() => listener({ phase } as never)),
    getStatus: () => ({ phase }) as never
  });
  namespace = "space";
  userListeners.forEach(listener => listener());
  expect(raw.listConnections).not.toHaveBeenCalled();
  phase = "ready";
  sessionListeners.forEach(listener => listener());
  await agentDirectory(service, "space").load();
  sessionListeners.forEach(listener => listener());
  expect(raw.listConnections).toHaveBeenCalledTimes(1);
  stop();
  expect(userListeners.size + sessionListeners.size).toBe(0);
});

it("projects only enabled authenticated catalog tools, strips all legacy local-agent/sdk-agent connections, and ignores a missing fetch", async () => {
  const legacyCodex = {
    ...connection,
    connectionId: "legacy-codex",
    adapterId: "codex-appserver",
    extensionId: "local-agent",
    name: "本地 ChatGPT",
  } as AgentConnectionView;
  const legacyOpenCode = {
    ...connection,
    connectionId: "legacy-opencode",
    adapterId: "opencode-server",
    extensionId: "local-agent",
    name: "本地 OpenCode",
  } as AgentConnectionView;
  const legacySdk = {
    ...connection,
    connectionId: "legacy-sdk",
    adapterId: "compat-chat",
    extensionId: "sdk-agent",
    name: "旧中转站",
  } as AgentConnectionView;
  const listConnections = vi.fn(async () => ({ ok: true as const, value: [legacyCodex, legacyOpenCode, legacySdk, connection] }));
  const service = cacheAgentDirectoryReads({ listConnections, catalog: async () => ({ ok: true, value: catalog }) }, () => "catalog-space");
  const store = agentDirectory(service, "catalog-space");
  await store.load();
  expect(store.getSnapshot().connections.map((item) => item.connectionId)).toEqual(["legacy-codex", "legacy-opencode", "legacy-sdk", "one"]);

  const snapshot = {
    tools: [
      { toolId: "codex", label: "Codex", enabled: true, installable: true, binarySource: "managed", binaryPath: "/bin/codex", version: "1", authDetected: true, supportsProviderInjection: true, installState: "installed" },
      { toolId: "opencode", label: "OpenCode", enabled: true, installable: true, binarySource: "local", binaryPath: "/bin/opencode", version: "2", authDetected: false, supportsProviderInjection: true, installState: "installed" },
      { toolId: "claude", label: "Claude", enabled: false, installable: true, binarySource: "managed", binaryPath: "/bin/claude", version: "1", authDetected: true, supportsProviderInjection: true, installState: "installed" },
    ],
    customTools: [{ toolId: "custom", id: "my-cli", label: "我的工具", enabled: true, installable: false, binarySource: "local", binaryPath: "/bin/my", version: null, authDetected: false, supportsProviderInjection: false, customCommand: ["my-cli"], installState: "idle" }],
    providerRecommendations: [{
      serviceConnectionId: "svc-1", name: "OpenAI", llmModels: ["gpt"], defaultModel: "gpt", wireApi: "openai-responses",
      recommendedToolId: "codex", overrideToolId: null, effectiveToolId: "codex", toolReady: false, canOneClickInstall: true, credentialConfigured: true,
    }],
    activeSessions: [],
    runtimeAvailable: true,
    observedAt: "2026-11-22T00:00:00Z",
  } as AgentTerminalCatalogSnapshot;
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, text: async () => JSON.stringify(snapshot) })));
  await store.load(true);
  await vi.waitFor(() => expect(store.getSnapshot().connections.some((item) => item.connectionId.startsWith("terminal:"))).toBe(true));
  const ids = store.getSnapshot().connections.map((item) => item.connectionId);
  expect(ids).toContain(encodeTerminalConnectionId({ kind: "tool", toolId: "codex" }));
  expect(ids).not.toContain(encodeTerminalConnectionId({ kind: "tool", toolId: "opencode" }));
  expect(ids).not.toContain(encodeTerminalConnectionId({ kind: "tool", toolId: "claude" }));
  expect(ids).toContain(encodeTerminalConnectionId({ kind: "custom", customToolId: "my-cli" }));
  expect(ids).toContain(encodeTerminalConnectionId({ kind: "provider", serviceConnectionId: "svc-1", toolId: "codex" }));
  expect(ids).not.toContain("legacy-codex");
  expect(ids).not.toContain("legacy-opencode");
  expect(ids).not.toContain("legacy-sdk");
  expect(ids).toContain("one");
  expect(store.getSnapshot().connections.find((item) => item.name === "OpenAI")?.reason).toBe("请在 AI 能力中心准备驱动引擎");
  expect(store.getSnapshot().connections.find((item) => item.name === "本地 Codex")?.capabilities.targets).toContain("world");
  expect(store.getSnapshot().connections.find((item) => item.connectionId === encodeTerminalConnectionId({ kind: "custom", customToolId: "my-cli" }))?.name).toBe("本地 · 我的工具");
  const withModels = projectAgentCatalogConnections({
    ...snapshot,
    tools: [{ ...snapshot.tools[0]!, label: "本地 Codex", models: ["gpt-5.1", "gpt-5"], defaultModel: "gpt-5" }],
  });
  expect(withModels.find((item) => item.name === "本地 Codex")?.models.map((model) => model.id)).toEqual(["gpt-5", "gpt-5.1"]);
  const untouched = projectAgentCatalogConnections({
    ...snapshot,
    tools: [{ ...snapshot.tools[0]!, models: ["a", "b"], defaultModel: "missing" }],
  });
  expect(untouched[0]?.models.map((model) => model.id)).toEqual(["a", "b"]);
  vi.unstubAllGlobals();
});

it("keeps the previously loaded models when a refresh fails; an authoritative empty catalog invalidates models", async () => {
  const withModels = { models: [{ id: "p/m", label: "M (p)" }], capabilities: { targets: [], tools: true } } as unknown as AgentCatalogResponse;
  const listConnections = vi.fn(async () => ({ ok: true as const, value: [connection] }));
  const catalog = vi.fn()
    .mockResolvedValueOnce({ ok: true as const, value: withModels })
    .mockResolvedValueOnce({ ok: false as const, error: "目录暂时不可用" })
    .mockResolvedValue({ ok: true as const, value: { ...withModels, models: [] } });
  const service = cacheAgentDirectoryReads({ listConnections, catalog }, () => "space");
  const store = agentDirectory(service, "space");
  await store.load();
  expect(store.getSnapshot().catalogs.adapter?.models.map(model => model.id)).toEqual(["p/m"]);
  await store.load(true);
  expect(store.getSnapshot().catalogs.adapter?.models.map(model => model.id)).toEqual(["p/m"]);
  expect(store.getSnapshot().error).toContain("目录暂时不可用");
  await store.load(true);
  expect(store.getSnapshot().catalogs.adapter?.models.map(model => model.id)).toEqual([]);
  expect(store.getSnapshot().error).toBe("");
});
