import { describe, expect, it, vi } from "vitest";
import type { AgentAdapterRunInput, ApplicationExtensionExecutorFacade, ApplicationToolDelegationFacade } from "@woohaa3/contracts";
import type { ConnectionMetadataRecord } from "@woohaa3/agent-connections";
import { buildTestPreparedTurn } from "@woohaa3/test-fixtures-agent-role-turns";
import { LOCAL_AGENT_ADAPTERS } from "../shared.js";
import {
  createLocalAgentConversationAdapter,
  LOCAL_AGENT_HOST_METHODS
} from "./local-agent-connections.js";
import type { ProcessManager } from "./process-manager.js";
import type { LocalAgentTransport } from "./transports/transport.js";

function makeRecord(adapterId: string): ConnectionMetadataRecord {
  return {
    connectionId: "conn-1",
    owner: "user-1",
    adapterId,
    name: "Local Agent",
    runCategory: "local-appserver",
    authMode: "local-login",
    configRevision: 1,
    credentialEpoch: 1,
    createdAt: "2026-11-20T00:00:00.000Z",
    updatedAt: "2026-11-20T00:00:00.000Z",
    models: ["gpt-5-codex"]
  };
}

describe("local-agent CLI executor backend", () => {
  it("submits standardized turn.run payload and handles host bridge callbacks in cli mode", async () => {
    const codexAdapter = LOCAL_AGENT_ADAPTERS.find((a) => a.adapterId === "codex-appserver")!;
    const record = makeRecord("codex-appserver");

    const service = {
      list: vi.fn(async () => [record]),
      get: vi.fn(async () => record),
      setStatus: vi.fn(async () => ({ ok: true as const, value: record })),
      resolveNativeBinding: vi.fn(async () => ({ nativeId: "existing-thread-123", credentialEpoch: 1 })),
      setNativeBinding: vi.fn(async () => ({ ok: true as const, value: record }))
    };

    const tools: ApplicationToolDelegationFacade = {
      issue: vi.fn(async () => ({
        token: "scoped-grant-token",
        canvasIds: ["canvas-1"],
        nodeIds: ["node-1"],
        tools: ["read_canvas"],
        workId: "req-1"
      })),
      revoke: vi.fn(),
      authorize: vi.fn(() => ({ ok: true as const }))
    };

    const authoring = {
      readNode: vi.fn(async () => ({ id: "node-1", type: "mesh" } as any))
    };

    let capturedRunRequest: any;
    const executor: ApplicationExtensionExecutorFacade = {
      run: vi.fn(async (request) => {
        capturedRunRequest = request;
        // Verify Host Bridge callbacks
        expect(request.hostMethods).toEqual(LOCAL_AGENT_HOST_METHODS);

        // tools.issue
        const issueRes = await request.hostCall!("tools.issue", []);
        expect(issueRes).toEqual({ token: "scoped-grant-token" });

        // tools.revoke
        const revokeRes = await request.hostCall!("tools.revoke", []);
        expect(revokeRes).toBeNull();
        expect(tools.revoke).toHaveBeenCalledWith("req-1", { subject: "user-1", authLevel: "authenticated" });

        // authoring.read
        const authoringRes = await request.hostCall!("authoring.read", []);
        expect(authoringRes).toEqual({ id: "node-1", type: "mesh" });

        // connection.native.get
        const nativeGet = await request.hostCall!("connection.native.get", []);
        expect(nativeGet).toEqual({ nativeId: "existing-thread-123", credentialEpoch: 1 });

        // connection.native.set
        await request.hostCall!("connection.native.set", [{ nativeId: "new-thread-456" }]);
        expect(service.setNativeBinding).toHaveBeenCalled();

        // connection.status
        await request.hostCall!("connection.status", [{ credential: { state: "ready" } }]);
        expect(service.setStatus).toHaveBeenCalled();

        // unknown method rejection
        await expect(request.hostCall!("invalid.method", [])).rejects.toThrow("Unknown local-agent host method");

        // emit event
        request.onEvent?.({ type: "agent-event", payload: { type: "delta", text: "Hello" } });

        return {
          status: "succeeded" as const,
          result: {
            threadId: "new-thread-456",
            outcome: {
              status: "succeeded",
              assistantText: "Execution finished"
            }
          }
        };
      }),
      cancel: vi.fn(async () => undefined),
      query: vi.fn(async () => ({
        status: "succeeded" as const,
        result: {
          outcome: {
            status: "succeeded",
            assistantText: "Queried finished"
          }
        }
      }))
    };

    const fakeTransport: LocalAgentTransport = {
      id: "codex-appserver",
      probe: vi.fn(async () => ({ ok: true as const, version: "1.0.0" })),
      run: vi.fn()
    };

    const processManager: ProcessManager = {
      probe: vi.fn(() => ({ ok: true as const, version: "1.0.0" })),
      ensure: vi.fn(),
      get: vi.fn(() => null),
      stop: vi.fn(),
      stopAll: vi.fn(),
      activeCount: () => 0
    };

    const adapter = createLocalAgentConversationAdapter(codexAdapter, {
      env: { WOOHAA3_EXECUTOR_BACKEND: "cli" },
      executor,
      service: service as any,
      tools,
      authoring,
      processManager,
      transports: { "codex-appserver": fakeTransport },
      argsFor: () => [],
      workspace: { cwd: "/workspace/project" }
    });

    const prepared = buildTestPreparedTurn({
      requestId: "req-1",
      target: { canvasId: "canvas-1", nodeId: "node-1", mode: "model3d" },
      prompt: "generate mesh",
      tools: ["read_canvas"]
    });

    const emitted: any[] = [];
    const input: AgentAdapterRunInput = {
      owner: "user-1",
      conversationId: "conv-1",
      canvasId: "canvas-1",
      requestId: "req-1",
      turnId: "turn-1",
      connection: {
        connectionId: "conn-1",
        adapterId: "codex-appserver",
        configRevision: 1,
        credentialEpoch: 1
      },
      history: [],
      intent: {
        action: "modify",
        canvasId: "canvas-1",
        nodeId: "node-1",
        mode: "model3d",
        prompt: "generate mesh",
        model: "gpt-5-codex"
      },
      prepared,
      signal: new AbortController().signal,
      emit: (e) => emitted.push(e)
    };

    const outcome = await adapter.run(input);
    expect(outcome).toMatchObject({
      status: "succeeded",
      assistantText: "Execution finished"
    });

    // Verify standardized turn.run payload
    expect(capturedRunRequest).toBeDefined();
    expect(capturedRunRequest.executor).toBe("local-agent");
    expect(capturedRunRequest.payload).toMatchObject({
      engine: "codex-appserver",
      threadId: "existing-thread-123",
      model: "gpt-5-codex",
      cwd: "/workspace/project",
      connectionId: "conn-1",
      credentialEpoch: 1
    });
    // Verify zero plaintext credentials in payload
    expect(JSON.stringify(capturedRunRequest.payload)).not.toContain("password");
    expect(JSON.stringify(capturedRunRequest.payload)).not.toContain("secret");

    // Events forwarded
    expect(emitted).toContainEqual({ type: "delta", text: "Hello" });

    // Verify cancel & query
    await adapter.cancel!({ owner: "user-1", requestId: "req-1" });
    expect(executor.cancel).toHaveBeenCalledWith({ executor: "local-agent", owner: "user-1", requestId: "req-1" });

    const queryRes = await adapter.query!({ owner: "user-1", requestId: "req-1" });
    expect(queryRes).toMatchObject({ status: "succeeded", assistantText: "Queried finished" });

    // Process manager should NOT have been called in cli mode
    expect(processManager.ensure).not.toHaveBeenCalled();
    expect(fakeTransport.run).not.toHaveBeenCalled();
  });

  it("submits opencode-server with sessionId instead of threadId", async () => {
    const opencodeAdapter = LOCAL_AGENT_ADAPTERS.find((a) => a.adapterId === "opencode-server")!;
    const record = makeRecord("opencode-server");

    const service = {
      list: vi.fn(async () => [record]),
      get: vi.fn(async () => record),
      setStatus: vi.fn(async () => ({ ok: true as const, value: record })),
      resolveNativeBinding: vi.fn(async () => ({ nativeId: "session-xyz", credentialEpoch: 1 })),
      setNativeBinding: vi.fn(async () => ({ ok: true as const, value: record }))
    };

    let capturedPayload: any;
    const executor: ApplicationExtensionExecutorFacade = {
      run: vi.fn(async (request) => {
        capturedPayload = request.payload;
        return {
          status: "succeeded" as const,
          result: { outcome: { status: "succeeded", assistantText: "ok" } }
        };
      }),
      cancel: vi.fn(),
      query: vi.fn()
    };

    const adapter = createLocalAgentConversationAdapter(opencodeAdapter, {
      env: { WOOHAA3_EXECUTOR_BACKEND: "cli" },
      executor,
      service: service as any,
      processManager: {} as any,
      transports: {},
      argsFor: () => []
    });

    const prepared = buildTestPreparedTurn({
      requestId: "req-2",
      target: { canvasId: "canvas-1", mode: "world" },
      prompt: "discuss",
      tools: []
    });

    await adapter.run({
      owner: "user-1",
      conversationId: "conv-1",
      canvasId: "canvas-1",
      requestId: "req-2",
      turnId: "turn-2",
      connection: {
        connectionId: "conn-1",
        adapterId: "opencode-server",
        configRevision: 1,
        credentialEpoch: 1
      },
      history: [],
      intent: { action: "discuss", canvasId: "canvas-1", mode: "world", prompt: "discuss" },
      prepared,
      signal: new AbortController().signal,
      emit: vi.fn()
    });

    expect(capturedPayload).toMatchObject({
      engine: "opencode-server",
      sessionId: "session-xyz"
    });
    expect(capturedPayload.threadId).toBeUndefined();
  });

  it("retains legacy path when WOOHAA3_EXECUTOR_BACKEND is not cli", async () => {
    const codexAdapter = LOCAL_AGENT_ADAPTERS.find((a) => a.adapterId === "codex-appserver")!;
    const record = makeRecord("codex-appserver");

    const service = {
      list: vi.fn(async () => [record]),
      get: vi.fn(async () => record),
      setStatus: vi.fn(async () => ({ ok: true as const, value: record })),
      resolveNativeBinding: vi.fn(async () => null),
      setNativeBinding: vi.fn(async () => ({ ok: true as const, value: record }))
    };

    const handle = {
      key: "k",
      adapterId: "codex-appserver",
      owner: "user-1",
      connectionId: "c",
      kind: "http" as const,
      loopbackUrl: "http://127.0.0.1:40000",
      pid: 1234,
      workDir: "/work",
      configDir: "/config",
      startedAt: Date.now()
    };

    const processManager: ProcessManager = {
      probe: vi.fn(() => ({ ok: true as const, version: "1.0.0" })),
      ensure: vi.fn(async () => handle),
      get: vi.fn(() => null),
      stop: vi.fn(),
      stopAll: vi.fn(),
      activeCount: () => 0
    };

    const fakeTransport: LocalAgentTransport = {
      id: "codex-appserver",
      probe: vi.fn(async () => ({ ok: true as const, version: "1.0.0" })),
      run: vi.fn(async () => ({
        ok: true as const,
        outcome: {
          status: "succeeded" as const,
          assistantText: "legacy run ok"
        }
      }))
    };

    const executor: ApplicationExtensionExecutorFacade = {
      run: vi.fn(),
      cancel: vi.fn(),
      query: vi.fn()
    };

    const adapter = createLocalAgentConversationAdapter(codexAdapter, {
      env: { WOOHAA3_EXECUTOR_BACKEND: "legacy" },
      executor,
      service: service as any,
      processManager,
      transports: { "codex-appserver": fakeTransport },
      argsFor: () => []
    });

    const prepared = buildTestPreparedTurn({
      requestId: "req-legacy",
      target: { canvasId: "canvas-1", mode: "world" },
      prompt: "discuss",
      tools: []
    });

    const outcome = await adapter.run({
      owner: "user-1",
      conversationId: "conv-1",
      canvasId: "canvas-1",
      requestId: "req-legacy",
      turnId: "turn-legacy",
      connection: {
        connectionId: "conn-1",
        adapterId: "codex-appserver",
        configRevision: 1,
        credentialEpoch: 1
      },
      history: [],
      intent: { action: "discuss", canvasId: "canvas-1", mode: "world", prompt: "discuss" },
      prepared,
      signal: new AbortController().signal,
      emit: vi.fn()
    });

    expect(outcome).toMatchObject({
      status: "succeeded",
      assistantText: "legacy run ok"
    });
    // Legacy path invokes processManager and transport, not executor.run
    expect(processManager.ensure).toHaveBeenCalled();
    expect(fakeTransport.run).toHaveBeenCalled();
    expect(executor.run).not.toHaveBeenCalled();
  });
});
