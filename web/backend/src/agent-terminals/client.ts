/**
 * 复用宿主既有的 `woohaa3-cli` 客户端工厂，不硬编码 socket 路径。
 */
import {
  createCliExecutorClient,
  type TerminalCreateParams,
  type UnifiedExecutorClient
} from "@woohaa3/application-service";

export type AgentTerminalCreateParams = TerminalCreateParams & {
  nodeId?: string;
};

export type AgentTerminalListParams = {
  includeFinished?: boolean;
  canvasId?: string;
  nodeId?: string;
};

export type AgentRuntimeClient = Omit<
  Pick<
    UnifiedExecutorClient,
    | "terminalCreate"
    | "terminalList"
    | "terminalGet"
    | "terminalPoll"
    | "terminalInput"
    | "terminalResize"
    | "terminalInterrupt"
    | "terminalKill"
    | "terminalSendContext"
    | "pkgCatalogProbe"
    | "pkgRpc"
  >,
  "terminalCreate" | "terminalList"
> &
  Partial<
    Pick<
      UnifiedExecutorClient,
      | "credentialsList"
      | "credentialsGet"
      | "credentialsSave"
      | "credentialsDelete"
      | "credentialsTest"
      | "credentialsImportLegacy"
      | "providerList"
      | "providerReload"
      | "providerManifest"
      | "providerCatalog"
      | "providerSubmit"
      | "providerStatus"
      | "providerCancel"
    >
  > & {
    terminalCreate(params: AgentTerminalCreateParams): Promise<Record<string, unknown>>;
    terminalList(params?: AgentTerminalListParams): Promise<{ sessions: Record<string, unknown>[] }>;
  };

function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stripUndefined(item));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item !== undefined) out[key] = stripUndefined(item);
  }
  return out;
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

function normalizeStatus(value: unknown): Record<string, unknown> | null {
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

function normalizeSession(value: unknown): Record<string, unknown> {
  const raw = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  return {
    sessionId: pickString(raw, "sessionId", "session_id") ?? "",
    toolId: pickString(raw, "toolId", "tool_id") ?? "",
    title: pickString(raw, "title") ?? "",
    state: pickString(raw, "state") ?? "live",
    status: normalizeStatus(raw.status),
    cols: pickNumber(raw, "cols") ?? 0,
    rows: pickNumber(raw, "rows") ?? 0,
    pid: pickNumber(raw, "pid") ?? null,
    exitCode: pickNumber(raw, "exitCode", "exit_code") ?? null,
    canvasId: pickString(raw, "canvasId", "canvas_id") ?? null,
    nodeId: pickString(raw, "nodeId", "node_id") ?? null,
    serviceConnectionId: pickString(raw, "serviceConnectionId", "service_connection_id") ?? null,
    model: pickString(raw, "model") ?? null,
    createdAt: pickString(raw, "createdAt", "created_at") ?? ""
  };
}

export function createAgentRuntimeClient(env: Record<string, string | undefined> = process.env): AgentRuntimeClient {
  const base = createCliExecutorClient({
    socketPath: env.WOOHAA3_AGENT_RUNTIME_SOCKET?.trim() || undefined,
    token: env.WOOHAA3_AGENT_RUNTIME_TOKEN?.trim() || undefined,
    workspaceKey: env.WOOHAA3_AGENT_WORKSPACE_KEY?.trim() || undefined,
    stateDir: env.WOOHAA3_AGENT_RUNTIME_DIR?.trim() || undefined
  });
  return {
    terminalCreate: (params) => base.call<Record<string, unknown>>("terminal.create", stripUndefined(params)).then(normalizeSession),
    terminalList: async (params) => {
      const raw = await base.call<Record<string, unknown>>("terminal.list", stripUndefined(params ?? {}));
      const sessions = Array.isArray(raw?.sessions) ? raw.sessions.map((item) => normalizeSession(item)) : [];
      return { sessions };
    },
    terminalGet: async (params) => {
      const raw = await base.call<Record<string, unknown>>("terminal.get", stripUndefined(params));
      const session = raw?.session !== undefined ? normalizeSession(raw.session) : undefined;
      return {
        ...raw,
        ...(session ? { session } : {})
      };
    },
    terminalPoll: (params) => base.terminalPoll(params),
    terminalInput: (params) => base.terminalInput(params),
    terminalResize: (params) => base.terminalResize(params),
    terminalInterrupt: (params) => base.terminalInterrupt(params),
    terminalKill: (params) => base.terminalKill(params),
    terminalSendContext: (params) => base.terminalSendContext(params),
    pkgCatalogProbe: (params) => base.pkgCatalogProbe(params),
    pkgRpc: (method, params) => base.pkgRpc(method, params),
    credentialsList: (params) => base.credentialsList(params),
    credentialsGet: (params) => base.credentialsGet(params),
    credentialsSave: (params) => base.credentialsSave(params),
    credentialsDelete: (params) => base.credentialsDelete(params),
    credentialsTest: (params) => base.credentialsTest(params),
    credentialsImportLegacy: (params) => base.credentialsImportLegacy(params),
    providerList: () => base.providerList(),
    providerReload: () => base.providerReload(),
    providerManifest: (params) => base.providerManifest(params),
    providerCatalog: (params) => base.providerCatalog(params),
    providerSubmit: (params) => base.providerSubmit(params),
    providerStatus: (params) => base.providerStatus(params),
    providerCancel: (params) => base.providerCancel(params)
  };
}
