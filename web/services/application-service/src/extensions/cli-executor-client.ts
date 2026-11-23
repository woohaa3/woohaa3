/**
 * 原生 `woohaa3-cli` daemon 的薄 JSON-RPC 2.0 over JSONL 客户端
 * （change: 2026-11-20-replace-legacy-executor-with-woohaa3-cli，任务 4.1）。
 *
 * 严格遵循 `woohaa3-cli/docs/protocols/{rpc-v1,workspace-v1}.md`：
 * - 支持 Unix Domain Socket 与 Windows Named Pipe（`\\.\pipe\...`）；
 * - 支持直接传入 `{ socketPath, token, workspaceKey }` 或自动读取 `identity.json`（`schemaVersion: 2`）；
 * - 每个请求在顶层携带 `jsonrpc: "2.0"`, `id`, `method`, `params`, `token`, `workspaceKey`；
 * - 完整透传 `error.data.code` 到 `Error.code`（含全部 19 个 `workspace.*` 领域错误码）。
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type {
  CliCredentialImportLegacyInput,
  CliCredentialImportLegacyResult,
  CliCredentialRecordView,
  CliCredentialSaveInput,
  CliProviderPluginDescriptor,
  FollowTurnInput,
  PkgRpcMethod,
  ProcessEnsureInput,
  ProcessHandleInfo,
  ProcessRunRecord,
  RuntimeEvent,
  TurnAdoptInput,
  TurnAdoptOutcome,
  TurnDrainOutcome,
  TurnError,
  TerminalCreateParams,
  TerminalPollParams,
  TurnListFilter,
  UnifiedExecutorClient,
  UnifiedTurnRunInput,
  UnifiedTurnStatus,
  UnifiedTurnView,
  WorkspaceRpcMethod
} from "./executor-backend.js";

export const CLI_IDENTITY_SCHEMA_VERSION = 2 as const;
const MAX_JSONL_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
/** `terminal.poll` 服务端挂起上限（terminal-v1）。 */
export const TERMINAL_POLL_MAX_WAIT_MS = 15_000;
const TERMINAL_POLL_TIMEOUT_SLACK_MS = 5_000;

/** 长轮询超时必须盖过 `waitMs`，且不低于协议上限加余量。 */
export function terminalPollTimeoutMs(waitMs: number | undefined, floorMs = DEFAULT_RPC_TIMEOUT_MS): number {
  const wait = Number.isFinite(waitMs) ? Math.min(Math.max(0, Math.floor(waitMs!)), TERMINAL_POLL_MAX_WAIT_MS) : 0;
  return Math.max(floorMs, wait + TERMINAL_POLL_TIMEOUT_SLACK_MS);
}

export type CliDaemonIdentityV2 = {
  schemaVersion: 2;
  workspaceKey: string;
  pid: number;
  socketPath: string;
  token: string;
  startedAt: number;
  runtimeVersion: string;
  runtimeBuild: string;
  bootId?: string;
  stateDir?: string;
};

export type CliJsonRpcRequest = {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
  token: string;
  workspaceKey: string;
};

export type CliJsonRpcErrorObject = {
  code: number;
  message: string;
  data?: unknown;
};

export type CliJsonRpcResponse = {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: CliJsonRpcErrorObject;
};

export type CliRpcError = Error & {
  code?: string;
  rpcCode?: number;
  rpcData?: unknown;
};

export type CliExecutorClientOptions = {
  socketPath?: string;
  token?: string;
  workspaceKey?: string;
  /** `woohaa3-cli` 状态目录；未传 `socketPath`/`token` 时读取 `<stateDir>/runtime/identity.json`。 */
  stateDir?: string;
  /** 显式 `identity.json` 路径（优先于 `stateDir`）。 */
  identityPath?: string;
  /** 单次 RPC 超时（毫秒，默认 10s；事件轮询不复用此超时）。 */
  timeoutMs?: number;
  /** 连接层失败（超时 / socket 错误）的稳定错误码。 */
  transportErrorCode?: string;
  /** 测试可注入底层 JSON-RPC 传输函数。 */
  rpcRequest?: (request: CliJsonRpcRequest) => Promise<unknown>;
};

type ResolvedEndpoint = {
  socketPath: string;
  token: string;
  workspaceKey: string;
};

function makeCliError(message: string, code?: string, extra?: { rpcCode?: number; rpcData?: unknown }): CliRpcError {
  const err = new Error(message) as CliRpcError;
  if (code) err.code = code;
  if (extra?.rpcCode !== undefined) err.rpcCode = extra.rpcCode;
  if (extra?.rpcData !== undefined) err.rpcData = extra.rpcData;
  return err;
}

function numericFallbackCode(rpcCode: number): string | undefined {
  switch (rpcCode) {
    case -32700:
      return "parse-error";
    case -32600:
      return "invalid-request";
    case -32601:
      return "method-not-found";
    case -32602:
      return "invalid-params";
    case -32603:
      return "internal";
    case -32001:
      return "unauthorized";
    case -32002:
      return "workspace-mismatch";
    case -32003:
      return "workspace-unavailable";
    case -32004:
      return "busy";
    case -32005:
      return "not-found";
    case -32006:
      return "workspace-path-invalid";
    case -32007:
      return "workspace-stale";
    case -32008:
      return "workspace-migrating";
    case -32009:
      return "unavailable";
    case -32010:
      return "timeout";
    case -32011:
      return "cancelled";
    case -32012:
      return "limit-exceeded";
    default:
      return undefined;
  }
}

function toRpcError(error: CliJsonRpcErrorObject): CliRpcError {
  const message = typeof error.message === "string" && error.message.length > 0
    ? error.message
    : "woohaa3-cli RPC failed";
  const data = error.data && typeof error.data === "object"
    ? (error.data as Record<string, unknown>)
    : undefined;
  const dataCode = typeof data?.code === "string" && data.code.length > 0 ? data.code : undefined;
  const code = dataCode ?? numericFallbackCode(error.code);
  return makeCliError(message, code, {
    rpcCode: error.code,
    ...(error.data !== undefined ? { rpcData: error.data } : {})
  });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * 读取并严格校验 `woohaa3-cli` `identity.json`（`schemaVersion: 2`）。
 * 缺失字段、类型错误或版本不等于 2 时拒绝复用来路不明的端点。
 */
export function readCliDaemonIdentity(source: {
  identityPath?: string;
  stateDir?: string;
  expectedWorkspaceKey?: string;
}): CliDaemonIdentityV2 {
  const filePath = source.identityPath
    ?? (source.stateDir ? path.join(source.stateDir, "runtime", "identity.json") : "");
  if (!filePath) {
    throw makeCliError("未配置 woohaa3-cli identity.json 或 stateDir", "identity-missing");
  }
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    throw makeCliError(
      `无法读取 woohaa3-cli identity.json: ${error instanceof Error ? error.message : String(error)}`,
      "identity-missing"
    );
  }
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("identity.json root must be an object");
    }
    parsed = value as Record<string, unknown>;
  } catch (error) {
    throw makeCliError(
      `woohaa3-cli identity.json 解析失败: ${error instanceof Error ? error.message : String(error)}`,
      "identity-incompatible"
    );
  }

  const schemaVersion = parsed.schemaVersion ?? parsed.schema_version;
  const workspaceKey = parsed.workspaceKey ?? parsed.workspace_key;
  const pid = parsed.pid;
  const socketPath = parsed.socketPath ?? parsed.socket_path;
  const token = parsed.token;
  const startedAt = parsed.startedAt ?? parsed.started_at;
  const runtimeVersion = parsed.runtimeVersion ?? parsed.runtime_version;
  const runtimeBuild = parsed.runtimeBuild ?? parsed.runtime_build;
  const bootId = parsed.bootId ?? parsed.boot_id;
  const stateDir = parsed.stateDir ?? parsed.state_dir;

  if (
    schemaVersion !== CLI_IDENTITY_SCHEMA_VERSION
    || !isNonEmptyString(workspaceKey)
    || !isPositiveSafeInt(pid)
    || !isNonEmptyString(socketPath)
    || !isNonEmptyString(token)
    || !isPositiveSafeInt(startedAt)
    || !isNonEmptyString(runtimeVersion)
    || typeof runtimeBuild !== "string"
  ) {
    throw makeCliError(
      `woohaa3-cli identity.json 不兼容（要求 schemaVersion === ${CLI_IDENTITY_SCHEMA_VERSION} 且字段完整）`,
      "identity-incompatible"
    );
  }

  if (source.expectedWorkspaceKey && workspaceKey !== source.expectedWorkspaceKey) {
    throw makeCliError("woohaa3-cli identity.json 的 workspaceKey 不匹配", "workspace-mismatch");
  }

  return {
    schemaVersion: CLI_IDENTITY_SCHEMA_VERSION,
    workspaceKey,
    pid,
    socketPath,
    token,
    startedAt,
    runtimeVersion,
    runtimeBuild,
    ...(typeof bootId === "string" && bootId.length > 0 ? { bootId } : {}),
    ...(typeof stateDir === "string" && stateDir.length > 0 ? { stateDir } : {})
  };
}

function isoTimestamp(value: unknown): string {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

function normalizeTurnStatus(value: unknown): UnifiedTurnStatus {
  switch (value) {
    case "queued":
    case "running":
    case "materializing":
    case "succeeded":
    case "failed":
    case "cancelled":
    case "unknown":
      return value;
    default:
      return "unknown";
  }
}

function isTerminalStatus(status: UnifiedTurnStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function isActiveStatus(status: UnifiedTurnStatus): boolean {
  return status === "queued" || status === "running" || status === "materializing";
}

function normalizeEventPayload(rawPayload: unknown): unknown {
  if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
    return rawPayload;
  }
  const obj = rawPayload as Record<string, unknown>;
  let patched: Record<string, unknown> | null = null;
  if (typeof obj.stream_id === "string" && obj.streamId === undefined) {
    patched = { ...(patched ?? obj), streamId: obj.stream_id };
  }
  if (typeof obj.call_id === "string" && obj.callId === undefined) {
    patched = { ...(patched ?? obj), callId: obj.call_id };
  }
  return patched ?? obj;
}

function normalizeRuntimeEvent(raw: unknown, fallbackTurnId: string): RuntimeEvent {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const cursor = typeof obj.cursor === "number" && Number.isFinite(obj.cursor) ? obj.cursor : 0;
  const turnId = typeof obj.turnId === "string"
    ? obj.turnId
    : typeof obj.turn_id === "string"
      ? obj.turn_id
      : fallbackTurnId;
  const type = typeof obj.type === "string"
    ? obj.type
    : typeof obj.event_type === "string"
      ? obj.event_type
      : "unknown";
  let payload: unknown = obj.payload;
  if (payload === undefined && typeof obj.payload_json === "string") {
    try {
      payload = JSON.parse(obj.payload_json);
    } catch {
      payload = { raw: obj.payload_json };
    }
  }
  const at = isoTimestamp(obj.at ?? obj.timestamp);
  return {
    cursor,
    turnId,
    type,
    ...(payload !== undefined ? { payload: normalizeEventPayload(payload) } : {}),
    at
  };
}

function normalizeTurnError(raw: unknown): TurnError | undefined {
  if (!raw) return undefined;
  if (typeof raw === "string") return { code: "runtime-error", message: raw };
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const code = typeof obj.code === "string" && obj.code.length > 0 ? obj.code : "runtime-error";
    const message = typeof obj.message === "string"
      ? obj.message
      : typeof obj.error === "string"
        ? obj.error
        : "Turn failed";
    return { code, message };
  }
  return undefined;
}

function normalizeTurnView(raw: unknown, fallback?: Partial<UnifiedTurnView>): UnifiedTurnView {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const turnId = typeof obj.turnId === "string"
    ? obj.turnId
    : typeof obj.turn_id === "string"
      ? obj.turn_id
      : (fallback?.turnId ?? "");
  const sessionId = typeof obj.sessionId === "string"
    ? obj.sessionId
    : typeof obj.session_id === "string"
      ? obj.session_id
      : fallback?.sessionId;
  const requestId = typeof obj.requestId === "string"
    ? obj.requestId
    : typeof obj.request_id === "string"
      ? obj.request_id
      : (fallback?.requestId ?? "");
  const kind = obj.kind === "generation" ? "generation" : "agent";
  const executor = typeof obj.executor === "string"
    ? obj.executor
    : typeof obj.engine === "string"
      ? obj.engine
      : (fallback?.executor ?? "");
  const status = normalizeTurnStatus(obj.status ?? fallback?.status);
  const cursor = typeof obj.cursor === "number"
    ? obj.cursor
    : typeof obj.last_cursor === "number"
      ? obj.last_cursor
      : typeof obj.lastCursor === "number"
        ? obj.lastCursor
        : (fallback?.cursor ?? 0);
  const createdAt = isoTimestamp(obj.createdAt ?? obj.created_at ?? obj.updatedAt ?? obj.updated_at);
  const updatedAt = isoTimestamp(obj.updatedAt ?? obj.updated_at ?? obj.createdAt ?? obj.created_at);
  const preparedHash = typeof obj.preparedHash === "string"
    ? obj.preparedHash
    : typeof obj.prepared_hash === "string"
      ? obj.prepared_hash
      : fallback?.preparedHash;
  const error = normalizeTurnError(obj.error);
  return {
    turnId,
    requestId,
    kind,
    executor,
    status,
    createdAt,
    updatedAt,
    cursor,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(typeof obj.idempotent === "boolean" ? { idempotent: obj.idempotent } : {}),
    ...(obj.result !== undefined ? { result: obj.result } : {}),
    ...(error ? { error } : {}),
    ...(preparedHash ? { preparedHash } : {})
  };
}

function extractTerminalOutcomeFromEvents(
  status: UnifiedTurnStatus,
  events: readonly RuntimeEvent[]
): { result?: unknown; error?: TurnError } {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    const payload = event.payload;
    if (status === "succeeded" && event.type === "completed") {
      return payload !== undefined ? { result: payload } : {};
    }
    if (status === "failed" && event.type === "failed") {
      return { error: normalizeTurnError(payload) ?? { code: "engine_failed", message: "Turn failed" } };
    }
    if (status === "cancelled" && event.type === "cancelled") {
      if (payload && typeof payload === "object" && "reason" in (payload as Record<string, unknown>)) {
        const reason = (payload as Record<string, unknown>).reason;
        if (typeof reason === "string" && reason.length > 0) {
          return { error: { code: "cancelled", message: reason } };
        }
      }
      return {};
    }
  }
  return {};
}

function normalizeProcessHandle(raw: unknown): ProcessHandleInfo {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    key: String(obj.key ?? obj.process_id ?? obj.processId ?? ""),
    adapterId: String(obj.adapterId ?? obj.adapter_id ?? ""),
    owner: String(obj.owner ?? ""),
    connectionId: String(obj.connectionId ?? obj.connection_id ?? ""),
    kind: obj.kind === "http" ? "http" : "stdio",
    loopbackUrl: typeof obj.loopbackUrl === "string"
      ? obj.loopbackUrl
      : typeof obj.loopback_url === "string"
        ? obj.loopback_url
        : null,
    ...(obj.httpHeaders && typeof obj.httpHeaders === "object" ? { httpHeaders: obj.httpHeaders as Record<string, string> } : {}),
    stdioPath: typeof obj.stdioPath === "string"
      ? obj.stdioPath
      : typeof obj.stdio_path === "string"
        ? obj.stdio_path
        : null,
    pid: typeof obj.pid === "number" ? obj.pid : undefined,
    startedAt: typeof obj.startedAt === "number"
      ? obj.startedAt
      : typeof obj.started_at === "number"
        ? obj.started_at
        : 0
  };
}

function normalizeProcessRecord(raw: unknown): ProcessRunRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if ("found" in obj) {
    if (!obj.found || !obj.process || typeof obj.process !== "object") return null;
    return normalizeProcessRecord(obj.process);
  }
  return {
    key: String(obj.key ?? obj.process_id ?? obj.processId ?? ""),
    ...(typeof obj.workspaceKey === "string" ? { workspaceKey: obj.workspaceKey } : {}),
    ...(typeof (obj.adapterId ?? obj.adapter_id) === "string" ? { adapterId: String(obj.adapterId ?? obj.adapter_id) } : {}),
    ...(typeof obj.owner === "string" ? { owner: obj.owner } : {}),
    ...(typeof (obj.connectionId ?? obj.connection_id) === "string" ? { connectionId: String(obj.connectionId ?? obj.connection_id) } : {}),
    ...(obj.requestId !== undefined ? { requestId: obj.requestId as string | null } : {}),
    ...(typeof obj.kind === "string" ? { kind: obj.kind } : {}),
    loopbackUrl: typeof (obj.loopbackUrl ?? obj.loopback_url) === "string" ? String(obj.loopbackUrl ?? obj.loopback_url) : null,
    stdioPath: typeof (obj.stdioPath ?? obj.stdio_path) === "string" ? String(obj.stdioPath ?? obj.stdio_path) : null,
    ...(typeof obj.pid === "number" ? { pid: obj.pid } : {}),
    ...(typeof obj.status === "string" ? { status: obj.status } : {}),
    ...(typeof obj.cursor === "number" ? { cursor: obj.cursor } : {}),
    ...(typeof (obj.startedAt ?? obj.started_at) === "number" ? { startedAt: Number(obj.startedAt ?? obj.started_at) } : {}),
    ...(typeof (obj.updatedAt ?? obj.updated_at) === "number" ? { updatedAt: Number(obj.updatedAt ?? obj.updated_at) } : {}),
    ...(typeof (obj.endedAt ?? obj.ended_at) === "number" ? { endedAt: Number(obj.endedAt ?? obj.ended_at) } : {})
  };
}

function buildTurnRunParams(input: UnifiedTurnRunInput): Record<string, unknown> {
  const payloadObj = input.payload && typeof input.payload === "object" && !Array.isArray(input.payload)
    ? (input.payload as Record<string, unknown>)
    : undefined;
  const sessionId = input.sessionId ?? (typeof payloadObj?.sessionId === "string" ? payloadObj.sessionId : "default");
  const engine = input.engine ?? (typeof payloadObj?.engine === "string" ? payloadObj.engine : undefined);
  const endpoint = input.endpoint ?? (payloadObj?.endpoint && typeof payloadObj.endpoint === "object" ? payloadObj.endpoint : undefined);
  const install = input.install ?? (payloadObj?.install && typeof payloadObj.install === "object" ? payloadObj.install : undefined);
  const workspace = input.workspace ?? (payloadObj?.workspace && typeof payloadObj.workspace === "object" ? payloadObj.workspace : undefined);
  const prompt = input.prompt ?? (typeof payloadObj?.prompt === "string" ? payloadObj.prompt : undefined);
  const argv = input.argv ?? (Array.isArray(payloadObj?.argv) ? payloadObj.argv : undefined);
  const resolvedInput = input.input !== undefined ? input.input : input.payload;

  const params: Record<string, unknown> = {
    turn_id: input.turnId,
    session_id: sessionId,
    request_id: input.requestId,
    kind: input.kind
  };
  if (input.owner !== undefined) params.owner = input.owner;
  if (input.executor !== undefined) params.executor = input.executor;
  if (engine !== undefined) params.engine = engine;
  if (prompt !== undefined) params.prompt = prompt;
  if (resolvedInput !== undefined) params.input = resolvedInput;
  if (endpoint !== undefined) params.endpoint = endpoint;
  if (install !== undefined) params.install = install;
  if (workspace !== undefined) params.workspace = workspace;
  if (input.prepared !== undefined) params.prepared = input.prepared;
  if (input.payload !== undefined) params.payload = input.payload;
  if (input.host !== undefined) params.host = input.host;
  if (input.timeoutMs !== undefined) params.timeoutMs = input.timeoutMs;
  if (argv !== undefined) params.argv = argv;
  return params;
}

function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripUndefined(item));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item !== undefined) out[key] = stripUndefined(item);
  }
  return out;
}

function clampPollWait(waitMs: number | undefined): number {
  if (typeof waitMs !== "number" || !Number.isFinite(waitMs)) return 0;
  return Math.min(Math.max(0, Math.floor(waitMs)), TERMINAL_POLL_MAX_WAIT_MS);
}

function pickString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function pickNumber(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

function normalizeTerminalStatus(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const state = pickString(raw, "state");
  if (!state) return null;
  return {
    state,
    ...(pickString(raw, "kind") !== undefined ? { kind: pickString(raw, "kind") } : raw.kind === null ? { kind: null } : {}),
    ...(pickNumber(raw, "progress") !== undefined ? { progress: pickNumber(raw, "progress") } : {}),
    ...(pickString(raw, "app") !== undefined ? { app: pickString(raw, "app") } : {}),
    ...(pickString(raw, "title") !== undefined ? { title: pickString(raw, "title") } : {}),
    ...(pickString(raw, "msg") !== undefined ? { msg: pickString(raw, "msg") } : {}),
    ...(pickString(raw, "updatedAt", "updated_at") !== undefined ? { updatedAt: pickString(raw, "updatedAt", "updated_at") } : {})
  };
}

/** 把 daemon 的 camelCase / snake_case 会话快照收成契约字段。 */
export function normalizeTerminalSession(value: unknown): Record<string, unknown> {
  const raw = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const status = normalizeTerminalStatus(raw.status);
  const model = pickString(raw, "model");
  return {
    sessionId: pickString(raw, "sessionId", "session_id") ?? "",
    toolId: pickString(raw, "toolId", "tool_id") ?? "",
    title: pickString(raw, "title") ?? "",
    state: pickString(raw, "state") ?? "live",
    status,
    cols: pickNumber(raw, "cols") ?? 0,
    rows: pickNumber(raw, "rows") ?? 0,
    pid: pickNumber(raw, "pid") ?? null,
    exitCode: pickNumber(raw, "exitCode", "exit_code") ?? null,
    canvasId: pickString(raw, "canvasId", "canvas_id") ?? null,
    serviceConnectionId: pickString(raw, "serviceConnectionId", "service_connection_id") ?? null,
    model: model ?? null,
    createdAt: pickString(raw, "createdAt", "created_at") ?? ""
  };
}

export function normalizeTerminalPoll(value: unknown): Record<string, unknown> {
  const raw = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const chunks = Array.isArray(raw.chunks)
    ? raw.chunks.map((item) => {
        const entry = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
        return {
          seq: pickNumber(entry, "seq") ?? 0,
          dataBase64: pickString(entry, "dataBase64", "data_base64") ?? ""
        };
      })
    : [];
  return {
    sessionId: pickString(raw, "sessionId", "session_id") ?? "",
    ...(pickString(raw, "firstPaintBase64", "first_paint_base64") !== undefined
      ? { firstPaintBase64: pickString(raw, "firstPaintBase64", "first_paint_base64") }
      : {}),
    chunks,
    nextCursor: pickNumber(raw, "nextCursor", "next_cursor") ?? 0,
    state: pickString(raw, "state") ?? "live",
    status: normalizeTerminalStatus(raw.status),
    exitCode: pickNumber(raw, "exitCode", "exit_code") ?? null
  };
}

class CliSocketClient implements UnifiedExecutorClient {
  readonly backend = "cli" as const;
  private nextId = 1;
  private readonly sessionsByTurn = new Map<string, string>();
  private readonly metadataByTurn = new Map<string, { requestId?: string; executor?: string }>();

  constructor(private readonly options: CliExecutorClientOptions) {}

  private resolveEndpoint(): ResolvedEndpoint {
    if (isNonEmptyString(this.options.socketPath) && isNonEmptyString(this.options.token) && isNonEmptyString(this.options.workspaceKey)) {
      return {
        socketPath: this.options.socketPath,
        token: this.options.token,
        workspaceKey: this.options.workspaceKey
      };
    }
    const identity = readCliDaemonIdentity({
      ...(this.options.identityPath ? { identityPath: this.options.identityPath } : {}),
      ...(this.options.stateDir ? { stateDir: this.options.stateDir } : {}),
      ...(this.options.workspaceKey ? { expectedWorkspaceKey: this.options.workspaceKey } : {})
    });
    return {
      socketPath: this.options.socketPath || identity.socketPath,
      token: this.options.token || identity.token,
      workspaceKey: this.options.workspaceKey || identity.workspaceKey
    };
  }

  private sendJsonRpc(method: string, params?: unknown, timeoutOverrideMs?: number): Promise<unknown> {
    const id = this.nextId++;
    if (this.options.rpcRequest) {
      const endpoint = this.options.socketPath && this.options.token && this.options.workspaceKey
        ? { socketPath: this.options.socketPath, token: this.options.token, workspaceKey: this.options.workspaceKey }
        : this.options.identityPath || this.options.stateDir
          ? this.resolveEndpoint()
          : {
              socketPath: this.options.socketPath ?? "",
              token: this.options.token ?? "",
              workspaceKey: this.options.workspaceKey ?? ""
            };
      return this.options.rpcRequest({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
        token: endpoint.token,
        workspaceKey: endpoint.workspaceKey
      });
    }

    const endpoint = this.resolveEndpoint();
    const timeoutMs = timeoutOverrideMs ?? this.options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    const envelope: CliJsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
      token: endpoint.token,
      workspaceKey: endpoint.workspaceKey
    };
    const wireLine = `${JSON.stringify(envelope)}\n`;
    if (Buffer.byteLength(wireLine, "utf8") > MAX_JSONL_FRAME_BYTES) {
      return Promise.reject(makeCliError("JSON-RPC request frame exceeds 8 MiB limit", "limit-exceeded"));
    }

    const transportError = (message: string) =>
      makeCliError(message, this.options.transportErrorCode);

    return new Promise((resolve, reject) => {
      const socket = net.createConnection(endpoint.socketPath);
      let settled = false;
      let buffer = "";
      let bufferedBytes = 0;

      const finish = (error: unknown, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) reject(error instanceof Error ? error : new Error(String(error)));
        else resolve(value);
      };

      const timer = setTimeout(() => {
        finish(transportError(`woohaa3-cli RPC 请求超时（${method}）`));
      }, timeoutMs);

      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        const text = String(chunk);
        bufferedBytes += Buffer.byteLength(text, "utf8");
        if (bufferedBytes > MAX_JSONL_FRAME_BYTES) {
          finish(makeCliError("JSON-RPC response frame exceeds 8 MiB limit", "limit-exceeded"));
          return;
        }
        buffer += text;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            finish(makeCliError(`woohaa3-cli 返回了非法 JSON 帧（${method}）`, "parse-error"));
            return;
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            finish(makeCliError(`woohaa3-cli 响应格式无效（${method}）`, "internal"));
            return;
          }
          const response = parsed as Partial<CliJsonRpcResponse>;
          const hasResult = Object.prototype.hasOwnProperty.call(response, "result") && response.result !== undefined;
          const hasError = Object.prototype.hasOwnProperty.call(response, "error") && response.error !== undefined && response.error !== null;
          if (response.jsonrpc !== "2.0" || hasResult === hasError) {
            finish(makeCliError(`woohaa3-cli 响应违反 JSON-RPC 2.0 信封契约（${method}）`, "internal"));
            return;
          }
          if (hasError) {
            finish(toRpcError(response.error!));
            return;
          }
          finish(null, response.result);
          return;
        }
      });

      socket.once("error", (error) => {
        const wrapped = error instanceof Error ? error : new Error(String(error));
        if (this.options.transportErrorCode) {
          (wrapped as CliRpcError).code = this.options.transportErrorCode;
        }
        finish(wrapped);
      });

      socket.once("close", () => {
        if (!settled) {
          finish(transportError(`woohaa3-cli 连接提前关闭（${method}）`));
        }
      });

      socket.once("connect", () => {
        socket.write(wireLine);
      });
    });
  }

  call<T = unknown>(method: string, params?: unknown): Promise<T> {
    return this.sendJsonRpc(method, params) as Promise<T>;
  }

  ping(): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("daemon.ping", {});
  }

  health(): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("daemon.health", {});
  }

  async ensure(input: ProcessEnsureInput): Promise<ProcessHandleInfo> {
    const raw = await this.call<unknown>("proc.ensure", input);
    return normalizeProcessHandle(raw);
  }

  async stop(input: string | { adapterId: string; owner: string; connectionId: string }): Promise<void> {
    await this.call("proc.stop", input);
  }

  async stopAll(): Promise<{ stopped: true; count?: number }> {
    const raw = await this.call<Record<string, unknown>>("proc.stopAll", {});
    return {
      stopped: true,
      ...(typeof raw?.count === "number" ? { count: raw.count } : {})
    };
  }

  async listProcesses(): Promise<{ processes: ProcessHandleInfo[] }> {
    const raw = await this.call<{ processes?: unknown[] }>("proc.list", {});
    const processes = Array.isArray(raw?.processes) ? raw.processes.map(normalizeProcessHandle) : [];
    return { processes };
  }

  async queryProcess(
    input: { requestId?: string; adapterId?: string; owner?: string; connectionId?: string } | string
  ): Promise<ProcessRunRecord | null> {
    const raw = await this.call<unknown>("proc.query", input);
    return normalizeProcessRecord(raw);
  }

  async processEvents(
    input: { key?: string; adapterId?: string; owner?: string; connectionId?: string } | string,
    after = 0
  ): Promise<{ key: string; events: Array<{ cursor: number; data: string }>; cursor: number }> {
    const params = typeof input === "string" ? { key: input, after } : { ...input, after };
    const raw = await this.call<Record<string, unknown>>("proc.events", params);
    const events = Array.isArray(raw?.events)
      ? raw.events.map((item) => {
          const entry = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
          return {
            cursor: typeof entry.cursor === "number" ? entry.cursor : 0,
            data: typeof entry.data === "string" ? entry.data : ""
          };
        })
      : [];
    const cursor = typeof raw?.cursor === "number"
      ? raw.cursor
      : typeof raw?.nextCursor === "number"
        ? raw.nextCursor
        : events.length > 0
          ? events[events.length - 1]!.cursor
          : after;
    return {
      key: String(raw?.key ?? raw?.process_id ?? raw?.processId ?? (typeof input === "string" ? input : input.key ?? "")),
      events,
      cursor
    };
  }

  async runTurn(input: UnifiedTurnRunInput): Promise<UnifiedTurnView> {
    const params = buildTurnRunParams(input);
    const raw = await this.call<unknown>("turn.run", params);
    const view = normalizeTurnView(raw, {
      turnId: input.turnId,
      requestId: input.requestId,
      kind: input.kind,
      executor: input.engine ?? input.executor ?? "",
      sessionId: typeof params.session_id === "string" ? params.session_id : "default"
    });
    if (view.turnId) {
      if (view.sessionId) this.sessionsByTurn.set(view.turnId, view.sessionId);
      this.metadataByTurn.set(view.turnId, {
        requestId: input.requestId,
        executor: input.engine ?? input.executor ?? ""
      });
    }
    return view;
  }

  async queryTurn(turnId: string): Promise<UnifiedTurnView | null> {
    const raw = await this.call<unknown>("turn.query", { turn_id: turnId });
    if (raw === null || raw === undefined) return null;
    const meta = this.metadataByTurn.get(turnId);
    const view = normalizeTurnView(raw, {
      turnId,
      ...(meta?.requestId ? { requestId: meta.requestId } : {}),
      ...(meta?.executor ? { executor: meta.executor } : {})
    });
    if (view.sessionId) {
      this.sessionsByTurn.set(turnId, view.sessionId);
    }
    // `woohaa3-cli` 的 SQLite `turn.query` 视图不内嵌终态载荷；若终态缺少 result/error，从 rollout 末条终态事件提取。
    if (isTerminalStatus(view.status) && view.result === undefined && view.error === undefined && view.sessionId) {
      try {
        const page = await this.turnEvents(turnId, 0, view.sessionId);
        const derived = extractTerminalOutcomeFromEvents(view.status, page.events);
        return {
          ...view,
          ...(derived.result !== undefined ? { result: derived.result } : {}),
          ...(derived.error ? { error: derived.error } : {})
        };
      } catch {
        return view;
      }
    }
    return view;
  }

  async turnEvents(
    turnId: string,
    since = 0,
    sessionId?: string
  ): Promise<{ events: RuntimeEvent[]; cursor: number }> {
    const resolvedSessionId = sessionId ?? this.sessionsByTurn.get(turnId) ?? "default";
    const raw = await this.call<Record<string, unknown>>("turn.events", {
      turn_id: turnId,
      session_id: resolvedSessionId,
      since
    });
    const rawEvents = Array.isArray(raw?.events) ? raw.events : [];
    const events = rawEvents.map((event) => normalizeRuntimeEvent(event, turnId));
    const lastCursor = events.length > 0 ? events[events.length - 1]!.cursor : since;
    const cursor = typeof raw?.cursor === "number" ? Math.max(raw.cursor, lastCursor) : lastCursor;
    return { events, cursor };
  }

  async cancelTurn(turnId: string, sessionId?: string): Promise<UnifiedTurnView | null> {
    const resolvedSessionId = sessionId ?? this.sessionsByTurn.get(turnId);
    const raw = await this.call<Record<string, unknown> | null>("turn.cancel", {
      turn_id: turnId,
      ...(resolvedSessionId ? { session_id: resolvedSessionId } : {})
    });
    if (!raw) return null;
    if ("status" in raw) {
      return normalizeTurnView(raw, { turnId });
    }
    return normalizeTurnView(
      {
        turn_id: raw.turn_id ?? raw.turnId ?? turnId,
        status: raw.cancelled === false ? "unknown" : "cancelled"
      },
      { turnId }
    );
  }

  async adoptTurn(input: TurnAdoptInput): Promise<TurnAdoptOutcome> {
    const endpoint = this.options.rpcRequest ? null : this.resolveEndpoint();
    const ownerId = input.ownerId ?? input.adopter ?? input.owner ?? endpoint?.workspaceKey ?? "host";
    const ttlMs = input.ttlMs ?? input.leaseMs;
    const raw = await this.call<Record<string, unknown>>("turn.adopt", {
      turn_id: input.turnId,
      owner_id: ownerId,
      ...(ttlMs !== undefined ? { ttl_ms: ttlMs } : {})
    });
    const cursor = typeof raw?.last_cursor === "number"
      ? raw.last_cursor
      : typeof raw?.lastCursor === "number"
        ? raw.lastCursor
        : typeof raw?.cursor === "number"
          ? raw.cursor
          : undefined;
    const leaseUntilMs = typeof raw?.lease_until_ms === "number"
      ? raw.lease_until_ms
      : typeof raw?.leaseUntilMs === "number"
        ? raw.leaseUntilMs
        : typeof raw?.leaseUntil === "number"
          ? raw.leaseUntil
          : undefined;
    const ownerOut = typeof raw?.owner_id === "string"
      ? raw.owner_id
      : typeof raw?.ownerId === "string"
        ? raw.ownerId
        : undefined;
    return {
      adopted: raw?.adopted === true,
      turnId: String(raw?.turn_id ?? raw?.turnId ?? input.turnId),
      ...(ownerOut !== undefined ? { ownerId: ownerOut } : {}),
      ...(leaseUntilMs !== undefined ? { leaseUntilMs } : {}),
      ...(raw?.status !== undefined ? { status: normalizeTurnStatus(raw.status) } : {}),
      ...(cursor !== undefined ? { cursor } : {})
    };
  }

  async drainTurn(turnId?: string, timeoutMs?: number): Promise<TurnDrainOutcome> {
    const raw = await this.call<Record<string, unknown>>("turn.drain", {
      ...(turnId ? { turn_id: turnId } : {}),
      ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {})
    });
    const outTurnId = typeof raw?.turn_id === "string"
      ? raw.turn_id
      : typeof raw?.turnId === "string"
        ? raw.turnId
        : turnId;
    const remainingActive = typeof raw?.remaining_active === "number"
      ? raw.remaining_active
      : typeof raw?.remainingActive === "number"
        ? raw.remainingActive
        : undefined;
    return {
      drained: raw?.drained === true,
      ...(outTurnId !== undefined ? { turnId: outTurnId } : {}),
      ...(raw?.status !== undefined ? { status: normalizeTurnStatus(raw.status) } : {}),
      ...(remainingActive !== undefined ? { remainingActive } : {})
    };
  }

  async listTurns(filter?: TurnListFilter): Promise<{ turns: UnifiedTurnView[] }> {
    const params: Record<string, unknown> = {};
    if (filter?.sessionId) params.session_id = filter.sessionId;
    if (filter?.status) params.status = filter.status;
    if (filter?.limit !== undefined) params.limit = filter.limit;
    const raw = await this.call<{ turns?: unknown[] }>("turn.list", params);
    const turns = Array.isArray(raw?.turns)
      ? raw.turns.map((entry) => {
          const view = normalizeTurnView(entry);
          if (view.turnId && view.sessionId) {
            this.sessionsByTurn.set(view.turnId, view.sessionId);
          }
          return view;
        })
      : [];
    return { turns };
  }

  async shutdown(): Promise<{ shuttingDown?: true; ok?: boolean }> {
    const raw = await this.call<Record<string, unknown>>("daemon.stop", {});
    return {
      shuttingDown: true,
      ...(typeof raw?.ok === "boolean" ? { ok: raw.ok } : { ok: true })
    };
  }

  workspaceRpc<T = unknown>(method: WorkspaceRpcMethod | string, params?: unknown): Promise<T> {
    return this.call<T>(method, params === undefined ? {} : params);
  }

  pkgRpc<T = unknown>(method: PkgRpcMethod | string, params?: unknown): Promise<T> {
    return this.call<T>(method, params === undefined ? {} : params);
  }

  terminalCreate(params: TerminalCreateParams): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("terminal.create", stripUndefined(params)).then(normalizeTerminalSession);
  }

  async terminalList(params?: { includeFinished?: boolean }): Promise<{ sessions: Record<string, unknown>[] }> {
    const raw = await this.call<Record<string, unknown>>("terminal.list", stripUndefined(params ?? {}));
    const sessions = Array.isArray(raw?.sessions) ? raw.sessions.map((item) => normalizeTerminalSession(item)) : [];
    return { sessions };
  }

  async terminalGet(params: { sessionId: string; screenLines?: number }): Promise<Record<string, unknown>> {
    const raw = await this.call<Record<string, unknown>>("terminal.get", stripUndefined(params));
    const session = raw?.session !== undefined ? normalizeTerminalSession(raw.session) : undefined;
    return {
      ...raw,
      ...(session ? { session } : {})
    };
  }

  terminalPoll(params: TerminalPollParams): Promise<Record<string, unknown>> {
    const waitMs = clampPollWait(params.waitMs);
    return this.sendJsonRpc(
      "terminal.poll",
      stripUndefined({ ...params, waitMs }),
      terminalPollTimeoutMs(waitMs, this.options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS)
    ).then((raw) => normalizeTerminalPoll(raw));
  }

  terminalInput(params: { sessionId: string; dataBase64?: string; text?: string }): Promise<{ ok: true }> {
    return this.call<{ ok: true }>("terminal.input", stripUndefined(params));
  }

  terminalResize(params: { sessionId: string; cols: number; rows: number }): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("terminal.resize", params);
  }

  terminalInterrupt(params: { sessionId: string }): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("terminal.interrupt", params);
  }

  terminalKill(params: { sessionId: string }): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("terminal.kill", params);
  }

  terminalSendContext(params: { sessionId: string; text: string; submit?: boolean }): Promise<{ ok: true }> {
    return this.call<{ ok: true }>("terminal.sendContext", stripUndefined(params));
  }

  pkgCatalogProbe(params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("pkg.catalogProbe", params ?? {});
  }

  credentialsList(
    params?: { scope?: string; providerId?: string; includeDisabled?: boolean }
  ): Promise<{ credentials: CliCredentialRecordView[] }> {
    return this.call<{ credentials: CliCredentialRecordView[] }>("credentials.list", stripUndefined(params ?? {}));
  }

  credentialsGet(
    params: { id?: string; providerId?: string; scope?: string }
  ): Promise<{ credential: CliCredentialRecordView | null }> {
    return this.call<{ credential: CliCredentialRecordView | null }>("credentials.get", stripUndefined(params));
  }

  credentialsSave(params: CliCredentialSaveInput): Promise<{ credential: CliCredentialRecordView }> {
    return this.call<{ credential: CliCredentialRecordView }>("credentials.save", stripUndefined(params));
  }

  credentialsDelete(params: { id: string }): Promise<{ deleted: boolean }> {
    return this.call<{ deleted: boolean }>("credentials.delete", stripUndefined(params));
  }

  credentialsTest(
    params: { id: string; protocol?: string; baseUrl?: string }
  ): Promise<{ ok: boolean; status?: number; modelCount?: number; message: string }> {
    return this.sendJsonRpc("credentials.test", stripUndefined(params), 15_000) as Promise<{
      ok: boolean;
      status?: number;
      modelCount?: number;
      message: string;
    }>;
  }

  credentialsImportLegacy(params: CliCredentialImportLegacyInput): Promise<CliCredentialImportLegacyResult> {
    return this.call<CliCredentialImportLegacyResult>("credentials.importLegacy", stripUndefined(params));
  }

  providerList(): Promise<{ providers: CliProviderPluginDescriptor[] }> {
    return this.call<{ providers: CliProviderPluginDescriptor[] }>("provider.list", {});
  }

  providerReload(): Promise<{ providers: CliProviderPluginDescriptor[] }> {
    return this.call<{ providers: CliProviderPluginDescriptor[] }>("provider.reload", {});
  }

  providerManifest(params: { provider: string }): Promise<Record<string, unknown>> {
    return this.sendJsonRpc("provider.manifest", stripUndefined(params), 20_000) as Promise<Record<string, unknown>>;
  }

  providerCatalog(params: {
    provider: string;
    credentialId?: string;
    config?: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    return this.sendJsonRpc("provider.catalog", stripUndefined(params), 35_000) as Promise<Record<string, unknown>>;
  }

  providerSubmit(params: {
    provider: string;
    jobId?: string;
    credentialId?: string;
    config?: Record<string, unknown>;
    request: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    return this.sendJsonRpc("provider.submit", stripUndefined(params), 65_000) as Promise<Record<string, unknown>>;
  }

  providerStatus(params: {
    provider?: string;
    jobId?: string;
    operation?: string;
    credentialId?: string;
    config?: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    return this.sendJsonRpc("provider.status", stripUndefined(params), 35_000) as Promise<Record<string, unknown>>;
  }

  providerCancel(params: {
    provider: string;
    operation: string;
    credentialId?: string;
    config?: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    return this.sendJsonRpc("provider.cancel", stripUndefined(params), 20_000) as Promise<Record<string, unknown>>;
  }
}

export function createCliExecutorClient(options: CliExecutorClientOptions): UnifiedExecutorClient {
  return new CliSocketClient(options);
}

function waitInterval(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 跟随 `woohaa3-cli` 回合 rollout 事件流直到终态（或 non-active / abort），映射游标 `cursor`。
 */
export async function followCliTurn(
  client: Pick<UnifiedExecutorClient, "turnEvents" | "queryTurn">,
  turnId: string,
  input: FollowTurnInput = {}
): Promise<UnifiedTurnView | null> {
  let cursor = input.since ?? 0;
  const intervalMs = input.intervalMs ?? 150;
  let sessionId = input.sessionId;
  const seenEvents: RuntimeEvent[] = [];

  const pollEvents = async (): Promise<void> => {
    const page = await client.turnEvents(turnId, cursor, sessionId);
    for (const event of page.events) {
      if (event.cursor <= cursor) continue;
      cursor = event.cursor;
      seenEvents.push(event);
      input.onEvent?.(event);
    }
    if (page.cursor > cursor) cursor = page.cursor;
  };

  for (;;) {
    if (input.signal?.aborted) return client.queryTurn(turnId);
    await pollEvents();
    const view = await client.queryTurn(turnId);
    if (!view) return null;
    if (!sessionId && view.sessionId) sessionId = view.sessionId;
    if (!isActiveStatus(view.status)) {
      // 终态落盘后补拉一次尾事件，防止最后一条消息与状态翻转竞态。
      await pollEvents().catch(() => undefined);
      if (isTerminalStatus(view.status) && view.result === undefined && view.error === undefined && seenEvents.length > 0) {
        const derived = extractTerminalOutcomeFromEvents(view.status, seenEvents);
        return {
          ...view,
          cursor: Math.max(view.cursor, cursor),
          ...(derived.result !== undefined ? { result: derived.result } : {}),
          ...(derived.error ? { error: derived.error } : {})
        };
      }
      return { ...view, cursor: Math.max(view.cursor, cursor) };
    }
    await waitInterval(intervalMs, input.signal);
  }
}
