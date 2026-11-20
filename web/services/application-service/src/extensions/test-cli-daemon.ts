import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCliExecutorClient,
  readCliDaemonIdentity,
  type CliDaemonIdentityV2,
  type CliJsonRpcRequest
} from "./cli-executor-client.js";
import type { TurnError, UnifiedTurnStatus } from "./executor-backend.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../../..");

export function resolveWoohaa3CliBin(): string {
  const candidates = [
    process.env.WOOHAA3_CLI_BIN?.trim(),
    "/tmp/woohaa3-replace-target/gate/debug/woohaa3-cli",
    path.join(REPO_ROOT, "woohaa3-cli", "target", "debug", "woohaa3-cli")
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return "";
}

export type RealCliDaemonHandle = {
  stateDir: string;
  workspaceKey: string;
  identityPath: string;
  identity: CliDaemonIdentityV2;
  socketPath: string;
  token: string;
  child: ChildProcess;
  close(): Promise<void>;
};

export async function startRealCliDaemon(options: {
  stateDir?: string;
  workspaceKey?: string;
  canvasWorkspaceRoot?: string;
} = {}): Promise<RealCliDaemonHandle> {
  const cliBin = resolveWoohaa3CliBin();
  if (!cliBin) {
    throw new Error("woohaa3-cli binary not found; set WOOHAA3_CLI_BIN or build woohaa3-cli");
  }
  const ownedRoot = options.stateDir ? null : fs.mkdtempSync(path.join(os.tmpdir(), "wh3-d-"));
  const stateDir = options.stateDir ?? path.join(ownedRoot!, "st");
  const workspaceKey = options.workspaceKey ?? "test-ws";
  const args = ["daemon", "start", "--state", stateDir, "--workspace-key", workspaceKey];
  if (options.canvasWorkspaceRoot) {
    args.push("--canvas-workspace-root", options.canvasWorkspaceRoot);
  }
  const child = spawn(cliBin, args, {
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });

  const identityPath = path.join(stateDir, "runtime", "identity.json");
  const close = async () => {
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
      if (ownedRoot) {
        fs.rmSync(ownedRoot, { recursive: true, force: true });
      }
    }
  };

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`woohaa3-cli daemon exited prematurely (${child.exitCode}): ${stderr}`);
    }
    if (fs.existsSync(identityPath)) {
      try {
        const identity = readCliDaemonIdentity({ identityPath });
        const client = createCliExecutorClient({
          socketPath: identity.socketPath,
          token: identity.token,
          workspaceKey: identity.workspaceKey,
          timeoutMs: 1_000
        });
        const ping = await client.ping();
        if (ping.ok === true) {
          return {
            stateDir,
            workspaceKey,
            identityPath,
            identity,
            socketPath: identity.socketPath,
            token: identity.token,
            child,
            close
          };
        }
      } catch {
        // wait until ready
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await close();
  throw new Error(`Timed out waiting for woohaa3-cli daemon to start: ${stderr}`);
}

export type MockTurnContext = {
  signal: AbortSignal;
  turnId: string;
  requestId: string;
  emit: (type: string, payload?: unknown) => void;
  hostCall: (method: string, params?: unknown) => Promise<unknown>;
};

export type MockTurnOutcome = {
  status: "succeeded" | "failed" | "cancelled";
  result?: unknown;
  error?: TurnError;
};

export type MockTurnHandler = (
  params: Record<string, unknown>,
  ctx: MockTurnContext
) => Promise<MockTurnOutcome>;

function callHostBridge(
  host: { socketPath: string; token: string; workspaceKey: string; leaseId?: string },
  method: string,
  params?: unknown
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(host.socketPath);
    let buffer = "";
    let settled = false;
    const finish = (err: unknown, value?: unknown) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err instanceof Error ? err : new Error(String(err)));
      else resolve(value);
    };
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += String(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as { ok?: boolean; result?: unknown; error?: string };
        if (parsed.ok) finish(null, parsed.result);
        else finish(new Error(parsed.error ?? "host call failed"));
        return;
      }
    });
    socket.once("error", (err) => finish(err));
    socket.once("connect", () => {
      socket.write(
        `${JSON.stringify({
          id: 1,
          token: host.token,
          workspaceKey: host.workspaceKey,
          method: "extension.call",
          params: { leaseId: host.leaseId, method, params }
        })}\n`
      );
    });
  });
}

type StoredTurn = {
  turnId: string;
  sessionId: string;
  requestId: string;
  kind: string;
  executor: string;
  status: UnifiedTurnStatus;
  events: Array<{ cursor: number; event_type: string; payload_json: string }>;
  result?: unknown;
  error?: TurnError;
  ownerId?: string;
  cancelRequested: boolean;
  controller: AbortController;
  done: Promise<void>;
  updatedAt: number;
};

export type MockCliDaemon = {
  socketPath: string;
  token: string;
  workspaceKey: string;
  requests: CliJsonRpcRequest[];
  close(): Promise<void>;
};

export async function startMockCliDaemon(options: {
  socketPath: string;
  token: string;
  workspaceKey: string;
  handlers: Record<string, MockTurnHandler>;
  defaultHandler?: string;
}): Promise<MockCliDaemon> {
  const requests: CliJsonRpcRequest[] = [];
  const turns = new Map<string, StoredTurn>();

  const handleRequest = async (req: CliJsonRpcRequest): Promise<unknown> => {
    if (req.token !== options.token) {
      throw Object.assign(new Error("unauthorized"), { rpcCode: -32001, code: "unauthorized" });
    }
    if (req.workspaceKey !== options.workspaceKey) {
      throw Object.assign(new Error("workspace mismatch"), { rpcCode: -32002, code: "workspace-mismatch" });
    }
    const p = (req.params ?? {}) as Record<string, unknown>;
    switch (req.method) {
      case "daemon.ping":
      case "daemon.health":
        return { ok: true, workspaceKey: options.workspaceKey };
      case "daemon.stop":
        return { ok: true };
      case "turn.run": {
        const turnId = String(p.turn_id ?? p.turnId ?? "");
        const sessionId = String(p.session_id ?? p.sessionId ?? "default");
        const requestId = String(p.request_id ?? p.requestId ?? "");
        const kind = String(p.kind ?? "agent");
        const executor = String(p.executor ?? p.engine ?? options.defaultHandler ?? "");
        const existing = turns.get(turnId);
        if (existing) {
          return {
            turn_id: existing.turnId,
            session_id: existing.sessionId,
            request_id: existing.requestId,
            kind: existing.kind,
            executor: existing.executor,
            status: existing.status,
            last_cursor: existing.events.length,
            updated_at: existing.updatedAt,
            idempotent: true
          };
        }
        const handler = options.handlers[executor] ?? (options.defaultHandler ? options.handlers[options.defaultHandler] : undefined);
        if (!handler) {
          throw Object.assign(new Error(`unknown executor: ${executor}`), { rpcCode: -32602, code: "invalid-params" });
        }
        const controller = new AbortController();
        const record: StoredTurn = {
          turnId,
          sessionId,
          requestId,
          kind,
          executor,
          status: "running",
          events: [],
          cancelRequested: false,
          controller,
          done: Promise.resolve(),
          updatedAt: Date.now()
        };
        const emit = (type: string, payload?: unknown) => {
          record.events.push({
            cursor: record.events.length + 1,
            event_type: type,
            payload_json: JSON.stringify(payload ?? {})
          });
          record.updatedAt = Date.now();
        };
        const hostInfo = p.host && typeof p.host === "object"
          ? (p.host as { socketPath: string; token: string; workspaceKey: string; leaseId?: string })
          : null;
        const hostCall = async (method: string, params?: unknown) => {
          if (!hostInfo) throw new Error("host bridge unavailable");
          return callHostBridge(hostInfo, method, params);
        };
        record.done = (async () => {
          try {
            const outcome = await handler(p, {
              signal: controller.signal,
              turnId,
              requestId,
              emit,
              hostCall
            });
            record.status = record.cancelRequested ? "cancelled" : outcome.status;
            if (outcome.result !== undefined) record.result = outcome.result;
            if (outcome.error !== undefined) record.error = outcome.error;
            if (record.status === "succeeded") {
              emit("completed", outcome.result ?? {});
            } else if (record.status === "cancelled") {
              emit("cancelled", outcome.result ?? {});
            } else {
              emit("failed", outcome.error ?? { code: "runtime-failed", message: "Turn failed" });
            }
          } catch (error) {
            record.status = record.cancelRequested ? "cancelled" : "failed";
            record.error = { code: "runtime-error", message: error instanceof Error ? error.message : String(error) };
            emit(record.status === "cancelled" ? "cancelled" : "failed", record.error);
          } finally {
            record.updatedAt = Date.now();
          }
        })();
        turns.set(turnId, record);
        return {
          turn_id: record.turnId,
          session_id: record.sessionId,
          request_id: record.requestId,
          kind: record.kind,
          executor: record.executor,
          status: record.status,
          last_cursor: record.events.length,
          updated_at: record.updatedAt
        };
      }
      case "turn.query": {
        const turnId = String(p.turn_id ?? p.turnId ?? "");
        const record = turns.get(turnId);
        if (!record) return null;
        return {
          turn_id: record.turnId,
          session_id: record.sessionId,
          request_id: record.requestId,
          kind: record.kind,
          executor: record.executor,
          status: record.status,
          last_cursor: record.events.length,
          updated_at: record.updatedAt,
          ...(record.result !== undefined ? { result: record.result } : {}),
          ...(record.error !== undefined ? { error: record.error } : {})
        };
      }
      case "turn.events": {
        const turnId = String(p.turn_id ?? p.turnId ?? "");
        const since = Number(p.since ?? 0);
        const record = turns.get(turnId);
        if (!record) return { events: [], cursor: since };
        const events = record.events
          .filter((e) => e.cursor > since)
          .map((e) => ({
            session_id: record.sessionId,
            turn_id: record.turnId,
            cursor: e.cursor,
            boot_id: "mock-boot",
            event_type: e.event_type,
            payload_json: e.payload_json
          }));
        return { events, cursor: record.events.length };
      }
      case "turn.cancel": {
        const turnId = String(p.turn_id ?? p.turnId ?? "");
        const record = turns.get(turnId);
        if (!record) return null;
        record.cancelRequested = true;
        record.controller.abort();
        return { turn_id: record.turnId, cancelled: true };
      }
      case "turn.adopt": {
        const turnId = String(p.turn_id ?? p.turnId ?? "");
        const ownerId = String(p.owner_id ?? "host");
        const record = turns.get(turnId);
        if (!record) return { adopted: false, turn_id: turnId };
        if (!record.ownerId || record.ownerId === ownerId) {
          record.ownerId = ownerId;
          return {
            adopted: true,
            turn_id: record.turnId,
            owner_id: ownerId,
            status: record.status,
            last_cursor: record.events.length
          };
        }
        return {
          adopted: false,
          turn_id: record.turnId,
          owner_id: record.ownerId,
          status: record.status,
          last_cursor: record.events.length
        };
      }
      case "turn.drain": {
        const turnId = typeof p.turn_id === "string" ? p.turn_id : undefined;
        if (turnId) {
          const record = turns.get(turnId);
          if (record) await record.done;
          return {
            drained: true,
            turn_id: turnId,
            ...(record ? { status: record.status } : {}),
            remaining_active: [...turns.values()].filter((t) => t.status === "running").length
          };
        }
        await Promise.allSettled([...turns.values()].map((t) => t.done));
        return { drained: true, remaining_active: 0 };
      }
      case "turn.list": {
        return {
          turns: [...turns.values()].map((record) => ({
            turn_id: record.turnId,
            session_id: record.sessionId,
            request_id: record.requestId,
            kind: record.kind,
            executor: record.executor,
            status: record.status,
            last_cursor: record.events.length,
            updated_at: record.updatedAt,
            ...(record.result !== undefined ? { result: record.result } : {}),
            ...(record.error !== undefined ? { error: record.error } : {})
          }))
        };
      }
      default:
        throw Object.assign(new Error(`method not found: ${req.method}`), { rpcCode: -32601, code: "method-not-found" });
    }
  };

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
        void handleRequest(req).then(
          (result) => {
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
            }
          },
          (err: { rpcCode?: number; code?: string; message?: string }) => {
            if (!socket.destroyed) {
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
          }
        );
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => resolve());
  });

  return {
    socketPath: options.socketPath,
    token: options.token,
    workspaceKey: options.workspaceKey,
    requests,
    async close() {
      for (const turn of turns.values()) {
        turn.cancelRequested = true;
        turn.controller.abort();
      }
      await Promise.allSettled([...turns.values()].map((t) => t.done));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
