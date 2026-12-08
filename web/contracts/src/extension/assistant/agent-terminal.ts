import type { AssistantWorldScopeSelection } from "../../canvas/assistant-world-authority.js";

/**
 * 统一 Herdr 嵌入式终端与 AI 能力中心目录契约
 * （change: 2026-11-21-unified-embedded-agent-terminal-and-hub）。
 *
 * 所有前端、宿主 HTTP/WS 桥与扩展共享本模块的稳定 DTO，不依赖实现细节。
 */

/** 能力中心内置目录工具标识；`"custom"` 表示用户自定义本机命令行。 */
export type AgentCatalogToolId =
  | "codex"
  | "claude"
  | "agy"
  | "opencode"
  | "codebuddy"
  | "dsh-tui"
  | "custom";

/** 内置目录（不含 custom）的固定顺序。 */
export const BUILTIN_AGENT_CATALOG_TOOL_IDS = [
  "codex",
  "claude",
  "agy",
  "opencode",
  "codebuddy",
  "dsh-tui",
] as const satisfies readonly Exclude<AgentCatalogToolId, "custom">[];

/** Provider 注入目标 CLI 时识别的上游协议族。 */
export type AgentProviderWireApi =
  | "openai-responses"
  | "anthropic-messages"
  | "chat-completions";

/** 工具二进制来源。 */
export type AgentToolBinarySource = "managed" | "local" | "none";

/** 工具安装进度状态（对齐 woohaa3-pkg）。 */
export type AgentToolInstallState =
  | "idle"
  | "installing"
  | "installed"
  | "failed";

/** 能力中心目录中单个本机 Agent 工具的聚合视图。 */
export type AgentCatalogEntry = {
  toolId: AgentCatalogToolId;
  /** 自定义工具的稳定 ID（内置工具可省略或等于 toolId）。 */
  id?: string;
  label: string;
  /** 仅面向自定义工具或用户命名；内置工具可与 label 一致。 */
  description?: string;
  /** 是否已在能力中心启用（缺省 true；停用后不再出现在节点助手选择器中）。 */
  enabled?: boolean;
  /** 是否可通过 woohaa3-pkg 一键锁定安装。 */
  installable: boolean;
  /** 本机探测到的可执行来源。 */
  binarySource: AgentToolBinarySource;
  /** 已就绪的可执行路径（仅展示/诊断，不暴露密钥）。 */
  binaryPath: string | null;
  version: string | null;
  /** 是否探测到本机已有登录态（如 ~/.codex/auth.json 等，绝不包含密钥正文）。 */
  authDetected: boolean;
  /** 是否支持用 LLM API Provider 凭据隔离注入启动。 */
  supportsProviderInjection: boolean;
  /** 本机探测到的可用模型列表（仅非敏感模型 ID，供节点选择器展示与 --model 透传）。 */
  models?: string[];
  /** 本机配置中的默认模型 ID（如有）。 */
  defaultModel?: string | null;
  /** 若为 custom 工具，保存的启动命令参数数组。 */
  customCommand?: string[];
  installState: AgentToolInstallState;
  installProgress?: number | null;
  installError?: string | null;
};

/** 单个具备 LLM 能力的已配置 Provider 对应的「一键启用助手」推荐项。 */
export type ProviderTerminalRecommendation = {
  serviceConnectionId: string;
  name: string;
  /** 已识别的 LLM 文本模型列表（去重）。 */
  llmModels: string[];
  /** 推荐默认使用的模型（如有）。 */
  defaultModel: string | null;
  /** 自动识别的上游协议族。 */
  wireApi: AgentProviderWireApi;
  /** 官方默认推荐的最强 TUI CLI。 */
  recommendedToolId: Exclude<AgentCatalogToolId, "custom">;
  /** 用户在高级设置中显式覆盖的 CLI（未设置时为 null）。 */
  overrideToolId: Exclude<AgentCatalogToolId, "custom"> | null;
  /** 实际生效的驱动 CLI（overrideToolId ?? recommendedToolId）。 */
  effectiveToolId: Exclude<AgentCatalogToolId, "custom">;
  /** 生效 CLI 是否已安装就绪。 */
  toolReady: boolean;
  /** 若尚未就绪，是否可通过一键启用自动安装。 */
  canOneClickInstall: boolean;
  /** Provider 自身凭据是否已配置齐全。 */
  credentialConfigured: boolean;
};

/** `GET /api/agent-catalog` 的权威快照。 */
export type AgentTerminalCatalogSnapshot = {
  /** 本机与目录工具清单（不含已删除项）。 */
  tools: AgentCatalogEntry[];
  /** 已保存的用户自定义本机 CLI 工具。 */
  customTools: AgentCatalogEntry[];
  /** 能力中心里具备 LLM 能力的 Provider 及其推荐引擎状态。 */
  providerRecommendations: ProviderTerminalRecommendation[];
  /** 当前仍存活的终端会话摘要。 */
  activeSessions: AgentTerminalSessionView[];
  /** `woohaa3-cli` 嵌入式终端运行时是否可用。 */
  runtimeAvailable: boolean;
  runtimeError?: string | null;
  observedAt: string;
};

/** 来自 Herdr OSC 7501 的标准化状态。 */
export type AgentTerminalOscState =
  | "idle"
  | "working"
  | "done"
  | "blocked"
  | "error";

/** blocked 细分原因（与 herdr-core status.rs 对齐）。 */
export type AgentTerminalBlockedKind = "permission" | "question" | "auth";

export type AgentTerminalStatus = {
  state: AgentTerminalOscState;
  kind?: AgentTerminalBlockedKind | null;
  progress?: number | null;
  app?: string;
  title?: string;
  msg?: string;
  updatedAt?: string;
};

export type AgentTerminalLifecycleState = "live" | "finished";

/** 单个 Herdr 嵌入式终端会话的稳定视图。 */
export type AgentTerminalSessionView = {
  sessionId: string;
  toolId: AgentCatalogToolId;
  title: string;
  state: AgentTerminalLifecycleState;
  status: AgentTerminalStatus | null;
  cols: number;
  rows: number;
  pid: number | null;
  exitCode: number | null;
  canvasId: string | null;
  /** 归属的画布节点 ID（节点级助手终端与该节点绑定）。 */
  nodeId: string | null;
  /** 若由 LLM Provider 注入启动，关联的 serviceConnectionId。 */
  serviceConnectionId: string | null;
  model: string | null;
  createdAt: string;
};

/** 创建嵌入式终端会话的请求载荷（`POST /api/agent-terminals`）。 */
export type CreateAgentTerminalRequest = {
  toolId: AgentCatalogToolId;
  title?: string;
  canvasId?: string;
  /** 归属的画布节点 ID；提供时与该节点绑定。 */
  nodeId?: string;
  /** 目标创作模式（用于宿主签发对应的 MCP 作用域与世界/组授权）。 */
  mode?: "model3d" | "text" | "world" | "canvas-group";
  /** 世界创作作用域（导演区或镜头）；提供时由宿主签发权威 `grant.world` 与租约。 */
  worldScope?: AssistantWorldScopeSelection;
  /** 导演区是否允许自动扩大空间范围（仅 `worldScope.kind === "scene-area"` 生效）。 */
  allowSceneAreaExpansion?: boolean;
  /** 节点对应的助手角色 ID（如 standard-agent-roles/model-author）。 */
  roleId?: string;
  /** 若使用已注册的自定义工具，传其稳定 ID。 */
  customToolId?: string;
  /** 若由已配置 Provider 驱动，传入其 serviceConnectionId；宿主在后端解析密钥，前端不传明文 Key。 */
  serviceConnectionId?: string;
  model?: string;
  /** 仅 `toolId === "custom"` 时必填（未提供 customToolId 时）。 */
  customCommand?: string[];
  cols?: number;
  rows?: number;
  /** 初始发送给终端的画布节点上下文与提示词（可选）。 */
  initialContext?: string;
  /** 发送 initialContext 后是否自动回车执行（默认 true）。 */
  submitInitialContext?: boolean;
  /** 附加参考画布节点 ID（例如图片转 3D 时的源图片节点）；宿主会将图片落入终端工作区目录并在上下文中给出本地路径。 */
  referenceNodeIds?: string[];
};

/** 向终端注入画布选区/素材上下文的请求（`POST /api/agent-terminals/:sessionId/context`）。 */
export type SendAgentTerminalContextRequest = {
  text: string;
  /** 默认 false：只粘贴到终端输入区，由创作者确认后再回车。 */
  submit?: boolean;
};

/** 终端 WebSocket：前端 → 本机宿主帧协议。 */
export type AgentTerminalWsClientFrame =
  | { type: "input"; dataBase64?: string; text?: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "interrupt" }
  | { type: "ping" };

/** 终端 WebSocket：本机宿主 → 前端帧协议。 */
export type AgentTerminalWsServerFrame =
  | {
      type: "first-paint";
      dataBase64: string;
      session: AgentTerminalSessionView;
    }
  | { type: "output"; seq: number; dataBase64: string }
  | { type: "status"; status: AgentTerminalStatus | null }
  | { type: "exit"; exitCode: number | null }
  | { type: "error"; code: string; message: string }
  | { type: "pong" };

/** 前端终端默认视觉主题模式（浅色贴合 DESIGN.md 工作台，支持切换暗色）。 */
export type AgentTerminalThemeMode = "light" | "dark";

/** 根据协议族返回官方默认推荐的最强 TUI CLI。 */
export function recommendedToolForWireApi(
  wireApi: AgentProviderWireApi,
): Exclude<AgentCatalogToolId, "custom"> {
  switch (wireApi) {
    case "openai-responses":
      return "codex";
    case "anthropic-messages":
      return "claude";
    case "chat-completions":
      return "opencode";
  }
}

/** 节点助手选择器中，指向嵌入式终端目录项的稳定 connectionId 前缀。 */
export const AGENT_TERMINAL_CONNECTION_PREFIX = "terminal:";

export type DecodedTerminalConnectionId =
  | { kind: "tool"; toolId: Exclude<AgentCatalogToolId, "custom"> }
  | { kind: "custom"; customToolId: string }
  | { kind: "provider"; serviceConnectionId: string; toolId: Exclude<AgentCatalogToolId, "custom"> };

/** 编码节点助手选择器中的嵌入式终端 connectionId。 */
export function encodeTerminalConnectionId(spec: DecodedTerminalConnectionId): string {
  switch (spec.kind) {
    case "tool":
      return `${AGENT_TERMINAL_CONNECTION_PREFIX}tool:${spec.toolId}`;
    case "custom":
      return `${AGENT_TERMINAL_CONNECTION_PREFIX}custom:${spec.customToolId}`;
    case "provider":
      return `${AGENT_TERMINAL_CONNECTION_PREFIX}provider:${spec.serviceConnectionId}:${spec.toolId}`;
  }
}

/** 解析节点助手选择器中的嵌入式终端 connectionId；非终端连接返回 null。 */
export function decodeTerminalConnectionId(connectionId: string): DecodedTerminalConnectionId | null {
  if (!connectionId.startsWith(AGENT_TERMINAL_CONNECTION_PREFIX)) return null;
  const rest = connectionId.slice(AGENT_TERMINAL_CONNECTION_PREFIX.length);
  if (rest.startsWith("tool:")) {
    const toolId = rest.slice("tool:".length) as Exclude<AgentCatalogToolId, "custom">;
    return (BUILTIN_AGENT_CATALOG_TOOL_IDS as readonly string[]).includes(toolId)
      ? { kind: "tool", toolId }
      : null;
  }
  if (rest.startsWith("custom:")) {
    const customToolId = rest.slice("custom:".length);
    return customToolId ? { kind: "custom", customToolId } : null;
  }
  if (rest.startsWith("provider:")) {
    const body = rest.slice("provider:".length);
    const sep = body.lastIndexOf(":");
    if (sep <= 0) return null;
    const serviceConnectionId = body.slice(0, sep);
    const toolId = body.slice(sep + 1) as Exclude<AgentCatalogToolId, "custom">;
    return serviceConnectionId && (BUILTIN_AGENT_CATALOG_TOOL_IDS as readonly string[]).includes(toolId)
      ? { kind: "provider", serviceConnectionId, toolId }
      : null;
  }
  return null;
}
