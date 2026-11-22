import { randomBytes } from "node:crypto";
import type { AgentTerminalStatus, AssistantWorldScopeSelection } from "@woohaa3/contracts";
import type { CanvasService } from "@woohaa3/canvas-service";
import type { AgentRuntimeClient } from "./client.js";

/**
 * 基于 OSC 7501 状态事件的嵌入式终端世界空间租约管理器。
 *
 * 规则（单一机制，不做双保险）：
 * - 终端开始执行步骤（调用世界 MCP 工具 / 收到 OSC 7501 `working`）时，向 `assistantWorld.issue`
 *   申请当前回合的真实 SQLite 空间租约并在整轮内复用，保护场景不被并发手拖破坏；
 * - 一旦 CLI 通过 OSC 7501 上报 `done` / `error` / `idle`（或进程退出 / 终端关闭），
 *   立刻执行 `cancel` + `settleRun` 释放 SQLite 空间锁，画布立即恢复可自由拖动；
 * - 持锁期间挂起一条阻塞长轮询监听该会话的 OSC 7501 事件，即使浏览器未连接 WS 也能及时解锁；
 *   通过比对 `updatedAt` / `sawWorking` 避免被上一回合陈旧的 `done` 误解锁。
 */
export type TerminalWorldContextBinding = {
  sessionId?: string;
  canvasId: string;
  workId: string;
  subject: string;
  scope: AssistantWorldScopeSelection;
  allowSceneAreaExpansion: boolean;
};

type ActiveRoundLease = {
  runId: string;
  contextId: string;
  baselineUpdatedAt: string | null;
  sawWorking: boolean;
  watching: boolean;
  cancelled: boolean;
};

type ContextEntry = {
  binding: TerminalWorldContextBinding;
  active: ActiveRoundLease | null;
  acquiring: Promise<{ ok: true; contextId: string } | { ok: false; code: string; message: string }> | null;
};

export type TerminalSessionLeaseBinding = {
  workId: string;
  canvasId: string;
  subject: string;
  worldContextId?: string;
};

const stoppedTerminalWorkIds = new Set<string>();
const terminalWorldContexts = new Map<string, ContextEntry>();
const sessionLeaseBindings = new Map<string, TerminalSessionLeaseBinding>();
let runtimeClientRef: AgentRuntimeClient | null = null;
let canvasServiceRef: CanvasService | null = null;

export function configureTerminalWorldLeaseDeps(deps: {
  client?: AgentRuntimeClient | null;
  canvas?: CanvasService | null;
}): void {
  if (deps.client !== undefined) runtimeClientRef = deps.client;
  if (deps.canvas !== undefined) canvasServiceRef = deps.canvas;
}

export function markTerminalWorkStopped(workId: string): void {
  if (workId.startsWith("agent-terminal:")) {
    stoppedTerminalWorkIds.add(workId);
  }
}

export function isTerminalWorkStopped(workId: string): boolean {
  return workId.startsWith("agent-terminal:") && stoppedTerminalWorkIds.has(workId);
}

export function registerTerminalWorldContext(
  contextId: string,
  binding: TerminalWorldContextBinding
): void {
  const existing = terminalWorldContexts.get(contextId);
  if (existing) {
    existing.binding = { ...existing.binding, ...binding };
    return;
  }
  terminalWorldContexts.set(contextId, {
    binding,
    active: null,
    acquiring: null
  });
}

export function getTerminalWorldContext(contextId: string): TerminalWorldContextBinding | null {
  return terminalWorldContexts.get(contextId)?.binding ?? null;
}

export function attachSessionToTerminalWorldContext(contextId: string, sessionId: string): void {
  const entry = terminalWorldContexts.get(contextId);
  if (entry) {
    entry.binding.sessionId = sessionId;
  }
}

export function unregisterTerminalWorldContext(contextId: string): void {
  const entry = terminalWorldContexts.get(contextId);
  if (entry?.active) {
    entry.active.cancelled = true;
  }
  terminalWorldContexts.delete(contextId);
}

export function bindSessionWorldLease(
  sessionId: string,
  binding: TerminalSessionLeaseBinding
): void {
  sessionLeaseBindings.set(sessionId, binding);
  if (binding.worldContextId) {
    attachSessionToTerminalWorldContext(binding.worldContextId, sessionId);
  }
}

export function getSessionWorldLease(sessionId: string): TerminalSessionLeaseBinding | null {
  return sessionLeaseBindings.get(sessionId) ?? null;
}

export function unbindSessionWorldLease(sessionId: string): TerminalSessionLeaseBinding | null {
  const existing = sessionLeaseBindings.get(sessionId) ?? null;
  sessionLeaseBindings.delete(sessionId);
  return existing;
}

type ListedTerminal = {
  sessionId: string;
  state: string;
  canvasId: string | null;
  nodeId: string | null;
};

function parseListedTerminals(raw: unknown): ListedTerminal[] {
  if (!Array.isArray(raw)) return [];
  const out: ListedTerminal[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.sessionId !== "string" || !rec.sessionId) continue;
    out.push({
      sessionId: rec.sessionId,
      state: typeof rec.state === "string" ? rec.state : "live",
      canvasId: typeof rec.canvasId === "string" ? rec.canvasId : null,
      nodeId: typeof rec.nodeId === "string" ? rec.nodeId : null
    });
  }
  return out;
}

async function resolveSessionIdForEntry(
  contextId: string,
  entry: ContextEntry
): Promise<string | undefined> {
  if (entry.binding.sessionId) return entry.binding.sessionId;
  if (!runtimeClientRef) return undefined;
  try {
    const listed = await runtimeClientRef.terminalList({ canvasId: entry.binding.canvasId, includeFinished: false });
    const live = parseListedTerminals(listed.sessions).filter((s) => s.state === "live");
    if (live.length === 0) return undefined;
    let matched = live.length === 1 ? live[0] : undefined;
    if (!matched && canvasServiceRef?.sync) {
      const room = await canvasServiceRef.sync.registry.resolve(entry.binding.canvasId).catch(() => null);
      const snap = room?.exportCanvas();
      if (snap?.ok) {
        const nodeData = snap.canvas.nodeData as Record<string, Record<string, unknown>> | undefined;
        matched = live.find((s) => {
          if (!s.nodeId) return false;
          const data = nodeData?.[s.nodeId];
          if (entry.binding.scope.kind === "scene-area") {
            const sa = data?.sceneArea as { areaId?: unknown } | undefined;
            return sa?.areaId === entry.binding.scope.areaId;
          }
          const wc = data?.worldCamera as { cameraId?: unknown } | undefined;
          return wc?.cameraId === entry.binding.scope.cameraId;
        });
      }
    }
    if (matched) {
      bindSessionWorldLease(matched.sessionId, {
        workId: entry.binding.workId,
        canvasId: entry.binding.canvasId,
        subject: entry.binding.subject,
        worldContextId: contextId
      });
      return matched.sessionId;
    }
  } catch {
    // daemon 暂不可达时不阻断本次工具调用
  }
  return undefined;
}

export async function restoreLiveSessionWorldBindings(input: {
  client: AgentRuntimeClient;
  canvas?: CanvasService | null;
}): Promise<void> {
  if (terminalWorldContexts.size === 0) return;
  try {
    const listed = await input.client.terminalList({ includeFinished: false });
    const live = parseListedTerminals(listed.sessions).filter((s) => s.state === "live" && s.canvasId);
    if (live.length === 0) return;
    const snapCache = new Map<string, Record<string, Record<string, unknown>>>();
    for (const [contextId, entry] of terminalWorldContexts.entries()) {
      if (entry.binding.sessionId) continue;
      const candidates = live.filter((s) => s.canvasId === entry.binding.canvasId);
      if (candidates.length === 0) continue;
      let matched = candidates.length === 1 ? candidates[0] : undefined;
      if (!matched && input.canvas?.sync) {
        let nodeData = snapCache.get(entry.binding.canvasId);
        if (!nodeData) {
          const room = await input.canvas.sync.registry.resolve(entry.binding.canvasId).catch(() => null);
          const snap = room?.exportCanvas();
          if (snap?.ok) {
            nodeData = (snap.canvas.nodeData ?? {}) as Record<string, Record<string, unknown>>;
            snapCache.set(entry.binding.canvasId, nodeData);
          }
        }
        if (nodeData) {
          matched = candidates.find((s) => {
            if (!s.nodeId) return false;
            const data = nodeData[s.nodeId];
            if (entry.binding.scope.kind === "scene-area") {
              const sa = data?.sceneArea as { areaId?: unknown } | undefined;
              return sa?.areaId === entry.binding.scope.areaId;
            }
            const wc = data?.worldCamera as { cameraId?: unknown } | undefined;
            return wc?.cameraId === entry.binding.scope.cameraId;
          });
        }
      }
      if (matched) {
        bindSessionWorldLease(matched.sessionId, {
          workId: entry.binding.workId,
          canvasId: entry.binding.canvasId,
          subject: entry.binding.subject,
          worldContextId: contextId
        });
      }
    }
  } catch {
    // 忽略启动期 daemon 未就绪，后续首次 MCP 调用仍会懒绑定
  }
}

/**
 * 为终端当前回合获取（或复用）真实的世界上下文与空间锁。
 * 整轮内复用同一租约；解锁完全由 OSC 7501 终态（done/error/idle）或进程结束驱动。
 */
export async function acquireTerminalRoundWorldContext(
  contextId: string,
  world: NonNullable<CanvasService["assistantWorld"]>
): Promise<{ ok: true; contextId: string } | { ok: false; code: string; message: string }> {
  const entry = terminalWorldContexts.get(contextId);
  if (!entry) return { ok: true, contextId };
  if (entry.active && !entry.active.cancelled) {
    return { ok: true, contextId: entry.active.contextId };
  }
  if (entry.acquiring) return entry.acquiring;

  const task = (async (): Promise<{ ok: true; contextId: string } | { ok: false; code: string; message: string }> => {
    let baselineUpdatedAt: string | null = null;
    let initialWorking = false;
    const sessionId = await resolveSessionIdForEntry(contextId, entry);
    if (sessionId && runtimeClientRef) {
      try {
        const snap = await runtimeClientRef.terminalGet({ sessionId });
        const raw = (snap.session && typeof snap.session === "object" ? snap.session : snap) as {
          status?: { state?: string; updatedAt?: string } | null;
        };
        baselineUpdatedAt = typeof raw.status?.updatedAt === "string" ? raw.status.updatedAt : null;
        initialWorking = raw.status?.state === "working";
      } catch {
        // 读取基线失败时仍允许继续上锁，watcher 后续以状态迁移判定。
      }
    }

    const roundRunId = `${entry.binding.workId}:round:${randomBytes(6).toString("hex")}`;
    const issued = await world.issue({
      canvasId: entry.binding.canvasId,
      requestId: roundRunId,
      runId: roundRunId,
      epoch: 0,
      executionId: roundRunId,
      scope: entry.binding.scope,
      ...(entry.binding.scope.kind === "scene-area"
        ? { allowSceneAreaExpansion: entry.binding.allowSceneAreaExpansion }
        : {})
    });
    if (!issued.ok) {
      return { ok: false, code: issued.code, message: issued.message };
    }
    if (terminalWorldContexts.get(contextId) !== entry) {
      markTerminalWorkStopped(roundRunId);
      await world.cancel({ canvasId: entry.binding.canvasId, contextId: issued.context.contextId }).catch(() => undefined);
      await world.settleRun({
        canvasId: entry.binding.canvasId,
        runId: roundRunId,
        status: "cancelled",
        evidence: { kind: "agent-terminal-stopped", workId: roundRunId, canvasId: entry.binding.canvasId }
      }).catch(() => undefined);
      return { ok: false, code: "cancelled", message: "终端会话已关闭" };
    }
    const active: ActiveRoundLease = {
      runId: roundRunId,
      contextId: issued.context.contextId,
      baselineUpdatedAt,
      sawWorking: initialWorking,
      watching: false,
      cancelled: false
    };
    entry.active = active;
    startOsc7501UnlockWatcher(contextId, entry, active, world);
    return { ok: true, contextId: active.contextId };
  })();

  entry.acquiring = task;
  try {
    return await task;
  } finally {
    if (entry.acquiring === task) entry.acquiring = null;
  }
}

/** 释放某个终端上下文当前持有的活跃回合空间锁（幂等）。 */
export async function settleTerminalActiveRoundLease(
  contextId: string,
  status: "succeeded" | "failed" | "cancelled" = "succeeded",
  worldOverride?: CanvasService["assistantWorld"]
): Promise<boolean> {
  const entry = terminalWorldContexts.get(contextId);
  const active = entry?.active;
  if (!entry || !active) return false;
  entry.active = null;
  active.cancelled = true;
  markTerminalWorkStopped(active.runId);
  const world = worldOverride ?? canvasServiceRef?.assistantWorld;
  if (world) {
    await world.cancel({ canvasId: entry.binding.canvasId, contextId: active.contextId }).catch(() => undefined);
    await world.settleRun({
      canvasId: entry.binding.canvasId,
      runId: active.runId,
      status,
      evidence: { kind: "agent-terminal-stopped", workId: active.runId, canvasId: entry.binding.canvasId }
    }).catch(() => undefined);
  }
  return true;
}

/**
 * 接收来自 WS 桥或后台长轮询的 OSC 7501 状态/退出事件，驱动解锁。
 */
export async function handleTerminalOsc7501Lifecycle(
  event: {
    sessionId: string;
    state: string;
    status: AgentTerminalStatus | null;
    /** 增量 PTY 流中直接解析出的新 OSC 7501 事件（覆盖 herdr-core 同态去重不刷新 status_ms 的场景，如 Codex 连续两轮 done）。 */
    freshOscState?: string | null;
  },
  worldOverride?: CanvasService["assistantWorld"]
): Promise<boolean> {
  const bound = sessionLeaseBindings.get(event.sessionId);
  const contextId = bound?.worldContextId;
  if (!contextId) return false;
  const entry = terminalWorldContexts.get(contextId);
  const active = entry?.active;
  if (!entry || !active) return false;

  if (event.state === "finished") {
    return settleTerminalActiveRoundLease(contextId, "succeeded", worldOverride);
  }
  const fresh = event.freshOscState;
  if (fresh === "working") {
    active.sawWorking = true;
    return false;
  }
  if (fresh === "done" || fresh === "error" || fresh === "idle") {
    return settleTerminalActiveRoundLease(
      contextId,
      fresh === "error" ? "failed" : "succeeded",
      worldOverride
    );
  }
  const st = event.status?.state;
  if (st === "working") {
    active.sawWorking = true;
    return false;
  }
  if (st === "done" || st === "error" || st === "idle") {
    const updatedAt = typeof event.status?.updatedAt === "string" ? event.status.updatedAt : null;
    const isFresh = active.sawWorking || (updatedAt !== null && updatedAt !== active.baselineUpdatedAt);
    if (!isFresh) return false;
    return settleTerminalActiveRoundLease(
      contextId,
      st === "error" ? "failed" : "succeeded",
      worldOverride
    );
  }
  return false;
}

const OSC_7501_RE = /\x1b\]7501;([^\x07\x1b]+)(?:\x07|\x1b\\)/g;

function extractOsc7501StatesFromChunks(
  chunks: unknown,
  carry: { tail: string }
): string[] {
  if (!Array.isArray(chunks) || chunks.length === 0) return [];
  let text = carry.tail;
  for (const item of chunks) {
    if (!item || typeof item !== "object") continue;
    const b64 = (item as { dataBase64?: unknown }).dataBase64;
    if (typeof b64 === "string" && b64.length > 0) {
      text += Buffer.from(b64, "base64").toString("utf8");
    }
  }
  const states: string[] = [];
  OSC_7501_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let lastEnd = 0;
  while ((match = OSC_7501_RE.exec(text)) !== null) {
    lastEnd = OSC_7501_RE.lastIndex;
    const body = match[1] ?? "";
    const stateMatch = /(?:^|:)state=([a-z]+)/i.exec(body);
    if (stateMatch?.[1]) states.push(stateMatch[1].toLowerCase());
  }
  const remainder = text.slice(lastEnd);
  carry.tail = remainder.length > 256 ? remainder.slice(-256) : remainder;
  return states;
}

function startOsc7501UnlockWatcher(
  contextId: string,
  entry: ContextEntry,
  active: ActiveRoundLease,
  world: NonNullable<CanvasService["assistantWorld"]>
): void {
  const sessionId = entry.binding.sessionId;
  const client = runtimeClientRef;
  if (!sessionId || !client || active.watching) return;
  active.watching = true;

  void (async () => {
    let cursor = 0;
    const carry = { tail: "" };
    try {
      const initial = await client.terminalPoll({
        sessionId,
        cursor: 0,
        includeFirstPaint: false,
        waitMs: 0
      });
      if (active.cancelled || entry.active !== active) return;
      if (typeof initial.nextCursor === "number") cursor = initial.nextCursor;
      {
        const initState = typeof initial.state === "string" ? initial.state : "live";
        const initStatus = initial.status && typeof initial.status === "object"
          ? (initial.status as AgentTerminalStatus)
          : null;
        const unlocked = await handleTerminalOsc7501Lifecycle(
          { sessionId, state: initState, status: initStatus },
          world
        );
        if (unlocked || initState === "finished") return;
      }
      while (!active.cancelled && entry.active === active) {
        const polled = await client.terminalPoll({
          sessionId,
          cursor,
          includeFirstPaint: false,
          waitMs: 5000
        });
        if (active.cancelled || entry.active !== active) break;
        if (typeof polled.nextCursor === "number") cursor = polled.nextCursor;
        const state = typeof polled.state === "string" ? polled.state : "live";
        const status = polled.status && typeof polled.status === "object"
          ? (polled.status as AgentTerminalStatus)
          : null;
        const freshStates = extractOsc7501StatesFromChunks(polled.chunks, carry);
        let unlocked = false;
        for (const freshOscState of freshStates) {
          unlocked = await handleTerminalOsc7501Lifecycle(
            { sessionId, state, status, freshOscState },
            world
          );
          if (unlocked) break;
        }
        if (!unlocked) {
          unlocked = await handleTerminalOsc7501Lifecycle({ sessionId, state, status }, world);
        }
        if (unlocked || state === "finished") break;
      }
    } catch {
      // 终端会话不存在或已终止时释放锁，避免永久悬空。
      if (!active.cancelled && entry.active === active) {
        await settleTerminalActiveRoundLease(contextId, "cancelled", world);
      }
    }
  })();
}
