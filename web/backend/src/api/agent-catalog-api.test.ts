import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServiceConnectionView } from "@woohaa3/contracts";
import { createAgentCatalogHandler, type AgentCatalogApiDeps } from "./agent-catalog-api.js";
import { createAgentTerminalStore } from "../agent-terminals/store.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

function view(patch: Partial<ServiceConnectionView> & Pick<ServiceConnectionView, "serviceConnectionId" | "name">): ServiceConnectionView {
  return {
    scope: "site",
    kind: "api",
    endpoints: [{ protocol: "responses", baseUrl: "https://api.example.com/v1" }],
    capabilities: [{ purpose: "text", protocol: "responses", modelId: "gpt-5", imageInput: false, evidence: "adapter" }],
    bindings: [],
    enabled: true,
    removed: false,
    credentialConfigured: true,
    locked: false,
    managedByAdministrator: true,
    configRevision: 1,
    credentialEpoch: 1,
    ...patch
  };
}

async function serve(deps: AgentCatalogApiDeps) {
  const handler = createAgentCatalogHandler(deps);
  const server = createServer((req, res) => void handler(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe("agent catalog api", () => {
  it("recommends a CLI from the text protocol and applies an override", async () => {
    const store = createAgentTerminalStore({ filePath: path.join(os.tmpdir(), `agent-tools-${Date.now()}.json`) });
    store.setOverride("src-openai", "opencode");
    store.saveTool({ label: "local", command: ["echo", "hi"] });
    const client = {
      pkgCatalogProbe: vi.fn(async () => ({
        tools: [
          { toolId: "codex", binarySource: "managed", binaryPath: "/bin/codex", version: "1", authDetected: true, installState: "installed" },
          { toolId: "claude", binarySource: "none", installState: "idle" }
        ]
      })),
      terminalList: vi.fn(async () => ({ sessions: [{ sessionId: "term-1", state: "live" }] })),
      pkgRpc: vi.fn(async (_method: string, params: unknown) => ({ ok: true, params }))
    };
    const base = await serve({
      client: client as never,
      store,
      registry: {
        list: async () => [
          view({ serviceConnectionId: "src-openai", name: "OpenAI" }),
          view({
            serviceConnectionId: "src-anthropic",
            name: "Anthropic",
            endpoints: [{ protocol: "messages", baseUrl: "https://api.anthropic.com" }],
            capabilities: [{ purpose: "text", protocol: "messages", modelId: "claude-sonnet", imageInput: false, evidence: "adapter" }]
          }),
          view({
            serviceConnectionId: "src-image",
            name: "Image",
            capabilities: [{ purpose: "image", protocol: "chat-completions", modelId: "img", imageInput: false, evidence: "adapter" }]
          }),
          view({ serviceConnectionId: "src-gone", name: "Gone", removed: true })
        ]
      },
      actorFor: async () => ({ owner: "dev-admin", administrator: true, canUseSite: true }),
      originGuard: () => ({ ok: true }),
      now: () => "2026-11-21T00:00:00.000Z"
    });
    const snapshot = await (await fetch(`${base}/api/agent-catalog`)).json() as {
      runtimeAvailable: boolean;
      tools: Array<{ toolId: string; enabled?: boolean }>;
      customTools: Array<{ id?: string; label: string; enabled?: boolean; customCommand?: string[] }>;
      providerRecommendations: Array<{ serviceConnectionId: string; wireApi: string; recommendedToolId: string; effectiveToolId: string; toolReady: boolean; canOneClickInstall: boolean }>;
      activeSessions: unknown[];
    };
    expect(snapshot.runtimeAvailable).toBe(true);
    expect(snapshot.tools.map((item) => item.toolId)).toEqual(["codex", "claude", "agy", "opencode", "codebuddy", "dsh-tui"]);
    expect(snapshot.tools.every((item) => item.enabled === true)).toBe(true);
    expect(snapshot.customTools[0]).toMatchObject({ label: "local", enabled: true, customCommand: ["echo", "hi"] });
    expect(typeof snapshot.customTools[0]?.id).toBe("string");
    expect(snapshot.customTools[0]?.id?.length).toBeGreaterThan(0);
    expect(snapshot.activeSessions).toHaveLength(1);
    expect(snapshot.providerRecommendations.map((item) => item.serviceConnectionId)).toEqual(["src-openai", "src-anthropic"]);
    expect(snapshot.providerRecommendations[0]).toMatchObject({
      wireApi: "openai-responses",
      recommendedToolId: "codex",
      effectiveToolId: "opencode",
      toolReady: false,
      canOneClickInstall: true
    });
    expect(snapshot.providerRecommendations[1]).toMatchObject({
      wireApi: "anthropic-messages",
      recommendedToolId: "claude",
      effectiveToolId: "claude",
      toolReady: false,
      canOneClickInstall: true
    });

    const installed = await fetch(`${base}/api/agent-catalog/tools/dsh-tui/install`, { method: "POST" });
    expect(installed.status).toBe(202);
    expect(client.pkgRpc).toHaveBeenCalledWith("pkg.install", { id: "dsh-tui", async: true });
    await fetch(`${base}/api/agent-catalog/tools/dsh-tui/cancel`, { method: "POST" });
    expect(client.pkgRpc).toHaveBeenCalledWith("pkg.cancel", { id: "dsh-tui" });
  });

  it("degrades to the built-in catalog when the daemon is offline", async () => {
    const base = await serve({
      client: {
        pkgCatalogProbe: async () => { throw new Error("daemon offline"); },
        terminalList: async () => { throw new Error("should not list"); }
      } as never,
      store: createAgentTerminalStore({ filePath: path.join(os.tmpdir(), `agent-tools-offline-${Date.now()}.json`) }),
      registry: { list: async () => [view({ serviceConnectionId: "src-openai", name: "OpenAI" })] },
      actorFor: async () => ({ owner: "dev-admin", administrator: true, canUseSite: true }),
      originGuard: () => ({ ok: true })
    });
    const response = await fetch(`${base}/api/agent-catalog`);
    expect(response.status).toBe(200);
    const snapshot = await response.json() as {
      runtimeAvailable: boolean;
      runtimeError?: string;
      tools: Array<{ toolId: string; binarySource: string }>;
      providerRecommendations: Array<{ recommendedToolId: string; toolReady: boolean }>;
      activeSessions: unknown[];
    };
    expect(snapshot.runtimeAvailable).toBe(false);
    expect(snapshot.runtimeError).toContain("daemon offline");
    expect(snapshot.tools).toHaveLength(6);
    expect(snapshot.tools.every((item) => item.binarySource === "none")).toBe(true);
    expect(snapshot.providerRecommendations[0]).toMatchObject({ recommendedToolId: "codex", toolReady: false });
    expect(snapshot.activeSessions).toEqual([]);
  });

  it("persists tool enabled toggles via POST /api/agent-catalog/tools/:toolId/enabled", async () => {
    const filePath = path.join(os.tmpdir(), `agent-tools-toggle-${Date.now()}.json`);
    const store = createAgentTerminalStore({ filePath });
    const custom = store.saveTool({ id: "custom-local-1", label: "My CLI", command: ["my-cli"] });
    const base = await serve({
      client: {
        pkgCatalogProbe: async () => ({
          tools: [
            { toolId: "codex", binarySource: "local", binaryPath: "/usr/bin/codex", installState: "installed" }
          ]
        }),
        terminalList: async () => ({ sessions: [] })
      } as never,
      store,
      registry: { list: async () => [] },
      actorFor: async () => ({ owner: "dev-admin", administrator: true, canUseSite: true }),
      originGuard: () => ({ ok: true })
    });

    const disableCodex = await fetch(`${base}/api/agent-catalog/tools/codex/enabled`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false })
    });
    expect(disableCodex.status).toBe(200);
    expect(await disableCodex.json()).toEqual({ ok: true, toolId: "codex", enabled: false });

    const disableCustom = await fetch(`${base}/api/agent-catalog/tools/${encodeURIComponent(custom.id)}/enabled`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false })
    });
    expect(disableCustom.status).toBe(200);
    expect(await disableCustom.json()).toEqual({ ok: true, toolId: custom.id, enabled: false });

    const badPayload = await fetch(`${base}/api/agent-catalog/tools/codex/enabled`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: "no" })
    });
    expect(badPayload.status).toBe(400);

    // Re-open store from disk to verify persistence.
    const reloaded = createAgentTerminalStore({ filePath }).read();
    expect(reloaded.disabledTools.sort()).toEqual(["codex", custom.id].sort());

    const snapAfterDisable = await (await fetch(`${base}/api/agent-catalog`)).json() as {
      tools: Array<{ toolId: string; enabled: boolean }>;
      customTools: Array<{ id: string; enabled: boolean }>;
    };
    expect(snapAfterDisable.tools.find((t) => t.toolId === "codex")?.enabled).toBe(false);
    expect(snapAfterDisable.tools.find((t) => t.toolId === "claude")?.enabled).toBe(true);
    expect(snapAfterDisable.customTools.find((t) => t.id === custom.id)?.enabled).toBe(false);

    const reEnableCodex = await fetch(`${base}/api/agent-catalog/tools/codex/enabled`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true })
    });
    expect(reEnableCodex.status).toBe(200);
    expect(await reEnableCodex.json()).toEqual({ ok: true, toolId: "codex", enabled: true });

    const snapAfterEnable = await (await fetch(`${base}/api/agent-catalog`)).json() as {
      tools: Array<{ toolId: string; enabled: boolean }>;
    };
    expect(snapAfterEnable.tools.find((t) => t.toolId === "codex")?.enabled).toBe(true);
  });
});
