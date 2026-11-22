import { describe, expect, it, vi } from "vitest";
import type { AgentTerminalStatus } from "@woohaa3/contracts";
import {
  acquireTerminalRoundWorldContext,
  bindSessionWorldLease,
  configureTerminalWorldLeaseDeps,
  handleTerminalOsc7501Lifecycle,
  isTerminalWorkStopped,
  registerTerminalWorldContext,
  settleTerminalActiveRoundLease,
  unbindSessionWorldLease,
  unregisterTerminalWorldContext
} from "./lease-stop-registry.js";

function makeFakeWorld() {
  let seq = 0;
  const activeRuns = new Set<string>();
  const world = {
    issue: vi.fn(async (input: { runId: string }) => {
      seq += 1;
      activeRuns.add(input.runId);
      return {
        ok: true as const,
        context: { contextId: `world-ctx-${seq}` }
      };
    }),
    cancel: vi.fn(async () => ({ ok: true as const })),
    settleRun: vi.fn(async (input: { runId: string }) => {
      activeRuns.delete(input.runId);
      return { ok: true as const };
    }),
    read: vi.fn(),
    write: vi.fn(),
    complete: vi.fn()
  };
  return { world, activeRuns };
}

describe("OSC 7501 terminal world lease lifecycle", () => {
  it("acquires one round lease, reuses it across MCP calls, unlocks strictly on OSC 7501 done, and ignores stale done on Turn 2", async () => {
    const contextId = "agent-terminal-ctx:test-osc-1";
    const sessionId = "term-osc-1";
    const workId = "agent-terminal:canvas-1:osc1";
    let currentStatus: AgentTerminalStatus = {
      state: "working",
      app: "agy",
      title: "",
      msg: "",
      updatedAt: "2026-11-22T01:00:00.000Z"
    };

    const { world, activeRuns } = makeFakeWorld();
    const client = {
      terminalGet: vi.fn(async () => ({ session: { sessionId, state: "live", status: currentStatus } })),
      terminalPoll: vi.fn(async ({ waitMs }: { waitMs?: number }) => {
        if (waitMs && waitMs > 0) {
          // 保持长轮询挂起，本用例直接通过 WS 回调事件驱动
          await new Promise((resolve) => setTimeout(resolve, 60_000));
        }
        return { sessionId, chunks: [], nextCursor: 1, state: "live", status: currentStatus, exitCode: null };
      })
    };

    configureTerminalWorldLeaseDeps({ client: client as never, canvas: { assistantWorld: world } as never });
    registerTerminalWorldContext(contextId, {
      canvasId: "canvas-1",
      workId,
      subject: "dev-admin",
      scope: { kind: "scene-area", areaId: "area-1" },
      allowSceneAreaExpansion: false
    });
    bindSessionWorldLease(sessionId, { workId, canvasId: "canvas-1", subject: "dev-admin", worldContextId: contextId });

    try {
      // Turn 1: 两次 MCP 世界工具调用复用同一个回合锁，期间不释放
      const first = await acquireTerminalRoundWorldContext(contextId, world as never);
      const second = await acquireTerminalRoundWorldContext(contextId, world as never);
      expect(first).toEqual({ ok: true, contextId: "world-ctx-1" });
      expect(second).toEqual({ ok: true, contextId: "world-ctx-1" });
      expect(world.issue).toHaveBeenCalledTimes(1);
      expect(world.settleRun).not.toHaveBeenCalled();
      expect(activeRuns.size).toBe(1);

      const round1RunId = [...activeRuns][0]!;
      expect(isTerminalWorkStopped(round1RunId)).toBe(false);

      // CLI 上报 OSC 7501 done -> 立刻释放回合锁
      const done1: AgentTerminalStatus = {
        state: "done",
        app: "agy",
        title: "",
        msg: "",
        updatedAt: "2026-11-22T01:00:05.000Z"
      };
      currentStatus = done1;
      const unlocked1 = await handleTerminalOsc7501Lifecycle({ sessionId, state: "live", status: done1 }, world as never);
      expect(unlocked1).toBe(true);
      expect(world.cancel).toHaveBeenCalledTimes(1);
      expect(world.settleRun).toHaveBeenCalledTimes(1);
      expect(activeRuns.size).toBe(0);
      expect(isTerminalWorkStopped(round1RunId)).toBe(true);

      // Turn 2: 开启新回合时终端快照仍残留上一回合的 done1 -> 不应被旧 done 误解锁
      const turn2 = await acquireTerminalRoundWorldContext(contextId, world as never);
      expect(turn2).toEqual({ ok: true, contextId: "world-ctx-2" });
      expect(world.issue).toHaveBeenCalledTimes(2);
      expect(activeRuns.size).toBe(1);

      const staleUnlock = await handleTerminalOsc7501Lifecycle({ sessionId, state: "live", status: done1 }, world as never);
      expect(staleUnlock).toBe(false);
      expect(activeRuns.size).toBe(1);

      // Turn 2 收到新的 OSC 7501 done2 -> 正常解锁
      const done2: AgentTerminalStatus = {
        state: "done",
        app: "agy",
        title: "",
        msg: "",
        updatedAt: "2026-11-22T01:00:12.000Z"
      };
      currentStatus = done2;
      const unlocked2 = await handleTerminalOsc7501Lifecycle({ sessionId, state: "live", status: done2 }, world as never);
      expect(unlocked2).toBe(true);
      expect(world.settleRun).toHaveBeenCalledTimes(2);
      expect(activeRuns.size).toBe(0);
    } finally {
      await settleTerminalActiveRoundLease(contextId, "cancelled", world as never);
      unbindSessionWorldLease(sessionId);
      unregisterTerminalWorldContext(contextId);
      configureTerminalWorldLeaseDeps({ client: null, canvas: null });
    }
  });

  it("unlocks via background OSC 7501 watcher even when no WS is attached", async () => {
    const contextId = "agent-terminal-ctx:test-osc-watcher";
    const sessionId = "term-osc-watcher";
    const workId = "agent-terminal:canvas-2:osc2";
    const { world, activeRuns } = makeFakeWorld();

    let pollCount = 0;
    const client = {
      terminalGet: vi.fn(async () => ({
        session: {
          sessionId,
          state: "live",
          status: { state: "idle", app: "", title: "", msg: "", updatedAt: "2026-11-22T02:00:00.000Z" }
        }
      })),
      terminalPoll: vi.fn(async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return {
            sessionId,
            chunks: [],
            nextCursor: 1,
            state: "live",
            status: { state: "idle", app: "", title: "", msg: "", updatedAt: "2026-11-22T02:00:00.000Z" },
            exitCode: null
          };
        }
        if (pollCount === 2) {
          return {
            sessionId,
            chunks: [],
            nextCursor: 2,
            state: "live",
            status: { state: "working", app: "agy", title: "", msg: "", updatedAt: "2026-11-22T02:00:01.000Z" },
            exitCode: null
          };
        }
        return {
          sessionId,
          chunks: [],
          nextCursor: 3,
          state: "live",
          status: { state: "done", app: "agy", title: "", msg: "", updatedAt: "2026-11-22T02:00:02.000Z" },
          exitCode: null
        };
      })
    };

    configureTerminalWorldLeaseDeps({ client: client as never, canvas: { assistantWorld: world } as never });
    registerTerminalWorldContext(contextId, {
      canvasId: "canvas-2",
      workId,
      subject: "dev-admin",
      scope: { kind: "scene-area", areaId: "area-2" },
      allowSceneAreaExpansion: false
    });
    bindSessionWorldLease(sessionId, { workId, canvasId: "canvas-2", subject: "dev-admin", worldContextId: contextId });

    try {
      const acquired = await acquireTerminalRoundWorldContext(contextId, world as never);
      expect(acquired).toEqual({ ok: true, contextId: "world-ctx-1" });
      await vi.waitFor(() => {
        expect(world.settleRun).toHaveBeenCalledTimes(1);
        expect(activeRuns.size).toBe(0);
      });
    } finally {
      await settleTerminalActiveRoundLease(contextId, "cancelled", world as never);
      unbindSessionWorldLease(sessionId);
      unregisterTerminalWorldContext(contextId);
      configureTerminalWorldLeaseDeps({ client: null, canvas: null });
    }
  });

  it("unlocks on consecutive OSC 7501 done emitted in raw PTY chunks even when status.updatedAt stays unchanged (Codex notify)", async () => {
    const contextId = "agent-terminal-ctx:test-osc-codex";
    const sessionId = "term-osc-codex";
    const workId = "agent-terminal:canvas-3:osc3";
    const { world, activeRuns } = makeFakeWorld();
    const unchangedDone: AgentTerminalStatus = {
      state: "done",
      app: "codex",
      title: "",
      msg: "",
      updatedAt: "2026-11-22T03:00:00.000Z"
    };

    let pollCount = 0;
    const client = {
      terminalGet: vi.fn(async () => ({
        session: { sessionId, state: "live", status: unchangedDone }
      })),
      terminalPoll: vi.fn(async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return { sessionId, chunks: [], nextCursor: 10, state: "live", status: unchangedDone, exitCode: null };
        }
        return {
          sessionId,
          chunks: [{ seq: 11, dataBase64: Buffer.from("\x1b]7501;state=done:app=codex\x1b\\").toString("base64") }],
          nextCursor: 11,
          state: "live",
          status: unchangedDone,
          exitCode: null
        };
      })
    };

    configureTerminalWorldLeaseDeps({ client: client as never, canvas: { assistantWorld: world } as never });
    registerTerminalWorldContext(contextId, {
      canvasId: "canvas-3",
      workId,
      subject: "dev-admin",
      scope: { kind: "scene-area", areaId: "area-3" },
      allowSceneAreaExpansion: false
    });
    bindSessionWorldLease(sessionId, { workId, canvasId: "canvas-3", subject: "dev-admin", worldContextId: contextId });

    try {
      const acquired = await acquireTerminalRoundWorldContext(contextId, world as never);
      expect(acquired).toEqual({ ok: true, contextId: "world-ctx-1" });
      await vi.waitFor(() => {
        expect(world.settleRun).toHaveBeenCalledTimes(1);
        expect(activeRuns.size).toBe(0);
      });
    } finally {
      await settleTerminalActiveRoundLease(contextId, "cancelled", world as never);
      unbindSessionWorldLease(sessionId);
      unregisterTerminalWorldContext(contextId);
      configureTerminalWorldLeaseDeps({ client: null, canvas: null });
    }
  });
});
