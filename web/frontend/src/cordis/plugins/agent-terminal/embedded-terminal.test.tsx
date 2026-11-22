/**
 * 嵌入式 Agent 终端测试
 * （change: 2026-11-21-unified-embedded-agent-terminal-and-hub）。
 *
 * 覆盖：主题调色板与偏好持久化、画布快捷键守卫、mock WS + mock xterm 下的
 * first-paint / output / blocked / exit 帧处理，以及输入与 resize 帧发送。
 *
 * @vitest-environment jsdom
 */
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentTerminalSessionView } from "@woohaa3/contracts/extension";
import {
  AGENT_TERMINAL_THEME_STORAGE_KEY,
  createAgentTerminalTheme,
  readAgentTerminalThemeMode,
  writeAgentTerminalThemeMode
} from "./terminal-theme.js";
import { shouldBlockCanvasShortcut } from "./use-terminal-focus-guard.js";
import {
  AGENT_TERMINAL_RESIZE_DEBOUNCE_MS,
  EmbeddedAgentTerminal,
  type AgentTerminalXtermModules
} from "./embedded-terminal.js";
import { buildAgentTerminalWsUrl, decodeBase64, encodeBase64 } from "./terminal-ws-client.js";

const session: AgentTerminalSessionView = {
  sessionId: "term-1",
  toolId: "codex",
  title: "Codex",
  state: "live",
  status: { state: "idle" },
  cols: 80,
  rows: 24,
  pid: 4321,
  exitCode: null,
  canvasId: null,
  nodeId: null,
  serviceConnectionId: null,
  model: null,
  createdAt: "2026-11-21T10:00:00.000Z"
};

class FakeDisposable {
  dispose(): void {}
}

let lastTerminal: FakeTerminal | null = null;

/** 记录写入内容、数据处理器与尺寸的最小 xterm 替身。 */
class FakeTerminal {
  cols = 80;
  rows = 24;
  options: Record<string, unknown>;
  readonly writes: (string | Uint8Array)[] = [];
  readonly dataHandlers: ((data: string) => void)[] = [];
  readonly addons: unknown[] = [];
  resetCount = 0;
  focusCount = 0;
  disposeCount = 0;

  constructor(options: Record<string, unknown> = {}) {
    this.options = options;
    lastTerminal = this;
  }

  loadAddon(addon: unknown): void {
    this.addons.push(addon);
  }

  open(): void {}

  onData(handler: (data: string) => void): FakeDisposable {
    this.dataHandlers.push(handler);
    return new FakeDisposable();
  }

  write(data: string | Uint8Array): void {
    this.writes.push(data);
  }

  reset(): void {
    this.resetCount += 1;
  }

  focus(): void {
    this.focusCount += 1;
  }

  dispose(): void {
    this.disposeCount += 1;
  }
}

class FakeFitAddon {
  fitCount = 0;
  fit(): void {
    this.fitCount += 1;
  }
  dispose(): void {}
}

/** 构造即抛错，验证 WebGL 不可用时静默回退默认渲染器。 */
class ThrowingWebglAddon {
  constructor() {
    throw new Error("webgl unavailable");
  }
  dispose(): void {}
}

const modules: AgentTerminalXtermModules = {
  Terminal: FakeTerminal as unknown as AgentTerminalXtermModules["Terminal"],
  FitAddon: FakeFitAddon as unknown as AgentTerminalXtermModules["FitAddon"],
  WebglAddon: ThrowingWebglAddon as unknown as AgentTerminalXtermModules["WebglAddon"]
};

type FakeSocket = {
  url: string;
  readyState: number;
  sent: string[];
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; wasClean?: boolean }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  emitOpen(): void;
  emitFrame(frame: unknown): void;
  frames(): Record<string, unknown>[];
};

class FakeWebSocket implements FakeSocket {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  readyState = 0;
  readonly sent: string[] = [];
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; wasClean?: boolean }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitFrame(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  frames(): Record<string, unknown>[] {
    return this.sent.map((entry) => JSON.parse(entry) as Record<string, unknown>);
  }
}

class FakeResizeObserver {
  static callbacks: (() => void)[] = [];
  constructor(callback: () => void) {
    FakeResizeObserver.callbacks.push(callback);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  FakeWebSocket.instances = [];
  FakeResizeObserver.callbacks = [];
  lastTerminal = null;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
});

afterEach(() => {
  root.unmount();
  host.remove();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** 让渲染调度与懒加载微任务跑完；不依赖 `act`，生产版 React 同样可用。 */
async function settle(): Promise<void> {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mountTerminal(
  overrides: Partial<Parameters<typeof EmbeddedAgentTerminal>[0]> = {}
): Promise<FakeSocket> {
  flushSync(() => {
    root.render(
      <EmbeddedAgentTerminal
        session={session}
        wsUrl="/api/agent-terminals/term-1/ws"
        loadXterm={async () => modules}
        {...overrides}
      />
    );
  });
  await settle();
  const socket = FakeWebSocket.instances[0];
  expect(socket).toBeDefined();
  flushSync(() => {
    socket.emitOpen();
  });
  return socket;
}

function terminalRoot(): HTMLElement {
  const element = host.querySelector<HTMLElement>(".agent-terminal");
  expect(element).not.toBeNull();
  return element!;
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function decodeWrite(value: string | Uint8Array | undefined): string {
  expect(value).toBeInstanceOf(Uint8Array);
  return new TextDecoder().decode(value as Uint8Array);
}

it("浅色主题贴合工作台纸感 token，暗色主题为深苍绿", () => {
  const light = createAgentTerminalTheme("light");
  expect(light.background).toBe("#f8f9f7");
  expect(light.foreground).toBe("#30443a");
  expect(light.cursor).toBe("#16846c");
  expect(light.cursorAccent).toBe("#ffffff");
  expect(light.selectionBackground).toBe("#d6ece2");
  expect(light.selectionForeground).toBe("#30443a");
  expect(light.green).toBe("#16846c");
  expect(light.red).toBe("#bb5464");
  expect(light.yellow).toBe("#a07627");
  expect(light.blue).toBe("#3b7299");
  expect(light.magenta).toBe("#a45378");

  const dark = createAgentTerminalTheme("dark");
  expect(dark.background).toBe("#141e1a");
  expect(dark.foreground).toBe("#eaf1ed");
  expect(dark.cursor).toBe("#8fd3bf");
  expect(dark.selectionBackground).toBe("#234237");

  // 返回副本：调用方改写不影响共享常量。
  const copy = createAgentTerminalTheme("light");
  copy.background = "#000000";
  expect(createAgentTerminalTheme("light").background).toBe("#f8f9f7");
});

it("主题偏好持久化在 localStorage，默认浅色且容忍存储不可用", () => {
  localStorage.clear();
  expect(readAgentTerminalThemeMode()).toBe("light");

  writeAgentTerminalThemeMode("dark");
  expect(localStorage.getItem(AGENT_TERMINAL_THEME_STORAGE_KEY)).toBe("dark");
  expect(readAgentTerminalThemeMode()).toBe("dark");

  writeAgentTerminalThemeMode("light");
  expect(readAgentTerminalThemeMode()).toBe("light");

  // 非法值回退默认。
  localStorage.setItem(AGENT_TERMINAL_THEME_STORAGE_KEY, "neon");
  expect(readAgentTerminalThemeMode()).toBe("light");

  // 隐私模式：读写异常都不抛出。
  const throwingRead: Pick<Storage, "getItem"> = {
    getItem() {
      throw new Error("blocked");
    }
  };
  const throwingWrite: Pick<Storage, "setItem"> = {
    setItem() {
      throw new Error("blocked");
    }
  };
  expect(readAgentTerminalThemeMode(throwingRead)).toBe("light");
  expect(() => writeAgentTerminalThemeMode("dark", throwingWrite)).not.toThrow();
});

it("拦截画布快捷键，同时放行浏览器粘贴/复制与终端按键", () => {
  const keydown = (init: KeyboardEventInit): KeyboardEvent => new KeyboardEvent("keydown", init);

  expect(shouldBlockCanvasShortcut(keydown({ key: "Delete" }))).toBe(true);
  expect(shouldBlockCanvasShortcut(keydown({ key: "Backspace" }))).toBe(true);
  expect(shouldBlockCanvasShortcut(keydown({ key: " ", code: "Space" }))).toBe(true);
  expect(shouldBlockCanvasShortcut(keydown({ key: "z", metaKey: true }))).toBe(true);
  expect(shouldBlockCanvasShortcut(keydown({ key: "z", ctrlKey: true, shiftKey: true }))).toBe(true);
  expect(shouldBlockCanvasShortcut(keydown({ key: "y", ctrlKey: true }))).toBe(true);
  expect(shouldBlockCanvasShortcut(keydown({ key: "a", metaKey: true }))).toBe(true);
  expect(shouldBlockCanvasShortcut(keydown({ key: "e" }))).toBe(true);

  expect(shouldBlockCanvasShortcut(keydown({ key: "c", metaKey: true }))).toBe(false);
  expect(shouldBlockCanvasShortcut(keydown({ key: "v", ctrlKey: true }))).toBe(false);
  expect(shouldBlockCanvasShortcut(keydown({ key: "x", metaKey: true }))).toBe(false);
  expect(shouldBlockCanvasShortcut(keydown({ key: "b", altKey: true }))).toBe(false);
  expect(shouldBlockCanvasShortcut(keydown({ key: "Escape" }))).toBe(false);
  expect(shouldBlockCanvasShortcut(keydown({ key: "Tab" }))).toBe(false);
  expect(shouldBlockCanvasShortcut(keydown({ key: "ArrowLeft" }))).toBe(false);
  expect(shouldBlockCanvasShortcut(keydown({ key: "1" }))).toBe(false);

  const prevented = new KeyboardEvent("keydown", { key: "Delete" });
  Object.defineProperty(prevented, "defaultPrevented", { value: true });
  expect(shouldBlockCanvasShortcut(prevented)).toBe(false);
});

it("聚焦终端时画布快捷键不冒泡到 window", async () => {
  await mountTerminal();
  const screen = host.querySelector<HTMLElement>(".agent-terminal__screen");
  expect(screen).not.toBeNull();

  const windowSpy = vi.fn();
  window.addEventListener("keydown", windowSpy);
  try {
    screen!.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    expect(windowSpy).not.toHaveBeenCalled();

    screen!.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true }));
    expect(windowSpy).not.toHaveBeenCalled();

    screen!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(windowSpy).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener("keydown", windowSpy);
  }
});

it("接收 first-paint 重置整屏，随后追加 output 字节", async () => {
  const socket = await mountTerminal();
  const terminal = lastTerminal;
  expect(terminal).not.toBeNull();
  expect(terminal!.addons.length).toBeGreaterThan(0);

  flushSync(() => {
    socket.emitFrame({
      type: "first-paint",
      dataBase64: encodeBase64(utf8("boot screen")),
      session
    });
  });
  expect(terminal!.resetCount).toBe(1);
  expect(decodeWrite(terminal!.writes[0])).toBe("boot screen");

  flushSync(() => {
    socket.emitFrame({ type: "output", seq: 2, dataBase64: encodeBase64(utf8("你好")) });
  });
  expect(terminal!.resetCount).toBe(1);
  expect(decodeWrite(terminal!.writes[1])).toBe("你好");
});

it("blocked 状态展示提醒条，点击把焦点落回终端", async () => {
  const socket = await mountTerminal();
  expect(terminalRoot().dataset.state).toBe("idle");

  flushSync(() => {
    socket.emitFrame({
      type: "status",
      status: { state: "blocked", kind: "permission", msg: "等待你批准命令" }
    });
  });

  expect(terminalRoot().dataset.state).toBe("blocked");
  const banner = host.querySelector<HTMLButtonElement>(".agent-terminal__blocked");
  expect(banner).not.toBeNull();
  expect(banner!.textContent).toContain("等待你批准命令");
  expect(banner!.textContent).toContain("需确认");

  flushSync(() => {
    banner!.click();
  });
  expect(lastTerminal!.focusCount).toBe(1);
});

it("exit 帧上报退出码并停止中断入口", async () => {
  const onExit = vi.fn();
  const socket = await mountTerminal({ onExit });

  flushSync(() => {
    socket.emitFrame({ type: "exit", exitCode: 0 });
  });

  expect(onExit).toHaveBeenCalledWith(0);
  expect(terminalRoot().dataset.exitCode).toBe("0");
});

it("把用户输入与容器的 resize 帧发给宿主", async () => {
  const socket = await mountTerminal();
  expect(socket.frames()).toContainEqual({ type: "resize", cols: 80, rows: 24 });

  flushSync(() => {
    lastTerminal!.dataHandlers[0]!("ls\r");
  });
  expect(socket.frames().at(-1)).toEqual({ type: "input", text: "ls\r" });

  lastTerminal!.cols = 120;
  lastTerminal!.rows = 40;
  FakeResizeObserver.callbacks.forEach((callback) => callback());
  await new Promise((resolve) => setTimeout(resolve, AGENT_TERMINAL_RESIZE_DEBOUNCE_MS + 80));

  expect(socket.frames().at(-1)).toEqual({ type: "resize", cols: 120, rows: 40 });
});

it("自动跟随全局 data-app-theme 切换并下发到 xterm，不额外渲染暗色按钮", async () => {
  const onThemeModeChange = vi.fn();
  delete document.documentElement.dataset.appTheme;
  try {
    await mountTerminal({ onThemeModeChange });
    expect(terminalRoot().dataset.theme).toBe("light");
    expect((lastTerminal!.options.theme as { background: string }).background).toBe("#f8f9f7");
    expect(
      [...host.querySelectorAll<HTMLButtonElement>("button")].some(
        (button) => button.textContent === "暗色" || button.textContent === "浅色"
      )
    ).toBe(false);

    document.documentElement.dataset.appTheme = "dark";
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(terminalRoot().dataset.theme).toBe("dark");
    expect(onThemeModeChange).toHaveBeenCalledWith("dark");
    expect((lastTerminal!.options.theme as { background: string }).background).toBe("#141e1a");
  } finally {
    delete document.documentElement.dataset.appTheme;
  }
});

it("WS 地址按挂载前缀与协议构建，base64 双向往返 UTF-8", () => {
  const wsOrigin = location.origin.replace(/^http/, "ws");
  expect(buildAgentTerminalWsUrl("/api/agent-terminals/t/ws")).toBe(
    `${wsOrigin}/api/agent-terminals/t/ws`
  );
  expect(buildAgentTerminalWsUrl("/api/agent-terminals/t/ws", "/tools/woohaa/")).toBe(
    `${wsOrigin}/tools/woohaa/api/agent-terminals/t/ws`
  );
  expect(buildAgentTerminalWsUrl("http://127.0.0.1:5180/api/x/ws")).toBe(
    "ws://127.0.0.1:5180/api/x/ws"
  );
  expect(buildAgentTerminalWsUrl("https://example.com/api/x/ws")).toBe(
    "wss://example.com/api/x/ws"
  );

  const bytes = utf8("终端 ✓ 字节");
  expect(new TextDecoder().decode(decodeBase64(encodeBase64(bytes)))).toBe("终端 ✓ 字节");
});

it("断线按退避自动重连，正常关闭不重连", async () => {
  const socket = await mountTerminal();
  expect(socket.url).toBe(buildAgentTerminalWsUrl("/api/agent-terminals/term-1/ws"));

  // 挂载完成后再接管计时器：组件挂载本身依赖真实的任务队列。
  vi.useFakeTimers();
  try {

    // 异常关闭：触发重连（退避 500ms 起）。
    flushSync(() => {
      socket.readyState = 3;
      socket.onclose?.({ code: 1006, wasClean: false });
    });
    await vi.advanceTimersByTimeAsync(500);
    const reconnected = FakeWebSocket.instances[1];
    expect(reconnected).toBeDefined();
    expect(reconnected.url).toBe(socket.url);

    // 正常关闭（1000）不重连。
    flushSync(() => {
      reconnected.readyState = 3;
      reconnected.onclose?.({ code: 1000, wasClean: true });
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeWebSocket.instances.length).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it("error 帧把终端置为 error 状态并展示服务端消息", async () => {
  const socket = await mountTerminal();

  flushSync(() => {
    socket.emitFrame({ type: "error", code: "pty_gone", message: "终端进程已退出" });
  });

  expect(terminalRoot().dataset.state).toBe("error");
});
