import http from "node:http";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOriginGuard } from "../http/origin-guard.js";
import { createAgentTerminalUpgradeHandler } from "./ws.js";

type PollResult = Record<string, unknown>;

const servers: http.Server[] = [];
const sockets: Duplex[] = [];
const pending: Array<(value: PollResult) => void> = [];

afterEach(async () => {
  for (const resolve of pending.splice(0)) resolve({ chunks: [], nextCursor: 0, state: "finished", status: null, exitCode: 0 });
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

function deferredPoll() {
  return new Promise<PollResult>((resolve) => pending.push(resolve));
}

function createClient() {
  return {
    terminalGet: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      session: {
        sessionId,
        toolId: "codex",
        title: "Codex",
        state: "live",
        status: { state: "idle" },
        cols: 80,
        rows: 24,
        pid: 7,
        exitCode: null,
        canvasId: "canvas-1",
        nodeId: "node-7",
        serviceConnectionId: null,
        model: null,
        createdAt: "2026-11-21T00:00:00.000Z"
      }
    })),
    terminalPoll: vi.fn(() => deferredPoll()),
    terminalInput: vi.fn(async () => ({ ok: true as const })),
    terminalResize: vi.fn(async () => ({ ok: true })),
    terminalInterrupt: vi.fn(async () => ({ ok: true })),
    terminalKill: vi.fn(async () => ({ ok: true }))
  };
}

async function listen(
  client: ReturnType<typeof createClient>,
  originGuard: (req: http.IncomingMessage) => { ok: true } | { ok: false; status: 403; code: string; message: string } = () => ({ ok: true }),
  onSessionLifecycle?: (event: { sessionId: string; state: string; status: { state?: string } | null }) => void
) {
  const upgrade = createAgentTerminalUpgradeHandler({
    client: client as never,
    originGuard,
    ...(onSessionLifecycle ? { onSessionLifecycle: onSessionLifecycle as never } : {})
  });
  const server = http.createServer();
  server.on("upgrade", (req, socket, head) => {
    sockets.push(socket);
    socket.on("error", () => undefined);
    if (!upgrade(req, socket, head)) socket.destroy();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

function openSocket(port: number, sessionId = "term-1"): Promise<{ ws: WebSocket; frames: Array<Record<string, unknown>> }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/agent-terminals/${sessionId}/ws`);
  const frames: Array<Record<string, unknown>> = [];
  ws.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)) as Record<string, unknown>);
  });
  return new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve({ ws, frames }), { once: true });
    ws.addEventListener("error", () => reject(new Error("websocket failed")), { once: true });
  });
}

describe("agent terminal websocket", () => {
  it("sends first-paint, pushes output, and forwards input and resize", async () => {
    const client = createClient();
    const port = await listen(client);
    const opened = openSocket(port);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()?.({
      firstPaintBase64: Buffer.from("screen").toString("base64"),
      chunks: [],
      nextCursor: 1,
      state: "live",
      status: { state: "idle" },
      exitCode: null
    });
    const { ws, frames } = await opened;
    await vi.waitFor(() => expect(frames.some((frame) => frame.type === "first-paint")).toBe(true));
    expect(frames[0]).toMatchObject({
      type: "first-paint",
      dataBase64: Buffer.from("screen").toString("base64"),
      session: { sessionId: "term-1", toolId: "codex", canvasId: "canvas-1", nodeId: "node-7" }
    });

    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()?.({
      chunks: [{ seq: 2, dataBase64: Buffer.from("hi").toString("base64") }],
      nextCursor: 2,
      state: "live",
      status: { state: "working" },
      exitCode: null
    });
    await vi.waitFor(() => expect(frames.some((frame) => frame.type === "output")).toBe(true));
    expect(frames.find((frame) => frame.type === "output")).toMatchObject({ seq: 2, dataBase64: Buffer.from("hi").toString("base64") });
    expect(frames.find((frame) => frame.type === "status")).toMatchObject({ status: { state: "working" } });

    ws.send(JSON.stringify({ type: "input", text: "hello" }));
    ws.send(JSON.stringify({ type: "resize", cols: 100, rows: 32 }));
    await vi.waitFor(() => expect(client.terminalInput).toHaveBeenCalledWith({ sessionId: "term-1", text: "hello" }));
    await vi.waitFor(() => expect(client.terminalResize).toHaveBeenCalledWith({ sessionId: "term-1", cols: 100, rows: 32 }));
    ws.close();
  });

  it("stops polling on disconnect without killing the session", async () => {
    const client = createClient();
    const port = await listen(client);
    const opened = openSocket(port);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()?.({ chunks: [], nextCursor: 0, state: "live", status: null, exitCode: null });
    const { ws } = await opened;
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const calls = client.terminalPoll.mock.calls.length;
    ws.close();
    await vi.waitFor(() => expect(sockets[0]?.destroyed || !sockets[0]?.writable).toBe(true));
    pending.shift()?.({ chunks: [{ seq: 9, dataBase64: "eA==" }], nextCursor: 9, state: "live", status: null, exitCode: null });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(client.terminalKill).not.toHaveBeenCalled();
    expect(client.terminalPoll.mock.calls.length).toBe(calls);
  });

  it("rejects a cross-origin upgrade with 403 before opening the socket", async () => {
    const client = createClient();
    const port = await listen(client, createOriginGuard([]));
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        path: "/api/agent-terminals/term-1/ws",
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": Buffer.from("1234567890123456").toString("base64"),
          "sec-websocket-version": "13",
          origin: "https://evil.example",
          host: `127.0.0.1:${port}`
        }
      });
      req.on("upgrade", () => reject(new Error("should not upgrade")));
      req.on("response", (res) => resolve(res.statusCode ?? 0));
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
    expect(client.terminalGet).not.toHaveBeenCalled();
    expect(client.terminalKill).not.toHaveBeenCalled();
  });

  it("invokes onSessionLifecycle when CLI reports OSC 7501 done or process finishes", async () => {
    const client = createClient();
    const events: Array<{ sessionId: string; state: string; status: { state?: string } | null }> = [];
    const port = await listen(client, () => ({ ok: true }), (event) => events.push(event));
    const opened = openSocket(port);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()?.({
      firstPaintBase64: "",
      chunks: [],
      nextCursor: 1,
      state: "live",
      status: { state: "working" },
      exitCode: null
    });
    const { ws } = await opened;
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()?.({
      chunks: [],
      nextCursor: 2,
      state: "live",
      status: { state: "done" },
      exitCode: null
    });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({ sessionId: "term-1", state: "live", status: { state: "done" } });

    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending.shift()?.({
      chunks: [],
      nextCursor: 3,
      state: "finished",
      status: { state: "done" },
      exitCode: 0
    });
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1]).toMatchObject({ sessionId: "term-1", state: "finished" });
    ws.close();
  });
});
