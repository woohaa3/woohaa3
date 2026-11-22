/**
 * 嵌入式 Agent 终端组件
 * （change: 2026-11-21-unified-embedded-agent-terminal-and-hub）。
 *
 * 一块挂在画布页里的真实 PTY 屏幕：xterm 负责渲染，宿主桥 WebSocket 负责字节流，
 * OSC 7501 状态驱动顶部那一行克制的状态指示。xterm 依赖懒加载，测试可注入替身。
 */
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import type {
  AgentTerminalSessionView,
  AgentTerminalStatus,
  AgentTerminalThemeMode
} from "@woohaa3/contracts/extension";
import { createAgentTerminalTheme } from "./terminal-theme.js";
import { useTerminalFocusGuard } from "./use-terminal-focus-guard.js";
import { AgentTerminalWsClient } from "./terminal-ws-client.js";
import "@xterm/xterm/css/xterm.css";
import "./embedded-terminal.css";

type XtermTerminalInstance = InstanceType<typeof import("@xterm/xterm").Terminal>;
type FitAddonInstance = InstanceType<typeof import("@xterm/addon-fit").FitAddon>;

/** 懒加载取得的 xterm 模块面。WebglAddon 缺失 / 加载失败时为 null。 */
export type AgentTerminalXtermModules = {
  Terminal: typeof import("@xterm/xterm").Terminal;
  FitAddon: typeof import("@xterm/addon-fit").FitAddon;
  WebglAddon: typeof import("@xterm/addon-webgl").WebglAddon | null;
};

export type AgentTerminalXtermLoader = () => Promise<AgentTerminalXtermModules>;

/** 视口尺寸变化后的 fit/resize 防抖窗口。 */
export const AGENT_TERMINAL_RESIZE_DEBOUNCE_MS = 120;

const PING_INTERVAL_MS = 25_000;

/** 默认加载器：xterm + fit 必需，webgl 尽力而为。 */
export async function loadAgentTerminalXtermModules(): Promise<AgentTerminalXtermModules> {
  const [xterm, fitAddon] = await Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit")
  ]);
  let webglAddon: AgentTerminalXtermModules["WebglAddon"] = null;
  try {
    const webgl = await import("@xterm/addon-webgl");
    webglAddon = webgl.WebglAddon;
  } catch {
    // 没有 WebGL / 产物缺失：静默回退 xterm 默认渲染器。
    webglAddon = null;
  }
  return { Terminal: xterm.Terminal, FitAddon: fitAddon.FitAddon, WebglAddon: webglAddon };
}

export type EmbeddedAgentTerminalProps = {
  session: AgentTerminalSessionView;
  /** 宿主桥地址：逻辑路径或完整 `http(s)/ws(s)` 地址。 */
  wsUrl: string;
  /** 应用挂载前缀，只对逻辑路径生效。 */
  basePath?: string;
  themeMode?: AgentTerminalThemeMode;
  onThemeModeChange?: (mode: AgentTerminalThemeMode) => void;
  onStatusChange?: (status: AgentTerminalStatus | null) => void;
  onExit?: (exitCode: number | null) => void;
  onRequestRestart?: () => void;
  /** 结束终端会话（调用 kill）；独立态显示 ×，侧栏态显示「关闭会话」。 */
  onClose?: () => void;
  /** 收起外层侧栏（不终止会话）；提供时与终端控制合成同一条顶栏。 */
  onCollapse?: () => void;
  /** 测试注入；缺省懒加载真实 xterm。 */
  loadXterm?: AgentTerminalXtermLoader;
};

function readGlobalAppThemeMode(): AgentTerminalThemeMode {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset?.appTheme === "dark" ? "dark" : "light";
}

export function EmbeddedAgentTerminal(props: EmbeddedAgentTerminalProps): ReactElement {
  const {
    session,
    wsUrl,
    basePath,
    themeMode,
    onThemeModeChange,
    onStatusChange,
    onExit,
    onRequestRestart,
    onClose,
    onCollapse,
    loadXterm
  } = props;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<XtermTerminalInstance | null>(null);
  const fitAddonRef = useRef<FitAddonInstance | null>(null);
  const clientRef = useRef<AgentTerminalWsClient | null>(null);

  const [mode, setMode] = useState<AgentTerminalThemeMode>(
    () => themeMode ?? readGlobalAppThemeMode()
  );
  const [status, setStatus] = useState<AgentTerminalStatus | null>(session.status ?? null);
  const [exitCode, setExitCode] = useState<number | null>(session.exitCode);

  const modeRef = useRef(mode);
  modeRef.current = mode;
  const callbacksRef = useRef({ onStatusChange, onExit, onThemeModeChange });

  useTerminalFocusGuard(containerRef);

  useEffect(() => {
    callbacksRef.current = { onStatusChange, onExit, onThemeModeChange };
  });

  useEffect(() => {
    if (themeMode) {
      setMode(themeMode);
      return;
    }
    const sync = () => {
      const next = readGlobalAppThemeMode();
      setMode((current) => {
        if (current === next) return current;
        callbacksRef.current.onThemeModeChange?.(next);
        return next;
      });
    };
    sync();
    if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-app-theme"]
    });
    return () => observer.disconnect();
  }, [themeMode]);

  // 新会话：按初始快照重置展示状态。session.status 的后续变更只走 WebSocket 帧，
  // 不因父层重渲染回灌，避免把实时状态覆盖回创建时刻。
  const sessionId = session.sessionId;
  useEffect(() => {
    setStatus(session.status ?? null);
    setExitCode(session.exitCode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  useEffect(() => {
    callbacksRef.current.onStatusChange?.(status);
  }, [status]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.options.theme = createAgentTerminalTheme(mode);
  }, [mode]);

  useEffect(() => {
    let disposed = false;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let observer: ResizeObserver | null = null;
    let dataDisposable: { dispose(): void } | null = null;

    const sendResize = (): void => {
      const terminal = terminalRef.current;
      if (terminal) clientRef.current?.sendResize(terminal.cols, terminal.rows);
    };

    const scheduleFit = (): void => {
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = null;
        if (disposed) return;
        try {
          fitAddonRef.current?.fit();
        } catch {
          // 容器尚未布局（尺寸为 0）时忽略，下一次观察再试。
        }
        sendResize();
      }, AGENT_TERMINAL_RESIZE_DEBOUNCE_MS);
    };

    const loader = loadXterm ?? loadAgentTerminalXtermModules;
    void loader()
      .then((modules) => {
        if (disposed || !screenRef.current) return;

        const terminal = new modules.Terminal({
          allowProposedApi: true,
          convertEol: false,
          cursorBlink: true,
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
          fontSize: 12,
          lineHeight: 1.2,
          scrollback: 5_000,
          theme: createAgentTerminalTheme(modeRef.current)
        });
        const fitAddon = new modules.FitAddon();
        terminal.loadAddon(fitAddon);
        if (modules.WebglAddon) {
          try {
            terminal.loadAddon(new modules.WebglAddon());
          } catch {
            // 静默回退默认渲染器。
          }
        }
        terminal.open(screenRef.current);
        try {
          fitAddon.fit();
        } catch {
          // 首帧尺寸可能为 0；交给 ResizeObserver。
        }
        dataDisposable = terminal.onData((data) => {
          clientRef.current?.sendInput(data);
        });
        terminalRef.current = terminal;
        fitAddonRef.current = fitAddon;

        const client = new AgentTerminalWsClient({
          url: wsUrl,
          basePath,
          pingIntervalMs: PING_INTERVAL_MS,
          handlers: {
            onFirstPaint: (bytes, firstPaintSession) => {
              const target = terminalRef.current;
              if (!target) return;
              target.reset();
              target.write(bytes);
              setStatus(firstPaintSession.status ?? null);
            },
            onOutput: (bytes) => {
              terminalRef.current?.write(bytes);
            },
            onStatus: (next) => {
              setStatus(next);
            },
            onExit: (code) => {
              setExitCode(code);
              setStatus((previous) => previous ?? { state: "done" });
              callbacksRef.current.onExit?.(code);
            },
            onError: (code, message) => {
              setStatus({ state: "error", msg: message === "" ? code : message });
            }
          }
        });
        clientRef.current = client;
        client.connect();
        sendResize();

        if (typeof ResizeObserver !== "undefined") {
          observer = new ResizeObserver(() => scheduleFit());
          observer.observe(screenRef.current);
        }
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setStatus({
          state: "error",
          msg: error instanceof Error ? error.message : String(error)
        });
      });

    return () => {
      disposed = true;
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      observer?.disconnect();
      clientRef.current?.dispose();
      clientRef.current = null;
      dataDisposable?.dispose();
      dataDisposable = null;
      fitAddonRef.current = null;
      const terminal = terminalRef.current;
      terminalRef.current = null;
      if (terminal) {
        try {
          terminal.dispose();
        } catch {
          // 已释放。
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsUrl, basePath, loadXterm, sessionId]);

  const focusTerminal = useCallback((): void => {
    terminalRef.current?.focus();
  }, []);

  const interrupt = useCallback((): void => {
    clientRef.current?.sendInterrupt();
  }, []);

  const state = status?.state ?? "idle";
  const blocked = state === "blocked";
  const blockedText = status?.msg && status.msg.trim() !== "" ? status.msg : "等待操作确认";
  const canRestart =
    typeof onRequestRestart === "function" &&
    (exitCode !== null || state === "error" || state === "done");

  return (
    <div
      ref={containerRef}
      className="agent-terminal"
      data-theme={mode}
      data-state={state}
      data-exit-code={exitCode === null ? undefined : String(exitCode)}
    >
      <div className="agent-terminal__bar" data-testid="agent-terminal-bar">
        <div
          className="agent-terminal__heading"
          data-testid="agent-terminal-dock-heading"
          data-session-id={session.sessionId}
          title={`${session.title || session.toolId} (${state})`}
        >
          <span className="agent-terminal__state" data-state={state}>
            <span className="agent-terminal__dot" data-state={state} />
          </span>
          <span className="agent-terminal__title">{session.title || session.toolId}</span>
          {blocked ? <span className="agent-terminal__badge">需确认</span> : null}
        </div>
        <span className="agent-terminal__actions">
          {canRestart ? (
            <button type="button" className="agent-terminal__action" onClick={onRequestRestart}>
              重启
            </button>
          ) : null}
          <button
            type="button"
            className="agent-terminal__action"
            onClick={interrupt}
            disabled={exitCode !== null}
            title="发送 Ctrl+C 中断"
          >
            中断
          </button>
          {onClose ? (
            onCollapse ? (
              <button
                type="button"
                className="agent-terminal__action agent-terminal__action--danger"
                onClick={onClose}
                title="重置会话：终止当前进程，下次生成将开启新会话"
                data-testid="agent-terminal-kill-btn"
              >
                重置
              </button>
            ) : (
              <button
                type="button"
                className="agent-terminal__action agent-terminal__action--close"
                onClick={onClose}
                title="关闭终端"
              >
                ×
              </button>
            )
          ) : null}
          {onCollapse ? (
            <>
              <span className="agent-terminal__divider" aria-hidden="true" />
              <button
                type="button"
                className="agent-terminal__action agent-terminal__action--collapse"
                onClick={onCollapse}
                title="收起终端栏"
                data-testid="agent-terminal-collapse-btn"
              >
                收起
              </button>
            </>
          ) : null}
        </span>
      </div>
      {blocked ? (
        <button type="button" className="agent-terminal__blocked" onClick={focusTerminal}>
          <span className="agent-terminal__badge">需确认</span>
          <span className="agent-terminal__blocked-text">{blockedText}</span>
        </button>
      ) : null}
      <div ref={screenRef} className="agent-terminal__screen" />
    </div>
  );
}
