import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AgentConversationAdapter,
  CanvasWorkspaceHandle,
  PreparedAgentRoleTurn
} from "@woohaa3/contracts";
import { preparedTurnHash } from "@woohaa3/contracts";
import { createSqliteAgentConversationStore } from "../repository/agent-conversation-repository.js";
import { CanvasAgentWorkspaceService } from "../workspaces/service.js";
import { createAgentAdapterRegistry } from "./agent-adapter-registry.js";
import { createAgentConversationService } from "./agent-conversation-service.js";
import { createRuntimeConversationAdapter, runtimeTurnId } from "./agent-runtime-adapter.js";
import {
  CLI_IDENTITY_SCHEMA_VERSION,
  createCliExecutorClient,
  followCliTurn,
  readCliDaemonIdentity,
  terminalPollTimeoutMs,
  type CliJsonRpcRequest
} from "./cli-executor-client.js";
import {
  createUnifiedExecutorClient,
  resolveExecutorBackend,
  WORKSPACE_RPC_METHODS
} from "./executor-backend.js";
import { createExtensionExecutorRuntime } from "./executor-runtime.js";
import { resolveWoohaa3CliBin } from "./test-cli-daemon.js";
import { testRoleRegistry } from "./test-role-registry.js";

const CLI_BIN = resolveWoohaa3CliBin();
const HAS_CLI_BIN = Boolean(CLI_BIN);

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function tempDir(prefix = "woohaa3-cli-client-"): string {
  // Keep path short for macOS/Linux UDS 104-byte safety
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makePrepared(canvasId = "canvas-1"): PreparedAgentRoleTurn {
  const body: Omit<PreparedAgentRoleTurn, "preparedHash"> = {
    schemaVersion: 1,
    roleRef: {
      namespacedId: "test/discussion",
      roleId: "discussion",
      extensionId: "test",
      revision: "1",
      descriptorDigest: "a".repeat(64),
      artifactId: "test"
    },
    messages: [{ role: "user", content: "hello" }],
    tools: [],
    nativeCapabilities: [],
    output: { kind: "reply" },
    inputDigest: "in-digest",
    contextDigest: "ctx-digest",
    attachmentDigests: [],
    target: { canvasId }
  };
  return { ...body, preparedHash: preparedTurnHash(body) };
}

async function startMockJsonRpcServer(
  handler: (req: CliJsonRpcRequest) => Promise<unknown> | unknown
): Promise<{ socketPath: string; requests: CliJsonRpcRequest[] }> {
  const dir = tempDir("wh3-mock-");
  const socketPath = path.join(dir, "mock.sock");
  const requests: CliJsonRpcRequest[] = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += String(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const req = JSON.parse(line) as CliJsonRpcRequest;
        requests.push(req);
        void Promise.resolve()
          .then(() => handler(req))
          .then(
            (result) => {
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
            },
            (err: { rpcCode?: number; code?: string; message?: string }) => {
              socket.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  error: {
                    code: err.rpcCode ?? -32000,
                    message: err.message ?? String(err),
                    ...(err.code ? { data: { code: err.code } } : {})
                  }
                })}\n`
              );
            }
          );
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { socketPath, requests };
}

async function startRealCliDaemon(options: {
  workspaceKey?: string;
  canvasWorkspaceRoot?: string;
} = {}): Promise<{
  stateDir: string;
  workspaceKey: string;
  child: ChildProcess;
  identityPath: string;
}> {
  const root = tempDir("wh3-d-");
  const stateDir = path.join(root, "st");
  const workspaceKey = options.workspaceKey ?? "test-ws";
  const args = ["daemon", "start", "--state", stateDir, "--workspace-key", workspaceKey];
  if (options.canvasWorkspaceRoot) {
    args.push("--canvas-workspace-root", options.canvasWorkspaceRoot);
  }
  const child = spawn(CLI_BIN, args, {
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });

  const identityPath = path.join(stateDir, "runtime", "identity.json");
  cleanups.push(async () => {
    try {
      if (fs.existsSync(identityPath)) {
        const client = createCliExecutorClient({ identityPath, timeoutMs: 2_000 });
        await client.shutdown().catch(() => undefined);
      }
    } finally {
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGKILL");
      }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        const timer = setTimeout(resolve, 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  });

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`woohaa3-cli daemon exited prematurely (${child.exitCode}): ${stderr}`);
    }
    if (fs.existsSync(identityPath)) {
      try {
        const ident = readCliDaemonIdentity({ identityPath });
        const client = createCliExecutorClient({
          socketPath: ident.socketPath,
          token: ident.token,
          workspaceKey: ident.workspaceKey,
          timeoutMs: 1_000
        });
        const ping = await client.ping();
        if (ping.ok === true) {
          return { stateDir, workspaceKey, child, identityPath };
        }
      } catch {
        // wait until ready
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for woohaa3-cli daemon to start: ${stderr}`);
}

describe("resolveExecutorBackend & identity.json v2", () => {
  it("always resolves to cli single-track backend after hard cutover", () => {
    expect(resolveExecutorBackend({})).toBe("cli");
    expect(resolveExecutorBackend({ WOOHAA3_EXECUTOR_BACKEND: "" })).toBe("cli");
    expect(resolveExecutorBackend({ WOOHAA3_EXECUTOR_BACKEND: "legacy" })).toBe("cli");
    expect(resolveExecutorBackend({ WOOHAA3_EXECUTOR_BACKEND: "unknown" })).toBe("cli");
    expect(resolveExecutorBackend({ WOOHAA3_EXECUTOR_BACKEND: "cli" })).toBe("cli");
    expect(resolveExecutorBackend({ WOOHAA3_EXECUTOR_BACKEND: " CLI " })).toBe("cli");
  });

  it("strictly validates identity.json schemaVersion 2 and workspaceKey", () => {
    const dir = tempDir("wh3-id-");
    const runtimeDir = path.join(dir, "runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });
    const identityPath = path.join(runtimeDir, "identity.json");

    expect(() => readCliDaemonIdentity({ stateDir: dir })).toThrowError();
    try {
      readCliDaemonIdentity({ stateDir: dir });
    } catch (error) {
      expect((error as { code?: string }).code).toBe("identity-missing");
    }

    // Reject legacy schemaVersion 1
    fs.writeFileSync(
      identityPath,
      JSON.stringify({
        schemaVersion: 1,
        workspaceKey: "ws-1",
        pid: 1234,
        socketPath: "/tmp/a.sock",
        token: "tok",
        startedAt: Date.now(),
        runtimeVersion: "0.1.0",
        runtimeBuild: "sha256:abc"
      })
    );
    expect(() => readCliDaemonIdentity({ stateDir: dir })).toThrowError();
    try {
      readCliDaemonIdentity({ stateDir: dir });
    } catch (error) {
      expect((error as { code?: string }).code).toBe("identity-incompatible");
    }

    // Accept valid schemaVersion 2
    const valid = {
      schemaVersion: CLI_IDENTITY_SCHEMA_VERSION,
      workspaceKey: "ws-1",
      pid: 4321,
      socketPath: "/tmp/daemon.sock",
      token: "0123456789abcdef",
      startedAt: 1763684731000,
      runtimeVersion: "0.3.0",
      runtimeBuild: "sha256:deadbeef"
    };
    fs.writeFileSync(identityPath, JSON.stringify(valid));
    expect(readCliDaemonIdentity({ stateDir: dir })).toEqual(valid);

    // Reject workspaceKey mismatch
    try {
      readCliDaemonIdentity({ stateDir: dir, expectedWorkspaceKey: "other-ws" });
      expect.unreachable();
    } catch (error) {
      expect((error as { code?: string }).code).toBe("workspace-mismatch");
    }
  });
});

describe("cli-executor-client JSON-RPC 2.0 envelope, error codes & cli-mode routing (UDS mock)", () => {
  it("sends top-level jsonrpc/id/method/params/token/workspaceKey and propagates error.data.code", async () => {
    const mock = await startMockJsonRpcServer((req) => {
      if (req.method === "daemon.ping") {
        return { ok: true, workspaceKey: req.workspaceKey };
      }
      if (req.method === "workspace.settings") {
        throw Object.assign(new Error("非桌面宿主"), { rpcCode: -32002, code: "workspace-unavailable" });
      }
      if (req.method === "workspace.read") {
        throw Object.assign(new Error("目录已换根"), { rpcCode: -32007, code: "workspace-stale" });
      }
      if (req.method === "workspace.write") {
        throw Object.assign(new Error("并发冲突"), { rpcCode: -32003, code: "workspace-conflict" });
      }
      if (req.method === "workspace.acquire") {
        throw Object.assign(new Error("迁移中"), { rpcCode: -32008, code: "workspace-migrating" });
      }
      if (req.method === "workspace.mkdir") {
        throw Object.assign(new Error("路径越界"), { rpcCode: -32006, code: "workspace-path-invalid" });
      }
      if (req.method === "workspace.lookup") {
        throw Object.assign(new Error("无权访问"), { rpcCode: -32003, code: "workspace-forbidden" });
      }
      return null;
    });

    const client = createUnifiedExecutorClient({
      backend: "cli",
      socketPath: mock.socketPath,
      token: "secret-tok",
      workspaceKey: "ws-alpha"
    });
    expect(client.backend).toBe("cli");

    const ping = await client.ping();
    expect(ping).toEqual({ ok: true, workspaceKey: "ws-alpha" });
    expect(mock.requests[0]).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "daemon.ping",
      params: {},
      token: "secret-tok",
      workspaceKey: "ws-alpha"
    });

    await expect(client.workspaceRpc("workspace.settings")).rejects.toMatchObject({
      code: "workspace-unavailable",
      rpcCode: -32002
    });
    await expect(client.workspaceRpc("workspace.read", {})).rejects.toMatchObject({
      code: "workspace-stale",
      rpcCode: -32007
    });
    await expect(client.workspaceRpc("workspace.write", {})).rejects.toMatchObject({
      code: "workspace-conflict",
      rpcCode: -32003
    });
    await expect(client.workspaceRpc("workspace.acquire", {})).rejects.toMatchObject({
      code: "workspace-migrating",
      rpcCode: -32008
    });
    await expect(client.workspaceRpc("workspace.mkdir", {})).rejects.toMatchObject({
      code: "workspace-path-invalid",
      rpcCode: -32006
    });
    await expect(client.workspaceRpc("workspace.lookup", {})).rejects.toMatchObject({
      code: "workspace-forbidden",
      rpcCode: -32003
    });
  });

  it("in cli mode, executor-runtime skips executor.register/unregister/detach and submits standardized turn.run with host lease", async () => {
    const turns = new Map<
      string,
      {
        status: string;
        events: Array<{ cursor: number; event_type: string; payload_json: string }>;
        host?: Record<string, unknown>;
      }
    >();

    const mock = await startMockJsonRpcServer((req) => {
      const p = (req.params ?? {}) as Record<string, unknown>;
      if (req.method === "turn.run") {
        const turnId = String(p.turn_id);
        turns.set(turnId, {
          status: "succeeded",
          host: p.host as Record<string, unknown>,
          events: [
            { cursor: 1, event_type: "stage", payload_json: JSON.stringify({ stage: "thinking" }) },
            {
              cursor: 2,
              event_type: "completed",
              payload_json: JSON.stringify({ final_text: "done from cli" })
            }
          ]
        });
        return { turn_id: turnId, session_id: "default", status: "queued" };
      }
      if (req.method === "turn.events") {
        const turnId = String(p.turn_id);
        const since = Number(p.since ?? 0);
        const record = turns.get(turnId);
        const list = (record?.events ?? [])
          .filter((e) => e.cursor > since)
          .map((e) => ({
            session_id: "default",
            turn_id: turnId,
            cursor: e.cursor,
            boot_id: "b1",
            event_type: e.event_type,
            payload_json: e.payload_json
          }));
        return { events: list };
      }
      if (req.method === "turn.query") {
        const turnId = String(p.turn_id);
        const record = turns.get(turnId);
        if (!record) return null;
        return {
          turn_id: turnId,
          session_id: "default",
          kind: "agent",
          status: record.status,
          boot_id: "b1",
          last_cursor: record.events.length,
          updated_at: Date.now()
        };
      }
      if (req.method === "turn.drain") {
        return { drained: true, turn_id: p.turn_id, status: "succeeded", remaining_active: 0 };
      }
      if (req.method === "turn.adopt") {
        return {
          adopted: true,
          turn_id: p.turn_id,
          owner_id: p.owner_id,
          lease_until_ms: Date.now() + 30_000,
          status: "succeeded",
          last_cursor: 2
        };
      }
      if (req.method === "turn.cancel") {
        return { turn_id: p.turn_id, cancelled: true };
      }
      throw Object.assign(new Error(`unexpected method: ${req.method}`), { rpcCode: -32601 });
    });

    const registeredClaims: Array<{ turnId: string; requestId: string; owner: string; methods: readonly string[] }> = [];
    let releasedCount = 0;
    const runtime = createExtensionExecutorRuntime({
      backend: "cli",
      socketPath: mock.socketPath,
      token: "tok",
      workspaceKey: "ws-cli",
      executor: "",
      bridge: { socketPath: "/tmp/bridge.sock", token: "bridge-tok", workspaceKey: "ws-cli" },
      hostCalls: {
        registerCall(_handler, claims) {
          if (claims) {
            registeredClaims.push({
              turnId: claims.turnId,
              requestId: claims.requestId,
              owner: claims.owner,
              methods: claims.methods
            });
          }
          return {
            leaseId: "hl1.payload.sig",
            release: () => {
              releasedCount += 1;
            }
          };
        }
      }
    });

    const definition = {
      extensionId: "sdk-agent",
      activate: () => undefined
    };

    const binding = await runtime.activate(definition, 1);
    expect(binding).toBeDefined();
    // Must NOT call executor.register during activate
    expect(mock.requests.map((r) => r.method)).toEqual([]);
    // optionsFor returns clean executor name without registrationId prefix
    expect(runtime.optionsFor("sdk-agent", 1, "sdk-agent")?.executor).toBe("sdk-agent");

    const receivedEvents: Array<{ type: string; cursor?: number }> = [];
    const outcome = await binding!.service.run({
      executor: "sdk-agent",
      owner: "alice",
      requestId: "req-1",
      prepared: makePrepared(),
      hostMethods: ["connection.credential"],
      onEvent: (event, cursor) => receivedEvents.push({ type: event.type, cursor })
    });

    expect(outcome).toEqual({
      status: "succeeded",
      result: { final_text: "done from cli" }
    });
    expect(receivedEvents).toEqual([
      { type: "stage", cursor: 1 },
      { type: "completed", cursor: 2 }
    ]);
    expect(registeredClaims).toHaveLength(1);
    expect(registeredClaims[0]!.methods).toEqual(["connection.credential"]);
    expect(releasedCount).toBe(1);

    // Verify turn.run carried host + leaseId and clean executor id
    const runReq = mock.requests.find((r) => r.method === "turn.run")!;
    expect(runReq.params).toMatchObject({
      executor: "sdk-agent",
      owner: "alice",
      request_id: "req-1",
      host: {
        socketPath: "/tmp/bridge.sock",
        token: "bridge-tok",
        workspaceKey: "ws-cli",
        leaseId: "hl1.payload.sig"
      }
    });

    // Resuming an existing turn in cli mode calls turn.adopt without re-submitting turn.run
    const runsBeforeResume = mock.requests.filter((r) => r.method === "turn.run").length;
    await binding!.service.run({
      executor: "sdk-agent",
      owner: "alice",
      requestId: "req-1",
      prepared: makePrepared(),
      since: 1
    });
    expect(mock.requests.filter((r) => r.method === "turn.run")).toHaveLength(runsBeforeResume);
    expect(mock.requests.some((r) => r.method === "turn.adopt")).toBe(true);

    // Dispose (shutdown & disable) must NOT call executor.detach or executor.unregister
    await binding!.dispose("shutdown");
    const binding2 = await runtime.activate(definition, 2);
    await binding2!.dispose("disable");
    const methods = mock.requests.map((r) => r.method);
    expect(methods).not.toContain("executor.register");
    expect(methods).not.toContain("executor.detach");
    expect(methods).not.toContain("executor.unregister");
  });

  it("preserves reconcileUnknown adoption contract in cli mode with turn.adopt + cursor replay", async () => {
    const dir = tempDir("wh3-adopt-");
    const owner = "user-a";
    const canvasId = "canvas-1";
    const requestId = "req-adopt-cli";
    const execTurnId = runtimeTurnId(owner, requestId);

    const mock = await startMockJsonRpcServer((req) => {
      const p = (req.params ?? {}) as Record<string, unknown>;
      if (req.method === "turn.query") {
        if (p.turn_id !== execTurnId) return null;
        return {
          turn_id: execTurnId,
          session_id: "default",
          kind: "agent",
          status: "succeeded",
          boot_id: "b1",
          last_cursor: 2,
          updated_at: Date.now()
        };
      }
      if (req.method === "turn.adopt") {
        return { adopted: true, turn_id: execTurnId, owner_id: p.owner_id, status: "succeeded", last_cursor: 2 };
      }
      if (req.method === "turn.events") {
        const since = Number(p.since ?? 0);
        const all = [
          {
            session_id: "default",
            turn_id: execTurnId,
            cursor: 1,
            boot_id: "b1",
            event_type: "message",
            payload_json: JSON.stringify({ role: "assistant", content: "before restart", delivery: "replace", stream_id: "s1" })
          },
          {
            session_id: "default",
            turn_id: execTurnId,
            cursor: 2,
            boot_id: "b1",
            event_type: "message",
            payload_json: JSON.stringify({ role: "assistant", content: "after restart", delivery: "replace", stream_id: "s2" })
          },
          {
            session_id: "default",
            turn_id: execTurnId,
            cursor: 3,
            boot_id: "b1",
            event_type: "completed",
            payload_json: JSON.stringify({
              outcome: { status: "succeeded", assistantText: "after restart", receipt: { commandId: "cmd-cli-1" } }
            })
          }
        ];
        return { events: all.filter((e) => e.cursor > since) };
      }
      if (req.method === "turn.drain") {
        return { drained: true, turn_id: execTurnId, status: "succeeded", remaining_active: 0 };
      }
      throw Object.assign(new Error(`unexpected method: ${req.method}`), { rpcCode: -32601 });
    });

    const storePath = path.join(dir, "app.sqlite");
    const prep = makePrepared(canvasId);
    const seed = createSqliteAgentConversationStore({ path: storePath });
    seed.createConversation({
      conversationId: "conv-1",
      owner,
      canvasId,
      adapterId: "fake",
      title: "t",
      now: "2026-11-20T00:00:00.000Z"
    });
    seed.createTurn({
      turnId: "conv-turn-1",
      conversationId: "conv-1",
      owner,
      canvasId,
      requestId,
      action: "modify",
      status: "running",
      stage: "running",
      inputHash: "hash",
      targetJson: JSON.stringify({ canvasId, nodeId: "node-1" }),
      intentJson: JSON.stringify({ action: "modify", canvasId, nodeId: "node-1", prompt: "hello", roleId: "test/discussion" }),
      connectionId: null,
      connectionAdapterId: null,
      connectionConfigRevision: null,
      connectionCredentialEpoch: null,
      historySequence: null,
      roleRefJson: JSON.stringify(prep.roleRef),
      preparedJson: JSON.stringify(prep),
      roleInputDigest: prep.inputDigest,
      createdAt: "2026-11-20T00:00:00.000Z",
      updatedAt: "2026-11-20T00:00:00.000Z"
    });
    seed.updateTurn("conv-turn-1", { executorCursor: 1 }, "2026-11-20T00:00:01.000Z");
    seed.recordTurnAuthority({
      turnId: "conv-turn-1",
      requestId,
      conversationId: "conv-1",
      owner,
      canvasId,
      action: "modify",
      adapterId: "fake",
      executor: "codex",
      connectionId: null,
      configRevision: null,
      credentialEpoch: null,
      targetJson: JSON.stringify({ canvasId, nodeId: "node-1" }),
      preparedHash: prep.preparedHash,
      hostMethods: [],
      toolScope: [],
      createdAt: "2026-11-20T00:00:00.000Z",
      expiresAt: null,
      revokedAt: null
    });
    seed.close();

    const store = createSqliteAgentConversationStore({ path: storePath });
    cleanups.push(() => store.close());
    const innerAdapter: AgentConversationAdapter = {
      id: "fake",
      capabilities: () => ({ discussion: true, targets: ["model3d"], tools: true, models: "remote" }),
      authorization: async () => "ready",
      models: async () => ({ models: [] }),
      async run() {
        throw new Error("inner adapter must not run");
      }
    };
    const wrapped = createRuntimeConversationAdapter(innerAdapter, {
      backend: "cli",
      socketPath: mock.socketPath,
      token: "tok",
      workspaceKey: "ws-cli",
      executor: "codex",
      bridge: { socketPath: "/tmp/unused.sock", token: "b", workspaceKey: "ws-cli" }
    });
    const registry = createAgentAdapterRegistry({
      hasCapability: (id) => id === "agent-conversation-adapter:fake",
      resolveCapabilityOwner: (id) =>
        id === "agent-conversation-adapter:fake" ? { extensionId: "fake-ext", configVersion: 1, mode: "public" } : null,
      resolveCapability: (id) => (id === "agent-conversation-adapter:fake" ? wrapped : undefined),
      snapshot: () => [{ extensionId: "fake-ext", capabilities: ["agent-conversation-adapter:fake"] }]
    });
    const service = createAgentConversationService({
      store,
      registry,
      agentRoles: testRoleRegistry(),
      now: () => "2026-11-20T00:00:02.000Z"
    });

    await service.reconcileUnknown();
    const query = service.queryTurn({ owner, requestId });
    expect(query).toMatchObject({ ok: true, turn: { status: "succeeded", receipt: { commandId: "cmd-cli-1" } } });
    // Must not re-submit turn.run during adoption
    expect(mock.requests.some((r) => r.method === "turn.run")).toBe(false);
    const read = service.readConversation({ owner, conversationId: "conv-1" });
    expect(read.ok).toBe(true);
    if (read.ok) {
      const assistant = read.snapshot.messages.filter((m) => m.role === "assistant");
      expect(assistant.map((m) => m.content)).toEqual(["after restart"]);
    }
  });
});

describe.skipIf(!HAS_CLI_BIN)("real woohaa3-cli daemon integration", () => {
  it("reads identity.json v2, enforces auth, runs turn lifecycle (run/query/events/adopt/drain/list), proc & pkg RPCs", async () => {
    const daemon = await startRealCliDaemon({ workspaceKey: "real-ws" });
    const identity = readCliDaemonIdentity({ stateDir: daemon.stateDir });
    expect(identity.schemaVersion).toBe(2);
    expect(identity.workspaceKey).toBe("real-ws");
    expect(identity.pid).toBeGreaterThan(0);
    expect(identity.runtimeVersion.length).toBeGreaterThan(0);
    expect(identity.runtimeBuild.length).toBeGreaterThan(0);

    // Wrong token -> unauthorized
    const badTokenClient = createCliExecutorClient({
      socketPath: identity.socketPath,
      token: "wrong-token",
      workspaceKey: "real-ws"
    });
    await expect(badTokenClient.ping()).rejects.toMatchObject({
      code: "unauthorized",
      rpcCode: -32001
    });

    // Wrong workspaceKey -> workspace-mismatch
    const badWsClient = createCliExecutorClient({
      socketPath: identity.socketPath,
      token: identity.token,
      workspaceKey: "wrong-ws"
    });
    await expect(badWsClient.ping()).rejects.toMatchObject({
      code: "workspace-mismatch",
      rpcCode: -32002
    });

    // Auto-resolve from stateDir
    const client = createCliExecutorClient({ stateDir: daemon.stateDir });
    const ping = await client.ping();
    expect(ping).toMatchObject({ ok: true, workspaceKey: "real-ws" });
    const health = await client.health();
    expect(health).toMatchObject({ ok: true, workspaceKey: "real-ws" });

    // turn.run (echo) -> followCliTurn -> turn.drain -> turn.query -> turn.events -> turn.list -> turn.adopt
    const submitted = await client.runTurn({
      turnId: "turn-echo-1",
      requestId: "req-echo-1",
      owner: "alice",
      kind: "agent",
      executor: "echo",
      payload: { greeting: "hello-woohaa3" }
    });
    expect(submitted.turnId).toBe("turn-echo-1");

    const seen: Array<{ type: string; cursor: number }> = [];
    const finalView = await followCliTurn(client, "turn-echo-1", {
      intervalMs: 25,
      onEvent: (ev) => seen.push({ type: ev.type, cursor: ev.cursor })
    });
    expect(finalView?.status).toBe("succeeded");
    expect(finalView?.result).toEqual({ output: { greeting: "hello-woohaa3" } });
    expect(seen.map((e) => e.type)).toEqual(["accepted", "completed"]);
    expect(seen[0]!.cursor).toBeLessThan(seen[1]!.cursor);

    // Cursor filtering via since
    const afterFirst = await client.turnEvents("turn-echo-1", seen[0]!.cursor);
    expect(afterFirst.events.map((e) => e.type)).toEqual(["completed"]);
    expect(afterFirst.cursor).toBe(seen[1]!.cursor);

    const drained = await client.drainTurn("turn-echo-1", 2_000);
    expect(drained).toMatchObject({ drained: true, turnId: "turn-echo-1", status: "succeeded" });

    const queried = await client.queryTurn("turn-echo-1");
    expect(queried).toMatchObject({
      turnId: "turn-echo-1",
      status: "succeeded",
      result: { output: { greeting: "hello-woohaa3" } }
    });
    expect(await client.queryTurn("non-existent-turn")).toBeNull();

    // CAS turn.adopt: first owner wins, competing owner gets adopted: false
    const adopt1 = await client.adoptTurn({ turnId: "turn-echo-1", ownerId: "host-a", ttlMs: 30_000 });
    expect(adopt1).toMatchObject({ adopted: true, turnId: "turn-echo-1", ownerId: "host-a" });
    const adopt2 = await client.adoptTurn({ turnId: "turn-echo-1", ownerId: "host-b", ttlMs: 30_000 });
    expect(adopt2).toMatchObject({ adopted: false, turnId: "turn-echo-1", ownerId: "host-a" });

    const listed = await client.listTurns();
    expect(listed.turns.some((t) => t.turnId === "turn-echo-1")).toBe(true);

    // proc.* & pkg.* smoke
    const procList = await client.listProcesses();
    expect(Array.isArray(procList.processes)).toBe(true);
    const pkgList = await client.pkgRpc<{ available: boolean; components: unknown[] }>("pkg.list");
    expect(pkgList.available).toBe(true);
    expect(Array.isArray(pkgList.components)).toBe(true);
  }, 20_000);

  it("enforces non-desktop workspace-unavailable across all 19 workspace.* RPCs and CanvasAgentWorkspaceService", async () => {
    const daemon = await startRealCliDaemon({ workspaceKey: "web-ws" });
    const identity = readCliDaemonIdentity({ stateDir: daemon.stateDir });
    const client = createCliExecutorClient({ stateDir: daemon.stateDir });

    for (const method of WORKSPACE_RPC_METHODS) {
      await expect(client.workspaceRpc(method, {})).rejects.toMatchObject({
        code: "workspace-unavailable",
        rpcCode: -32002
      });
    }

    const storeDir = tempDir("wh3-ws-web-");
    const store = createSqliteAgentConversationStore({ path: path.join(storeDir, "app.sqlite") });
    cleanups.push(() => store.close());
    const service = new CanvasAgentWorkspaceService({
      runtime: {
        backend: "cli",
        socketPath: identity.socketPath,
        token: identity.token,
        workspaceKey: identity.workspaceKey,
        executor: "",
        bridge: { socketPath: "unused", token: "", workspaceKey: identity.workspaceKey }
      },
      store,
      authorize: async () => true
    });
    await expect(service.settings()).rejects.toMatchObject({ code: "workspace-unavailable" });
    await expect(
      service.prepare({ owner: "alice", canvasId: "c1", requestId: "r1" }, makePrepared("c1"), true)
    ).rejects.toMatchObject({ code: "workspace-unavailable" });
  }, 20_000);

  it("supports all 19 workspace.* RPCs, error code propagation, and CanvasAgentWorkspaceService against real woohaa3-cli daemon", async () => {
    const wsBase = tempDir("wh3-ws-root-");
    const wsRoot = path.join(wsBase, "files");
    const wsMoved = path.join(wsBase, "moved");
    fs.mkdirSync(wsRoot, { recursive: true });

    const daemon = await startRealCliDaemon({
      workspaceKey: "desktop-ws",
      canvasWorkspaceRoot: wsRoot
    });
    const identity = readCliDaemonIdentity({ stateDir: daemon.stateDir });
    const client = createCliExecutorClient({ stateDir: daemon.stateDir });

    // 1. workspace.settings
    const settings = await client.workspaceRpc<{ available: boolean; rootRevision: number; generation: number }>(
      "workspace.settings"
    );
    expect(settings).toMatchObject({ available: true, rootRevision: 1, generation: 1 });

    // 2. workspace.acquire & parameter smuggling -> workspace-forbidden
    await expect(
      client.workspaceRpc("workspace.acquire", { owner: "alice", canvasId: "cv-1", requestId: "req-1", extra: "bad" })
    ).rejects.toMatchObject({ code: "workspace-forbidden" });

    const handle = await client.workspaceRpc<CanvasWorkspaceHandle>("workspace.acquire", {
      owner: "alice",
      canvasId: "cv-1",
      requestId: "req-1"
    });
    expect(handle).toMatchObject({ schemaVersion: 1, owner: "alice", canvasId: "cv-1", requestId: "req-1", generation: 1 });

    // 3. workspace.lookup
    expect(
      await client.workspaceRpc<CanvasWorkspaceHandle>("workspace.lookup", {
        owner: "alice",
        canvasId: "cv-1",
        requestId: "req-1"
      })
    ).toEqual(handle);

    // 4. workspace.leases & 5. workspace.location
    const leases = await client.workspaceRpc<Array<{ owner: string; canvasId: string; requestId: string; status: string }>>(
      "workspace.leases"
    );
    expect(leases).toEqual([{ owner: "alice", canvasId: "cv-1", requestId: "req-1", status: "active" }]);
    const loc = await client.workspaceRpc<string>("workspace.location", { owner: "alice", canvasId: "cv-1" });
    expect(loc).toContain(handle.directoryKey);

    // 6. workspace.mkdir, 7. workspace.write (+ CAS workspace-conflict), 8. workspace.read (+ workspace-path-invalid)
    await client.workspaceRpc("workspace.mkdir", { handle, path: "shared/sub" });
    const write1 = await client.workspaceRpc<{ hash: string }>("workspace.write", {
      handle,
      input: { path: "shared/sub/note.txt", content: "hello-cli", expectedHash: null }
    });
    expect(write1.hash).toMatch(/^[a-f0-9]{64}$/);
    await expect(
      client.workspaceRpc("workspace.write", {
        handle,
        input: { path: "shared/sub/note.txt", content: "conflict", expectedHash: "0".repeat(64) }
      })
    ).rejects.toMatchObject({ code: "workspace-conflict" });

    const read1 = await client.workspaceRpc<{ content: string; hash: string }>("workspace.read", {
      handle,
      path: "shared/sub/note.txt"
    });
    expect(read1).toEqual({ content: "hello-cli", hash: write1.hash });
    await expect(
      client.workspaceRpc("workspace.read", { handle, path: "../escape.txt" })
    ).rejects.toMatchObject({ code: "workspace-path-invalid" });
    await expect(
      client.workspaceRpc("workspace.read", { handle, path: ".woohaa3/manifest.json" })
    ).rejects.toMatchObject({ code: "workspace-path-invalid" });

    // 9. workspace.list & 10. workspace.assetBytes
    const entries = await client.workspaceRpc<Array<{ path: string; kind: string }>>("workspace.list", {
      handle,
      path: "shared/sub"
    });
    expect(entries).toEqual([expect.objectContaining({ path: "shared/sub/note.txt", kind: "file" })]);
    const asset = await client.workspaceRpc<{ bytesBase64: string; fileName: string }>("workspace.assetBytes", {
      handle,
      path: "shared/sub/note.txt"
    });
    expect(asset.fileName).toBe("note.txt");
    expect(Buffer.from(asset.bytesBase64, "base64").toString("utf8")).toBe("hello-cli");

    // 11. workspace.execute, 12. workspace.query (+ execution-not-found), 13. workspace.stop
    const exec = await client.workspaceRpc<{ executionId: string; status: string }>("workspace.execute", {
      handle,
      input: { operationId: "op-echo", command: process.execPath, args: ["-e", "console.log('hi-ws')"] }
    });
    expect(exec.executionId).toMatch(/^[a-f0-9]{64}$/);
    let queried = await client.workspaceRpc<{ execution: { status: string }; events: Array<{ text: string }> }>(
      "workspace.query",
      { handle, input: { executionId: exec.executionId, after: 0 } }
    );
    for (let i = 0; i < 60 && queried.execution.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      queried = await client.workspaceRpc("workspace.query", {
        handle,
        input: { executionId: exec.executionId, after: 0 }
      });
    }
    expect(queried.execution.status).toBe("exited");
    expect(queried.events.map((e) => e.text).join("")).toContain("hi-ws");
    await expect(
      client.workspaceRpc("workspace.query", { handle, input: { executionId: "0".repeat(64) } })
    ).rejects.toMatchObject({ code: "execution-not-found" });

    const stopped = await client.workspaceRpc<{ executionId: string }>("workspace.stop", {
      handle,
      executionId: exec.executionId
    });
    expect(stopped.executionId).toBe(exec.executionId);

    // 14. workspace.release & 15. workspace.cancel & 16. workspace.settle & 17. workspace.clean
    await client.workspaceRpc("workspace.release", { handle, outcome: "terminal" });
    const h2 = await client.workspaceRpc<CanvasWorkspaceHandle>("workspace.acquire", {
      owner: "alice",
      canvasId: "cv-1",
      requestId: "req-2"
    });
    await client.workspaceRpc("workspace.cancel", { handle: h2 });
    await client.workspaceRpc("workspace.settle", {
      owner: "alice",
      canvasId: "cv-1",
      requestId: "req-2",
      outcome: "cancelled"
    });
    const cleaned = await client.workspaceRpc<{ removed: string[]; retained: string[] }>("workspace.clean", {
      owner: "alice",
      canvasId: "cv-1"
    });
    expect(cleaned.removed).toEqual(expect.arrayContaining([handle.runKey, h2.runKey]));

    // 18. workspace.cancelMigration (non-existent -> workspace-conflict) & 19. workspace.migrate (+ workspace-stale)
    await expect(
      client.workspaceRpc("workspace.cancelMigration", { operationId: "missing-mig" })
    ).rejects.toMatchObject({ code: "workspace-conflict" });

    // Also verify CanvasAgentWorkspaceService in cli mode drives migrate + settings seamlessly
    const storeDir = tempDir("wh3-ws-svc-");
    const store = createSqliteAgentConversationStore({ path: path.join(storeDir, "app.sqlite") });
    cleanups.push(() => store.close());
    const service = new CanvasAgentWorkspaceService({
      runtime: {
        backend: "cli",
        socketPath: identity.socketPath,
        token: identity.token,
        workspaceKey: identity.workspaceKey,
        executor: "",
        bridge: { socketPath: "unused", token: "", workspaceKey: identity.workspaceKey }
      },
      store,
      authorize: async () => true
    });

    await expect(
      service.migrate({ operationId: "bad-rev", targetPath: wsMoved, expectedRootRevision: 99 })
    ).rejects.toMatchObject({ code: "workspace-conflict" });

    const migration = await service.migrate({
      operationId: "mig-1",
      targetPath: wsMoved,
      expectedRootRevision: 1
    });
    expect(migration.phase).not.toBe("failed");
    for (let i = 0; i < 100; i += 1) {
      if ((await service.settings()).migration?.phase === "completed") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const afterSettings = await service.settings();
    expect(afterSettings.rootRevision).toBe(2);
    expect(afterSettings.generation).toBe(2);

    // Old handle (generation 1) is now stale -> workspace-stale
    await expect(
      client.workspaceRpc("workspace.read", { handle, path: "shared/sub/note.txt" })
    ).rejects.toMatchObject({ code: "workspace-stale" });
  }, 20_000);
});

describe("terminal RPC and pkg.catalogProbe", () => {
  it("sends camelCase terminal methods and normalizes session/poll", async () => {
    const seen: CliJsonRpcRequest[] = [];
    const client = createCliExecutorClient({
      socketPath: "/tmp/unused.sock",
      token: "tok",
      workspaceKey: "ws",
      rpcRequest: async (request) => {
        seen.push(request);
        if (request.method === "terminal.create") {
          return {
            session_id: "term-1",
            tool_id: "codex",
            title: "Codex",
            state: "live",
            status: { state: "idle", updated_at: "2026-11-21T00:00:00.000Z" },
            cols: 100,
            rows: 32,
            pid: 9,
            exit_code: null,
            canvas_id: "canvas-1",
            service_connection_id: "src-1",
            created_at: "2026-11-21T00:00:00.000Z"
          };
        }
        if (request.method === "terminal.list") return { sessions: [{ sessionId: "term-1", toolId: "codex", state: "live" }] };
        if (request.method === "terminal.get") return { session: { sessionId: "term-1", toolId: "codex" }, screenText: "hi" };
        if (request.method === "terminal.poll") {
          return {
            session_id: "term-1",
            first_paint_base64: "AQ==",
            chunks: [{ seq: 2, data_base64: "Ag==" }],
            next_cursor: 2,
            state: "live",
            status: { state: "working" },
            exit_code: null
          };
        }
        if (request.method === "pkg.catalogProbe") return { tools: [{ toolId: "codex" }] };
        return { ok: true };
      }
    });

    const created = await client.terminalCreate({
      toolId: "codex",
      canvasId: "canvas-1",
      providerInjection: { serviceConnectionId: "src-1", wireApi: "openai-responses", baseUrl: "https://api.example/v1", apiKey: "secret" }
    });
    expect(created).toMatchObject({
      sessionId: "term-1",
      toolId: "codex",
      canvasId: "canvas-1",
      serviceConnectionId: "src-1",
      status: { state: "idle", updatedAt: "2026-11-21T00:00:00.000Z" }
    });
    expect(seen[0]).toMatchObject({
      method: "terminal.create",
      token: "tok",
      workspaceKey: "ws",
      params: { toolId: "codex", canvasId: "canvas-1", providerInjection: { apiKey: "secret", wireApi: "openai-responses" } }
    });

    expect((await client.terminalList()).sessions).toEqual([expect.objectContaining({ sessionId: "term-1" })]);
    expect(await client.terminalGet({ sessionId: "term-1" })).toMatchObject({ session: { sessionId: "term-1" }, screenText: "hi" });
    const polled = await client.terminalPoll({ sessionId: "term-1", cursor: 0, includeFirstPaint: true, waitMs: 20_000 });
    expect(polled).toMatchObject({
      sessionId: "term-1",
      firstPaintBase64: "AQ==",
      chunks: [{ seq: 2, dataBase64: "Ag==" }],
      nextCursor: 2,
      status: { state: "working" }
    });
    expect(seen.find((item) => item.method === "terminal.poll")?.params).toMatchObject({ waitMs: 15_000, includeFirstPaint: true });
    await client.terminalInput({ sessionId: "term-1", text: "hi" });
    await client.terminalResize({ sessionId: "term-1", cols: 80, rows: 24 });
    await client.terminalInterrupt({ sessionId: "term-1" });
    await client.terminalSendContext({ sessionId: "term-1", text: "ctx", submit: false });
    await client.terminalKill({ sessionId: "term-1" });
    expect(await client.pkgCatalogProbe()).toEqual({ tools: [{ toolId: "codex" }] });
    expect(seen.map((item) => item.method)).toEqual([
      "terminal.create",
      "terminal.list",
      "terminal.get",
      "terminal.poll",
      "terminal.input",
      "terminal.resize",
      "terminal.interrupt",
      "terminal.sendContext",
      "terminal.kill",
      "pkg.catalogProbe"
    ]);
    expect(terminalPollTimeoutMs(15_000)).toBe(20_000);
    expect(terminalPollTimeoutMs(0)).toBe(10_000);
  });
});
