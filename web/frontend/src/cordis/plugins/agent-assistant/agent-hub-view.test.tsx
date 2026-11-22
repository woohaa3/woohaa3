/** @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCatalogEntry,
  AgentTerminalCatalogSnapshot,
  AgentTerminalSessionView,
  ProviderTerminalRecommendation,
} from "@woohaa3/contracts";
import { UiProvider } from "@woohaa3/ui/primitives";
import { OPEN_AGENT_TERMINAL_EVENT, type OpenAgentTerminalDetail } from "../../services/agent-terminals-client.js";
import { AgentHubView } from "./agent-hub-view.js";
import { cleanupHarness, render as renderAssistant } from "./plugin-harness.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(async () => {
  vi.useRealTimers();
  act(() => root?.unmount());
  root = undefined;
  await cleanupHarness();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeTool(overrides: Partial<AgentCatalogEntry> & { toolId: AgentCatalogEntry["toolId"] }): AgentCatalogEntry {
  return {
    label: overrides.toolId,
    enabled: true,
    installable: overrides.toolId !== "agy" && overrides.toolId !== "codebuddy",
    binarySource: "none",
    binaryPath: null,
    version: null,
    authDetected: false,
    supportsProviderInjection: ["codex", "claude", "opencode", "dsh-tui"].includes(overrides.toolId),
    installState: "idle",
    ...overrides,
  };
}

function makeCatalog(overrides: Partial<AgentTerminalCatalogSnapshot> = {}): AgentTerminalCatalogSnapshot {
  return {
    tools: [
      makeTool({ toolId: "codex", label: "Codex" }),
      makeTool({ toolId: "claude", label: "Claude Code" }),
      makeTool({ toolId: "agy", label: "Antigravity", installable: false, supportsProviderInjection: false }),
      makeTool({ toolId: "opencode", label: "OpenCode" }),
      makeTool({ toolId: "codebuddy", label: "CodeBuddy", installable: false, supportsProviderInjection: false }),
      makeTool({ toolId: "dsh-tui", label: "DSH TUI" }),
    ],
    customTools: [],
    providerRecommendations: [],
    activeSessions: [],
    runtimeAvailable: true,
    observedAt: "2026-11-21T10:00:00Z",
    ...overrides,
  };
}

function makeSession(overrides: Partial<AgentTerminalSessionView> = {}): AgentTerminalSessionView {
  return {
    sessionId: "sess-1",
    toolId: "codex",
    title: "Codex",
    state: "live",
    status: { state: "working" },
    cols: 120,
    rows: 36,
    pid: 1001,
    exitCode: null,
    canvasId: "canvas-1",
    nodeId: null,
    serviceConnectionId: null,
    model: null,
    createdAt: "2026-11-21T10:00:00Z",
    ...overrides,
  };
}

async function mountHub(props: Parameters<typeof AgentHubView>[0]) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => {
    root!.render(
      <UiProvider>
        <AgentHubView {...props} />
      </UiProvider>,
    );
  });
  return el;
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("AgentHubView 纯注册能力中心", () => {
  it("已配置含 LLM 的 Provider：就绪态仅展示已就绪与配置；缺引擎点击准备引擎安装完成后原地变已就绪并刷新目录，不启动终端", async () => {
    const readyRec: ProviderTerminalRecommendation = {
      serviceConnectionId: "svc-openai",
      name: "OpenAI Relay",
      llmModels: ["gpt-5", "gpt-5-mini"],
      defaultModel: "gpt-5",
      wireApi: "openai-responses",
      recommendedToolId: "codex",
      overrideToolId: null,
      effectiveToolId: "codex",
      toolReady: true,
      canOneClickInstall: false,
      credentialConfigured: true,
    };
    const needInstallRec: ProviderTerminalRecommendation = {
      serviceConnectionId: "svc-claude",
      name: "Claude Gateway",
      llmModels: ["claude-sonnet-4"],
      defaultModel: "claude-sonnet-4",
      wireApi: "anthropic-messages",
      recommendedToolId: "claude",
      overrideToolId: null,
      effectiveToolId: "claude",
      toolReady: false,
      canOneClickInstall: true,
      credentialConfigured: true,
    };
    const needKeyRec: ProviderTerminalRecommendation = {
      serviceConnectionId: "svc-unconfigured",
      name: "未配密钥网关",
      llmModels: ["deepseek-chat"],
      defaultModel: "deepseek-chat",
      wireApi: "chat-completions",
      recommendedToolId: "dsh-tui",
      overrideToolId: null,
      effectiveToolId: "dsh-tui",
      toolReady: false,
      canOneClickInstall: true,
      credentialConfigured: false,
    };

    let claudePollCount = 0;
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith("/api/agent-catalog") && method === "GET") {
        const installing = claudePollCount === 1;
        const installed = claudePollCount >= 2;
        return jsonResponse(
          makeCatalog({
            activeSessions: [makeSession({ sessionId: "live-ignored", title: "不应出现的活跃终端" })],
            tools: [
              makeTool({ toolId: "codex", label: "Codex", binarySource: "managed", installState: "installed" }),
              makeTool({
                toolId: "claude",
                label: "Claude Code",
                binarySource: installed ? "managed" : "none",
                installState: installing ? "installing" : installed ? "installed" : "idle",
                installProgress: installing ? 60 : undefined,
              }),
              makeTool({ toolId: "agy", label: "Antigravity", installable: false, supportsProviderInjection: false }),
              makeTool({ toolId: "opencode", label: "OpenCode" }),
              makeTool({ toolId: "codebuddy", label: "CodeBuddy", installable: false, supportsProviderInjection: false }),
              makeTool({ toolId: "dsh-tui", label: "DSH TUI" }),
            ],
            providerRecommendations: [
              readyRec,
              { ...needInstallRec, toolReady: installed, canOneClickInstall: !installed },
              needKeyRec,
            ],
          }),
        );
      }
      if (url.endsWith("/api/agent-catalog/tools/claude/install") && method === "POST") {
        claudePollCount = 1;
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });

    const events: OpenAgentTerminalDetail[] = [];
    const listener = (event: Event) => events.push((event as CustomEvent<OpenAgentTerminalDetail>).detail);
    globalThis.addEventListener(OPEN_AGENT_TERMINAL_EVENT, listener);
    const onConfigureProvider = vi.fn();
    const onConfigurationSaved = vi.fn();

    try {
      vi.useFakeTimers();
      const el = await mountHub({
        onConfigureProvider,
        onConfigurationSaved,
        fetchImpl: fetchMock as unknown as typeof fetch,
        pollIntervalMs: 50,
      });

      // 能力中心内绝不出现活跃终端条或「打开终端」「打开登录」按钮
      expect(el.querySelector('[data-agent-hub-active-sessions="true"]')).toBeNull();
      expect(el.textContent).not.toContain("打开终端");
      expect(el.textContent).not.toContain("打开登录");

      // 1) toolReady=true：展示「已就绪」绿标与「配置」按钮，无打开终端按钮
      const openaiRow = el.querySelector<HTMLElement>('[data-provider-rec="svc-openai"]')!;
      expect(openaiRow.textContent).toContain("OpenAI Relay");
      expect(openaiRow.textContent).toContain("2 个模型");
      expect(openaiRow.textContent).toContain("Codex");
      expect(openaiRow.querySelector('[data-provider-status="ready"]')?.textContent).toContain("已就绪");
      const configBtn = [...openaiRow.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent === "配置",
      )!;
      expect(configBtn).toBeDefined();
      await act(async () => configBtn.click());
      expect(onConfigureProvider).toHaveBeenCalledWith("svc-openai");

      // 2) !credentialConfigured 点击「配置密钥」
      const unconfiguredRow = el.querySelector<HTMLElement>('[data-provider-rec="svc-unconfigured"]')!;
      const configKeyBtn = [...unconfiguredRow.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.includes("配置密钥"),
      )!;
      await act(async () => configKeyBtn.click());
      expect(onConfigureProvider).toHaveBeenCalledWith("svc-unconfigured");

      // 3) toolReady=false 点击「准备引擎」→ 展示安装进度 → 轮询完成原地变「已就绪」并触发目录刷新，不拉起终端
      const claudeRow = el.querySelector<HTMLElement>('[data-provider-rec="svc-claude"]')!;
      const prepareBtn = [...claudeRow.querySelectorAll<HTMLButtonElement>("button")].find(
        (button) => button.textContent?.includes("准备引擎"),
      )!;
      expect(prepareBtn).toBeDefined();
      await act(async () => prepareBtn.click());

      expect(calls.some((call) => call.url.endsWith("/api/agent-catalog/tools/claude/install"))).toBe(true);
      expect(claudeRow.textContent).toContain("安装中 60%");
      expect(onConfigurationSaved).not.toHaveBeenCalled();

      claudePollCount = 2;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60);
      });

      expect(claudeRow.querySelector('[data-provider-status="ready"]')?.textContent).toContain("已就绪");
      expect(onConfigurationSaved).toHaveBeenCalledTimes(1);
      expect(calls.some((call) => call.url.endsWith("/api/agent-terminals"))).toBe(false);
      expect(events).toHaveLength(0);
    } finally {
      globalThis.removeEventListener(OPEN_AGENT_TERMINAL_EVENT, listener);
    }
  });

  it("本机工具置顶排序、已就绪/待登录态、启用停用开关、目录安装进度与取消，无终端启动入口", async () => {
    let opencodeState: AgentCatalogEntry["installState"] = "idle";
    let opencodeProgress: number | undefined;
    const enabledState: Record<string, boolean> = {
      codebuddy: true,
      "dsh-tui": true,
      claude: true,
    };
    const enabledRequests: Array<{ url: string; body: unknown }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (url.endsWith("/api/agent-catalog") && method === "GET") {
        return jsonResponse(
          makeCatalog({
            tools: [
              makeTool({ toolId: "codex", label: "Codex", binarySource: "none" }),
              makeTool({
                toolId: "claude",
                label: "Claude Code",
                binarySource: "local",
                authDetected: false,
                enabled: enabledState.claude,
              }),
              makeTool({ toolId: "agy", label: "Antigravity", installable: false, binarySource: "none" }),
              makeTool({
                toolId: "opencode",
                label: "OpenCode",
                binarySource: "none",
                installState: opencodeState,
                installProgress: opencodeProgress,
              }),
              makeTool({
                toolId: "codebuddy",
                label: "CodeBuddy",
                installable: false,
                binarySource: "local",
                authDetected: true,
                enabled: enabledState.codebuddy,
                version: "1.4.0",
              }),
              makeTool({
                toolId: "dsh-tui",
                label: "DSH TUI",
                binarySource: "managed",
                authDetected: true,
                enabled: enabledState["dsh-tui"],
              }),
            ],
          }),
        );
      }
      if (url.includes("/api/agent-catalog/tools/") && url.endsWith("/enabled") && method === "POST") {
        const match = /\/api\/agent-catalog\/tools\/([^/]+)\/enabled$/.exec(url);
        const toolId = decodeURIComponent(match![1]!);
        enabledRequests.push({ url, body });
        enabledState[toolId] = Boolean(body?.enabled);
        return jsonResponse({ ok: true });
      }
      if (url.endsWith("/api/agent-catalog/tools/opencode/install") && method === "POST") {
        opencodeState = "installing";
        opencodeProgress = 42;
        return jsonResponse({ ok: true });
      }
      if (url.endsWith("/api/agent-catalog/tools/opencode/cancel") && method === "POST") {
        opencodeState = "idle";
        opencodeProgress = undefined;
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });

    const onConfigurationSaved = vi.fn();
    const el = await mountHub({
      onConfigurationSaved,
      fetchImpl: fetchMock as unknown as typeof fetch,
      pollIntervalMs: 5000,
    });

    // 无终端启动按钮
    expect(el.textContent).not.toContain("打开终端");
    expect(el.textContent).not.toContain("打开登录");

    // 置顶排序：已安装且已登录的 codebuddy、dsh-tui 排在最前
    const orderedIds = [...el.querySelectorAll<HTMLElement>("[data-tool-id]")].map((node) =>
      node.getAttribute("data-tool-id"),
    );
    expect(orderedIds.slice(0, 2)).toEqual(["codebuddy", "dsh-tui"]);
    expect(el.querySelector('[data-tool-id="codebuddy"]')?.getAttribute("data-tool-ready")).toBe("true");
    expect(el.querySelector('[data-tool-id="codebuddy"]')?.textContent).toContain("已就绪");
    expect(el.querySelector('[data-tool-id="claude"]')?.textContent).toContain("待登录");
    expect(el.querySelector('[data-tool-id="agy"]')?.textContent).toContain("重新检测");

    // 停用已安装的 codebuddy，再重新启用
    const codebuddySwitch = el.querySelector<HTMLButtonElement>('[data-tool-enabled-switch="codebuddy"]')!;
    expect(codebuddySwitch.getAttribute("aria-checked")).toBe("true");
    await act(async () => codebuddySwitch.click());
    expect(enabledRequests).toEqual([
      { url: "/api/agent-catalog/tools/codebuddy/enabled", body: { enabled: false } },
    ]);
    expect(onConfigurationSaved).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[data-tool-id="codebuddy"]')?.getAttribute("data-tool-enabled")).toBe("false");
    expect(el.querySelector('[data-tool-id="codebuddy"]')?.textContent).toContain("已停用");

    // 停用待登录的 claude 也正常工作
    const claudeSwitch = el.querySelector<HTMLButtonElement>('[data-tool-enabled-switch="claude"]')!;
    await act(async () => claudeSwitch.click());
    expect(enabledRequests[1]).toEqual({
      url: "/api/agent-catalog/tools/claude/enabled",
      body: { enabled: false },
    });
    expect(onConfigurationSaved).toHaveBeenCalledTimes(2);

    // 点击 OpenCode「安装」展示百分比进度条与取消按钮
    const opencodeCard = el.querySelector<HTMLElement>('[data-tool-id="opencode"]')!;
    const installBtn = [...opencodeCard.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("安装"),
    )!;
    await act(async () => installBtn.click());
    expect(el.querySelector('[data-tool-id="opencode"]')?.textContent).toContain("42%");

    const cancelBtn = [
      ...el.querySelector('[data-tool-id="opencode"]')!.querySelectorAll<HTMLButtonElement>("button"),
    ].find((btn) => btn.textContent?.includes("取消"))!;
    await act(async () => cancelBtn.click());
    expect(el.querySelector('[data-tool-id="opencode"]')?.textContent).toContain("安装");
  });

  it("+ 自定义工具保存注册、启用停用与删除，不直接启动终端", async () => {
    const customList: Array<AgentCatalogEntry & { id: string }> = [];
    const enabledCalls: Array<{ url: string; body: unknown }> = [];
    const deletedIds: string[] = [];
    const terminalCalls: unknown[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (url.endsWith("/api/agent-catalog") && method === "GET") {
        return jsonResponse(makeCatalog({ customTools: [...customList] }));
      }
      if (url.endsWith("/api/agent-catalog/custom-tools") && method === "POST") {
        const saved: AgentCatalogEntry & { id: string } = {
          id: "custom-aider",
          toolId: "custom",
          label: body.label,
          enabled: true,
          installable: false,
          binarySource: "local",
          binaryPath: body.command[0],
          version: null,
          authDetected: false,
          supportsProviderInjection: false,
          customCommand: body.command,
          installState: "installed",
        };
        customList.push(saved);
        return jsonResponse({ tool: saved });
      }
      if (url.includes("/api/agent-catalog/tools/") && url.endsWith("/enabled") && method === "POST") {
        enabledCalls.push({ url, body });
        const target = customList.find((item) => url.endsWith(`/tools/${item.id}/enabled`));
        if (target) target.enabled = Boolean(body?.enabled);
        return jsonResponse({ ok: true });
      }
      if (url.includes("/api/agent-catalog/custom-tools/") && method === "DELETE") {
        const id = decodeURIComponent(url.split("/").pop()!);
        deletedIds.push(id);
        const idx = customList.findIndex((item) => item.id === id);
        if (idx >= 0) customList.splice(idx, 1);
        return jsonResponse({ ok: true });
      }
      if (url.endsWith("/api/agent-terminals")) {
        terminalCalls.push(body);
        return jsonResponse({ error: "should not create terminal" }, 500);
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });

    const events: OpenAgentTerminalDetail[] = [];
    const listener = (event: Event) => events.push((event as CustomEvent<OpenAgentTerminalDetail>).detail);
    globalThis.addEventListener(OPEN_AGENT_TERMINAL_EVENT, listener);
    const onConfigurationSaved = vi.fn();

    try {
      const el = await mountHub({
        onConfigurationSaved,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      // 冷启动时可见双入口
      expect(el.querySelector('[data-agent-hub-cold-start="true"]')).not.toBeNull();

      // 展开 + 自定义工具表单
      const addTrigger = el.querySelector<HTMLButtonElement>(".agent-hub__add-custom-trigger")!;
      await act(async () => addTrigger.click());

      const labelInput = el.querySelector<HTMLInputElement>('input[aria-label="工具名称"]')!;
      const cmdInput = el.querySelector<HTMLInputElement>('input[aria-label="启动命令"]')!;
      await act(async () => {
        setInputValue(labelInput, "Aider 助手");
        setInputValue(cmdInput, 'aider --model "gpt-4o"');
      });

      const form = el.querySelector<HTMLFormElement>(".agent-hub__custom-form")!;
      await act(async () => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });

      const card = el.querySelector<HTMLElement>('[data-custom-tool="custom-aider"]')!;
      expect(card.textContent).toContain("Aider 助手");
      expect(card.textContent).toContain("aider --model gpt-4o");
      expect(card.textContent).not.toContain("打开终端");
      expect(onConfigurationSaved).toHaveBeenCalledTimes(1);

      // 切换自定义工具启用/停用
      const customSwitch = card.querySelector<HTMLButtonElement>('[data-tool-enabled-switch="custom-aider"]')!;
      expect(customSwitch.getAttribute("aria-checked")).toBe("true");
      await act(async () => customSwitch.click());
      expect(enabledCalls).toEqual([
        { url: "/api/agent-catalog/tools/custom-aider/enabled", body: { enabled: false } },
      ]);
      expect(onConfigurationSaved).toHaveBeenCalledTimes(2);
      expect(card.getAttribute("data-tool-enabled")).toBe("false");

      // 删除自定义工具
      const deleteBtn = card.querySelector<HTMLButtonElement>('button[aria-label="删除自定义工具"]')!;
      await act(async () => deleteBtn.click());
      expect(deletedIds).toEqual(["custom-aider"]);
      expect(el.querySelector('[data-custom-tool="custom-aider"]')).toBeNull();
      expect(onConfigurationSaved).toHaveBeenCalledTimes(3);

      // 全程没有创建终端或触发终端事件
      expect(terminalCalls).toHaveLength(0);
      expect(events).toHaveLength(0);
    } finally {
      globalThis.removeEventListener(OPEN_AGENT_TERMINAL_EVENT, listener);
    }
  });

  it("高级选项切换 Provider 驱动 CLI 覆盖并刷新目录", async () => {
    let overrideToolId: ProviderTerminalRecommendation["overrideToolId"] = null;
    const overrideCalls: unknown[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (url.endsWith("/api/agent-catalog") && method === "GET") {
        return jsonResponse(
          makeCatalog({
            providerRecommendations: [
              {
                serviceConnectionId: "svc-relay",
                name: "综合网关",
                llmModels: ["deepseek-r1"],
                defaultModel: "deepseek-r1",
                wireApi: "chat-completions",
                recommendedToolId: "dsh-tui",
                overrideToolId,
                effectiveToolId: overrideToolId ?? "dsh-tui",
                toolReady: true,
                canOneClickInstall: false,
                credentialConfigured: true,
              },
            ],
          }),
        );
      }
      if (url.endsWith("/api/agent-catalog/provider-override") && method === "POST") {
        overrideCalls.push(body);
        overrideToolId = body.overrideToolId;
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    });

    const onConfigurationSaved = vi.fn();
    const el = await mountHub({
      onConfigurationSaved,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(el.querySelector('[data-advanced-panel="svc-relay"]')).toBeNull();

    // 展开驱动引擎面板
    const toggle = el.querySelector<HTMLButtonElement>('[data-advanced-toggle="svc-relay"]')!;
    await act(async () => toggle.click());
    expect(el.querySelector('[data-advanced-panel="svc-relay"]')).not.toBeNull();

    // 打开驱动引擎 SelectInput 并切换为 OpenCode
    const selectBtn = el.querySelector<HTMLButtonElement>('button[aria-label="驱动引擎"]')!;
    await act(async () => selectBtn.click());
    const opencodeOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (item) => item.textContent === "OpenCode",
    )!;
    expect(opencodeOption).toBeDefined();
    await act(async () => opencodeOption.click());

    expect(overrideCalls).toEqual([{ serviceConnectionId: "svc-relay", overrideToolId: "opencode" }]);
    expect(el.querySelector('[data-provider-rec="svc-relay"] [data-engine="opencode"]')).not.toBeNull();
    expect(onConfigurationSaved).toHaveBeenCalledTimes(1);
  });

  it("跨页保存含 LLM 的 Provider 后顶部弹出轻引导条，点击查看配置跳转 Agent 页且不启动终端", async () => {
    let hasNewLlmProvider = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/api/agent-catalog")) {
        return jsonResponse(
          makeCatalog({
            providerRecommendations: hasNewLlmProvider
              ? [
                  {
                    serviceConnectionId: "svc-new-llm",
                    name: "新配置综合网关",
                    llmModels: ["gpt-5"],
                    defaultModel: "gpt-5",
                    wireApi: "openai-responses",
                    recommendedToolId: "codex",
                    overrideToolId: null,
                    effectiveToolId: "codex",
                    toolReady: true,
                    canOneClickInstall: false,
                    credentialConfigured: true,
                  },
                ]
              : [],
          }),
        );
      }
      return jsonResponse({ error: "not found" }, 404);
    });

    const events: OpenAgentTerminalDetail[] = [];
    const listener = (event: Event) => events.push((event as CustomEvent<OpenAgentTerminalDetail>).detail);
    globalThis.addEventListener(OPEN_AGENT_TERMINAL_EVENT, listener);

    try {
      const f = await renderAssistant([], true, undefined, { canvasId: "canvas-1" });
      expect(f.el.querySelector('[data-agent-llm-guide="true"]')).toBeNull();

      // 用户前往「模型提供商」保存一个包含 LLM 能力的 Provider
      await f.click("模型提供商");
      await f.click("添加连接");
      await f.configure("我有 API Key");

      hasNewLlmProvider = true;
      await f.click("保存测试连接");

      // 能力中心顶部弹出轻引导条
      const guide = f.el.querySelector('[data-agent-llm-guide="true"]')!;
      expect(guide).not.toBeNull();
      expect(guide.textContent).toContain("已注册可用对话模型，可在节点助手中直接选用");

      // 点击「查看配置」跳到 Agent 页并展示新注册的 Provider，引导条消失，不拉起终端
      const viewBtn = [...guide.querySelectorAll<HTMLButtonElement>("button")].find(
        (btn) => btn.textContent === "查看配置",
      )!;
      expect(viewBtn).toBeDefined();
      await act(async () => viewBtn.click());

      expect(f.el.querySelector('[data-agent-llm-guide="true"]')).toBeNull();
      expect(f.el.querySelector('[data-ai-page="agents"]')?.closest("[hidden]")).toBeNull();
      const recRow = f.el.querySelector('[data-provider-rec="svc-new-llm"]')!;
      expect(recRow).not.toBeNull();
      expect(recRow.textContent).toContain("已就绪");
      expect(f.el.textContent).not.toContain("打开终端");
      expect(events).toHaveLength(0);
    } finally {
      globalThis.removeEventListener(OPEN_AGENT_TERMINAL_EVENT, listener);
    }
  });
});
