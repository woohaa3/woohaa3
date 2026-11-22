/**
 * 嵌入式终端 WebSocket 客户端
 * （change: 2026-11-21-unified-embedded-agent-terminal-and-hub）。
 *
 * 对接 `woohaa3-cli` 的宿主桥：`/api/agent-terminals/:sessionId/ws`（协议见
 * `woohaa3-cli/docs/protocols/terminal-v1.md` 第 4 节）。帧是 JSON 文本帧，终端字节走
 * base64，双向编解码只用纯浏览器 API（`TextEncoder` / `btoa` / `atob`），不依赖 Node `Buffer`。
 *
 * 重连策略：仅「非正常关闭且未 `dispose`」时按指数退避重连，重连成功后宿主会重新下发
 * `first-paint`，终端据此整屏重绘。
 */
import type {
  AgentTerminalSessionView,
  AgentTerminalStatus,
  AgentTerminalWsClientFrame,
  AgentTerminalWsServerFrame
} from "@woohaa3/contracts/extension";

/** 宿主桥期望的最小 WebSocket 形状（测试可注入替身）。 */
export type AgentTerminalWebSocketLike = {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; wasClean?: boolean }) => void) | null;
  onerror: ((event: unknown) => void) | null;
};

export type AgentTerminalWebSocketFactory = (url: string) => AgentTerminalWebSocketLike;

export type AgentTerminalWsReconnectEvent = {
  code: number;
  wasClean: boolean;
  willReconnect: boolean;
  attempt: number;
};

export type AgentTerminalWsHandlers = {
  onOpen?: () => void;
  /** 首帧重绘：整屏 ANSI 字节 + 当时会话快照。 */
  onFirstPaint?: (bytes: Uint8Array, session: AgentTerminalSessionView) => void;
  onOutput?: (bytes: Uint8Array, seq: number) => void;
  onStatus?: (status: AgentTerminalStatus | null) => void;
  onExit?: (exitCode: number | null) => void;
  onError?: (code: string, message: string) => void;
  onClose?: (event: AgentTerminalWsReconnectEvent) => void;
};

/** 定时器句柄与函数面：默认在调用时解析 `globalThis`，测试替换全局计时器后依然生效。 */
export type AgentTerminalTimerHandle = ReturnType<typeof setTimeout>;
export type AgentTerminalIntervalHandle = ReturnType<typeof setInterval>;

export type AgentTerminalWsClientOptions = {
  /** 逻辑路径（`/api/agent-terminals/:id/ws`）或完整 `http(s)/ws(s)` 地址。 */
  url: string;
  /** 应用挂载前缀（如 `/tools/woohaa`），只对逻辑路径生效。 */
  basePath?: string;
  handlers?: AgentTerminalWsHandlers;
  /** 测试注入；缺省在连接时取 `globalThis.WebSocket`。 */
  webSocket?: AgentTerminalWebSocketFactory;
  maxRetries?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  /** 心跳间隔；<=0 关闭。 */
  pingIntervalMs?: number;
  setTimeoutFn?: (handler: () => void, timeout: number) => AgentTerminalTimerHandle;
  clearTimeoutFn?: (handle: AgentTerminalTimerHandle) => void;
  setIntervalFn?: (handler: () => void, timeout: number) => AgentTerminalIntervalHandle;
  clearIntervalFn?: (handle: AgentTerminalIntervalHandle) => void;
};

const OPEN = 1;
const CLOSED = 3;

const DEFAULT_MAX_RETRIES = 6;
const DEFAULT_INITIAL_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 8_000;

/** 协议允许的尺寸范围（`terminal-v1` 3.6）。 */
const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;

/** 正常关闭（1000）与主动离开（1001）不重连。 */
function isAbnormalClose(code: number): boolean {
  return code !== 1000 && code !== 1001;
}

/** 逻辑路径 / 完整地址 → ws(s) 地址，带挂载前缀与协议降级。 */
export function buildAgentTerminalWsUrl(path: string, basePath?: string): string {
  const target = typeof path === "string" ? path.trim() : "";
  if (target === "") throw new Error("终端 WebSocket 地址为空");
  if (/^wss?:\/\//i.test(target)) return target;
  if (/^https?:\/\//i.test(target)) return target.replace(/^http/i, "ws");

  const logical = target.startsWith("/") ? target : `/${target}`;
  const prefix = normalizeBasePathPrefix(basePath);
  const publicPath = prefix === "" ? logical : `${prefix}${logical}`;
  const origin = resolveOrigin();
  return origin === "" ? publicPath : `${origin.replace(/^http/i, "ws")}${publicPath}`;
}

function normalizeBasePathPrefix(basePath?: string): string {
  if (typeof basePath !== "string") return "";
  const trimmed = basePath.trim().replace(/\/+$/, "");
  if (trimmed === "" || trimmed === "/") return "";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function resolveOrigin(): string {
  try {
    if (typeof location !== "undefined" && typeof location.origin === "string") {
      return location.origin === "null" ? "" : location.origin;
    }
  } catch {
    return "";
  }
  return "";
}

/** UTF-8 文本 → base64。 */
export function encodeBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return globalThis.btoa(binary);
}

/** base64 → 原始字节。 */
export function decodeBase64(value: string): Uint8Array {
  const binary = globalThis.atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** 键盘输入 / 粘贴文本 → `input` 帧（字符串走 `text`，原始字节走 `dataBase64`）。 */
export function encodeAgentTerminalInputFrame(
  textOrBytes: string | Uint8Array
): AgentTerminalWsClientFrame {
  if (typeof textOrBytes === "string") return { type: "input", text: textOrBytes };
  return { type: "input", dataBase64: encodeBase64(textOrBytes) };
}

/** 解析宿主下发的 JSON 文本帧；非法 / 未知帧返回 null。 */
export function parseAgentTerminalServerFrame(raw: unknown): AgentTerminalWsServerFrame | null {
  let text: string;
  if (typeof raw === "string") text = raw;
  else if (raw instanceof ArrayBuffer) text = new TextDecoder().decode(new Uint8Array(raw));
  else if (ArrayBuffer.isView(raw)) {
    const view = raw as ArrayBufferView;
    text = new TextDecoder().decode(
      new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
    );
  } else return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const type = (parsed as { type?: unknown }).type;
  if (typeof type !== "string") return null;
  switch (type) {
    case "first-paint":
    case "output":
    case "status":
    case "exit":
    case "error":
    case "pong":
      return parsed as AgentTerminalWsServerFrame;
    default:
      return null;
  }
}

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** 解析默认 WebSocket 工厂；环境不支持时返回 null。 */
function resolveGlobalWebSocketFactory(): AgentTerminalWebSocketFactory | null {
  const ctor = (globalThis as { WebSocket?: new (url: string) => AgentTerminalWebSocketLike })
    .WebSocket;
  if (typeof ctor !== "function") return null;
  const Resolved = ctor;
  return (url: string) => new Resolved(url);
}

export class AgentTerminalWsClient {
  readonly url: string;

  private readonly handlers: AgentTerminalWsHandlers;
  private readonly factory: AgentTerminalWebSocketFactory | null;
  private readonly maxRetries: number;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly pingIntervalMs: number;
  private readonly setTimeoutFn: NonNullable<AgentTerminalWsClientOptions["setTimeoutFn"]>;
  private readonly clearTimeoutFn: NonNullable<AgentTerminalWsClientOptions["clearTimeoutFn"]>;
  private readonly setIntervalFn: NonNullable<AgentTerminalWsClientOptions["setIntervalFn"]>;
  private readonly clearIntervalFn: NonNullable<AgentTerminalWsClientOptions["clearIntervalFn"]>;

  private socket: AgentTerminalWebSocketLike | null = null;
  private disposed = false;
  private attempt = 0;
  private reconnectTimer: AgentTerminalTimerHandle | null = null;
  private pingTimer: AgentTerminalIntervalHandle | null = null;
  private pendingResize: { cols: number; rows: number } | null = null;

  constructor(options: AgentTerminalWsClientOptions) {
    this.url = buildAgentTerminalWsUrl(options.url, options.basePath);
    this.handlers = options.handlers ?? {};
    this.factory = options.webSocket ?? resolveGlobalWebSocketFactory();
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.pingIntervalMs = options.pingIntervalMs ?? 0;
    // 定时器默认在**调用时**解析 `globalThis`，而不是构造时缓存引用：
    // 这样测试替换全局计时器（fake timers）后仍然生效，注入的替身优先。
    this.setTimeoutFn =
      options.setTimeoutFn ??
      ((handler: () => void, timeout: number) => globalThis.setTimeout(handler, timeout));
    this.clearTimeoutFn =
      options.clearTimeoutFn ??
      ((handle: AgentTerminalTimerHandle) => globalThis.clearTimeout(handle));
    this.setIntervalFn =
      options.setIntervalFn ??
      ((handler: () => void, timeout: number) => globalThis.setInterval(handler, timeout));
    this.clearIntervalFn =
      options.clearIntervalFn ??
      ((handle: AgentTerminalIntervalHandle) => globalThis.clearInterval(handle));
  }

  /** 是否处于可发送状态。 */
  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === OPEN;
  }

  /** 建立连接（重复调用幂等）。 */
  connect(): void {
    if (this.disposed || this.socket !== null) return;
    if (!this.factory) {
      this.emitError("websocket_unavailable", "当前环境不支持 WebSocket");
      return;
    }

    let socket: AgentTerminalWebSocketLike;
    try {
      socket = this.factory(this.url);
    } catch (error) {
      this.emitError("websocket_create_failed", error instanceof Error ? error.message : String(error));
      this.scheduleReconnect();
      return;
    }

    this.socket = socket;
    socket.onopen = () => {
      if (this.disposed) return;
      this.attempt = 0;
      this.startPing();
      this.flushPendingResize();
      this.handlers.onOpen?.();
    };
    socket.onmessage = (event: { data: unknown }) => {
      if (this.disposed) return;
      this.handleFrame(event?.data);
    };
    socket.onclose = (event: { code?: number; wasClean?: boolean }) => {
      this.handleClose(event?.code ?? 1006, event?.wasClean ?? false);
    };
    socket.onerror = () => {
      // 浏览器随后会派发 close；错误本身不单独上报，避免刷屏。
    };
  }

  /** 写入键盘输入 / 粘贴内容。 */
  sendInput(textOrBytes: string | Uint8Array): boolean {
    return this.sendFrame(encodeAgentTerminalInputFrame(textOrBytes));
  }

  /** 同步视口尺寸；未连接时记下最后一组尺寸，连接成功后补发。 */
  sendResize(cols: number, rows: number): boolean {
    const frame: AgentTerminalWsClientFrame = {
      type: "resize",
      cols: clamp(cols, MIN_COLS, MAX_COLS, MIN_COLS),
      rows: clamp(rows, MIN_ROWS, MAX_ROWS, MIN_ROWS)
    };
    // 保留最后一组尺寸：断线重连后在新连接上重放一次，PTY 与前端视口才对齐。
    this.pendingResize = { cols: frame.cols, rows: frame.rows };
    return this.sendFrame(frame);
  }

  /** 发送 `Ctrl+C` 中断。 */
  sendInterrupt(): boolean {
    return this.sendFrame({ type: "interrupt" });
  }

  /** 心跳（`ping` / `pong`）。 */
  sendPing(): boolean {
    return this.sendFrame({ type: "ping" });
  }

  /** 彻底关闭：停止重连、清理定时器、关闭底层连接。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPing();
    if (this.reconnectTimer !== null) {
      this.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        if (socket.readyState !== CLOSED) socket.close(1000, "client disposed");
      } catch {
        // 已关闭 / 关闭中：忽略。
      }
    }
  }

  private sendFrame(frame: AgentTerminalWsClientFrame): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return false;
    try {
      socket.send(JSON.stringify(frame));
      return true;
    } catch (error) {
      this.emitError("send_failed", error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  private flushPendingResize(): void {
    const pending = this.pendingResize;
    if (!pending) return;
    this.sendFrame({ type: "resize", cols: pending.cols, rows: pending.rows });
  }

  private handleFrame(raw: unknown): void {
    const frame = parseAgentTerminalServerFrame(raw);
    if (!frame) return;
    switch (frame.type) {
      case "first-paint":
        this.handlers.onFirstPaint?.(decodeBase64(frame.dataBase64), frame.session);
        return;
      case "output":
        this.handlers.onOutput?.(decodeBase64(frame.dataBase64), frame.seq);
        return;
      case "status":
        this.handlers.onStatus?.(frame.status ?? null);
        return;
      case "exit":
        this.handlers.onExit?.(frame.exitCode ?? null);
        return;
      case "error":
        this.emitError(frame.code, frame.message);
        return;
      case "pong":
        return;
    }
  }

  private handleClose(code: number, wasClean: boolean): void {
    this.socket = null;
    this.stopPing();
    if (this.disposed) return;
    const willReconnect = isAbnormalClose(code) && this.attempt < this.maxRetries;
    this.handlers.onClose?.({ code, wasClean, willReconnect, attempt: this.attempt });
    if (willReconnect) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null) return;
    if (this.attempt >= this.maxRetries) {
      this.emitError("reconnect_exhausted", "终端连接多次中断，已停止自动重连");
      return;
    }
    const delay = Math.min(this.maxBackoffMs, this.initialBackoffMs * 2 ** this.attempt);
    this.attempt += 1;
    this.reconnectTimer = this.setTimeoutFn(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private startPing(): void {
    if (this.pingIntervalMs <= 0 || this.pingTimer !== null) return;
    this.pingTimer = this.setIntervalFn(() => {
      this.sendFrame({ type: "ping" });
    }, this.pingIntervalMs);
  }

  private stopPing(): void {
    if (this.pingTimer === null) return;
    this.clearIntervalFn(this.pingTimer);
    this.pingTimer = null;
  }

  private emitError(code: string, message: string): void {
    this.handlers.onError?.(code, message);
  }
}
