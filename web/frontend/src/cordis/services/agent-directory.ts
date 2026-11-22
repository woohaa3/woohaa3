/**
 * 助手目录入口。store 本体在 assistant-execution/directory.ts（本任务不可改）。
 * 在共享的 listConnections 读取上合并 AI 能力中心投影，节点选择器因此能看到新注册的 CLI 与 Provider。
 */
import type {
  AgentCatalogEntry,
  AgentConnectionCapabilities,
  AgentConnectionModel,
  AgentConnectionStatus,
  AgentConnectionView,
  AgentTargetMode,
  AgentTerminalCatalogSnapshot,
  ProviderTerminalRecommendation,
} from "@woohaa3/contracts";
import {
  BUILTIN_AGENT_CATALOG_TOOL_IDS,
  encodeTerminalConnectionId,
} from "@woohaa3/contracts";
import { fetchAgentCatalog } from "./agent-terminals-client.js";
import {
  cacheAgentDirectoryReads as cacheDirectoryReads,
  type DirectorySnapshot,
} from "./assistant-execution/directory.js";

export { AgentDirectoryStore, agentDirectory, preloadAgentDirectory } from "./assistant-execution/directory.js";
export type { DirectorySnapshot };

const TERMINAL_TARGETS = ["world", "model3d", "text", "camera", "canvas-group"] as const satisfies readonly AgentTargetMode[];

const TERMINAL_CAPABILITIES: AgentConnectionCapabilities = {
  discussion: true,
  imageInput: true,
  tools: true,
  structuredResult: false,
  cancel: true,
  resume: true,
  targets: TERMINAL_TARGETS,
  textDelivery: { imageInput: true, maxImages: 8 },
};

function evidence(ready: boolean, reason?: string): AgentConnectionStatus {
  const state = ready ? "ready" as const : "pending" as const;
  const item = reason ? { state, reason } : { state };
  return { transport: item, credential: item, modelAccess: item, tools: item };
}

function modelsOf(ids: readonly string[]): AgentConnectionModel[] {
  return ids.map((id) => ({
    id,
    label: id,
    source: "remote-catalog" as const,
    accountAuthorized: true,
  }));
}

function orderedToolModels(entry: AgentCatalogEntry): AgentConnectionModel[] {
  const ids = [...(entry.models ?? [])];
  const preferred = entry.defaultModel;
  if (preferred && ids.includes(preferred)) {
    return modelsOf([preferred, ...ids.filter((id) => id !== preferred)]);
  }
  return modelsOf(ids);
}

function projectTool(entry: AgentCatalogEntry): AgentConnectionView | null {
  if (
    entry.enabled === false ||
    entry.binarySource === "none" ||
    entry.toolId === "custom" ||
    !entry.authDetected
  ) {
    return null;
  }
  return {
    connectionId: encodeTerminalConnectionId({ kind: "tool", toolId: entry.toolId }),
    adapterId: entry.toolId,
    extensionId: "agent-terminal",
    name: entry.label.startsWith("本地") ? entry.label : `本地 ${entry.label}`,
    runCategory: "local-appserver",
    authMode: "local-login",
    configRevision: 1,
    credentialEpoch: 0,
    status: evidence(true),
    ready: true,
    capabilities: TERMINAL_CAPABILITIES,
    models: orderedToolModels(entry),
    credentialConfigured: true,
  };
}

function projectCustom(entry: AgentCatalogEntry): AgentConnectionView | null {
  if (entry.enabled === false || !entry.customCommand?.length) return null;
  const customToolId = entry.id ?? entry.label;
  if (!customToolId) return null;
  return {
    connectionId: encodeTerminalConnectionId({ kind: "custom", customToolId }),
    adapterId: "custom",
    extensionId: "agent-terminal",
    name: entry.label.startsWith("本地") ? entry.label : `本地 · ${entry.label}`,
    runCategory: "local-appserver",
    authMode: "local-login",
    configRevision: 1,
    credentialEpoch: 0,
    status: evidence(true),
    ready: true,
    capabilities: TERMINAL_CAPABILITIES,
    models: [],
    credentialConfigured: false,
  };
}

function projectProvider(rec: ProviderTerminalRecommendation): AgentConnectionView | null {
  if (rec.credentialConfigured !== true) return null;
  return {
    connectionId: encodeTerminalConnectionId({
      kind: "provider",
      serviceConnectionId: rec.serviceConnectionId,
      toolId: rec.effectiveToolId,
    }),
    serviceConnectionId: rec.serviceConnectionId,
    adapterId: rec.effectiveToolId,
    extensionId: "agent-terminal",
    name: rec.name,
    runCategory: "agent-sdk",
    authMode: "api-key",
    configRevision: 1,
    credentialEpoch: 0,
    status: evidence(rec.toolReady, rec.toolReady ? undefined : "请在 AI 能力中心准备驱动引擎"),
    ready: rec.toolReady,
    capabilities: TERMINAL_CAPABILITIES,
    models: modelsOf(rec.llmModels),
    credentialConfigured: true,
    reason: rec.toolReady ? undefined : "请在 AI 能力中心准备驱动引擎",
  };
}

export function projectAgentCatalogConnections(snapshot: AgentTerminalCatalogSnapshot): AgentConnectionView[] {
  const projected = [
    ...snapshot.tools.map(projectTool),
    ...snapshot.customTools.map(projectCustom),
    ...snapshot.providerRecommendations.map(projectProvider),
  ].filter((item): item is AgentConnectionView => item !== null);
  const seen = new Set<string>();
  return projected.filter((item) => {
    if (seen.has(item.connectionId)) return false;
    seen.add(item.connectionId);
    return true;
  });
}

const LEGACY_AGENT_ADAPTER_IDS = new Set([
  "codex-appserver",
  "opencode-server",
  "codebuddy-server",
  "openai-responses",
  "anthropic-messages",
  "compat-chat",
  "codex-agent-sdk",
  "claude-agent-sdk",
  "gemini-agent-adk",
]);

function isLegacySupersededConnection(connection: AgentConnectionView): boolean {
  return (
    connection.extensionId === "local-agent" ||
    connection.extensionId === "sdk-agent" ||
    LEGACY_AGENT_ADAPTER_IDS.has(connection.adapterId)
  );
}

export function mergeTerminalConnections(
  existing: readonly AgentConnectionView[],
  projected: readonly AgentConnectionView[],
): AgentConnectionView[] {
  if (!projected.length) return [...existing];
  const terminalIds = new Set(projected.map((item) => item.connectionId));
  const kept = existing.filter(
    (item) => !terminalIds.has(item.connectionId) && !isLegacySupersededConnection(item),
  );
  return [...projected, ...kept];
}

function shouldFetchCatalog(): boolean {
  const fetchImpl = globalThis.fetch;
  if (typeof fetchImpl !== "function") return false;
  if ("mock" in fetchImpl || typeof (fetchImpl as { getMockName?: unknown }).getMockName === "function") return true;
  return typeof process === "undefined" || !process.env.VITEST;
}

async function readProjectedConnections(): Promise<AgentConnectionView[]> {
  if (!shouldFetchCatalog()) return [];
  try {
    const result = await fetchAgentCatalog();
    return result.ok ? projectAgentCatalogConnections(result.value) : [];
  } catch {
    return [];
  }
}

type DirectoryReader = ReturnType<typeof cacheDirectoryReads>;
type ConnectionRead = ReturnType<DirectoryReader["listConnections"]>;

const TERMINAL_CATALOG_ADAPTER_IDS = new Set<string>([
  ...BUILTIN_AGENT_CATALOG_TOOL_IDS,
  "custom",
]);

export function cacheAgentDirectoryReads(
  service: Parameters<typeof cacheDirectoryReads>[0],
  dataScopeId: Parameters<typeof cacheDirectoryReads>[1],
): DirectoryReader {
  const cached = cacheDirectoryReads(service, dataScopeId);
  // AgentDirectoryStore 以 invalidateDirectory 这个函数为 WeakMap 键登记。
  // 换成新函数后，原实现遍历不到 store，invalidate() 不会把 ready 清掉。
  let connectionsGeneration: Promise<unknown> | null = null;
  let mergedRead: ConnectionRead | null = null;
  const listConnections: DirectoryReader["listConnections"] = (adapterId) => {
    if (!shouldFetchCatalog()) return cached.listConnections(adapterId);
    const base = cached.listConnections();
    if (connectionsGeneration !== base || !mergedRead) {
      connectionsGeneration = base;
      const projected = readProjectedConnections();
      mergedRead = base.then(async (result) => {
        if (!result.ok) return result;
        const extra = await projected;
        return { ok: true as const, value: mergeTerminalConnections(result.value, extra) };
      });
    }
    const merged = mergedRead;
    if (!adapterId) return merged;
    return merged.then((result) => result.ok
      ? { ok: true as const, value: result.value.filter((item) => item.adapterId === adapterId) }
      : result);
  };
  const catalog: DirectoryReader["catalog"] = (adapterId) => {
    if (adapterId && TERMINAL_CATALOG_ADAPTER_IDS.has(adapterId)) {
      return Promise.resolve({
        ok: true as const,
        value: {
          models: [],
          authState: "ready" as const,
          capabilities: {
            discussion: true,
            targets: TERMINAL_TARGETS,
            tools: true,
            workspace: true,
            models: "none" as const,
            textDelivery: { imageInput: true, maxImages: 8 },
          },
        },
      });
    }
    return cached.catalog(adapterId);
  };
  return { ...cached, listConnections, catalog };
}
