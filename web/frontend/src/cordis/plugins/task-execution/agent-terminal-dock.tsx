/**
 * 统一嵌入式终端工作台（change: 2026-11-21-unified-embedded-agent-terminal-and-hub）。
 *
 * 贴合 DESIGN.md 暖白/苍绿创作工作台风格的可折叠、可调宽（360px–820px）右侧终端工作台：
 * - 启动挂载时 listAgentTerminals() 自动恢复存活会话；
 * - 顶部单行标题栏展示当前激活会话的 OSC 7501 状态（working 脉动 / blocked 琥珀高亮 / error 红 / done 绿），不做多标签 Tab 栏；
 * - 支持关闭当前会话（killAgentTerminal）与收起面板；
 * - 聚焦渲染 EmbeddedAgentTerminal；
 * - 监听 OPEN_AGENT_TERMINAL_EVENT 与 SEND_CONTEXT_TO_AGENT_TERMINAL_EVENT；
 * - 优雅避让视口（setContentRect）。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import type {
  AgentCatalogToolId,
  AgentTerminalSessionView,
  AgentTerminalStatus,
  AssistantWorldScopeSelection,
  CreateAgentTerminalRequest,
  DecodedTerminalConnectionId,
} from "@woohaa3/contracts";
import {
  OPEN_AGENT_TERMINAL_EVENT,
  SEND_CONTEXT_TO_AGENT_TERMINAL_EVENT,
  agentTerminalWsUrl,
  createAgentTerminal,
  killAgentTerminal,
  listAgentTerminals,
  sendAgentTerminalContext,
  type ClientResult,
  type OpenAgentTerminalDetail,
  type SendContextToAgentTerminalDetail,
} from "../../services/agent-terminals-client.js";
import {
  EmbeddedAgentTerminal,
  type AgentTerminalXtermLoader,
} from "../agent-terminal/index.js";
import "./agent-terminal-dock.css";

export const AGENT_TERMINAL_DOCK_DEFAULT_WIDTH = 480;
export const AGENT_TERMINAL_DOCK_MIN_WIDTH = 360;
export const AGENT_TERMINAL_DOCK_MAX_WIDTH = 820;

export type AgentTerminalDockSnapshot = {
  isOpen: boolean;
  width: number;
  sessions: AgentTerminalSessionView[];
  activeSessionId: string | null;
};

class AgentTerminalDockStore {
  private snapshot: AgentTerminalDockSnapshot = {
    isOpen: false,
    width: AGENT_TERMINAL_DOCK_DEFAULT_WIDTH,
    sessions: [],
    activeSessionId: null,
  };
  private readonly listeners = new Set<() => void>();
  private readonly startingUntil = new Map<string, { deadline: number; baselineUpdatedAt?: string }>();

  getSnapshot = (): AgentTerminalDockSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private applyPendingWorking(session: AgentTerminalSessionView): AgentTerminalSessionView {
    const pending = this.startingUntil.get(session.sessionId);
    if (!pending) return session;
    const state = session.status?.state;
    if (state === "working" || state === "blocked") {
      this.startingUntil.delete(session.sessionId);
      return session;
    }
    if (
      (state === "done" || state === "error") &&
      session.status?.updatedAt &&
      session.status.updatedAt !== pending.baselineUpdatedAt
    ) {
      this.startingUntil.delete(session.sessionId);
      return session;
    }
    if (Date.now() >= pending.deadline) {
      this.startingUntil.delete(session.sessionId);
      return session;
    }
    return {
      ...session,
      status: {
        ...(session.status ?? {}),
        state: "working",
        updatedAt: session.status?.updatedAt ?? new Date().toISOString(),
      },
    };
  }

  markSessionStarting = (
    sessionId: string,
    baselineUpdatedAt?: string,
    ttlMs = 12_000,
  ): void => {
    this.startingUntil.set(sessionId, {
      deadline: Date.now() + ttlMs,
      ...(baselineUpdatedAt ? { baselineUpdatedAt } : {}),
    });
    const idx = this.snapshot.sessions.findIndex((s) => s.sessionId === sessionId);
    if (idx < 0) return;
    const nextSessions = [...this.snapshot.sessions];
    nextSessions[idx] = this.applyPendingWorking(nextSessions[idx]);
    this.snapshot = { ...this.snapshot, sessions: nextSessions };
    this.notify();
  };

  setOpen = (isOpen: boolean): void => {
    if (this.snapshot.isOpen === isOpen) return;
    this.snapshot = { ...this.snapshot, isOpen };
    this.notify();
  };

  toggleOpen = (): void => {
    this.setOpen(!this.snapshot.isOpen);
  };

  setWidth = (width: number): void => {
    const clamped = Math.min(
      AGENT_TERMINAL_DOCK_MAX_WIDTH,
      Math.max(AGENT_TERMINAL_DOCK_MIN_WIDTH, width)
    );
    if (this.snapshot.width === clamped) return;
    this.snapshot = { ...this.snapshot, width: clamped };
    this.notify();
  };

  setSessions = (sessions: AgentTerminalSessionView[]): void => {
    const normalized = sessions.map((session) => this.applyPendingWorking(session));
    let activeSessionId = this.snapshot.activeSessionId;
    if (normalized.length === 0) {
      activeSessionId = null;
    } else if (!activeSessionId || !normalized.some((s) => s.sessionId === activeSessionId)) {
      activeSessionId = normalized[normalized.length - 1].sessionId;
    }
    this.snapshot = { ...this.snapshot, sessions: normalized, activeSessionId };
    this.notify();
  };

  setActiveSessionId = (activeSessionId: string | null): void => {
    if (this.snapshot.activeSessionId === activeSessionId) return;
    this.snapshot = { ...this.snapshot, activeSessionId };
    this.notify();
  };

  addOrActivateSession = (
    session: AgentTerminalSessionView,
    options?: { open?: boolean }
  ): void => {
    const normalized = this.applyPendingWorking(session);
    const existingIndex = this.snapshot.sessions.findIndex(
      (s) => s.sessionId === normalized.sessionId
    );
    let nextSessions: AgentTerminalSessionView[];
    if (existingIndex >= 0) {
      nextSessions = [...this.snapshot.sessions];
      nextSessions[existingIndex] = normalized;
    } else {
      nextSessions = [...this.snapshot.sessions, normalized];
    }
    this.snapshot = {
      ...this.snapshot,
      sessions: nextSessions,
      activeSessionId: normalized.sessionId,
      isOpen: options?.open === false ? this.snapshot.isOpen : true,
    };
    this.notify();
  };

  updateSessionStatus = (
    sessionId: string,
    status: AgentTerminalStatus | null
  ): void => {
    const sessionIndex = this.snapshot.sessions.findIndex(
      (s) => s.sessionId === sessionId
    );
    if (sessionIndex < 0) return;
    const current = this.snapshot.sessions[sessionIndex];
    const updated = this.applyPendingWorking({ ...current, status });
    const nextSessions = [...this.snapshot.sessions];
    nextSessions[sessionIndex] = updated;
    this.snapshot = { ...this.snapshot, sessions: nextSessions };
    this.notify();
  };

  removeSession = (sessionId: string): void => {
    this.startingUntil.delete(sessionId);
    const nextSessions = this.snapshot.sessions.filter(
      (s) => s.sessionId !== sessionId
    );
    let nextActiveId = this.snapshot.activeSessionId;
    if (nextActiveId === sessionId) {
      nextActiveId = nextSessions.length > 0 ? nextSessions[nextSessions.length - 1].sessionId : null;
    }
    this.snapshot = {
      ...this.snapshot,
      sessions: nextSessions,
      activeSessionId: nextActiveId,
    };
    this.notify();
  };

  reset = (): void => {
    this.startingUntil.clear();
    this.snapshot = {
      isOpen: false,
      width: AGENT_TERMINAL_DOCK_DEFAULT_WIDTH,
      sessions: [],
      activeSessionId: null,
    };
    this.notify();
  };
}

// 通过 Symbol.for 挂到 globalThis，避免开发态 Vite HMR 重载模块时分裂成两个 store 实例导致点击「查看终端」打不开侧栏。
const DOCK_STORE_KEY = Symbol.for("woohaa3.agentTerminalDockStore");
const globalStoreHost = globalThis as unknown as Record<symbol, AgentTerminalDockStore | undefined>;
export const agentTerminalDockStore: AgentTerminalDockStore =
  globalStoreHost[DOCK_STORE_KEY] ?? (globalStoreHost[DOCK_STORE_KEY] = new AgentTerminalDockStore());

export type NodeTerminalSubmitInput = {
  canvasId: string;
  nodeId: string;
  nodeTitle?: string;
  mode?: "model3d" | "text" | "world" | "canvas-group";
  worldScope?: AssistantWorldScopeSelection;
  allowSceneAreaExpansion?: boolean;
  toolId: AgentCatalogToolId;
  customToolId?: string;
  serviceConnectionId?: string;
  roleId?: string;
  model?: string;
  prompt: string;
  assistantName: string;
  initialContext: string;
  referenceNodeIds?: string[];
  fetchImpl?: typeof fetch;
};

function sessionMatchesTool(
  session: AgentTerminalSessionView,
  toolId: AgentCatalogToolId,
  serviceConnectionId?: string,
  model?: string,
): boolean {
  if (session.toolId !== toolId) return false;
  if (serviceConnectionId) {
    if (session.serviceConnectionId !== serviceConnectionId) return false;
  } else if (session.serviceConnectionId) {
    return false;
  }
  const requestedModel = model?.trim();
  if (requestedModel && session.model?.trim() !== requestedModel) {
    return false;
  }
  return true;
}

export function selectNodeTerminal(
  snapshot: Pick<AgentTerminalDockSnapshot, "sessions" | "activeSessionId">,
  canvasId: string | undefined,
  nodeId: string,
): AgentTerminalSessionView | null {
  const matches = snapshot.sessions.filter((session) =>
    session.state === "live"
    && session.nodeId === nodeId
    && (!canvasId || !session.canvasId || session.canvasId === canvasId),
  );
  if (matches.length === 0) return null;
  if (snapshot.activeSessionId) {
    const active = matches.find((session) => session.sessionId === snapshot.activeSessionId);
    if (active) return active;
  }
  return matches[matches.length - 1] ?? null;
}

export function findNodeTerminal(
  canvasId: string,
  nodeId: string,
  tool?: { toolId: AgentCatalogToolId; serviceConnectionId?: string; model?: string },
): AgentTerminalSessionView | null {
  const snapshot = agentTerminalDockStore.getSnapshot();
  if (!tool) return selectNodeTerminal(snapshot, canvasId, nodeId);
  const matches = snapshot.sessions.filter((session) =>
    session.state === "live"
    && session.nodeId === nodeId
    && (!session.canvasId || session.canvasId === canvasId)
    && sessionMatchesTool(session, tool.toolId, tool.serviceConnectionId, tool.model),
  );
  return matches[matches.length - 1] ?? null;
}

/**
 * 是否还有存活的嵌入式终端会话。
 *
 * 画布「发送到终端」动作据此按需注册：一个终端都没有时该动作根本不应存在
 * （否则每个节点上方都挂着一个灰掉的按钮）。
 */
export function hasLiveTerminalSession(): boolean {
  return agentTerminalDockStore.getSnapshot().sessions.some((session) => session.state === "live");
}

export async function submitNodeTerminalPrompt(
  input: NodeTerminalSubmitInput,
): Promise<ClientResult<{ session: AgentTerminalSessionView; reused: boolean }>> {
  const listed = await listAgentTerminals({
    canvasId: input.canvasId,
    nodeId: input.nodeId,
  }, input.fetchImpl);
  const localSessions = agentTerminalDockStore.getSnapshot().sessions;
  const known = listed.ok ? listed.value.sessions : localSessions;
  const existing = known.find((session) =>
    session.state === "live"
    && session.nodeId === input.nodeId
    && (!session.canvasId || session.canvasId === input.canvasId)
    && sessionMatchesTool(session, input.toolId, input.serviceConnectionId, input.model),
  );
  if (existing) {
    const sent = await sendAgentTerminalContext(existing.sessionId, { text: input.prompt, submit: true }, input.fetchImpl);
    if (sent.ok) {
      agentTerminalDockStore.markSessionStarting(existing.sessionId, existing.status?.updatedAt);
    }
    agentTerminalDockStore.addOrActivateSession(existing, { open: false });
    if (!sent.ok) return sent;
    return { ok: true, value: { session: existing, reused: true } };
  }
  const staleMap = new Map<string, AgentTerminalSessionView>();
  for (const session of [...known, ...localSessions]) {
    if (
      session.state === "live"
      && session.nodeId === input.nodeId
      && (!session.canvasId || session.canvasId === input.canvasId)
    ) {
      staleMap.set(session.sessionId, session);
    }
  }
  const cleanTitle = input.nodeTitle?.trim();
  const request: CreateAgentTerminalRequest = {
    toolId: input.toolId,
    canvasId: input.canvasId,
    nodeId: input.nodeId,
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.worldScope ? { worldScope: input.worldScope } : {}),
    ...(typeof input.allowSceneAreaExpansion === "boolean" ? { allowSceneAreaExpansion: input.allowSceneAreaExpansion } : {}),
    title: cleanTitle ? `${cleanTitle} · ${input.assistantName}` : input.assistantName,
    initialContext: input.initialContext,
    submitInitialContext: true,
    ...(input.referenceNodeIds?.length ? { referenceNodeIds: input.referenceNodeIds } : {}),
    ...(input.roleId ? { roleId: input.roleId } : {}),
    ...(input.customToolId ? { customToolId: input.customToolId } : {}),
    ...(input.serviceConnectionId ? { serviceConnectionId: input.serviceConnectionId } : {}),
    ...(input.model ? { model: input.model } : {}),
  };
  const created = await createAgentTerminal(request, input.fetchImpl);
  if (!created.ok) return created;
  for (const stale of staleMap.values()) {
    if (stale.sessionId === created.value.session.sessionId) continue;
    agentTerminalDockStore.removeSession(stale.sessionId);
    void killAgentTerminal(stale.sessionId, input.fetchImpl).catch(() => undefined);
  }
  agentTerminalDockStore.markSessionStarting(
    created.value.session.sessionId,
    created.value.session.status?.updatedAt,
  );
  agentTerminalDockStore.addOrActivateSession(created.value.session, { open: false });
  return { ok: true, value: { session: created.value.session, reused: false } };
}

export function terminalSpecMatchesSession(
  session: AgentTerminalSessionView,
  spec: DecodedTerminalConnectionId,
): boolean {
  if (spec.kind === "custom") return session.toolId === "custom";
  if (spec.kind === "provider") return sessionMatchesTool(session, spec.toolId, spec.serviceConnectionId);
  return sessionMatchesTool(session, spec.toolId);
}

export type AgentTerminalDockProps = {
  canvasId?: string;
  runtime?: { setContentRect: (rect: { right: number }) => void };
  isOpen?: boolean;
  onClose?: () => void;
  loadXterm?: AgentTerminalXtermLoader;
  fetchImpl?: typeof fetch;
};

export function AgentTerminalDock(props: AgentTerminalDockProps): ReactElement | null {
  const {
    canvasId,
    runtime,
    isOpen: controlledIsOpen,
    loadXterm,
    fetchImpl,
  } = props;

  const snapshot = useSyncExternalStore(
    agentTerminalDockStore.subscribe,
    agentTerminalDockStore.getSnapshot,
    agentTerminalDockStore.getSnapshot
  );

  const isOpen = controlledIsOpen !== undefined ? controlledIsOpen : snapshot.isOpen;
  const width = snapshot.width;
  const sessions = snapshot.sessions;
  const activeSessionId = snapshot.activeSessionId;

  const activeSession = sessions.find((s) => s.sessionId === activeSessionId) ?? null;

  // 视口避让同步
  useEffect(() => {
    if (isOpen) {
      runtime?.setContentRect({ right: width });
    } else {
      runtime?.setContentRect({ right: 0 });
    }
  }, [isOpen, width, runtime]);

  useEffect(() => {
    return () => {
      runtime?.setContentRect({ right: 0 });
    };
  }, [runtime]);

  // 挂载时恢复当前工作区仍在存活的终端会话
  useEffect(() => {
    let disposed = false;
    void listAgentTerminals(canvasId ? { canvasId } : false, fetchImpl).then((res) => {
      if (disposed) return;
      if (res.ok && Array.isArray(res.value.sessions)) {
        const liveSessions = res.value.sessions.filter((s) => s.state === "live");
        const current = agentTerminalDockStore.getSnapshot().sessions;
        const merged = [...liveSessions];
        for (const local of current) {
          if (!merged.some((session) => session.sessionId === local.sessionId)) merged.push(local);
        }
        if (merged.length > 0) {
          agentTerminalDockStore.setSessions(merged);
          if (!agentTerminalDockStore.getSnapshot().activeSessionId) {
            agentTerminalDockStore.setActiveSessionId(merged[0].sessionId);
          }
        }
      }
    });
    return () => {
      disposed = true;
    };
  }, [canvasId, fetchImpl]);

  // 面板收起期间有存活会话时低频同步 OSC 7501 状态，让节点执行面板按钮实时反映执行中/需确认/完成。
  const hasLiveSessions = sessions.some((s) => s.state === "live");
  useEffect(() => {
    if (isOpen || !hasLiveSessions) return;
    let disposed = false;
    const timer = window.setInterval(() => {
      void listAgentTerminals(canvasId ? { canvasId } : false, fetchImpl).then((res) => {
        if (disposed || !res.ok || !Array.isArray(res.value.sessions)) return;
        const liveSessions = res.value.sessions.filter((s) => s.state === "live");
        agentTerminalDockStore.setSessions(liveSessions);
      });
    }, 1200);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [isOpen, hasLiveSessions, canvasId, fetchImpl]);

  // 监听打开与上下文发送事件
  useEffect(() => {
    const handleOpen = async (e: Event) => {
      const detail = (e as CustomEvent<OpenAgentTerminalDetail>).detail;
      if (!detail) return;
      agentTerminalDockStore.setOpen(true);

      if (detail.session) {
        agentTerminalDockStore.addOrActivateSession(detail.session);
      } else if (detail.sessionId) {
        agentTerminalDockStore.setActiveSessionId(detail.sessionId);
        agentTerminalDockStore.setOpen(true);
      } else if (detail.create) {
        const res = await createAgentTerminal(detail.create, fetchImpl);
        if (res.ok && res.value.session) {
          agentTerminalDockStore.addOrActivateSession(res.value.session);
        }
      } else if (detail.nodeId) {
        const match = selectNodeTerminal(
          agentTerminalDockStore.getSnapshot(),
          detail.canvasId,
          detail.nodeId,
        );
        if (match) agentTerminalDockStore.addOrActivateSession(match);
      }
    };

    const handleSend = async (e: Event) => {
      const detail = (e as CustomEvent<SendContextToAgentTerminalDetail>).detail;
      if (!detail || !detail.text) return;
      agentTerminalDockStore.setOpen(true);

      const bound = detail.nodeId
        ? selectNodeTerminal(
          agentTerminalDockStore.getSnapshot(),
          detail.canvasId,
          detail.nodeId,
        )
        : null;
      const targetId =
        detail.sessionId || bound?.sessionId || agentTerminalDockStore.getSnapshot().activeSessionId;
      if (targetId) {
        await sendAgentTerminalContext(
          targetId,
          { text: detail.text, submit: detail.submit },
          fetchImpl
        );
      } else {
        globalThis.dispatchEvent(
          new CustomEvent("woohaa3-open-agent-assistant", {
            detail: { canvasId: detail.canvasId || canvasId },
          })
        );
      }
    };

    globalThis.addEventListener(OPEN_AGENT_TERMINAL_EVENT, handleOpen);
    globalThis.addEventListener(SEND_CONTEXT_TO_AGENT_TERMINAL_EVENT, handleSend);

    return () => {
      globalThis.removeEventListener(OPEN_AGENT_TERMINAL_EVENT, handleOpen);
      globalThis.removeEventListener(SEND_CONTEXT_TO_AGENT_TERMINAL_EVENT, handleSend);
    };
  }, [canvasId, fetchImpl]);

  // 左边缘拖拽调宽
  const [isDragging, setIsDragging] = useState(false);
  const dragStartXRef = useRef(0);
  const dragStartWidthRef = useRef(width);

  const handleResizeMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      setIsDragging(true);
      dragStartXRef.current = e.clientX;
      dragStartWidthRef.current = width;

      const onMouseMove = (moveEvent: MouseEvent) => {
        const delta = dragStartXRef.current - moveEvent.clientX;
        const newWidth = Math.min(
          AGENT_TERMINAL_DOCK_MAX_WIDTH,
          Math.max(AGENT_TERMINAL_DOCK_MIN_WIDTH, dragStartWidthRef.current + delta)
        );
        agentTerminalDockStore.setWidth(newWidth);
        runtime?.setContentRect({ right: newWidth });
      };

      const onMouseUp = () => {
        setIsDragging(false);
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
      };

      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
    },
    [width, runtime]
  );

  // 重置/终止当前会话；无剩余会话时顺带收起侧栏，避免留下空白面板
  const handleKillSession = useCallback(
    async (sessionId: string, e?: React.MouseEvent) => {
      e?.stopPropagation();
      await killAgentTerminal(sessionId, fetchImpl);
      agentTerminalDockStore.removeSession(sessionId);
      if (agentTerminalDockStore.getSnapshot().sessions.length === 0) {
        agentTerminalDockStore.setOpen(false);
        runtime?.setContentRect({ right: 0 });
      }
    },
    [fetchImpl, runtime]
  );

  // 收起工作台
  const handleCollapse = useCallback(() => {
    agentTerminalDockStore.setOpen(false);
    runtime?.setContentRect({ right: 0 });
    props.onClose?.();
  }, [runtime, props]);

  if (!isOpen) return null;

  return (
    <div
      className="agent-terminal-dock"
      style={{ width: `${width}px` }}
      data-testid="agent-terminal-dock"
    >
      <div
        className={`agent-terminal-dock__resize-handle ${isDragging ? "is-dragging" : ""}`}
        onMouseDown={handleResizeMouseDown}
        data-testid="agent-terminal-dock-resize-handle"
      />

      <div className="agent-terminal-dock__body">
        {activeSession ? (
          <EmbeddedAgentTerminal
            key={activeSession.sessionId}
            session={activeSession}
            wsUrl={agentTerminalWsUrl(activeSession.sessionId)}
            onClose={() => void handleKillSession(activeSession.sessionId)}
            onCollapse={handleCollapse}
            onStatusChange={(status) => {
              agentTerminalDockStore.updateSessionStatus(activeSession.sessionId, status);
            }}
            {...(loadXterm ? { loadXterm } : {})}
          />
        ) : (
          <>
            <div className="agent-terminal-dock__header">
              <div
                className="agent-terminal-dock__heading"
                data-testid="agent-terminal-dock-heading"
                data-session-id=""
              >
                <span className="agent-terminal-dock__heading-title">终端</span>
              </div>
              <div className="agent-terminal-dock__actions">
                <button
                  type="button"
                  className="agent-terminal-dock__btn agent-terminal-dock__btn--collapse"
                  onClick={handleCollapse}
                  title="收起终端栏"
                  data-testid="agent-terminal-collapse-btn"
                >
                  收起
                </button>
              </div>
            </div>
            <div className="agent-terminal-dock__empty">
              <p className="agent-terminal-dock__empty-text">暂无运行中的助手终端</p>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
