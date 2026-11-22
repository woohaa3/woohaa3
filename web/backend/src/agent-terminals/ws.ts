/**
 * 嵌入式终端的 WebSocket 桥。
 *
 * 本包不依赖 `ws`：按 RFC6455 在原始 socket 上完成握手与文本帧。
 * 断连只停轮询，不调用 `terminal.kill`，刷新页面不会杀掉会话。
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { AgentTerminalSessionView, AgentTerminalStatus } from "@woohaa3/contracts";
import type { OriginGuardResult } from "../http/origin-guard.js";
import type { AgentRuntimeClient } from "./client.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_INPUT_BYTES = 256 * 1024;
const MAX_FRAME_BYTES = 512 * 1024;
const POLL_WAIT_MS = 5000;

export type AgentTerminalUpgradeDeps = {
  client: AgentRuntimeClient;
  originGuard: (req: IncomingMessage) => OriginGuardResult;
  /** CLI 通过 OSC 7501 上报状态迁移（working/done/error/idle）或进程退出（finished）时通知宿主联动。 */
  onSessionLifecycle?: (event: {
    sessionId: string;
    state: string;
    status: AgentTerminalStatus | null;
  }) => void;
};

type PollView = {
  firstPaintBase64?: string;
  chunks: Array<{ seq: number; dataBase64: string }>;
  nextCursor: number;
  state: string;
  status: AgentTerminalStatus | null;
  exitCode: number | null;
};

export function matchAgentTerminalWs(url: string | undefined): string | null {
  let pathname = url ?? "/";
  try {
    pathname = new URL(url ?? "/", "http://localhost").pathname;
  } catch {
    return null;
  }
  const match = /^\/api\/agent-terminals\/([^/]+)\/ws\/?$/.exec(pathname);
  if (!match) return null;
  try {
    const sessionId = decodeURIComponent(match[1]!);
    return sessionId.length > 0 ? sessionId : null;
  } catch {
    return null;
  }
}

function asPost(req: IncomingMessage): IncomingMessage {
  return new Proxy(req, {
    get(target, prop, receiver) {
      if (prop === "method") return "POST";
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

function rejectUpgrade(socket: Duplex, status: number, statusText: string, body: unknown): void {
  if (socket.destroyed || socket.writableEnded) return;
  const payload = JSON.stringify(body);
  socket.end(
    `HTTP/1.1 ${status} ${statusText}\r\n` +
      "content-type: application/json; charset=utf-8\r\n" +
      `content-length: ${Buffer.byteLength(payload)}\r\n` +
      "connection: close\r\n\r\n" +
      payload
  );
}

function acceptKey(key: string): string {
  return createHash("sha1").update(key + WS_GUID).digest("base64");
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

function sendJson(socket: Duplex, value: unknown): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(value))));
  } catch {
    // 对端已断开时不再补发。
  }
}

function asSession(value: unknown, sessionId: string): AgentTerminalSessionView {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const nested = raw.session && typeof raw.session === "object" ? raw.session as Record<string, unknown> : raw;
  return {
    sessionId: typeof nested.sessionId === "string" && nested.sessionId ? nested.sessionId : sessionId,
    toolId: (typeof nested.toolId === "string" ? nested.toolId : "custom") as AgentTerminalSessionView["toolId"],
    title: typeof nested.title === "string" ? nested.title : "",
    state: nested.state === "finished" ? "finished" : "live",
    status: nested.status && typeof nested.status === "object" ? nested.status as AgentTerminalStatus : null,
    cols: typeof nested.cols === "number" ? nested.cols : 0,
    rows: typeof nested.rows === "number" ? nested.rows : 0,
    pid: typeof nested.pid === "number" ? nested.pid : null,
    exitCode: typeof nested.exitCode === "number" ? nested.exitCode : null,
    canvasId: typeof nested.canvasId === "string" ? nested.canvasId : null,
    nodeId: typeof nested.nodeId === "string" ? nested.nodeId : null,
    serviceConnectionId: typeof nested.serviceConnectionId === "string" ? nested.serviceConnectionId : null,
    model: typeof nested.model === "string" ? nested.model : null,
    createdAt: typeof nested.createdAt === "string" ? nested.createdAt : ""
  };
}

function asPoll(value: Record<string, unknown>): PollView {
  const chunks = Array.isArray(value.chunks)
    ? value.chunks.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const entry = item as Record<string, unknown>;
        return [{
          seq: typeof entry.seq === "number" ? entry.seq : 0,
          dataBase64: typeof entry.dataBase64 === "string" ? entry.dataBase64 : ""
        }];
      })
    : [];
  return {
    ...(typeof value.firstPaintBase64 === "string" ? { firstPaintBase64: value.firstPaintBase64 } : {}),
    chunks,
    nextCursor: typeof value.nextCursor === "number" ? value.nextCursor : 0,
    state: typeof value.state === "string" ? value.state : "live",
    status: value.status && typeof value.status === "object" ? value.status as AgentTerminalStatus : null,
    exitCode: typeof value.exitCode === "number" ? value.exitCode : null
  };
}

function inputTooLarge(frame: { dataBase64?: string; text?: string }): boolean {
  if (typeof frame.text === "string" && Buffer.byteLength(frame.text) > MAX_INPUT_BYTES) return true;
  if (typeof frame.dataBase64 !== "string" || frame.dataBase64.length === 0) return false;
  if (frame.dataBase64.length > MAX_INPUT_BYTES * 2) return true;
  try {
    return Buffer.from(frame.dataBase64, "base64").byteLength > MAX_INPUT_BYTES;
  } catch {
    return true;
  }
}

function decodeFrames(buffer: Buffer, state: { pending: Buffer; fragments: Buffer[] }): Array<{ opcode: number; fin: boolean; payload: Buffer }> {
  state.pending = state.pending.length === 0 ? buffer : Buffer.concat([state.pending, buffer]);
  const frames: Array<{ opcode: number; fin: boolean; payload: Buffer }> = [];
  while (state.pending.length >= 2) {
    const first = state.pending[0]!;
    const second = state.pending[1]!;
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (state.pending.length < 4) return frames;
      length = state.pending.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (state.pending.length < 10) return frames;
      const wide = state.pending.readBigUInt64BE(2);
      if (wide > BigInt(MAX_FRAME_BYTES)) throw Object.assign(new Error("帧过大"), { code: "too-large" });
      length = Number(wide);
      offset = 10;
    }
    if (length > MAX_FRAME_BYTES) throw Object.assign(new Error("帧过大"), { code: "too-large" });
    const maskLength = masked ? 4 : 0;
    const total = offset + maskLength + length;
    if (state.pending.length < total) return frames;
    const payload = Buffer.from(state.pending.subarray(offset + maskLength, total));
    if (masked) {
      const mask = state.pending.subarray(offset, offset + 4);
      for (let index = 0; index < payload.length; index += 1) payload[index] = payload[index]! ^ mask[index % 4]!;
    } else if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
      throw Object.assign(new Error("客户端帧未掩码"), { code: "protocol" });
    }
    state.pending = state.pending.subarray(total);
    if (opcode === 0x0 || opcode === 0x1) {
      state.fragments.push(payload);
      if (!fin) continue;
      frames.push({ opcode: 0x1, fin: true, payload: Buffer.concat(state.fragments) });
      state.fragments = [];
      continue;
    }
    frames.push({ opcode, fin, payload });
  }
  return frames;
}

export function createAgentTerminalUpgradeHandler(deps: AgentTerminalUpgradeDeps) {
  return (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const sessionId = matchAgentTerminalWs(req.url);
    if (!sessionId) return false;
    void accept(deps, req, socket, head, sessionId);
    return true;
  };
}

async function accept(
  deps: AgentTerminalUpgradeDeps,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  sessionId: string
): Promise<void> {
  const origin = deps.originGuard(asPost(req));
  if (!origin.ok) {
    rejectUpgrade(socket, 403, "Forbidden", { code: origin.code, message: origin.message });
    return;
  }
  let session: AgentTerminalSessionView;
  try {
    session = asSession(await deps.client.terminalGet({ sessionId }), sessionId);
  } catch {
    rejectUpgrade(socket, 404, "Not Found", { code: "not-found", message: "终端会话不存在" });
    return;
  }
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || key.length === 0) {
    rejectUpgrade(socket, 400, "Bad Request", { code: "invalid", message: "缺少 Sec-WebSocket-Key" });
    return;
  }
  if (socket.destroyed) return;
  const closed = { value: false };
  const stop = () => { closed.value = true; };
  socket.on("close", stop);
  socket.on("end", stop);
  socket.on("error", stop);
  const state = { pending: Buffer.alloc(0), fragments: [] as Buffer[] };
  const onData = (chunk: Buffer | string) => {
    if (closed.value) return;
    try {
      const frames = decodeFrames(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), state);
      for (const frame of frames) void handleFrame(deps, socket, sessionId, frame, stop);
    } catch (error) {
      sendJson(socket, { type: "error", code: "protocol", message: error instanceof Error ? error.message : "帧无效" });
      stop();
      socket.destroy();
    }
  };
  socket.on("data", onData);
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
  );
  if (head.length > 0) onData(head);
  socket.resume();
  void pollLoop(deps, socket, sessionId, session, closed);
}

async function handleFrame(
  deps: AgentTerminalUpgradeDeps,
  socket: Duplex,
  sessionId: string,
  frame: { opcode: number; payload: Buffer },
  stop: () => void
): Promise<void> {
  if (frame.opcode === 0x8) {
    stop();
    if (!socket.destroyed) socket.end(encodeFrame(0x8, Buffer.alloc(0)));
    return;
  }
  if (frame.opcode === 0x9) {
    if (!socket.destroyed) socket.write(encodeFrame(0xA, frame.payload));
    return;
  }
  if (frame.opcode !== 0x1) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.payload.toString("utf8"));
  } catch {
    sendJson(socket, { type: "error", code: "invalid", message: "帧不是 JSON" });
    return;
  }
  if (!parsed || typeof parsed !== "object" || !("type" in parsed)) {
    sendJson(socket, { type: "error", code: "invalid", message: "帧缺少 type" });
    return;
  }
  const message = parsed as { type?: string; dataBase64?: string; text?: string; cols?: number; rows?: number };
  try {
    if (message.type === "ping") {
      sendJson(socket, { type: "pong" });
      return;
    }
    if (message.type === "input") {
      if (inputTooLarge(message)) {
        sendJson(socket, { type: "error", code: "too-large", message: "输入超过 256 KiB" });
        return;
      }
      await deps.client.terminalInput({
        sessionId,
        ...(typeof message.dataBase64 === "string" ? { dataBase64: message.dataBase64 } : {}),
        ...(typeof message.text === "string" ? { text: message.text } : {})
      });
      return;
    }
    if (message.type === "resize") {
      const cols = Number(message.cols);
      const rows = Number(message.rows);
      if (!Number.isInteger(cols) || cols < 20 || cols > 500 || !Number.isInteger(rows) || rows < 5 || rows > 200) {
        sendJson(socket, { type: "error", code: "invalid", message: "尺寸超出范围" });
        return;
      }
      await deps.client.terminalResize({ sessionId, cols, rows });
      return;
    }
    if (message.type === "interrupt") {
      await deps.client.terminalInterrupt({ sessionId });
      return;
    }
    sendJson(socket, { type: "error", code: "invalid", message: "未知的终端帧" });
  } catch (error) {
    sendJson(socket, {
      type: "error",
      code: error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "terminal-failed",
      message: error instanceof Error ? error.message : "终端请求失败"
    });
  }
}

async function pollLoop(
  deps: AgentTerminalUpgradeDeps,
  socket: Duplex,
  sessionId: string,
  session: AgentTerminalSessionView,
  closed: { value: boolean }
): Promise<void> {
  let cursor = 0;
  let lastStatus = JSON.stringify(session.status);
  let exited = false;
  const emit = (polled: PollView, first: boolean) => {
    if (closed.value) return;
    if (first) {
      const painted: AgentTerminalSessionView = {
        ...session,
        state: polled.state === "finished" ? "finished" : session.state,
        status: polled.status ?? session.status,
        exitCode: polled.exitCode ?? session.exitCode
      };
      sendJson(socket, { type: "first-paint", dataBase64: polled.firstPaintBase64 ?? "", session: painted });
      lastStatus = JSON.stringify(painted.status);
    }
    for (const chunk of polled.chunks) {
      sendJson(socket, { type: "output", seq: chunk.seq, dataBase64: chunk.dataBase64 });
    }
    const statusKey = JSON.stringify(polled.status);
    if (!first && statusKey !== lastStatus) {
      sendJson(socket, { type: "status", status: polled.status });
      lastStatus = statusKey;
      deps.onSessionLifecycle?.({ sessionId, state: polled.state, status: polled.status });
    }
    cursor = polled.nextCursor;
    if (!exited && (polled.state === "finished" || polled.exitCode !== null)) {
      exited = true;
      sendJson(socket, { type: "exit", exitCode: polled.exitCode });
      deps.onSessionLifecycle?.({ sessionId, state: "finished", status: polled.status });
    }
  };
  try {
    const first = asPoll(await deps.client.terminalPoll({ sessionId, cursor: 0, includeFirstPaint: true, waitMs: 0 }));
    emit(first, true);
    while (!closed.value && !exited) {
      const polled = asPoll(await deps.client.terminalPoll({ sessionId, cursor, includeFirstPaint: false, waitMs: POLL_WAIT_MS }));
      if (closed.value) return;
      emit(polled, false);
    }
  } catch (error) {
    if (closed.value) return;
    sendJson(socket, {
      type: "error",
      code: error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "terminal-failed",
      message: error instanceof Error ? error.message : "终端轮询失败"
    });
  }
}
