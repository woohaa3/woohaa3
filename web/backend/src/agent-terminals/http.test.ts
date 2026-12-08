import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServiceConnectionView } from "@woohaa3/contracts";
import { createAgentTerminalHttpHandler, type AgentTerminalHttpDeps } from "./http.js";
import { getTerminalWorldContext } from "./lease-stop-registry.js";
import { createAgentTerminalStore } from "./store.js";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

function connection(): ServiceConnectionView {
  return {
    serviceConnectionId: "src-1",
    scope: "personal",
    kind: "api",
    name: "OpenAI",
    endpoints: [{ protocol: "responses", baseUrl: "https://api.example.com/v1" }],
    capabilities: [{ purpose: "text", protocol: "responses", modelId: "gpt-5", imageInput: false, evidence: "adapter" }],
    bindings: [{
      bindingId: "provider-assistant:openai",
      extensionId: "sdk-agent",
      consumer: "agent",
      consumerId: "shared:responses",
      purposes: ["text"],
      modelKeys: ["gpt-5"]
    }],
    enabled: true,
    removed: false,
    credentialConfigured: true,
    locked: false,
    managedByAdministrator: false,
    configRevision: 3,
    credentialEpoch: 2
  };
}

async function serve(deps: AgentTerminalHttpDeps) {
  const handler = createAgentTerminalHttpHandler(deps);
  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled && !res.headersSent) {
        res.statusCode = 404;
        res.end("not found");
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe("agent terminal http", () => {
  it("resolves the provider secret on the host and ignores a client-supplied key", async () => {
    const created = vi.fn(async (params: Record<string, unknown>) => ({ sessionId: "term-1", ...params, state: "live" }));
    const registry = {
      get: vi.fn(async () => connection()),
      resolve: vi.fn(async () => ({
        secret: "resolved-secret",
        endpoint: "https://api.example.com/v1",
        configRevision: 3,
        credentialEpoch: 2
      }))
    };
    const base = await serve({
      client: { terminalCreate: created } as never,
      store: createAgentTerminalStore({ filePath: "/tmp/unused-agent-tools.json" }),
      registry,
      actorFor: async () => ({ owner: "dev-admin", administrator: true, canUseSite: true }),
      originGuard: () => ({ ok: true })
    });
    const response = await fetch(`${base}/api/agent-terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        toolId: "codex",
        serviceConnectionId: "src-1",
        model: "gpt-5",
        apiKey: "client-must-not-win",
        baseUrl: "https://evil.example",
        wireApi: "chat-completions"
      })
    });
    expect(response.status).toBe(201);
    expect(registry.resolve).toHaveBeenCalledWith(
      { owner: "dev-admin", administrator: true, canUseSite: true },
      "sdk-agent",
      expect.objectContaining({ serviceConnectionId: "src-1", protocol: "responses", modelId: "gpt-5" })
    );
    const params = created.mock.calls[0]?.[0] as { providerInjection?: { apiKey?: string; baseUrl?: string; wireApi?: string } };
    expect(params.providerInjection).toMatchObject({
      apiKey: "resolved-secret",
      baseUrl: "https://api.example.com/v1",
      wireApi: "openai-responses"
    });
    expect(JSON.stringify(params)).not.toContain("client-must-not-win");
    expect(JSON.stringify(params)).not.toContain("evil.example");
  });

  it("passes nodeId, canvasId, resolved canvas workspace cwd, and initialPrompt on create, and filters GET list", async () => {
    const created = vi.fn(async (params: Record<string, unknown>) => ({ sessionId: "term-node-1", ...params, state: "live" }));
    const sendContext = vi.fn(async () => ({ ok: true as const }));
    const listed = vi.fn(async () => ({
      sessions: [{ sessionId: "term-node-1", canvasId: "canvas-7", nodeId: "node-42", state: "live" }]
    }));
    const workspaceDir = path.join(os.tmpdir(), `woohaa3-canvas-ws-${Date.now()}`);
    const base = await serve({
      client: {
        terminalCreate: created,
        terminalSendContext: sendContext,
        terminalList: listed
      } as never,
      canvasWorkspaces: {
        location: async ({ owner, canvasId }) => path.join(workspaceDir, owner, canvasId)
      },
      store: createAgentTerminalStore({ filePath: path.join(os.tmpdir(), `agent-tools-node-${Date.now()}.json`) }),
      actorFor: async () => ({ owner: "dev-admin", administrator: true, canUseSite: true }),
      originGuard: () => ({ ok: true })
    });

    const createRes = await fetch(`${base}/api/agent-terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        toolId: "codex",
        canvasId: "canvas-7",
        nodeId: "node-42",
        roleId: "standard-agent-roles/model-author",
        initialContext: "Edit node-42 geometry"
      })
    });
    expect(createRes.status).toBe(201);
    expect(created).toHaveBeenCalledWith(expect.objectContaining({
      toolId: "codex",
      canvasId: "canvas-7",
      nodeId: "node-42",
      cwd: path.join(workspaceDir, "dev-admin", "canvas-7"),
      initialPrompt: "Edit node-42 geometry",
      submitInitialPrompt: true
    }));
    expect(sendContext).not.toHaveBeenCalled();

    const noSubmitRes = await fetch(`${base}/api/agent-terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        toolId: "claude",
        canvasId: "canvas-7",
        nodeId: "node-42",
        initialContext: "Draft prompt",
        submitInitialContext: false
      })
    });
    expect(noSubmitRes.status).toBe(201);
    expect(created).toHaveBeenLastCalledWith(expect.objectContaining({
      toolId: "claude",
      initialPrompt: "Draft prompt",
      submitInitialPrompt: false
    }));
    expect(sendContext).not.toHaveBeenCalled();

    const listRes = await fetch(`${base}/api/agent-terminals?canvasId=canvas-7&nodeId=node-42&includeFinished=1`);
    expect(listRes.status).toBe(200);
    expect(listed).toHaveBeenCalledWith({
      canvasId: "canvas-7",
      nodeId: "node-42",
      includeFinished: true
    });
    const listBody = await listRes.json() as { sessions: Array<{ sessionId: string; nodeId: string }> };
    expect(listBody.sessions).toHaveLength(1);
    expect(listBody.sessions[0]?.nodeId).toBe("node-42");

    await fetch(`${base}/api/agent-terminals`);
    expect(listed).toHaveBeenLastCalledWith();
  });

  it("resolves customToolId command and label from the local store when customCommand is omitted", async () => {
    const store = createAgentTerminalStore({ filePath: path.join(os.tmpdir(), `agent-tools-custom-${Date.now()}.json`) });
    const saved = store.saveTool({
      id: "custom-aider",
      label: "Aider Local",
      command: ["aider", "--model", "sonnet"]
    });
    const created = vi.fn(async (params: Record<string, unknown>) => ({ sessionId: "term-custom-1", ...params, state: "live" }));
    const base = await serve({
      client: { terminalCreate: created } as never,
      store,
      actorFor: async () => ({ owner: "dev-admin", administrator: true, canUseSite: true }),
      originGuard: () => ({ ok: true })
    });

    const okRes = await fetch(`${base}/api/agent-terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        toolId: "custom",
        customToolId: saved.id,
        canvasId: "canvas-1",
        nodeId: "node-9"
      })
    });
    expect(okRes.status).toBe(201);
    expect(created).toHaveBeenCalledWith(expect.objectContaining({
      toolId: "custom",
      title: "Aider Local",
      command: ["aider", "--model", "sonnet"],
      canvasId: "canvas-1",
      nodeId: "node-9"
    }));

    const missingRes = await fetch(`${base}/api/agent-terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        toolId: "custom",
        customToolId: "custom-does-not-exist"
      })
    });
    expect(missingRes.status).toBe(404);
  });

  it("registers ephemeral world context without holding a long-lived spatial lock and unregisters on DELETE", async () => {
    const created = vi.fn(async (params: Record<string, unknown>) => ({ sessionId: "term-world-1", ...params, state: "live" }));
    const killed = vi.fn(async () => ({ ok: true }));
    const issuedGrants: Array<Record<string, unknown>> = [];
    const revoked: Array<{ workId: string; subject?: string }> = [];
    const worldIssue = vi.fn(async () => ({
      ok: true as const,
      completionId: "comp-1",
      run: { runId: "run-1", epoch: 0, executionId: "exec-1" },
      context: {
        contextId: "ctx-world-99",
        scope: { scope: { kind: "scene-area" as const, areaId: "area-525" }, version: "v1" }
      }
    }));
    const worldCancel = vi.fn(async () => ({ ok: true as const }));
    const worldSettle = vi.fn(async () => ({ ok: true as const }));
    const base = await serve({
      client: { terminalCreate: created, terminalKill: killed } as never,
      store: createAgentTerminalStore({ filePath: path.join(os.tmpdir(), `agent-tools-world-${Date.now()}.json`) }),
      actorFor: async () => ({ owner: "dev-admin", administrator: true, canUseSite: true }),
      originGuard: () => ({ ok: true }),
      toolCatalog: () => ["get_world_context", "read_world_resource", "edit_world_model", "edit_world_camera", "get_model_api"],
      toolGrants: {
        issue: (grant) => { issuedGrants.push(grant as unknown as Record<string, unknown>); },
        revoke: (workId, subject) => { revoked.push({ workId, subject }); },
        list: () => issuedGrants as never
      },
      canvas: {
        assistantWorld: { issue: worldIssue, cancel: worldCancel, settleRun: worldSettle }
      } as never
    });

    const createRes = await fetch(`${base}/api/agent-terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        toolId: "agy",
        canvasId: "canvas-soma",
        nodeId: "asset-scene-area-1",
        mode: "world",
        worldScope: { kind: "scene-area", areaId: "area-525" },
        allowSceneAreaExpansion: true,
        initialContext: "放两个胶囊人"
      })
    });
    expect(createRes.status).toBe(201);
    // Must NOT hold a persistent SQLite lock while the terminal sits open/idle.
    expect(worldIssue).not.toHaveBeenCalled();
    expect(issuedGrants).toHaveLength(1);
    const world = issuedGrants[0]?.world as { contextId: string } | undefined;
    expect(world?.contextId).toMatch(/^agent-terminal-ctx:/);
    expect(getTerminalWorldContext(world!.contextId)).toEqual(expect.objectContaining({
      canvasId: "canvas-soma",
      scope: { kind: "scene-area", areaId: "area-525" },
      allowSceneAreaExpansion: true
    }));
    const createArg = created.mock.calls[0]?.[0] as { initialPrompt?: string; mcp?: { bearerToken?: string } };
    expect(createArg.mcp?.bearerToken).toBe(issuedGrants[0]?.token);
    expect(createArg.initialPrompt).toContain("get_world_context");
    expect(createArg.initialPrompt).toContain("放两个胶囊人");

    const delRes = await fetch(`${base}/api/agent-terminals/term-world-1`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(getTerminalWorldContext(world!.contextId)).toBeNull();
    expect(revoked).toHaveLength(1);
  });

  it("injects authoritative instructions and prepared messages from AgentRoleRegistry when roleId is passed", async () => {
    const created = vi.fn(async (params: Record<string, unknown>) => ({ sessionId: "term-role-1", ...params, state: "live" }));
    const agentRoles = {
      resolve: vi.fn((id: string) => id === "standard-agent-roles/scene-director" ? ({
        ref: { namespacedId: id, roleId: "scene-director", extensionId: "standard-agent-roles", revision: "6", descriptorDigest: "d", artifactId: "a" },
        definition: {
          id: "scene-director",
          revision: "6",
          title: "导演区作者",
          specialty: "导演区创作",
          instructions: "ROLE_INSTRUCTIONS_FROM_REGISTRY",
          requirements: { imageInput: false, toolCalling: true, structuredOutput: "none" }
        }
      }) : null),
      prepare: vi.fn(() => ({
        ok: true as const,
        turn: {
          messages: [{ role: "user", content: "PREPARED_ROLE_PROMPT_BODY" }],
          tools: ["get_world_context", "edit_world_model"]
        }
      }))
    };
    const base = await serve({
      client: { terminalCreate: created } as never,
      store: createAgentTerminalStore({ filePath: path.join(os.tmpdir(), `agent-tools-role-${Date.now()}.json`) }),
      agentRoles: agentRoles as never,
      actorFor: async () => ({ owner: "dev-admin", administrator: true, canUseSite: true }),
      originGuard: () => ({ ok: true }),
      toolCatalog: () => ["get_world_context", "edit_world_model"],
      toolGrants: { issue: () => undefined, revoke: () => undefined, list: () => [] },
      canvas: { assistantWorld: { issue: vi.fn(), cancel: vi.fn(), settleRun: vi.fn() } } as never
    });

    const res = await fetch(`${base}/api/agent-terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        toolId: "agy",
        canvasId: "canvas-soma",
        nodeId: "scene-area-1",
        mode: "world",
        roleId: "standard-agent-roles/scene-director",
        worldScope: { kind: "scene-area", areaId: "area-525" },
        initialContext: "反了，是另一只手"
      })
    });
    expect(res.status).toBe(201);
    const createArg = created.mock.calls[0]?.[0] as { initialPrompt?: string };
    expect(createArg.initialPrompt).toContain("ROLE_INSTRUCTIONS_FROM_REGISTRY");
    expect(createArg.initialPrompt).toContain("PREPARED_ROLE_PROMPT_BODY");
    expect(agentRoles.prepare).toHaveBeenCalledTimes(1);
  });

  it("prefers chat-completions wire endpoint (/v1) over provider:* gateway origin (e.g. TokenHub)", async () => {
    const created = vi.fn(async (params: Record<string, unknown>) => ({ sessionId: "term-th-1", ...params, state: "live" }));
    const tokenhubView: ServiceConnectionView = {
      serviceConnectionId: "service-tokenhub",
      scope: "site",
      kind: "api",
      name: "TokenHub",
      endpoints: [
        { protocol: "provider:tokenhub", baseUrl: "https://tokenhub.tencentmaas.com" },
        { protocol: "chat-completions", baseUrl: "https://tokenhub.tencentmaas.com/v1" }
      ],
      capabilities: [
        { purpose: "text", protocol: "provider:tokenhub", modelId: "deepseek-v4.1-flash", imageInput: false, evidence: "adapter" },
        { purpose: "text", protocol: "chat-completions", modelId: "deepseek-v4.1-flash", imageInput: false, evidence: "adapter" }
      ],
      bindings: [
        {
          bindingId: "provider:tokenhub",
          extensionId: "tokenhub-provider",
          consumer: "provider",
          consumerId: "tokenhub",
          purposes: ["text"],
          modelKeys: ["tokenhub:deepseek-v4.1-flash"]
        },
        {
          bindingId: "provider-assistant:tokenhub",
          extensionId: "sdk-agent",
          consumer: "agent",
          consumerId: "shared:chat-completions",
          purposes: ["text"],
          modelKeys: ["deepseek-v4.1-flash"]
        }
      ],
      enabled: true,
      removed: false,
      credentialConfigured: true,
      locked: false,
      managedByAdministrator: true,
      configRevision: 1,
      credentialEpoch: 1
    };
    const registry = {
      get: vi.fn(async () => tokenhubView),
      resolve: vi.fn(async (_actor, _ext, req: { endpoint: string }) => ({
        secret: "th-secret",
        endpoint: req.endpoint,
        configRevision: 1,
        credentialEpoch: 1
      }))
    };
    const base = await serve({
      client: { terminalCreate: created } as never,
      store: createAgentTerminalStore({ filePath: path.join(os.tmpdir(), `agent-tools-th-${Date.now()}.json`) }),
      registry,
      actorFor: async () => ({ owner: "dev-admin", administrator: true, canUseSite: true }),
      originGuard: () => ({ ok: true })
    });

    const response = await fetch(`${base}/api/agent-terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        toolId: "opencode",
        serviceConnectionId: "service-tokenhub",
        model: "deepseek-v4.1-flash"
      })
    });
    expect(response.status).toBe(201);
    expect(registry.resolve).toHaveBeenCalledWith(
      { owner: "dev-admin", administrator: true, canUseSite: true },
      "sdk-agent",
      expect.objectContaining({
        protocol: "chat-completions",
        endpoint: "https://tokenhub.tencentmaas.com/v1",
        modelId: "deepseek-v4.1-flash"
      })
    );
    const params = created.mock.calls[0]?.[0] as { providerInjection?: { baseUrl?: string; wireApi?: string } };
    expect(params.providerInjection?.baseUrl).toBe("https://tokenhub.tencentmaas.com/v1");
    expect(params.providerInjection?.wireApi).toBe("chat-completions");
  });

  it("issues world-camera terminal grants without legacy grant.cameraId so edit_world_camera is authorized", async () => {
    const created = vi.fn(async (params: Record<string, unknown>) => ({ sessionId: "term-cam-1", ...params, state: "live" }));
    const { createToolGrantRegistry } = await import("../ports/authoring-adapters.js");
    const toolGrants = createToolGrantRegistry();
    const base = await serve({
      client: { terminalCreate: created } as never,
      store: createAgentTerminalStore({ filePath: path.join(os.tmpdir(), `agent-tools-cam-${Date.now()}.json`) }),
      actorFor: async () => ({ owner: "dev-admin", administrator: true, canUseSite: true }),
      originGuard: () => ({ ok: true }),
      toolCatalog: () => ["get_world_context", "read_world_resource", "edit_world_camera"],
      toolGrants,
      canvas: { assistantWorld: { issue: vi.fn(), cancel: vi.fn(), settleRun: vi.fn() } } as never
    });

    const response = await fetch(`${base}/api/agent-terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        toolId: "opencode",
        canvasId: "canvas-soma",
        nodeId: "asset-world-camera-1",
        mode: "world",
        worldScope: { kind: "world-camera", cameraId: "resource-camera-1" }
      })
    });
    expect(response.status).toBe(201);
    const issued = toolGrants.list()[0];
    expect(issued?.cameraId).toBeUndefined();
    expect(issued?.world?.scope.scope).toEqual({ kind: "world-camera", cameraId: "resource-camera-1" });
    expect(toolGrants.authorize({ token: issued!.token, tool: "edit_world_camera" })).toEqual({ ok: true });
    expect(toolGrants.authorize({ token: issued!.token, tool: "read_world_resource" })).toEqual({ ok: true });
  });

  it("omits plaintext apiKey and passes credentialId when woohaa3-cli vault already holds the credential", async () => {
    const created = vi.fn(async (params: Record<string, unknown>) => ({ sessionId: "term-vault-1", ...params, state: "live" }));
    const credentialsGet = vi.fn(async ({ id }: { id: string }) => ({
      credential: {
        id,
        scope: "personal" as const,
        kind: "api",
        providerId: "openai",
        name: "OpenAI",
        endpoints: [{ protocol: "responses", baseUrl: "https://api.example.com/v1" }],
        enabled: true,
        credentialConfigured: true,
        maskedKey: "sk-****cret",
        configRevision: 3,
        credentialEpoch: 2
      }
    }));
    const registry = {
      get: vi.fn(async () => connection()),
      resolve: vi.fn(async () => ({
        secret: "resolved-secret-must-stay-in-vault",
        endpoint: "https://api.example.com/v1",
        configRevision: 3,
        credentialEpoch: 2
      }))
    };
    const base = await serve({
      client: { terminalCreate: created, credentialsGet } as never,
      store: createAgentTerminalStore({ filePath: "/tmp/unused-agent-tools.json" }),
      registry,
      actorFor: async () => ({ owner: "dev-admin", administrator: true, canUseSite: true }),
      originGuard: () => ({ ok: true })
    });
    const response = await fetch(`${base}/api/agent-terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        toolId: "codex",
        serviceConnectionId: "src-1",
        model: "gpt-5"
      })
    });
    expect(response.status).toBe(201);
    expect(credentialsGet).toHaveBeenCalledWith({ id: "src-1" });
    const params = created.mock.calls[0]?.[0] as {
      providerInjection?: { credentialId?: string; apiKey?: string; baseUrl?: string; wireApi?: string };
    };
    expect(params.providerInjection).toMatchObject({
      credentialId: "src-1",
      baseUrl: "https://api.example.com/v1",
      wireApi: "openai-responses"
    });
    expect(params.providerInjection?.apiKey).toBeUndefined();
    expect(JSON.stringify(params)).not.toContain("resolved-secret-must-stay-in-vault");
  });

  it("materializes referenceNodeIds image files into workspace references/ and injects local path into initialPrompt", async () => {
    const { existsSync, mkdtempSync, readFileSync } = await import("node:fs");
    const workspaceDir = mkdtempSync(path.join(os.tmpdir(), "agent-term-refs-"));
    // Minimal valid 2x3 PNG header (signature + IHDR with width=2, height=3)
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03,
      0x08, 0x06, 0x00, 0x00, 0x00
    ]);
    const created = vi.fn(async (params: Record<string, unknown>) => ({ sessionId: "term-ref-1", ...params, state: "live" }));
    const base = await serve({
      client: { terminalCreate: created } as never,
      store: createAgentTerminalStore({ filePath: path.join(os.tmpdir(), `agent-tools-ref-${Date.now()}.json`) }),
      actorFor: async () => ({ owner: "dev-admin", administrator: true, canUseSite: true }),
      originGuard: () => ({ ok: true }),
      toolCatalog: () => ["get_world_context", "edit_world_model"],
      toolGrants: { issue: () => undefined, revoke: () => undefined, list: () => [] },
      canvasWorkspaces: { location: async () => workspaceDir },
      readMedia: async (storageKey) => {
        expect(storageKey).toBe("assets/img-1.png");
        return { bytes: pngBytes, contentType: "image/png" };
      },
      canvas: {
        sync: {
          registry: {
            resolve: async () => ({
              exportCanvas: () => ({
                ok: true,
                canvas: {
                  document: {
                    nodes: [
                      { id: "img-node-1", type: "image", position: { x: 0, y: 0 } },
                      { id: "area-node-1", type: "scene-area", position: { x: 0, y: 200 } }
                    ]
                  },
                  nodeData: {
                    "img-node-1": { title: "客厅参考图", outputAssetId: "asset-img-1" },
                    "area-node-1": { sceneArea: { kind: "scene-area", areaId: "area-ref-1" } }
                  },
                  assets: [
                    { id: "asset-img-1", status: "ready", mediaKind: "image", title: "客厅参考图", metadata: { storageKey: "assets/img-1.png" } }
                  ]
                }
              })
            })
          }
        },
        assistantWorld: {
          issue: async () => ({
            ok: true,
            contextId: "ctx-ref-1",
            scope: { scope: { kind: "scene-area" as const, areaId: "area-ref-1" }, version: "v1" }
          }),
          cancel: vi.fn(),
          settleRun: vi.fn()
        }
      } as never
    });

    const res = await fetch(`${base}/api/agent-terminals`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        toolId: "codex",
        canvasId: "canvas-ref",
        nodeId: "area-node-1",
        mode: "world",
        worldScope: { kind: "scene-area", areaId: "area-ref-1" },
        referenceNodeIds: ["img-node-1"],
        initialContext: "根据图片搭建客厅 3D 场景"
      })
    });
    expect(res.status).toBe(201);
    const expectedPath = path.join(workspaceDir, "references", "img-node-1.png");
    expect(existsSync(expectedPath)).toBe(true);
    expect(Buffer.compare(readFileSync(expectedPath), pngBytes)).toBe(0);
    const createArg = created.mock.calls[0]?.[0] as { initialPrompt?: string };
    expect(createArg.initialPrompt).toContain(expectedPath);
    expect(createArg.initialPrompt).toContain("./references/img-node-1.png");
    expect(createArg.initialPrompt).toContain("画幅 2x3");
    expect(createArg.initialPrompt).toContain("客厅参考图");
  });
});
