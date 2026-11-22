/**
 * @vitest-environment jsdom
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerCanvas, AgentTerminalSessionView } from "@woohaa3/contracts";
import { formatCanvasSelectionForTerminal } from "./canvas-context-formatter.js";
import {
  AgentTerminalDock,
  agentTerminalDockStore,
  findNodeTerminal,
  hasLiveTerminalSession,
  selectNodeTerminal,
  submitNodeTerminalPrompt,
} from "./agent-terminal-dock.js";
import {
  dispatchOpenAgentTerminal,
} from "../../services/agent-terminals-client.js";

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = FakeWebSocket.OPEN;
  url: string;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    setTimeout(() => this.onopen?.(), 0);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

const mockLoadXterm = () => {
  class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    open = vi.fn();
    write = vi.fn();
    onData = vi.fn(() => ({ dispose: () => {} }));
    loadAddon = vi.fn();
    dispose = vi.fn();
    focus = vi.fn();
    reset = vi.fn();
  }
  class MockFitAddon {
    fit = vi.fn();
    dispose = vi.fn();
  }
  return Promise.resolve({
    Terminal: MockTerminal as never,
    FitAddon: MockFitAddon as never,
    WebglAddon: null,
  });
};

const createMockCanvas = (): ServerCanvas => ({
  id: "test-canvas-1",
  title: "测试创作工作台",
  revision: 1,
  document: {
    schemaVersion: "asset-canvas-v1",
    nodes: [
      { id: "node-text-1", type: "text" },
      { id: "node-img-1", type: "image" },
      { id: "node-model-1", type: "model3d" },
    ],
    edges: [],
    updatedAt: "2026-11-21T10:00:00Z",
  },
  nodeData: {
    "node-text-1": {
      title: "故事台本大纲",
      prompt: "写一个关于赛博朋克城市的开篇剧本",
      result: {
        kind: "text",
        text: "夜幕降临，霓虹灯光在雨水中闪烁，飞艇缓缓穿过摩天大楼群。",
      },
    },
    "node-img-1": {
      title: "赛博雨夜分镜",
      prompt: "Cinematic shot of neon cyberpunk city in rain",
      outputAssetId: "asset-img-001",
      result: {
        kind: "image",
        url: "https://example.com/assets/cyberpunk-rain.png",
      },
    },
    "node-model-1": {
      title: "飞艇主角机体",
      prompt: "Low poly stylized sci-fi gunship",
      modelSourceKind: "glb",
      modelAssetId: "asset-model-001",
      modelScript: "const ship = scene.createMesh('ship');",
    },
  },
  assets: [
    {
      id: "asset-img-001",
      title: "赛博雨夜分镜原图",
      mediaKind: "image",
      source: "generated",
      status: "ready",
      url: "https://example.com/assets/cyberpunk-rain.png",
      createdAt: "2026-11-21T10:00:00Z",
    },
    {
      id: "asset-model-001",
      title: "飞艇主角机体 GLB",
      mediaKind: "file",
      source: "uploaded",
      status: "ready",
      url: "https://example.com/assets/gunship.glb",
      createdAt: "2026-11-21T10:00:00Z",
    },
  ],
  jobs: [],
  updatedAt: "2026-11-21T10:00:00Z",
});

describe("agent-terminal-dock", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("WebSocket", FakeWebSocket);
    agentTerminalDockStore.reset();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // A. 选区上下文格式化器测试
  describe("formatCanvasSelectionForTerminal", () => {
    const canvas = createMockCanvas();

    it("格式化文本节点包含节点 ID、类型、Prompt 与正文", () => {
      const formatted = formatCanvasSelectionForTerminal(canvas, ["node-text-1"]);
      expect(formatted).toContain("[Canvas Selection Context]");
      expect(formatted).toContain("测试创作工作台");
      expect(formatted).toContain("Node: node-text-1 (text) \"故事台本大纲\"");
      expect(formatted).toContain("Prompt: 写一个关于赛博朋克城市的开篇剧本");
      expect(formatted).toContain("Text: 夜幕降临，霓虹灯光在雨水中闪烁");
    });

    it("格式化图片节点包含图片 Asset ID、Media URL 与 Prompt", () => {
      const formatted = formatCanvasSelectionForTerminal(canvas, ["node-img-1"]);
      expect(formatted).toContain("Node: node-img-1 (image) \"赛博雨夜分镜\"");
      expect(formatted).toContain("Prompt: Cinematic shot of neon cyberpunk city in rain");
      expect(formatted).toContain("Asset ID: asset-img-001");
      expect(formatted).toContain("Media URL: https://example.com/assets/cyberpunk-rain.png");
    });

    it("格式化 3D 节点包含模型资产 ID、Source Kind 与脚本摘要", () => {
      const formatted = formatCanvasSelectionForTerminal(canvas, ["node-model-1"]);
      expect(formatted).toContain("Node: node-model-1 (model3d) \"飞艇主角机体\"");
      expect(formatted).toContain("Source Kind: glb");
      expect(formatted).toContain("Model Asset ID: asset-model-001");
      expect(formatted).toContain("Model URL: https://example.com/assets/gunship.glb");
      expect(formatted).toContain("Model Script: const ship = scene.createMesh('ship');");
    });

    it("同时格式化多个节点并忽略非选中节点", () => {
      const formatted = formatCanvasSelectionForTerminal(canvas, [
        "node-text-1",
        "node-img-1",
        "node-model-1",
      ]);
      expect(formatted).toContain("node-text-1");
      expect(formatted).toContain("node-img-1");
      expect(formatted).toContain("node-model-1");
    });

    it("空选区或无效节点返回空字符串", () => {
      expect(formatCanvasSelectionForTerminal(canvas, [])).toBe("");
      expect(formatCanvasSelectionForTerminal(canvas, ["non-existent-node"])).toBe("");
      expect(formatCanvasSelectionForTerminal(null, ["node-text-1"])).toBe("");
    });
  });

  // B. 挂载自动恢复 listAgentTerminals 存活会话
  it("挂载时调用 listAgentTerminals 自动恢复存活会话并激活首个会话", async () => {
    const mockSession: AgentTerminalSessionView = {
      sessionId: "term-codex-1",
      toolId: "codex",
      title: "Codex CLI",
      state: "live",
      status: { state: "working" },
      cols: 80,
      rows: 24,
      pid: 1234,
      exitCode: null,
      canvasId: "test-canvas-1",
      nodeId: null,
      serviceConnectionId: null,
      model: "gpt-4o",
      createdAt: "2026-11-21T10:00:00Z",
    };

    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/api/agent-terminals")) {
        return {
          ok: true,
          text: async () => JSON.stringify({ sessions: [mockSession] }),
        };
      }
      return { ok: true, text: async () => "{}" };
    });

    const setContentRect = vi.fn();
    agentTerminalDockStore.setOpen(true);

    await act(async () => {
      root.render(
        <AgentTerminalDock
          canvasId="test-canvas-1"
          runtime={{ setContentRect }}
          loadXterm={mockLoadXterm}
          fetchImpl={mockFetch as never}
        />
      );
    });

    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/agent-terminals"),
      expect.anything()
    );

    // 合并为单条标题栏，不存在重复双顶栏或多标签 Tab 栏
    expect(host.querySelector('[role="tablist"]')).toBeNull();
    expect(host.querySelectorAll(".agent-terminal__bar, .agent-terminal-dock__header")).toHaveLength(1);
    const heading = host.querySelector('[data-testid="agent-terminal-dock-heading"]');
    expect(heading).not.toBeNull();
    expect(heading?.textContent).toContain("Codex CLI");

    // working 状态圆点
    const dot = heading?.querySelector('.agent-terminal__dot[data-state="working"]');
    expect(dot).not.toBeNull();

    // 视口避让已生效
    expect(setContentRect).toHaveBeenCalledWith({ right: expect.any(Number) });
  });

  // B2. 单条顶栏无多标签 Tab、无发送选区、无新建入口
  it("单条顶栏合并控制动作且不渲染 Tab 栏、发送选区或新建入口", async () => {
    const setContentRect = vi.fn();
    const mockSession: AgentTerminalSessionView = {
      sessionId: "term-header-1",
      toolId: "codex",
      title: "Codex",
      state: "live",
      status: { state: "idle" },
      cols: 80,
      rows: 24,
      pid: 111,
      exitCode: null,
      canvasId: "test-canvas-1",
      nodeId: "node-text-1",
      serviceConnectionId: null,
      model: null,
      createdAt: "2026-11-22T00:00:00Z",
    };
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => JSON.stringify({ sessions: [mockSession] }),
    });
    agentTerminalDockStore.setOpen(true);
    await act(async () => {
      root.render(
        <AgentTerminalDock
          canvasId="test-canvas-1"
          runtime={{ setContentRect }}
          loadXterm={mockLoadXterm}
          fetchImpl={mockFetch as never}
        />
      );
    });

    expect(host.querySelector('[role="tablist"]')).toBeNull();
    expect(host.querySelectorAll(".agent-terminal__bar, .agent-terminal-dock__header")).toHaveLength(1);
    const actions = host.querySelector(".agent-terminal__actions")!;
    expect([...actions.querySelectorAll("button")].map(button => button.textContent?.trim()))
      .toEqual(["中断", "重置", "收起"]);
    expect(host.querySelector('[data-testid="agent-terminal-send-selection-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="agent-terminal-new-btn"]')).toBeNull();

    // 点击「+ 新建」曾派发的跳转事件不再出现
    const opened = vi.fn();
    globalThis.addEventListener("woohaa3-open-agent-assistant", opened);
    try {
      await act(async () => actions.querySelector<HTMLButtonElement>('[data-testid="agent-terminal-collapse-btn"]')!.click());
      expect(opened).not.toHaveBeenCalled();
    } finally {
      globalThis.removeEventListener("woohaa3-open-agent-assistant", opened);
    }
  });

  // C. 监听 dispatchOpenAgentTerminal 自动展开并切换当前会话
  it("监听 dispatchOpenAgentTerminal 自动展开工作台并切换当前展示会话", async () => {
    const setContentRect = vi.fn();
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => JSON.stringify({ sessions: [] }),
    });

    await act(async () => {
      root.render(
        <AgentTerminalDock
          canvasId="test-canvas-1"
          runtime={{ setContentRect }}
          loadXterm={mockLoadXterm}
          fetchImpl={mockFetch as never}
        />
      );
    });

    // 没有节点绑定会话时不占画布，也不显示孤立把手
    expect(host.querySelector('[data-testid="agent-terminal-dock-collapsed-trigger"]')).toBeNull();
    expect(host.querySelector('[data-testid="agent-terminal-dock"]')).toBeNull();

    // 派发打开 session 事件
    const sessionClaude: AgentTerminalSessionView = {
      sessionId: "term-claude-2",
      toolId: "claude",
      title: "Claude Code",
      state: "live",
      status: { state: "idle" },
      cols: 80,
      rows: 24,
      pid: 2345,
      exitCode: null,
      canvasId: "test-canvas-1",
      nodeId: null,
      serviceConnectionId: null,
      model: "claude-3-7-sonnet",
      createdAt: "2026-11-21T10:05:00Z",
    };

    await act(async () => {
      dispatchOpenAgentTerminal({ session: sessionClaude });
    });

    // 工作台已展开，标题栏展示 Claude 会话
    const dock = host.querySelector('[data-testid="agent-terminal-dock"]');
    expect(dock).not.toBeNull();
    expect(host.querySelector('[data-testid="agent-terminal-dock-heading"]')?.getAttribute("data-session-id")).toBe("term-claude-2");
    expect(host.querySelector('[data-testid="agent-terminal-dock-heading"]')?.textContent).toContain("Claude Code");

    // 再切到一个 Agy 会话
    const sessionAgy: AgentTerminalSessionView = {
      sessionId: "term-agy-3",
      toolId: "agy",
      title: "Antigravity",
      state: "live",
      status: { state: "blocked" },
      cols: 80,
      rows: 24,
      pid: 3456,
      exitCode: null,
      canvasId: "test-canvas-1",
      nodeId: null,
      serviceConnectionId: null,
      model: "gemini-pro",
      createdAt: "2026-11-21T10:10:00Z",
    };

    await act(async () => {
      dispatchOpenAgentTerminal({ session: sessionAgy });
    });

    const heading = host.querySelector('[data-testid="agent-terminal-dock-heading"]');
    expect(heading?.getAttribute("data-session-id")).toBe("term-agy-3");
    // blocked 状态指示
    expect(heading?.querySelector('.agent-terminal__dot[data-state="blocked"]')).not.toBeNull();

    // 切回 Claude 会话
    await act(async () => {
      dispatchOpenAgentTerminal({ sessionId: "term-claude-2" });
    });
    expect(host.querySelector('[data-testid="agent-terminal-dock-heading"]')?.getAttribute("data-session-id")).toBe("term-claude-2");
  });

  // E. 收起面板不调用 killAgentTerminal，点击关闭会话按钮调用 killAgentTerminal
  it("收起面板不调用 killAgentTerminal，点击关闭会话按钮调用 killAgentTerminal", async () => {
    const mockSession: AgentTerminalSessionView = {
      sessionId: "term-to-kill",
      toolId: "codex",
      title: "Codex To Kill",
      state: "live",
      status: { state: "idle" },
      cols: 80,
      rows: 24,
      pid: 8888,
      exitCode: null,
      canvasId: "test-canvas-1",
      nodeId: "node-model-1",
      serviceConnectionId: null,
      model: "gpt-4o",
      createdAt: "2026-11-21T10:00:00Z",
    };

    const deletedUrls: string[] = [];
    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        deletedUrls.push(url);
        return { ok: true, text: async () => JSON.stringify({ ok: true }) };
      }
      if (url.includes("/api/agent-terminals")) {
        return { ok: true, text: async () => JSON.stringify({ sessions: [mockSession] }) };
      }
      return { ok: true, text: async () => "{}" };
    });

    const setContentRect = vi.fn();
    agentTerminalDockStore.setOpen(true);

    await act(async () => {
      root.render(
        <AgentTerminalDock
          canvasId="test-canvas-1"
          runtime={{ setContentRect }}
          loadXterm={mockLoadXterm}
          fetchImpl={mockFetch as never}
        />
      );
    });

    // 确认面板展开并展示当前会话标题
    expect(host.querySelector('[data-testid="agent-terminal-dock-heading"]')?.getAttribute("data-session-id")).toBe("term-to-kill");

    // 1. 点击「收起」按钮
    const collapseBtn = host.querySelector<HTMLButtonElement>('[data-testid="agent-terminal-collapse-btn"]');
    expect(collapseBtn).not.toBeNull();
    await act(async () => {
      collapseBtn?.click();
    });

    // 此时面板已收起，且没有调用 DELETE killAgentTerminal，也不在右侧显示悬浮展开按钮
    expect(deletedUrls).toHaveLength(0);
    expect(setContentRect).toHaveBeenCalledWith({ right: 0 });
    expect(host.querySelector('[data-testid="agent-terminal-dock-collapsed-trigger"]')).toBeNull();
    expect(host.querySelector('[data-testid="agent-terminal-dock"]')).toBeNull();

    // 2. 通过节点面板「查看终端」/显式打开动作重新展开工作台
    await act(async () => {
      agentTerminalDockStore.addOrActivateSession(mockSession);
    });
    expect(host.querySelector('[data-testid="agent-terminal-dock"]')).not.toBeNull();

    // 3. 点击「重置」按钮
    const killBtn = host.querySelector<HTMLElement>('[data-testid="agent-terminal-kill-btn"]');
    expect(killBtn).not.toBeNull();
    await act(async () => {
      killBtn?.click();
    });

    // 确认调用了 killAgentTerminal (DELETE /api/agent-terminals/term-to-kill) 且无剩余会话时自动收起面板
    expect(deletedUrls).toContainEqual(expect.stringContaining("/api/agent-terminals/term-to-kill"));
    expect(host.querySelector('[data-testid="agent-terminal-dock"]')).toBeNull();
  });

  it("没有存活终端时画布不提供发送动作，有存活终端时才门户开放", () => {
    // 空会话：动作不注册（画布选中节点上方不出现灰掉的「发送到终端」）。
    expect(hasLiveTerminalSession()).toBe(false);

    const session: AgentTerminalSessionView = {
      sessionId: "term-gate-1",
      toolId: "codex",
      title: "Codex",
      state: "live",
      status: { state: "idle" },
      cols: 80,
      rows: 24,
      pid: 7,
      exitCode: null,
      canvasId: "canvas-gate",
      nodeId: "node-gate",
      serviceConnectionId: null,
      model: null,
      createdAt: "2026-11-22T00:00:00Z",
    };
    act(() => agentTerminalDockStore.addOrActivateSession(session));
    expect(hasLiveTerminalSession()).toBe(true);
    // 只有绑定到具体节点的会话才对画布节点/选区动作可用。
    expect(findNodeTerminal("canvas-gate", "node-gate")?.sessionId).toBe("term-gate-1");
    expect(findNodeTerminal("canvas-gate", "node-other")).toBeNull();

    act(() => agentTerminalDockStore.removeSession(session.sessionId));
    expect(hasLiveTerminalSession()).toBe(false);
  });

  it("节点提交在后台拉起绑定终端且不自动展开右侧栏，再次提交复用同一会话", async () => {
    const created: AgentTerminalSessionView = {
      sessionId: "term-node-1",
      toolId: "codex",
      title: "飞艇主角机体 · Codex",
      state: "live",
      status: { state: "working" },
      cols: 80,
      rows: 24,
      pid: 42,
      exitCode: null,
      canvasId: "canvas-1",
      nodeId: "node-model-1",
      serviceConnectionId: null,
      model: null,
      createdAt: "2026-11-22T00:00:00Z",
    };
    const posts: Array<{ url: string; body: string }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") posts.push({ url, body: String(init.body) });
      if (String(url).endsWith("/api/agent-terminals") && init?.method === "POST") {
        return { ok: true, text: async () => JSON.stringify({ session: created }) };
      }
      if (String(url).includes("/api/agent-terminals") && (!init?.method || init.method === "GET")) {
        const sessions = posts.some((item) => item.url.endsWith("/api/agent-terminals")) ? [created] : [];
        return { ok: true, text: async () => JSON.stringify({ sessions }) };
      }
      return { ok: true, text: async () => JSON.stringify({ ok: true }) };
    });
    const first = await submitNodeTerminalPrompt({
      canvasId: "canvas-1",
      nodeId: "node-model-1",
      nodeTitle: "飞艇主角机体",
      toolId: "codex",
      prompt: "改成磨砂金属",
      assistantName: "Codex",
      initialContext: "目标节点: node-model-1",
      fetchImpl: fetchImpl as never,
    });
    expect(first.ok && first.value.reused).toBe(false);
    expect(posts[0]?.body).toContain('"nodeId":"node-model-1"');
    expect(posts[0]?.body).toContain('"canvasId":"canvas-1"');
    expect(agentTerminalDockStore.getSnapshot().isOpen).toBe(false);
    expect(agentTerminalDockStore.getSnapshot().activeSessionId).toBe("term-node-1");

    const second = await submitNodeTerminalPrompt({
      canvasId: "canvas-1",
      nodeId: "node-model-1",
      toolId: "codex",
      prompt: "再亮一点",
      assistantName: "Codex",
      initialContext: "ignored",
      fetchImpl: fetchImpl as never,
    });
    expect(second.ok && second.value.reused).toBe(true);
    expect(second.ok && second.value.session.sessionId).toBe("term-node-1");
    expect(agentTerminalDockStore.getSnapshot().isOpen).toBe(false);
    expect(posts.some((item) => item.url.includes("/term-node-1/context") && item.body.includes("再亮一点"))).toBe(true);
    expect(posts.filter((item) => item.url.endsWith("/api/agent-terminals"))).toHaveLength(1);
  });

  it("同节点从本地 CLI 切换到 Provider 或切换模型时替换旧会话并激活新会话", async () => {
    const cliSession: AgentTerminalSessionView = {
      sessionId: "term-agy-old",
      toolId: "agy",
      title: "导演区 · 本地 Antigravity",
      state: "live",
      status: { state: "done", updatedAt: "2026-11-22T07:00:00Z" },
      cols: 80,
      rows: 24,
      pid: 100,
      exitCode: null,
      canvasId: "canvas-1",
      nodeId: "node-dir-1",
      serviceConnectionId: null,
      model: null,
      createdAt: "2026-11-22T06:59:00Z",
    };
    const providerSession1: AgentTerminalSessionView = {
      sessionId: "term-provider-1",
      toolId: "dsh-tui",
      title: "导演区 · LiteLLM",
      state: "live",
      status: { state: "idle", updatedAt: "2026-11-22T07:01:00Z" },
      cols: 80,
      rows: 24,
      pid: 101,
      exitCode: null,
      canvasId: "canvas-1",
      nodeId: "node-dir-1",
      serviceConnectionId: "service-litellm",
      model: "glm-5.3",
      createdAt: "2026-11-22T07:01:00Z",
    };
    const providerSession2: AgentTerminalSessionView = {
      sessionId: "term-provider-2",
      toolId: "dsh-tui",
      title: "导演区 · LiteLLM",
      state: "live",
      status: { state: "idle", updatedAt: "2026-11-22T07:02:00Z" },
      cols: 80,
      rows: 24,
      pid: 102,
      exitCode: null,
      canvasId: "canvas-1",
      nodeId: "node-dir-1",
      serviceConnectionId: "service-litellm",
      model: "claude-opus-4-7",
      createdAt: "2026-11-22T07:02:00Z",
    };

    agentTerminalDockStore.addOrActivateSession(cliSession, { open: true });
    let liveOnServer: AgentTerminalSessionView[] = [cliSession];
    const killedIds: string[] = [];
    let createCount = 0;

    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (String(url).endsWith("/api/agent-terminals") && method === "POST") {
        createCount += 1;
        const created = createCount === 1 ? providerSession1 : providerSession2;
        liveOnServer = [...liveOnServer, created];
        return { ok: true, text: async () => JSON.stringify({ session: created }) };
      }
      if (method === "DELETE") {
        const id = String(url).split("/").pop() ?? "";
        killedIds.push(id);
        liveOnServer = liveOnServer.filter((s) => s.sessionId !== id);
        return { ok: true, text: async () => JSON.stringify({ ok: true }) };
      }
      if (String(url).includes("/api/agent-terminals") && method === "GET") {
        return { ok: true, text: async () => JSON.stringify({ sessions: liveOnServer }) };
      }
      return { ok: true, text: async () => JSON.stringify({ ok: true }) };
    });

    // 切换到 Provider（LiteLLM / glm-5.3）提交
    const switched = await submitNodeTerminalPrompt({
      canvasId: "canvas-1",
      nodeId: "node-dir-1",
      nodeTitle: "导演区",
      toolId: "dsh-tui",
      serviceConnectionId: "service-litellm",
      model: "glm-5.3",
      prompt: "继续优化灯光",
      assistantName: "LiteLLM",
      initialContext: "目标节点: node-dir-1\n继续优化灯光",
      fetchImpl: fetchImpl as never,
    });
    expect(switched.ok && switched.value.reused).toBe(false);
    expect(switched.ok && switched.value.session.sessionId).toBe("term-provider-1");
    expect(killedIds).toContain("term-agy-old");
    // 侧栏此前已展开，切换后自动切到新 Provider 会话，节点选中也指向新会话且处于启动执行中
    const snap1 = agentTerminalDockStore.getSnapshot();
    expect(snap1.isOpen).toBe(true);
    expect(snap1.activeSessionId).toBe("term-provider-1");
    const nodeTerm1 = selectNodeTerminal(snap1, "canvas-1", "node-dir-1");
    expect(nodeTerm1?.sessionId).toBe("term-provider-1");
    expect(nodeTerm1?.status?.state).toBe("working");

    // 真实 OSC 7501 done 到达后退出启动态
    agentTerminalDockStore.updateSessionStatus("term-provider-1", {
      state: "done",
      updatedAt: "2026-11-22T07:01:20Z",
    });
    expect(selectNodeTerminal(agentTerminalDockStore.getSnapshot(), "canvas-1", "node-dir-1")?.status?.state).toBe("done");

    // 同一个 Provider 切换模型后也新建并替换旧会话
    const switchedModel = await submitNodeTerminalPrompt({
      canvasId: "canvas-1",
      nodeId: "node-dir-1",
      nodeTitle: "导演区",
      toolId: "dsh-tui",
      serviceConnectionId: "service-litellm",
      model: "claude-opus-4-7",
      prompt: "换模型再试试",
      assistantName: "LiteLLM",
      initialContext: "目标节点: node-dir-1\n换模型再试试",
      fetchImpl: fetchImpl as never,
    });
    expect(switchedModel.ok && switchedModel.value.reused).toBe(false);
    expect(switchedModel.ok && switchedModel.value.session.sessionId).toBe("term-provider-2");
    expect(killedIds).toContain("term-provider-1");
    expect(selectNodeTerminal(agentTerminalDockStore.getSnapshot(), "canvas-1", "node-dir-1")?.sessionId).toBe("term-provider-2");
  });

  it("删除旧对话气泡面板后没有残余导入", async () => {
    const { access, readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const dir = join(process.cwd(), "src/cordis/plugins/task-execution");
    const missing = [
      "execution-panel/agent-conversation-panel.tsx",
      "execution-panel/agent-conversation-timeline.ts",
    ];
    for (const file of missing) {
      await expect(access(join(dir, file))).rejects.toThrow();
    }
    const plugin = await readFile(join(dir, "plugin.tsx"), "utf8");
    expect(plugin).not.toContain("AgentConversationPanel");
    expect(plugin).not.toContain("助手终端");
    expect(plugin).not.toContain("send-to-agent-terminal");
    expect(plugin).toContain("AGENT_CONVERSATION_PANEL_TYPE");
  });
});
