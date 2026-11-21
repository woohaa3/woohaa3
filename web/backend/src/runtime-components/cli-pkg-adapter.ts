import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export const AGENT_CLI_COMPONENTS = new Set(["codex", "claude", "dsh", "opencode"]);

export function isAgentCliComponent(id: string): boolean {
  return AGENT_CLI_COMPONENTS.has(id);
}

export const CLI_DAEMON_IDENTITY_SCHEMA_VERSION = 2 as const;
const MAX_JSONL_FRAME_BYTES = 8 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;

export type CliDaemonIdentityV2 = {
  schemaVersion: 2;
  workspaceKey: string;
  pid: number;
  socketPath: string;
  token: string;
  startedAt: number;
  runtimeVersion: string;
  runtimeBuild?: string;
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

export type CliComponentItem = {
  id: string;
  installed?: boolean;
  version?: string;
  entry?: string;
  path?: string;
  source?: string;
  status?: string;
  available?: boolean;
  installing?: boolean;
  stage?: string;
  percent?: number;
  progress?: { received: number; total: number };
  message?: string;
  error?: string;
};

export type CliLocalProbeResult = {
  id: string;
  available: boolean;
  source: string;
  executable_path?: string;
  path?: string;
  version?: string;
  error?: string;
  node_bin?: string;
  nodeBin?: string;
};

export type CliPkgClient = {
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
  list(params?: { lock_path?: string; pkg_dir?: string }): Promise<{
    available: boolean;
    components: CliComponentItem[];
  }>;
  status(params: { id: string; lock_path?: string; pkg_dir?: string }): Promise<CliComponentItem>;
  install(params: { id: string; async?: boolean; lock_path?: string; pkg_dir?: string }): Promise<{
    id: string;
    status: string;
    ok?: boolean;
    stage?: string;
    percent?: number;
    deduplicated?: boolean;
  }>;
  cancel(params: { id: string }): Promise<{ id: string; cancelled: boolean; ok?: boolean }>;
  remove(params: { id: string; lock_path?: string; pkg_dir?: string }): Promise<{ id: string; removed: boolean; ok?: boolean }>;
  probeLocal(params: { id?: string; lock_path?: string; pkg_dir?: string }): Promise<CliLocalProbeResult>;
  verify?(params: { id: string; lock_path?: string; pkg_dir?: string }): Promise<{
    id: string;
    valid: boolean;
    version?: string;
    entry?: string;
    kind?: string;
  }>;
  ensure?(params: { id: string; auto_install?: boolean; lock_path?: string; pkg_dir?: string }): Promise<unknown>;
};

export type CliPkgClientOptions = {
  socketPath?: string;
  token?: string;
  workspaceKey?: string;
  stateDir?: string;
  identityPath?: string;
  timeoutMs?: number;
  transportErrorCode?: string;
  rpcRequest?: (request: CliJsonRpcRequest) => Promise<unknown>;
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
    case -32700: return "parse-error";
    case -32600: return "invalid-request";
    case -32601: return "method-not-found";
    case -32602: return "invalid-params";
    case -32603: return "internal";
    case -32001: return "unauthorized";
    case -32002: return "workspace-mismatch";
    case -32003: return "workspace-unavailable";
    case -32004: return "busy";
    case -32005: return "not-found";
    default: return undefined;
  }
}

function toRpcError(error: CliJsonRpcErrorObject): CliRpcError {
  const message = typeof error.message === "string" && error.message.length > 0 ? error.message : "woohaa3-cli RPC failed";
  const data = error.data && typeof error.data === "object" ? (error.data as Record<string, unknown>) : undefined;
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
 */
export function readCliDaemonIdentity(source: {
  identityPath?: string;
  stateDir?: string;
  expectedWorkspaceKey?: string;
} = {}): CliDaemonIdentityV2 {
  const candidatePaths: string[] = [];
  if (source.identityPath) candidatePaths.push(source.identityPath);
  if (process.env.WOOHAA3_CLI_IDENTITY_FILE) candidatePaths.push(process.env.WOOHAA3_CLI_IDENTITY_FILE);
  if (process.env.WOOHAA3_IDENTITY_FILE) candidatePaths.push(process.env.WOOHAA3_IDENTITY_FILE);

  const stateDirs: string[] = [];
  if (source.stateDir) stateDirs.push(source.stateDir);
  if (process.env.WOOHAA3_AGENT_RUNTIME_DIR) stateDirs.push(process.env.WOOHAA3_AGENT_RUNTIME_DIR);
  if (process.env.WOOHAA3_STATE_DIR) stateDirs.push(process.env.WOOHAA3_STATE_DIR);
  if (process.env.WOOHAA3_STATE) stateDirs.push(process.env.WOOHAA3_STATE);
  stateDirs.push(path.join(process.cwd(), ".woohaa3-state"));
  stateDirs.push(path.join(process.cwd(), ".local", "woohaa3-state"));
  stateDirs.push(path.join(process.cwd(), ".local"));

  for (const dir of stateDirs) {
    candidatePaths.push(path.join(dir, "runtime", "identity.json"));
    candidatePaths.push(path.join(dir, "identity.json"));
  }

  let lastError: Error | null = null;
  for (const filePath of candidatePaths) {
    if (!fs.existsSync(filePath)) continue;
    try {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("identity.json root must be an object");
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
        schemaVersion !== CLI_DAEMON_IDENTITY_SCHEMA_VERSION
        || !isNonEmptyString(workspaceKey)
        || !isPositiveSafeInt(pid)
        || !isNonEmptyString(socketPath)
        || !isNonEmptyString(token)
        || !isPositiveSafeInt(startedAt)
        || !isNonEmptyString(runtimeVersion)
      ) {
        throw makeCliError(
          `woohaa3-cli identity.json 不兼容（要求 schemaVersion === ${CLI_DAEMON_IDENTITY_SCHEMA_VERSION} 且字段完整）`,
          "identity-incompatible"
        );
      }

      if (source.expectedWorkspaceKey && workspaceKey !== source.expectedWorkspaceKey) {
        throw makeCliError("woohaa3-cli identity.json 的 workspaceKey 不匹配", "workspace-mismatch");
      }

      return {
        schemaVersion: 2,
        workspaceKey,
        pid,
        socketPath,
        token,
        startedAt,
        runtimeVersion,
        ...(typeof runtimeBuild === "string" ? { runtimeBuild } : {}),
        ...(typeof bootId === "string" ? { bootId } : {}),
        ...(typeof stateDir === "string" ? { stateDir } : {})
      };
    } catch (e) {
      lastError = e instanceof Error ? e : new Error(String(e));
    }
  }

  if (lastError) throw lastError;
  throw makeCliError("未找到可用的 woohaa3-cli identity.json（schemaVersion: 2）", "identity-missing");
}

type ResolvedEndpoint = {
  socketPath: string;
  token: string;
  workspaceKey: string;
};

class SocketCliPkgClient implements CliPkgClient {
  private nextId = 1;

  constructor(private readonly options: CliPkgClientOptions) {}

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

  call<T = unknown>(method: string, params?: unknown): Promise<T> {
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
      }) as Promise<T>;
    }

    const endpoint = this.resolveEndpoint();
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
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

    const transportError = (message: string) => makeCliError(message, this.options.transportErrorCode);

    return new Promise<T>((resolve, reject) => {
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
        else resolve(value as T);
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

      socket.once("error", (error) => finish(Object.assign(
        error instanceof Error ? error : new Error(String(error)),
        this.options.transportErrorCode ? { code: this.options.transportErrorCode } : {}
      )));

      socket.once("connect", () => {
        socket.write(wireLine, "utf8", (err) => {
          if (err) finish(err);
        });
      });
    });
  }

  list(params?: { lock_path?: string; pkg_dir?: string }) {
    return this.call<{ available: boolean; components: CliComponentItem[] }>("pkg.list", params ?? {});
  }

  status(params: { id: string; lock_path?: string; pkg_dir?: string }) {
    return this.call<CliComponentItem>("pkg.status", params);
  }

  install(params: { id: string; async?: boolean; lock_path?: string; pkg_dir?: string }) {
    return this.call<{
      id: string;
      status: string;
      ok?: boolean;
      stage?: string;
      percent?: number;
      deduplicated?: boolean;
    }>("pkg.install", params);
  }

  cancel(params: { id: string }) {
    return this.call<{ id: string; cancelled: boolean; ok?: boolean }>("pkg.cancel", params);
  }

  remove(params: { id: string; lock_path?: string; pkg_dir?: string }) {
    return this.call<{ id: string; removed: boolean; ok?: boolean }>("pkg.remove", params);
  }

  probeLocal(params: { id?: string; lock_path?: string; pkg_dir?: string }) {
    return this.call<CliLocalProbeResult>("pkg.probeLocal", params);
  }

  verify(params: { id: string; lock_path?: string; pkg_dir?: string }) {
    return this.call<{ id: string; valid: boolean; version?: string; entry?: string; kind?: string }>("pkg.verify", params);
  }

  ensure(params: { id: string; auto_install?: boolean; lock_path?: string; pkg_dir?: string }) {
    return this.call<unknown>("pkg.ensure", params);
  }
}

export function createCliPkgClient(options: CliPkgClientOptions = {}): CliPkgClient {
  return new SocketCliPkgClient(options);
}
