/**
 * `agent-terminal` 插件模块的公共入口
 * （change: 2026-11-21-unified-embedded-agent-terminal-and-hub）。
 *
 * 只导出这块终端所需的主题、聚焦守卫、宿主桥客户端与 React 组件；画布集成面另行装配。
 */
export {
  createAgentTerminalTheme,
  isAgentTerminalThemeMode,
  readAgentTerminalThemeMode,
  writeAgentTerminalThemeMode,
  AGENT_TERMINAL_DARK_THEME,
  AGENT_TERMINAL_DEFAULT_THEME_MODE,
  AGENT_TERMINAL_LIGHT_THEME,
  AGENT_TERMINAL_THEME_STORAGE_KEY,
  type AgentTerminalThemeMode
} from "./terminal-theme.js";

export {
  shouldBlockCanvasShortcut,
  useTerminalFocusGuard,
  type CanvasShortcutEventLike,
  type TerminalFocusGuardOptions
} from "./use-terminal-focus-guard.js";

export {
  AgentTerminalWsClient,
  buildAgentTerminalWsUrl,
  decodeBase64,
  encodeAgentTerminalInputFrame,
  encodeBase64,
  parseAgentTerminalServerFrame,
  type AgentTerminalWebSocketFactory,
  type AgentTerminalWebSocketLike,
  type AgentTerminalWsClientOptions,
  type AgentTerminalWsHandlers,
  type AgentTerminalWsReconnectEvent
} from "./terminal-ws-client.js";

export {
  EmbeddedAgentTerminal,
  AGENT_TERMINAL_RESIZE_DEBOUNCE_MS,
  loadAgentTerminalXtermModules,
  type AgentTerminalXtermLoader,
  type AgentTerminalXtermModules,
  type EmbeddedAgentTerminalProps
} from "./embedded-terminal.js";
