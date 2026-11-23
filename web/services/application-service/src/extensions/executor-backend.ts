/**
 * 统一执行器客户端抽象（change: 2026-11-20-replace-legacy-executor-with-woohaa3-cli，任务 5.1 / 6.3）。
 *
 * 已硬切换至原生 `woohaa3-cli` daemon 的 JSON-RPC 2.0 单轨实现。
 */
import type { PreparedAgentRoleTurn } from "@woohaa3/contracts";
import { createCliExecutorClient, followCliTurn, type CliExecutorClientOptions } from "./cli-executor-client.js";

export type ExecutorBackendMode = "cli";

export type ProcessEnsureInput = {
  adapterId: string;
  owner: string;
  connectionId: string;
  requestId?: string;
  command: string;
  args?: readonly string[];
  cwd: string;
  env?: Record<string, string>;
  kind: "http" | "stdio";
  portMin?: number;
  portMax?: number;
  httpHeaders?: Record<string, string>;
};

export type ProcessHandleInfo = {
  key: string;
  adapterId: string;
  owner: string;
  connectionId: string;
  kind: "http" | "stdio";
  loopbackUrl: string | null;
  httpHeaders?: Record<string, string>;
  stdioPath: string | null;
  pid: number | undefined;
  startedAt: number;
};

export type ProcessRunRecord = {
  key: string;
  workspaceKey?: string;
  adapterId?: string;
  owner?: string;
  connectionId?: string;
  requestId?: string | null;
  kind?: string;
  loopbackUrl?: string | null;
  stdioPath?: string | null;
  pid?: number;
  status?: string;
  cursor?: number;
  startedAt?: number;
  updatedAt?: number;
  endedAt?: number;
};

export type TurnKind = "agent" | "generation";

export type TurnStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export type TurnError = { code: string; message: string };

export type RuntimeEvent = {
  cursor: number;
  turnId: string;
  type: string;
  payload?: unknown;
  at: string;
};

export type TurnRunInput = {
  /** 稳定回合身份；与 requestId 一起构成幂等身份。 */
  turnId: string;
  requestId: string;
  owner?: string;
  kind: TurnKind;
  executor?: string;
  prepared?: PreparedAgentRoleTurn;
  payload?: unknown;
  host?: { socketPath: string; token: string; workspaceKey: string; leaseId?: string };
  timeoutMs?: number;
};

export type TurnView = {
  turnId: string;
  requestId: string;
  kind: TurnKind;
  executor: string;
  status: TurnStatus;
  createdAt: string;
  updatedAt: string;
  cursor: number;
  result?: unknown;
  error?: TurnError;
  preparedHash?: string;
};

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
  "pkg.probeLocal",
  "pkg.catalogProbe"
] as const;

/** `terminal-v1` 方法。参数与结果均使用 camelCase，与 daemon serde 对齐。 */
export const TERMINAL_RPC_METHODS = [
  "terminal.create",
  "terminal.list",
  "terminal.get",
  "terminal.poll",
  "terminal.input",
  "terminal.resize",
  "terminal.interrupt",
  "terminal.kill",
  "terminal.sendContext"
] as const;

export type TerminalRpcMethod = (typeof TERMINAL_RPC_METHODS)[number];

export type TerminalCreateParams = {
  toolId: string;
  title?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  command?: readonly string[];
  canvasId?: string;
  nodeId?: string;
  serviceConnectionId?: string;
  model?: string;
  initialPrompt?: string;
  submitInitialPrompt?: boolean;
  mcp?: { name: string; url: string; bearerToken?: string };
  providerInjection?: {
    credentialId?: string;
    serviceConnectionId?: string;
    wireApi?: string;
    baseUrl?: string;
    apiKey?: string;
    model?: string;
  };
  enableOsc7501Hook?: boolean;
};

export type CliCredentialEndpoint = {
  protocol: string;
  baseUrl: string;
};

export type CliCredentialRecordView = {
  id: string;
  scope: "site" | "personal" | string;
  kind: string;
  providerId: string;
  name: string;
  endpoints: CliCredentialEndpoint[];
  defaultModel?: string;
  enabled: boolean;
  credentialConfigured: boolean;
  keyFingerprint?: string;
  maskedKey?: string;
  configRevision: number;
  credentialEpoch: number;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type CliCredentialSaveInput = {
  id: string;
  scope?: "site" | "personal";
  kind?: string;
  providerId?: string;
  name?: string;
  endpoints?: CliCredentialEndpoint[];
  defaultModel?: string;
  enabled?: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
  metadata?: Record<string, unknown>;
};

export type CliCredentialImportLegacyInput = {
  sourceId: string;
  sourceHash: string;
  overwriteExisting?: boolean;
  entries: CliCredentialSaveInput[];
};

export type CliCredentialImportLegacyResult = {
  imported: number;
  skipped: number;
  alreadyMigrated: boolean;
};

export type CliProviderPluginDescriptor = {
  extension_id: string;
  version: string;
  runtime: string;
  entry: string;
  revision: string;
  config_prefix: string;
};

export type TerminalPollParams = {
  sessionId: string;
  cursor?: number;
  includeFirstPaint?: boolean;
  waitMs?: number;
};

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
  shutdown(): Promise<{ shuttingDown?: true; ok?: boolean }>;
  workspaceRpc<T = unknown>(method: WorkspaceRpcMethod | string, params?: unknown): Promise<T>;
  pkgRpc<T = unknown>(method: PkgRpcMethod | string, params?: unknown): Promise<T>;
  terminalCreate(params: TerminalCreateParams): Promise<Record<string, unknown>>;
  terminalList(params?: { includeFinished?: boolean }): Promise<{ sessions: Record<string, unknown>[] }>;
  terminalGet(params: { sessionId: string; screenLines?: number }): Promise<Record<string, unknown>>;
  terminalPoll(params: TerminalPollParams): Promise<Record<string, unknown>>;
  terminalInput(params: { sessionId: string; dataBase64?: string; text?: string }): Promise<{ ok: true }>;
  terminalResize(params: { sessionId: string; cols: number; rows: number }): Promise<Record<string, unknown>>;
  terminalInterrupt(params: { sessionId: string }): Promise<Record<string, unknown>>;
  terminalKill(params: { sessionId: string }): Promise<Record<string, unknown>>;
  terminalSendContext(params: { sessionId: string; text: string; submit?: boolean }): Promise<{ ok: true }>;
  pkgCatalogProbe(params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  credentialsList(params?: { scope?: string; providerId?: string; includeDisabled?: boolean }): Promise<{ credentials: CliCredentialRecordView[] }>;
  credentialsGet(params: { id?: string; providerId?: string; scope?: string }): Promise<{ credential: CliCredentialRecordView | null }>;
  credentialsSave(params: CliCredentialSaveInput): Promise<{ credential: CliCredentialRecordView }>;
  credentialsDelete(params: { id: string }): Promise<{ deleted: boolean }>;
  credentialsTest(params: { id: string; protocol?: string; baseUrl?: string }): Promise<{ ok: boolean; status?: number; modelCount?: number; message: string }>;
  credentialsImportLegacy(params: CliCredentialImportLegacyInput): Promise<CliCredentialImportLegacyResult>;
  providerList(): Promise<{ providers: CliProviderPluginDescriptor[] }>;
  providerReload(): Promise<{ providers: CliProviderPluginDescriptor[] }>;
  providerManifest(params: { provider: string }): Promise<Record<string, unknown>>;
  providerCatalog(params: { provider: string; credentialId?: string; config?: Record<string, unknown> }): Promise<Record<string, unknown>>;
  providerSubmit(params: { provider: string; jobId?: string; credentialId?: string; config?: Record<string, unknown>; request: Record<string, unknown> }): Promise<Record<string, unknown>>;
  providerStatus(params: { provider?: string; jobId?: string; operation?: string; credentialId?: string; config?: Record<string, unknown> }): Promise<Record<string, unknown>>;
  providerCancel(params: { provider: string; operation: string; credentialId?: string; config?: Record<string, unknown> }): Promise<Record<string, unknown>>;
};

export type UnifiedExecutorClientOptions = CliExecutorClientOptions & {
  backend?: ExecutorBackendMode;
};

/**
 * 解析执行器后端模式；当前仅支持原生 `woohaa3-cli` 单轨后端。
 */
export function resolveExecutorBackend(
  _env: Record<string, string | undefined> = process.env
): ExecutorBackendMode {
  return "cli";
}

export function createUnifiedExecutorClient(
  options: UnifiedExecutorClientOptions,
  _env: Record<string, string | undefined> = process.env
): UnifiedExecutorClient {
  return createCliExecutorClient(options);
}

export function followUnifiedTurn(
  client: UnifiedExecutorClient,
  turnId: string,
  input: FollowTurnInput = {}
): Promise<UnifiedTurnView | null> {
  return followCliTurn(client, turnId, input);
}
