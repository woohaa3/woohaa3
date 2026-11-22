/**
 * 嵌入式 Agent 终端主题
 * （change: 2026-11-21-unified-embedded-agent-terminal-and-hub）。
 *
 * 浅色是默认模式：贴合 WooHaa3 创作工作台的纸感底色（`DESIGN.md` 的
 * `web-backdrop #f8f9f7` / `web-text-primary #30443a` / `interaction-accent #16846c`）。
 * 暗色是可切换模式：深苍绿背景，颜色仍取自 `app-theme.dark.json` 的同一族 token。
 *
 * 16 色 ANSI 调色板刻意保持低饱和度：终端是工作台里的一块屏幕，不应盖过画布。
 */
import type { ITheme } from "@xterm/xterm";
import type { AgentTerminalThemeMode } from "@woohaa3/contracts/extension";

export type { AgentTerminalThemeMode };

/** 用户主题偏好的持久化 key（浏览器本地，不入库）。 */
export const AGENT_TERMINAL_THEME_STORAGE_KEY = "woohaa3.agentTerminal.theme";

/** 默认主题模式：浅色。 */
export const AGENT_TERMINAL_DEFAULT_THEME_MODE: AgentTerminalThemeMode = "light";

/**
 * 浅色主题（默认）。颜色来自 `DESIGN.md` token：
 * `black`=web-text-primary、`white`=web-border、`brightBlack`=web-text-muted、
 * `red`=status-danger、`green`=interaction-accent、`yellow`=status-warning、
 * `blue`=status-info、`magenta`=node-image-foreground、`cyan`=node-model-foreground。
 * 亮色档位取同族 soft/tint token（DESIGN 未单列时取最接近的同族值）。
 */
export const AGENT_TERMINAL_LIGHT_THEME: ITheme = Object.freeze<ITheme>({
  background: "#f8f9f7",
  foreground: "#30443a",
  cursor: "#16846c",
  cursorAccent: "#ffffff",
  selectionBackground: "#d6ece2",
  selectionForeground: "#30443a",
  black: "#30443a",
  red: "#bb5464",
  green: "#16846c",
  yellow: "#a07627",
  blue: "#3b7299",
  magenta: "#a45378",
  cyan: "#247f71",
  white: "#e2e8e4",
  brightBlack: "#849188",
  brightRed: "#e0a7b0",
  brightGreen: "#238569",
  brightYellow: "#e7c98a",
  brightBlue: "#a9c9dd",
  brightMagenta: "#fbedf2",
  brightCyan: "#8fd3bf",
  brightWhite: "#ffffff"
});

/** 暗色主题：深苍绿背景，调色板取自 `app-theme.dark.json`。 */
export const AGENT_TERMINAL_DARK_THEME: ITheme = Object.freeze<ITheme>({
  background: "#141e1a",
  foreground: "#eaf1ed",
  cursor: "#8fd3bf",
  cursorAccent: "#141e1a",
  selectionBackground: "#234237",
  selectionForeground: "#eaf1ed",
  black: "#1b2420",
  red: "#d76d7c",
  green: "#2fb99b",
  yellow: "#d9a93f",
  blue: "#6aa6d6",
  magenta: "#d79ab8",
  cyan: "#4fa79b",
  white: "#cfdad4",
  brightBlack: "#93a69b",
  brightRed: "#e6a0aa",
  brightGreen: "#35a686",
  brightYellow: "#e7c98a",
  brightBlue: "#a9c9dd",
  brightMagenta: "#e0b7cd",
  brightCyan: "#8fd3bf",
  brightWhite: "#f5faf7"
});

/** 主题模式构建器：返回一份可安全交给 xterm 的主题副本。 */
export function createAgentTerminalTheme(mode: AgentTerminalThemeMode): ITheme {
  const source = mode === "dark" ? AGENT_TERMINAL_DARK_THEME : AGENT_TERMINAL_LIGHT_THEME;
  return { ...source };
}

/** 未知输入收窄为主题模式。 */
export function isAgentTerminalThemeMode(value: unknown): value is AgentTerminalThemeMode {
  return value === "light" || value === "dark";
}

type ReadableStorage = Pick<Storage, "getItem">;
type WritableStorage = Pick<Storage, "setItem">;

/**
 * 解析本地存储；隐私模式 / 禁用存储时返回 null 而不是抛错。
 */
function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** 读取用户主题偏好；缺失、非法或存储不可用时回退默认浅色。 */
export function readAgentTerminalThemeMode(storage?: ReadableStorage | null): AgentTerminalThemeMode {
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) return AGENT_TERMINAL_DEFAULT_THEME_MODE;
  try {
    const raw = target.getItem(AGENT_TERMINAL_THEME_STORAGE_KEY);
    return isAgentTerminalThemeMode(raw) ? raw : AGENT_TERMINAL_DEFAULT_THEME_MODE;
  } catch {
    return AGENT_TERMINAL_DEFAULT_THEME_MODE;
  }
}

/** 记住用户主题偏好；存储不可用时静默跳过（不阻断切换本身）。 */
export function writeAgentTerminalThemeMode(
  mode: AgentTerminalThemeMode,
  storage?: WritableStorage | null
): void {
  const target = storage === undefined ? defaultStorage() : storage;
  if (!target) return;
  try {
    target.setItem(AGENT_TERMINAL_THEME_STORAGE_KEY, mode);
  } catch {
    // 隐私模式 / 配额不足：主题切换照常生效，只是不跨会话记住。
  }
}
