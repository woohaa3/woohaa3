/**
 * 统一执行器客户端抽象与双轨灰度路由（change: 2026-11-20-replace-legacy-executor-with-woohaa3-cli，任务 4.1）。
 *
 * 通过 `WOOHAA3_EXECUTOR_BACKEND=legacy|cli` 控制后端：
 * - `legacy`（本 Wave 缺省）：走原 `woohaa3-executor/client`；
 * - `cli`：走对接原生 `woohaa3-cli` daemon 的薄 JSON-RPC 2.0 客户端。
 */
import { createExecutorClient, followTurn } from "woohaa3-executor/client";
import type {
  ExecutorClientOptions,
  ProcessEnsureInput,
  ProcessHandleInfo,
  ProcessRunRecord,
  RuntimeEvent,
  TurnRunInput,
  TurnStatus,
  TurnView
} from "woohaa3-executor/protocol";
import { createCliExecutorClient, followCliTurn, type CliExecutorClientOptions } from "./cli-executor-client.js";

export type ExecutorBackendMode = "legacy" | "cli";

export const WORKSPACE_RPC_METHODS = [
  "workspace.acquire",
  "workspace.lookup",
  "workspace.settle",
  "workspace.leases",
  "workspace.settings",
  "workspace.location",
  "workspace.clean",
  "workspace.migrate",
  "workspace.cancelMigration",
  "workspace.release",
  "workspace.cancel",
  "workspace.list",
  "workspace.assetBytes",
  "workspace.read",
  "workspace.mkdir",
  "workspace.write",
  "workspace.execute",
  "workspace.query",
  "workspace.stop"
] as const;

export type WorkspaceRpcMethod = (typeof WORKSPACE_RPC_METHODS)[number];

export const PKG_RPC_METHODS = [
  "pkg.list",
  "pkg.status",
  "pkg.ensure",
  "pkg.install",
  "pkg.cancel",
  "pkg.verify",
  "pkg.remove",
  "pkg.probeLocal"
] as const;

export type PkgRpcMethod = (typeof PKG_RPC_METHODS)[number];

export type UnifiedTurnStatus = TurnStatus | "materializing" | "unknown";

export type UnifiedTurnView = Omit<TurnView, "status"> & {
  status: UnifiedTurnStatus;
  sessionId?: string;
  idempotent?: boolean;
};

export type UnifiedTurnRunInput = TurnRunInput & {
  sessionId?: string;
  engine?: string;
  prompt?: string;
  input?: unknown;
  endpoint?: Record<string, unknown>;
  install?: Record<string, unknown>;
  workspace?: Record<string, unknown>;
  argv?: readonly string[];
};

export type TurnAdoptInput = {
  turnId: string;
  ownerId?: string;
  adopter?: string;
  owner?: string;
  requestId?: string;
  ttlMs?: number;
  leaseMs?: number;
};

export type TurnAdoptOutcome = {
  adopted: boolean;
  turnId: string;
  ownerId?: string;
  leaseUntilMs?: number;
  status?: UnifiedTurnStatus;
  cursor?: number;
};

export type TurnDrainOutcome = {
  drained: boolean;
  turnId?: string;
  status?: UnifiedTurnStatus;
  remainingActive?: number;
};

export type TurnListFilter = {
  sessionId?: string;
  status?: UnifiedTurnStatus;
  limit?: number;
};

export type FollowTurnInput = {
  since?: number;
  intervalMs?: number;
  sessionId?: string;
  onEvent?: (event: RuntimeEvent) => void;
  signal?: AbortSignal;
};

export type UnifiedExecutorClient = {
  readonly backend: ExecutorBackendMode;
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
  ping(): Promise<Record<string, unknown>>;
  health(): Promise<Record<string, unknown>>;
  ensure(input: ProcessEnsureInput): Promise<ProcessHandleInfo>;
  stop(input: string | { adapterId: string; owner: string; connectionId: string }): Promise<void>;
  stopAll(): Promise<{ stopped: true; count?: number }>;
  listProcesses(): Promise<{ processes: ProcessHandleInfo[] }>;
  queryProcess(
    input: { requestId?: string; adapterId?: string; owner?: string; connectionId?: string } | string
  ): Promise<ProcessRunRecord | null>;
  processEvents(
    input: { key?: string; adapterId?: string; owner?: string; connectionId?: string } | string,
    after?: number
  ): Promise<{ key: string; events: Array<{ cursor: number; data: string }>; cursor: number }>;
  runTurn(input: UnifiedTurnRunInput): Promise<UnifiedTurnView>;
  queryTurn(turnId: string): Promise<UnifiedTurnView | null>;
  turnEvents(turnId: string, since?: number, sessionId?: string): Promise<{ events: RuntimeEvent[]; cursor: number }>;
  cancelTurn(turnId: string, sessionId?: string): Promise<UnifiedTurnView | null>;
  adoptTurn(input: TurnAdoptInput): Promise<TurnAdoptOutcome>;
  drainTurn(turnId?: string, timeoutMs?: number): Promise<TurnDrainOutcome>;
  listTurns(filter?: TurnListFilter): Promise<{ turns: UnifiedTurnView[] }>;
  detach(input: { registrationId: string }): Promise<{ detached: boolean; removed: string[] }>;
  shutdown(): Promise<{ shuttingDown?: true; ok?: boolean }>;
  workspaceRpc<T = unknown>(method: WorkspaceRpcMethod | string, params?: unknown): Promise<T>;
  pkgRpc<T = unknown>(method: PkgRpcMethod | string, params?: unknown): Promise<T>;
};

export type UnifiedExecutorClientOptions = Partial<ExecutorClientOptions> &
  CliExecutorClientOptions & {
    backend?: ExecutorBackendMode;
  };

/**
 * 解析执行器后端模式；本 Wave 缺省为 `"legacy"`，仅当 `WOOHAA3_EXECUTOR_BACKEND=cli` 时切到 `"cli"`。
 */
export function resolveExecutorBackend(
  env: Record<string, string | undefined> = process.env
): ExecutorBackendMode {
  return env.WOOHAA3_EXECUTOR_BACKEND?.trim().toLowerCase() === "cli" ? "cli" : "legacy";
}

function createLegacyUnifiedClient(options: ExecutorClientOptions): UnifiedExecutorClient {
  const client = createExecutorClient(options);
  return {
    backend: "legacy",
    call: <T = unknown>(method: string, params?: unknown) => client.call<T>(method, params),
    ping: () => client.ping(),
    health: () => client.health(),
    ensure: (input) => client.ensure(input),
    stop: (input) => client.stop(input),
    stopAll: () => client.stopAll(),
    listProcesses: () => client.listProcesses(),
    queryProcess: (input) => client.queryProcess(input),
    processEvents: (input, after) => client.processEvents(input, after),
    runTurn: (input) => client.runTurn(input),
    queryTurn: (turnId) => client.queryTurn(turnId),
    turnEvents: (turnId, since) => client.turnEvents(turnId, since),
    cancelTurn: (turnId) => client.cancelTurn(turnId),
    async adoptTurn(input) {
      const view = await client.queryTurn(input.turnId);
      return {
        adopted: view !== null,
        turnId: input.turnId,
        ...(input.ownerId ?? input.adopter ?? input.owner ? { ownerId: input.ownerId ?? input.adopter ?? input.owner } : {}),
        ...(view ? { status: view.status, cursor: view.cursor } : {})
      };
    },
    async drainTurn(turnId, timeoutMs) {
      const result = await client.call<Record<string, unknown> | undefined>("turn.drain", {
        ...(turnId ? { turnId } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {})
      });
      return {
        drained: typeof result?.drained === "boolean" ? result.drained : true,
        ...(turnId ? { turnId } : {})
      };
    },
    listTurns: () => client.listTurns(),
    detach: (input) => client.detach(input),
    shutdown: () => client.shutdown(),
    workspaceRpc: <T = unknown>(method: WorkspaceRpcMethod | string, params?: unknown) =>
      client.call<T>(method, params),
    pkgRpc: <T = unknown>(method: PkgRpcMethod | string, params?: unknown) =>
      client.call<T>(method, params)
  };
}

export function createUnifiedExecutorClient(
  options: UnifiedExecutorClientOptions,
  env: Record<string, string | undefined> = process.env
): UnifiedExecutorClient {
  const mode = options.backend ?? resolveExecutorBackend(env);
  if (mode === "cli") {
    return createCliExecutorClient(options);
  }
  if (!options.socketPath && !options.request) {
    throw new Error("Legacy executor client requires socketPath");
  }
  return createLegacyUnifiedClient({
    socketPath: options.socketPath ?? "",
    token: options.token ?? "",
    workspaceKey: options.workspaceKey ?? "",
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.transportErrorCode !== undefined ? { transportErrorCode: options.transportErrorCode } : {}),
    ...(options.request ? { request: options.request } : {})
  });
}

export function followUnifiedTurn(
  client: UnifiedExecutorClient,
  turnId: string,
  input: FollowTurnInput = {}
): Promise<UnifiedTurnView | null> {
  if (client.backend === "cli") {
    return followCliTurn(client, turnId, input);
  }
  return followTurn(
    client as unknown as Parameters<typeof followTurn>[0],
    turnId,
    input
  );
}
