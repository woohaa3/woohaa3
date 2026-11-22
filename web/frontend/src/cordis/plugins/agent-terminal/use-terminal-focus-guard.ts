/**
 * 终端聚焦守卫
 * （change: 2026-11-21-unified-embedded-agent-terminal-and-hub）。
 *
 * 终端是画布页里的一个输入面：焦点在终端里时，`Delete`、`Space`、`Mod+Z`、单字母工具
 * 热键必须只服务终端，不能冒泡到 `window` / `document` 触发画布删除、平移、撤销或切换工具。
 *
 * 监听挂在**终端容器**上、走默认的冒泡阶段，而不是 `window` 捕获阶段：
 * xterm 的按键处理器挂在容器内部的可编辑元素上，捕获阶段 `stopPropagation` 会在 xterm
 * 收到按键之前截断事件，等于让终端打不了字。冒泡阶段在容器处截断，终端已经处理完按键，
 * 画布全局快捷键（挂在更外层）则被挡住。
 *
 * 只 `stopPropagation`、不 `preventDefault`：浏览器粘贴/复制、输入法、终端自身的按键
 * 与默认行为全部保留。
 */
import { useEffect, type RefObject } from "react";

/** 画布用 Mod 组合的动作键（撤销/重做/全选）。 */
const CANVAS_MODIFIER_KEYS = new Set(["z", "y", "a"]);

/** 浏览器粘贴、复制、剪切必须放行（终端与编辑器都要用）。 */
const BROWSER_CLIPBOARD_KEYS = new Set(["c", "v", "x"]);

/** 无修饰键时属于画布导航/手势的按键。 */
const CANVAS_BARE_KEYS = new Set(["Delete", "Backspace", "Space", " "]);

const SINGLE_LETTER_PATTERN = /^[a-zA-Z]$/;

/**
 * 判断按键是否应被终端容器拦下，避免触发画布全局快捷键。纯函数，无 DOM 副作用。
 *
 * 结构类型而非 `KeyboardEvent`：Renderer 外的纯逻辑测试不必构造真实 DOM 事件；
 * 真实 `KeyboardEvent` 天然满足该结构。
 */
export type CanvasShortcutEventLike = {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  defaultPrevented?: boolean;
};

export function shouldBlockCanvasShortcut(event: CanvasShortcutEventLike): boolean {
  if (event.defaultPrevented === true) return false;
  const key = typeof event.key === "string" ? event.key : "";
  if (key === "") return false;

  const lower = key.length === 1 ? key.toLowerCase() : key;
  const mod = event.ctrlKey || event.metaKey;

  // Alt/Option 组合属于终端自己的 meta 序列（如 Alt+B 退格一个单词），一律放行。
  if (event.altKey === true) return false;

  if (mod) {
    // 复制/粘贴/剪切留给浏览器与终端；其余 Mod 字母只有画布动作才拦。
    if (!event.shiftKey && BROWSER_CLIPBOARD_KEYS.has(lower)) return false;
    return CANVAS_MODIFIER_KEYS.has(lower);
  }

  // 无修饰键：删除/退格/空格与单字母工具热键都属于画布。
  if (CANVAS_BARE_KEYS.has(key)) return true;
  return SINGLE_LETTER_PATTERN.test(key);
}

export type TerminalFocusGuardOptions = {
  /** 关闭守卫（例如终端被禁用时）。默认开启。 */
  enabled?: boolean;
  /** 目标命中该选择器时不拦截（例如状态栏按钮自己的快捷键语义）。 */
  allowSelector?: string;
};

/**
 * 在终端容器处于焦点路径时拦截画布快捷键冒泡。
 *
 * 返回守卫是否已绑定，便于组件联动（当前实现只从 effect 内绑定，无外部依赖）。
 */
export function useTerminalFocusGuard(
  containerRef: RefObject<HTMLElement | null>,
  options: TerminalFocusGuardOptions = {}
): void {
  const { enabled = true, allowSelector } = options;

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !enabled) return;

    const onKeyDown = (event: KeyboardEvent): void => {
      if (allowSelector) {
        const target = event.target as Element | null;
        if (target && typeof target.closest === "function" && target.closest(allowSelector)) return;
      }
      if (!shouldBlockCanvasShortcut(event)) return;
      event.stopPropagation();
    };

    container.addEventListener("keydown", onKeyDown);
    return () => container.removeEventListener("keydown", onKeyDown);
  }, [containerRef, enabled, allowSelector]);
}
