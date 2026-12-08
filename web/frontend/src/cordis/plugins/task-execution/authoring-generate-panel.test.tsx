/** @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthoringGenerationProps } from "../../contract/authoring.js";
import type {
  AgentConversationService,
  AgentConversationSnapshotView,
} from "../../contract/agent-conversation.js";
import { AuthoringMcpButton } from "./model-parameter-panel.js";
import { supplyAuthoringDirectory } from "./test-support/authoring-directory.js";
import { AuthoringGeneratePanel } from "./authoring-generate-panel.js";
import { rememberAssistantPreference } from "../../services/assistant-execution/selection.js";
import { agentTerminalDockStore } from "./agent-terminal-dock.js";

const submitNodeTerminalPromptMock = vi.fn();
vi.mock("./agent-terminal-dock.js", async () => {
  const actual = await vi.importActual<typeof import("./agent-terminal-dock.js")>("./agent-terminal-dock.js");
  return {
    ...actual,
    submitNodeTerminalPrompt: (...args: unknown[]) => submitNodeTerminalPromptMock(...args),
  };
});

const TERM_C1 = "terminal:provider:c1:codex";
const TERM_C2 = "terminal:provider:c2:codex";

vi.mock("../../ui/assistant-execution/text-input.js", () => ({
  AssistantTextInput: (props: {
    value: string;
    onChange(value: string): void;
    disabled: boolean;
    showEditor?: boolean;
  }) =>
    props.showEditor === false ? (
      <div data-testid="text-references" />
    ) : (
      <textarea
        value={props.value}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.value)}
      />
    ),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let el: HTMLDivElement;
beforeEach(() => {
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  submitNodeTerminalPromptMock.mockReset();
  submitNodeTerminalPromptMock.mockResolvedValue({
    ok: true,
    value: {
      session: {
        sessionId: "term-test-1",
        toolId: "codex",
        title: "Codex",
        state: "live",
        canvasId: "canvas",
        nodeId: "model",
        serviceConnectionId: "c1",
        model: "model-a",
        createdAt: "2026-11-23T00:00:00.000Z"
      },
      reused: false
    }
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  localStorage.clear();
  for (const s of [...agentTerminalDockStore.getSnapshot().sessions]) {
    agentTerminalDockStore.removeSession(s.sessionId);
  }
});
const ok = <T,>(value: T) => ({ ok: true as const, value });
function fixture(overrides: Partial<AgentConversationService> = {}) {
  const snapshot: AgentConversationSnapshotView = {
    active: null,
    conversations: [],
    detail: null,
    loading: false,
    error: null,
    mcp: null,
    contextRevision: 0,
  };
  const service = {
    subscribe: () => () => undefined,
    getSnapshot: () => snapshot,
    catalog: vi.fn(async () => ok({ models: [] })),
    readConversation: vi.fn(async () => ({
      ok: false as const,
      code: "not-found",
      error: "no history",
    })),
    submitTurn: vi.fn(async (input) =>
      ok({ conversationId: "conversation", requestId: input.requestId }),
    ),
    ...overrides,
  } as unknown as AgentConversationService;
  const props: AuthoringGenerationProps = {
    canvasId: "canvas",
    nodeId: "model",
    mode: "model3d",
    writable: true,
    sourceSelection: {
      sources: [
        { sourceId: "sdk", label: "API" },
        { sourceId: "local", label: "本机" },
      ],
      selectedSourceId: "sdk",
      selectedConnectionId: TERM_C1,
      connections: [
        {
          connectionId: TERM_C1,
          label: "我的连接",
          ready: true,
          models: [{ id: "model-a", label: "模型 A" }],
        },
      ],
      onSelectSource: vi.fn(),
      onSelectConnection: vi.fn(),
    },
    agentConversation: { service, onOpenDetail: vi.fn() },
  };
  return { props, service, snapshot };
}
async function render(props: AuthoringGenerationProps) {
  supplyAuthoringDirectory(props);
  await act(async () => root.render(<AuthoringGeneratePanel {...props} />));
}
async function input(selector: string, value: string) {
  const field = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    selector,
  )!;
  const proto =
    field instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function select(_label: string, text: string) {
  const effortLabels: Record<string, string> = { high: "高", medium: "中", low: "低" };
  const parameter = text in effortLabels;
  const other = el.querySelector<HTMLButtonElement>(`button[aria-label="${parameter ? "来源与模型" : "生成参数"}"]`);
  if (other?.getAttribute("aria-expanded") === "true") {
    await act(async () => other.click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }
  const trigger = el.querySelector<HTMLButtonElement>(`button[aria-label="${parameter ? "生成参数" : "来源与模型"}"]`)!;
  await act(async () => { if (trigger.getAttribute("aria-expanded") !== "true") trigger.click(); });
  const option = [...document.querySelectorAll<HTMLButtonElement>(parameter ? '.generation-parameters button' : '.generation-directory__model')]
    .find(option => option.getAttribute('aria-label') === text || option.textContent === (effortLabels[text] ?? text));
  expect(option, document.body.textContent ?? "").toBeDefined();
  await act(async () => option!.click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}
const generate = () =>
  [...el.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent === "生成",
  )!;

describe("统一 Agent 创作入口", () => {
  it("宿主提供定位动作时把它放在面板左上角并转发点击", async () => {
    const { props } = fixture();
    const onLocate = vi.fn();
    await render({ ...props, onLocate });

    const button = el.querySelector<HTMLButtonElement>(
      '.authoring-generate__header button[aria-label="定位镜头卡片"]',
    );
    expect(button).not.toBeNull();
    expect(button?.closest(".authoring-generate__quick-actions")).not.toBeNull();
    await act(async () => button?.click());
    expect(onLocate).toHaveBeenCalledOnce();
  });

  it("新面板继承全局模型与 Variant，已有会话优先恢复自己的选择", async () => {
    rememberAssistantPreference("owner", {
      sourceId: "sdk",
      connectionId: TERM_C1,
      model: "model-a",
      reasoningEffort: "high",
    });
    const { props, service } = fixture({ getDataScopeId: () => "owner" });
    props.sourceSelection!.connections[0]!.models = [
      { id: "model-a", label: "模型 A", reasoningEfforts: ["high"] },
      { id: "model-b", label: "模型 B", reasoningEfforts: ["low"] },
    ];
    await render(props);
    expect(
      el.querySelector('button[aria-label="来源与模型"]')?.textContent,
    ).toContain("模型 A");
    expect(
      el.querySelector('button[aria-label="生成参数"]')?.textContent,
    ).toContain("高");
    service.readConversation = vi.fn(async () =>
      ok({
        conversation: { connectionId: TERM_C1 },
        turns: [{ target: { model: "model-b", reasoningEffort: "low" } }],
      } as never),
    );
    await render({
      ...props,
      nodeId: "existing",
      agentConversation: {
        ...props.agentConversation!,
        conversationId: "previous",
      },
    });
    expect(
      el.querySelector('button[aria-label="来源与模型"]')?.textContent,
    ).toContain("模型 B");
    expect(
      el.querySelector('button[aria-label="生成参数"]')?.textContent,
    ).toContain("低");
    expect(service.submitTurn).not.toHaveBeenCalled();
  });
  it("转换使用同一面板展示本次冻结输入，停止只调用领域操作，完成后原位恢复编辑", async () => {
    const execution = {
      canvasId: "canvas",
      targetNodeId: "model",
      conversationId: "conversion",
      turnRequestId: "conversion-request",
    };
    const queryTurn = vi.fn(async () =>
      ok({
        conversation: {
          conversationId: "conversion",
          connectionId: "c2",
          adapterId: "local",
        },
        turn: {
          turnId: "conversion-turn",
          requestId: execution.turnRequestId,
          target: {
            canvasId: "canvas",
            nodeId: "model",
            connectionId: "c2",
            model: "model-b",
            reasoningEffort: "high",
          },
        },
        snapshot: {
          messages: [
            { turnId: "older-turn", role: "user", content: "不能显示别的请求" },
            {
              turnId: "conversion-turn",
              role: "user",
              content: "将照片变成花园模型",
            },
          ],
        },
      }),
    );
    const { props, service } = fixture({
      queryTurn: queryTurn as unknown as AgentConversationService["queryTurn"],
    });
    const cancel = vi.fn(async () => ({ ok: true }));
    const query = vi.fn(async () => ({ ok: true }));
    const delivery = {
      execution,
      status: "running" as const,
      stage: "分析内容",
      query,
      cancel,
    };
    const panelProps = {
      ...props,
      mode: "model3d" as const,
      renderers: { references: () => <span>参考素材</span> },
      sourceSelection: {
        ...props.sourceSelection!,
        connections: [
          ...props.sourceSelection!.connections,
          {
            connectionId: "c2",
            label: "本机助手",
            ready: true,
            models: [
              {
                id: "model-b",
                label: "视觉模型",
                reasoningEfforts: ["high" as const],
              },
            ],
          },
        ],
      },
    };
    await render({ ...panelProps, deliveryHistory: delivery });
    const panel = el.querySelector('[data-testid="authoring-generate"]');
    const field = el.querySelector("textarea")!;
    expect(field.value).toBe("将照片变成花园模型");
    expect(field.disabled).toBe(true);
    expect(
      el.querySelector('button[aria-label="来源与模型"]')?.textContent,
    ).toContain("本机助手");
    expect(
      el.querySelector('button[aria-label="来源与模型"]')?.textContent,
    ).toContain("视觉模型");
    expect(
      el.querySelector<HTMLButtonElement>('button[aria-label="来源与模型"]')
        ?.disabled,
    ).toBe(true);
    expect(el.textContent).toContain("参考素材");
    expect(
      el.querySelector(".authoring-generate__header")?.textContent,
    ).toContain("MCP");
    expect(el.textContent).not.toContain("核对原请求");
    expect(el.querySelector(".assistant-execution-status")).toBeNull();
    expect(el.querySelector(".authoring-generate__delivery")).toBeNull();
    expect(el.textContent).not.toContain("分析内容");
    expect(el.querySelectorAll(".mc-panel")).toHaveLength(1);
    expect(queryTurn).toHaveBeenCalledWith("conversion-request");
    await act(async () => {
      field.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ctrlKey: true,
          bubbles: true,
        }),
      );
    });
    await act(async () => {
      [...el.querySelectorAll("button")]
        .find((button) => button.textContent === "停止")!
        .click();
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(service.submitTurn).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    await render({
      ...panelProps,
      deliveryHistory: {
        ...delivery,
        status: "succeeded",
        stage: "模型已创建",
        cancel: undefined,
      },
    });
    expect(el.querySelector('[data-testid="authoring-generate"]')).toBe(panel);
    expect(el.querySelector("textarea")).toBe(field);
    expect(field.disabled).toBe(false);
    await input("textarea", "继续修改花园");
    expect(field.value).toBe("继续修改花园");
  });

  it("失败重试走原转换请求，不提交普通创作", async () => {
    const { props, service } = fixture();
    const retry = vi.fn(async () => ({ ok: true }));
    await render({
      ...props,
      mode: "model3d",
      deliveryHistory: {
        status: "failed",
        stage: "创建失败",
        reason: "候选未通过校验",
        retry,
        query: async () => ({ ok: true }),
      },
    });
    expect(el.querySelector("textarea")?.disabled).toBe(true);
    expect(el.textContent).toContain("候选未通过校验");
    await act(async () => {
      [...el.querySelectorAll("button")]
        .find((button) => button.textContent === "重试")!
        .click();
    });
    expect(retry).toHaveBeenCalledOnce();
    expect(service.submitTurn).not.toHaveBeenCalled();
  });

  it("切换转换请求不显示前一次输入，迟到查询也不覆盖当前回合", async () => {
    let resolveLate: (value: unknown) => void = () => undefined;
    const response = (requestId: string, prompt: string) =>
      ok({
        conversation: {
          conversationId: "conversion",
          connectionId: "c1",
          adapterId: "sdk",
        },
        turn: {
          turnId: requestId,
          requestId,
          target: { canvasId: "canvas", nodeId: "model", connectionId: "c1" },
        },
        snapshot: {
          messages: [{ turnId: requestId, role: "user", content: prompt }],
        },
      });
    const queryTurn = vi.fn((requestId: string) =>
      requestId === "old"
        ? new Promise((resolve) => {
            resolveLate = resolve;
          })
        : Promise.resolve(response(requestId, "当前转换")),
    );
    const { props, service } = fixture({
      queryTurn: queryTurn as unknown as AgentConversationService["queryTurn"],
    });
    const delivery = (turnRequestId: string) => ({
      status: "running" as const,
      stage: "分析内容",
      query: async () => ({ ok: true }),
      execution: {
        canvasId: "canvas",
        targetNodeId: "model",
        conversationId: "conversion",
        turnRequestId,
      },
    });
    await render({ ...props, deliveryHistory: delivery("old") });
    await render({ ...props, deliveryHistory: delivery("current") });
    expect(el.querySelector("textarea")!.value).toBe("当前转换");
    await act(async () => {
      resolveLate(response("old", "迟到的旧输入"));
    });
    expect(el.querySelector("textarea")!.value).toBe("当前转换");
    expect(service.submitTurn).not.toHaveBeenCalled();
  });

  it("完成后保持编辑与工具栏对话入口，不另加底部状态区", async () => {
    const { props, service } = fixture();
    await render({
      ...props,
      mode: "model3d",
      deliveryHistory: {
        status: "succeeded",
        stage: "Completed",
        query: async () => ({ ok: true }),
        execution: {
          canvasId: "canvas",
          targetNodeId: "model",
          conversationId: "conversion",
          turnRequestId: "old-request",
        },
      },
    });
    await input("textarea", "Continue editing");
    expect(el.querySelector("textarea")!.disabled).toBe(false);
    expect(el.querySelector(".assistant-execution-status")).toBeNull();
    expect(el.textContent).not.toContain("Completed");
    await act(async () => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="authoring-generate-detail"]',
      )!.click();
    });
    expect(props.agentConversation!.onOpenDetail).toHaveBeenCalledWith({
      conversationId: "conversion",
      requestId: "old-request",
      nodeId: "model",
    });
    expect(el.querySelector("textarea")!.value).toBe("Continue editing");
    expect(service.submitTurn).not.toHaveBeenCalled();
  });
  it("does not submit ordinary edits through a candidate-only connection", async () => {
    const submitTurn = vi.fn();
    const { props } = fixture({ submitTurn });
    const connection = props.sourceSelection!.connections[0]!;
    await render({
      ...props,
      sourceSelection: {
        ...props.sourceSelection!,
        connections: [
          {
            ...connection,
            ready: false,
            reason: "此连接不支持作品修改，请选择其他助手",
          },
        ],
      },
    });
    await input("textarea", "Modify the scene");
    await act(async () => {
      el.querySelector("textarea")!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ctrlKey: true,
          bubbles: true,
        }),
      );
    });
    expect(el.textContent).toContain("此连接不支持作品修改");
    expect(submitTurn).not.toHaveBeenCalled();
  });
  it("切换来源和连接保留草稿，目录只包含当前连接的模型", async () => {
    const { props, service } = fixture();
    await render(props);
    await input("textarea", "生成台灯");
    await select("模型", "模型 A");
    await render({
      ...props,
      sourceSelection: {
        ...props.sourceSelection!,
        selectedSourceId: "local",
        selectedConnectionId: "c2",
        connections: [
          {
            connectionId: "c2",
            label: "本机连接",
            ready: true,
            models: [{ id: "model-b", label: "模型 B" }],
          },
        ],
      },
    });
    expect(el.querySelector("textarea")!.value).toBe("生成台灯");
    await act(async () =>
      el
        .querySelector<HTMLButtonElement>('button[aria-label="来源与模型"]')!
        .click(),
    );
    const options = document.querySelector(
      '[role="dialog"][aria-label="来源与模型"]',
    )!.textContent;
    expect(options).toContain("模型 B");
    expect(options).not.toContain("模型 A");
    expect(service.catalog).not.toHaveBeenCalled();
  });

  it("连接没有内联模型时读取来源目录，不把空列表当成默认模型", async () => {
    const { props } = fixture();
    const catalog = vi.fn(async () =>
      ok({
        models: [{ id: "gpt-6.1-sol", label: "GPT-6.1-Sol" }],
        authState: "disconnected" as const,
        capabilities: {
          discussion: true,
          targets: ["model3d"] as const,
          tools: true,
          models: "remote" as const,
        },
      }),
    );
    await render({
      ...props,
      sourceSelection: {
        ...props.sourceSelection!,
        selectedSourceId: "local",
        selectedConnectionId: "c1",
        connections: [
          {
            connectionId: "c1",
            label: "Codex App Server",
            ready: false,
            modelSelection: "tool-default",
            models: [],
            reason: "尚未确认本机 Codex 配置或账号；执行时会启动专用进程并核对",
          },
        ],
      },
      agentConversation: {
        ...props.agentConversation!,
        service: {
          ...props.agentConversation!.service,
          catalog,
        } as unknown as AgentConversationService,
      },
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(catalog).toHaveBeenCalledWith("local");
    expect(el.textContent).not.toContain("尚未确认本机 Codex");
    await act(async () =>
      el
        .querySelector<HTMLButtonElement>('button[aria-label="来源与模型"]')!
        .click(),
    );
    expect(
      document.querySelector('[role="dialog"][aria-label="来源与模型"]')!.textContent,
    ).toContain("GPT-6.1-Sol");
  });

  it("返回面板恢复当前目标草稿，其他目标不串草稿", async () => {
    const { props } = fixture();
    await render(props);
    await input("textarea", "草稿内容");
    await act(async () => root.render(<div />));
    await render(props);
    expect(el.querySelector("textarea")!.value).toBe("草稿内容");
    await act(async () => root.render(<div />));
    await render({ ...props, nodeId: "another" });
    expect(el.querySelector("textarea")!.value).toBe("");
  });

  it("旧版非终端连接被阻止提交，提示用户切换到新版助手且绝不回退 submitTurn", async () => {
    const submitTurn = vi.fn();
    const { props } = fixture({ submitTurn });
    await render({
      ...props,
      sourceSelection: {
        ...props.sourceSelection!,
        selectedConnectionId: "legacy-c1",
        connections: [
          {
            connectionId: "legacy-c1",
            label: "旧版连接",
            ready: true,
            models: [{ id: "model-a", label: "模型 A" }],
          },
        ],
      },
    });
    await input("textarea", "生成台灯");
    expect(generate().disabled).toBe(true);
    expect(el.textContent).toContain("旧版助手连接");
    await act(async () => generate().click());
    expect(submitTurn).not.toHaveBeenCalled();
    expect(submitNodeTerminalPromptMock).not.toHaveBeenCalled();
  });

  it("终端提交失败后保留草稿并显示错误，重试与后续提交均走终端路径", async () => {
    submitNodeTerminalPromptMock
      .mockResolvedValueOnce({ ok: false, code: "network", error: "连接中断" })
      .mockResolvedValue({ ok: true, value: { session: { sessionId: "term-1" }, reused: false } });
    const { props, service } = fixture();
    await render(props);
    await select("模型", "模型 A");
    await input("textarea", "生成台灯");
    await act(async () => generate().click());
    expect(el.textContent).toContain("连接中断");
    expect(el.querySelector("textarea")!.value).toBe("生成台灯");
    // Retry immediately without re-selecting model: succeeds and clears draft
    expect(generate().disabled).toBe(false);
    await act(async () => generate().click());
    expect(submitNodeTerminalPromptMock).toHaveBeenCalledTimes(2);
    expect(el.querySelector("textarea")!.value).toBe("");
    await input("textarea", "生成木桌");
    await act(async () => generate().click());
    expect(submitNodeTerminalPromptMock).toHaveBeenCalledTimes(3);
    expect(submitNodeTerminalPromptMock.mock.calls[2]?.[0]).toMatchObject({
      prompt: "生成木桌",
      model: "model-a",
      toolId: "codex",
      serviceConnectionId: "c1",
    });
    expect(service.submitTurn).not.toHaveBeenCalled();
  });

  it("重复点击只提交一次，模型请求保留目标与所选模型", async () => {
    let resolve: (value: unknown) => void = () => undefined;
    submitNodeTerminalPromptMock.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const { props, service } = fixture();
    await render({
      ...props,
      mode: "model3d",
      expectedContentHash: "hash",
    });
    await input("textarea", "缓慢环绕");
    await select("模型", "模型 A");
    const button = [...el.querySelectorAll<HTMLButtonElement>("button")].find(
      (entry) => entry.textContent === "生成",
    )!;
    await act(async () => {
      button.click();
      button.click();
    });
    expect(submitNodeTerminalPromptMock).toHaveBeenCalledTimes(1);
    expect(submitNodeTerminalPromptMock.mock.calls[0]?.[0]).toMatchObject({
      canvasId: "canvas",
      nodeId: "model",
      mode: "model3d",
      model: "model-a",
      prompt: "缓慢环绕",
    });
    expect(service.submitTurn).not.toHaveBeenCalled();
    await act(async () =>
      resolve({ ok: true, value: { session: { sessionId: "term-1" }, reused: false } }),
    );
  });

  it("world 目标提交时携带宿主冻结的导演区范围", async () => {
    const { props, service } = fixture();
    await render({
      ...props,
      nodeId: "area-node",
      mode: "world",
      worldScope: { kind: "scene-area", areaId: "area-1" },
    });
    await select("模型", "模型 A");
    expect(document.querySelector('.assistant-size-lock')).toBeNull();
    const options = el.querySelector<HTMLButtonElement>('button[aria-label="生成选项"]')!;
    expect(options.previousElementSibling?.textContent).toBe("生成");
    expect(options.parentElement?.className).toBe("assistant-size-lock-button");
    expect(options.classList.contains("ui-button--primary")).toBe(true);
    await act(async () => options.click());
    expect(submitNodeTerminalPromptMock).not.toHaveBeenCalled();
    const sizeLock = document.querySelector<HTMLInputElement>('.assistant-size-lock input[type="checkbox"]')!;
    expect(sizeLock.closest("label")?.textContent).toBe("锁定大小范围");
    expect(sizeLock.checked).toBe(true);
    await act(async () => sizeLock.click());
    expect(sizeLock.checked).toBe(false);
    await input("textarea", "把桌子移到左边");
    const button = [...el.querySelectorAll<HTMLButtonElement>("button")].find(
      (entry) => entry.textContent === "生成",
    )!;
    await act(async () => button.click());
    expect(submitNodeTerminalPromptMock).toHaveBeenCalledTimes(1);
    expect(submitNodeTerminalPromptMock.mock.calls[0]?.[0]).toMatchObject({
      mode: "world",
      nodeId: "area-node",
      worldScope: { kind: "scene-area", areaId: "area-1" },
      allowSceneAreaExpansion: true,
      prompt: "把桌子移到左边",
    });
    expect(sizeLock.checked).toBe(true);
    expect(service.submitTurn).not.toHaveBeenCalled();
  });

  it("镜头生成面板提交所选镜头，保持调整用途和用户输入", async () => {
    const { props, service } = fixture();
    await render({ ...props, nodeId: "camera-card", mode: "world", worldScope: { kind: "world-camera", cameraId: "camera-a" } });
    await select("模型", "模型 A");
    await input("textarea", "拉近桌子，视野调到 45 度");
    const button = [...el.querySelectorAll<HTMLButtonElement>("button")].find(entry => entry.textContent === "调整镜头");
    expect(button).toBeTruthy();
    await act(async () => button!.click());
    expect(submitNodeTerminalPromptMock).toHaveBeenCalledTimes(1);
    expect(submitNodeTerminalPromptMock.mock.calls[0]?.[0]).toMatchObject({
      mode: "world",
      nodeId: "camera-card",
      worldScope: { kind: "world-camera", cameraId: "camera-a" },
      prompt: "拉近桌子，视野调到 45 度"
    });
    expect(service.submitTurn).not.toHaveBeenCalled();
  });

  it("未选连接时不能生成，配置入口可用并保留输入", async () => {
    const { props, service } = fixture();
    const configure = vi.fn();
    for (const connections of [[], props.sourceSelection!.connections]) {
      await render({
        ...props,
        sourceSelection: {
          ...props.sourceSelection!,
          loading: true,
          connections,
        },
      });
      const selector = el.querySelector<HTMLButtonElement>(
        'button[aria-label="来源与模型"]',
      )!;
      expect(selector.textContent).toBeTruthy();
      expect(selector.disabled).toBe(true);
      expect(el.querySelector("p.authoring-generate__hint")).toBeNull();
    }
    // Multiple connections with no prior selection still allow opening the assistant directory to choose one.
    await render({
      ...props,
      sourceSelection: {
        ...props.sourceSelection!,
        selectedConnectionId: null,
        connections: [
          {
            connectionId: TERM_C1,
            label: "连接一",
            ready: true,
            models: [{ id: "model-a", label: "模型 A" }],
          },
          {
            connectionId: TERM_C2,
            label: "连接二",
            ready: true,
            models: [{ id: "model-b", label: "模型 B" }],
          },
        ],
      },
    });
    await act(async () =>
      el.querySelector<HTMLButtonElement>('button[aria-label="来源与模型"]')!.click(),
    );
    const directoryDialog = document.querySelector('[role="dialog"][aria-label="来源与模型"]');
    expect(directoryDialog).not.toBeNull();
    expect(directoryDialog?.textContent).toContain("模型 A");
    expect(directoryDialog?.textContent).toContain("模型 B");
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>(".generation-directory__model")]
        .find((button) => button.textContent?.includes("模型 B"))!
        .click(),
    );
    expect(props.sourceSelection!.onSelectConnection).toHaveBeenCalledWith(TERM_C2);

    await render({
      ...props,
      onAuthorize: configure,
      sourceSelection: {
        ...props.sourceSelection!,
        selectedConnectionId: null,
        connections: [],
      },
    });
    await input("textarea", "先记录构思");
    expect(generate().disabled).toBe(true);
    expect(el.textContent).not.toContain("Ctrl / ⌘ + Enter");
    expect(
      el.querySelector('[data-testid="authoring-generate-empty"]'),
    ).not.toBeNull();
    await act(async () =>
      [...el.querySelectorAll<HTMLButtonElement>("button")]
        .find((entry) => entry.getAttribute("aria-label") === "管理助手")!
        .click(),
    );
    expect(configure).toHaveBeenCalledOnce();
    expect(service.submitTurn).not.toHaveBeenCalled();
    expect(el.querySelector("textarea")!.value).toBe("先记录构思");
  });

  it("对象缺少片段、只读或缺少工具时均阻止提交", async () => {
    const { props, service } = fixture();
    for (const patch of [
      { writable: false, disabledReason: "只读" },
      {
        mcpHint: {
          label: "MCP",
          text: "MCP",
          serverUrl: "/mcp",
          blockedReason: "工具不可用",
        },
      },
    ]) {
      await render({ ...props, ...patch });
      await input("textarea", "修改对象");
      expect(generate().disabled).toBe(true);
    }
    expect(service.submitTurn).not.toHaveBeenCalled();
  });

  it("提交成功只进入执行中状态，不自动展开对话详情", async () => {
    const { props } = fixture();
    submitNodeTerminalPromptMock.mockImplementationOnce(async () => {
      const session = {
        sessionId: "term-running-1",
        toolId: "codex" as const,
        title: "Codex",
        state: "live" as const,
        cols: 120,
        rows: 30,
        pid: 1,
        exitCode: null,
        canvasId: "canvas",
        nodeId: "model",
        serviceConnectionId: "c1",
        model: "model-a",
        createdAt: "2026-11-23T00:00:00.000Z",
        status: { state: "working" as const, updatedAt: "2026-11-23T00:00:01.000Z" }
      };
      agentTerminalDockStore.addOrActivateSession(session, { open: false });
      return { ok: true, value: { session, reused: false } };
    });
    await render(props);
    await select("模型", "模型 A");
    await input("textarea", "生成台灯");
    await act(async () => generate().click());
    const primary = () =>
      el.querySelector<HTMLButtonElement>(
        ".assistant-toolbar__submit .ui-button--primary",
      )!;
    // 侧栏（详情 route）不由提交触发；主操作自己表达执行中。
    expect(props.agentConversation!.onOpenDetail).not.toHaveBeenCalled();
    expect(primary().textContent).toBe("执行中");
    expect(primary().disabled).toBe(true);
    // 终端详情按钮就近可点开。
    const detailEntry = el.querySelector<HTMLButtonElement>(
      '[data-testid="authoring-generate-detail"]',
    )!;
    expect(detailEntry).not.toBeNull();
  });

  it("失败回执不谎称执行中：结果按失败呈现并保持禁用", async () => {
    const { props } = fixture();
    const snapshot = {
      active: null,
      conversations: [],
      detail: null,
      loading: false,
      error: null,
      mcp: null,
      contextRevision: 0,
      turnsByRequest: {
        "req-1": {
          conversationId: "conversation",
          requestId: "req-1",
          turn: {
            turnId: "turn",
            conversationId: "conversation",
            requestId: "req-1",
            action: "generate" as const,
            status: "failed" as const,
            stage: "failed",
            target: { canvasId: "canvas", nodeId: "model", connectionId: "c1" },
            tools: [],
            error: { code: "result-unconfirmed", message: "未收到执行完成回执，结果按失败结算。" },
            createdAt: "2026-10-18T00:00:00.000Z",
            updatedAt: "2026-10-18T00:00:00.000Z",
          },
        },
      },
    } as unknown as AgentConversationSnapshotView;
    const service = {
      ...(props.agentConversation!.service as unknown as Record<
        string,
        unknown
      >),
      getSnapshot: () => snapshot,
    } as unknown as AgentConversationService;
    await render({
      ...props,
      agentConversation: {
        ...props.agentConversation!,
        service,
        conversationId: "conversation",
        latestRequestId: "req-1",
      },
    });
    const primary = () =>
      el.querySelector<HTMLButtonElement>(
        ".assistant-toolbar__submit .ui-button--primary",
      )!;
    expect(primary().textContent).not.toBe("执行中");
    expect(primary().textContent).not.toBe("待核对");
  });

  it("打开既往会话只读导航，不触发生成", async () => {
    const { props, service } = fixture();
    await render({
      ...props,
      agentConversation: {
        ...props.agentConversation!,
        conversationId: "past",
        latestRequestId: "past-request",
      },
    });
    const button = [...el.querySelectorAll<HTMLButtonElement>("button")].find(
      (entry) => entry.textContent === "对话详情",
    )!;
    // 详情入口在生成按钮左侧的同一提交组里，不额外占一行状态区。
    const beforeSubmit = button.closest(".assistant-toolbar__before-submit");
    expect(beforeSubmit).not.toBeNull();
    expect(beforeSubmit?.closest(".assistant-toolbar__submit")).not.toBeNull();
    expect(beforeSubmit?.nextElementSibling?.matches("button")).toBe(true);
    expect(el.querySelector(".authoring-generate__session")).toBeNull();
    await act(async () => button.click());
    expect(props.agentConversation!.onOpenDetail).toHaveBeenCalledWith({
      conversationId: "past",
      requestId: "past-request",
      nodeId: "model",
    });
    expect(service.submitTurn).not.toHaveBeenCalled();
  });
});

it("参考图在提示词上方，助手、模型和 Variant 收在提示词下方工具栏；切换并提交实际参数", async () => {
  const { props, service } = fixture();
  props.onAuthorize = vi.fn();
  props.sourceSelection!.onRefresh = vi.fn();
  props.renderers = {
    references: () => <div data-testid="references">参考图</div>,
  };
  props.sourceSelection!.connections = [
    {
      connectionId: TERM_C1,
      label: "Codex",
      ready: true,
      models: [
        { id: "model-a", label: "模型 A", reasoningEfforts: ["low", "high"] },
        { id: "model-b", label: "模型 B", reasoningEfforts: ["medium"] },
      ],
    },
  ];
  await render(props);
  const toolbar = el.querySelector(".assistant-toolbar")!;
  const refresh = toolbar.querySelector<HTMLButtonElement>(
    'button[aria-label="刷新助手"]',
  )!;
  const manage = toolbar.querySelector<HTMLButtonElement>(
    'button[aria-label="管理助手"]',
  )!;
  // 未选带推理档位的模型前不展示空的「默认参数」按钮，工具栏共 4 个按钮；选中 model-a 后再出现档位按钮。
  expect(toolbar.querySelectorAll("button")).toHaveLength(4);
  expect(refresh.textContent).toBe("");
  expect(manage.textContent).toBe("");
  await act(async () => {
    refresh.click();
    manage.click();
  });
  expect(props.sourceSelection!.onRefresh).toHaveBeenCalledOnce();
  expect(props.onAuthorize).toHaveBeenCalledOnce();
  expect(service.submitTurn).not.toHaveBeenCalled();
  expect(
    el.querySelector(
      '.authoring-generate__header button[aria-label="复制 MCP 指引"]',
    ),
  ).not.toBeNull();
  expect(
    el.querySelector('.authoring-generate__header [data-testid="references"]'),
  ).not.toBeNull();
  expect(
    el.querySelector(
      '.authoring-generate__actions button[aria-label="复制 MCP 指引"]',
    ),
  ).toBeNull();
  expect(
    el
      .querySelector('[data-testid="references"]')!
      .compareDocumentPosition(el.querySelector("textarea")!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    el
      .querySelector("textarea")!
      .compareDocumentPosition(
        el.querySelector('button[aria-label="来源与模型"]')!,
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  await input("textarea", "改成四层建筑");
  await select("模型", "模型 A");
  expect(el.querySelector('button[aria-label="Variant"]')).toBeNull();
  expect(
    el.querySelectorAll(".assistant-toolbar .mc-panel__model-trigger"),
  ).toHaveLength(1);
  await select("模型", "high");
  await select("模型", "模型 B");
  await select("模型", "medium");
  await select("模型", "模型 A");
  expect(
    el.querySelector('button[aria-label="来源与模型"]')!.textContent,
  ).not.toContain("high");
  await select("模型", "high");
  await act(async () => generate().click());
  expect(submitNodeTerminalPromptMock).toHaveBeenCalledWith(expect.objectContaining({
    model: "model-a",
    prompt: "改成四层建筑",
    toolId: "codex",
    serviceConnectionId: "c1",
  }));
  expect(service.submitTurn).not.toHaveBeenCalled();
  await act(async () => root.render(<div />));
  await render(props);
  expect(el.querySelector('button[aria-label="生成参数"]')!.textContent).toContain(
    "高",
  );
});

it("活动门禁关闭已打开的选择菜单，解除门禁后不自行重开或提交", async () => {
  const { props, service } = fixture();
  await render(props);
  await act(async () =>
    el
      .querySelector<HTMLButtonElement>('button[aria-label="来源与模型"]')!
      .click(),
  );
  expect(
    document.querySelector('[role="dialog"][aria-label="来源与模型"]'),
  ).not.toBeNull();
  await render({
    ...props,
    sourceSelection: { ...props.sourceSelection!, blockedReason: "正在执行" },
  });
  expect(
    document.querySelector('[role="dialog"][aria-label="来源与模型"]'),
  ).toBeNull();
  expect(
    el.querySelector<HTMLButtonElement>('button[aria-label="来源与模型"]')!.disabled,
  ).toBe(true);
  await render(props);
  expect(
    document.querySelector('[role="dialog"][aria-label="来源与模型"]'),
  ).toBeNull();
  expect(service.submitTurn).not.toHaveBeenCalled();
});

it("MCP 按钮只复制公开地址和当前目标指引，失败可重试，切换目标清理反馈", async () => {
  const copyText = vi
    .fn()
    .mockResolvedValueOnce(false)
    .mockResolvedValue(undefined);
  const props = {
    canvasId: "canvas-1",
    nodeId: "model-1",
    mcpServerUrl: "https://canvas.example/workspace/mcp/model-canvas",
    copyText,
  };
  await act(async () => root.render(<AuthoringMcpButton {...props} />));
  const button = () => el.querySelector<HTMLButtonElement>("button")!;
  expect(button().textContent).toBe("MCP");
  expect(document.body.textContent).not.toContain("https://canvas.example");
  await act(async () => button().click());
  expect(button().textContent).toContain("复制失败");
  await act(async () => button().click());
  expect(button().textContent).toContain("已复制");
  expect(copyText).toHaveBeenLastCalledWith(
    expect.stringContaining(
      "安装这个 MCP 服务：https://canvas.example/workspace/mcp/model-canvas",
    ),
  );
  expect(copyText.mock.calls.at(-1)![0]).toContain(
    "画布 canvas-1 的节点 model-1",
  );
  expect(copyText.mock.calls.at(-1)![0]).toContain("submit_model_script");
  await act(async () =>
    root.render(<AuthoringMcpButton {...props} nodeId="model-2" />),
  );
  expect(button().textContent).toBe("MCP");
  await act(async () => button().click());
  expect(copyText.mock.calls.at(-1)![0]).toContain("model-2");
  expect(copyText.mock.calls.at(-1)![0]).not.toContain("model-1");
});

it("text uses Herdr terminal path without a Task directory and submits independent prompts", async () => {
  const f = fixture({ getDataScopeId: () => "text-continuous" });
  const props: AuthoringGenerationProps = {
    ...f.props,
    mode: "text",
    nodeId: "text-node",
    initialPrompt: "legacy prompt",
  };
  props.sourceSelection!.connections[0]!.modelSelection = "explicit";
  props.sourceSelection!.connections[0]!.textDelivery = {
    imageInput: true,
    maxImages: 12,
  };
  rememberAssistantPreference("text-continuous", {
    sourceId: "sdk",
    connectionId: TERM_C1,
    model: "model-a",
  });
  await render(props);
  expect(el.querySelector("textarea")!.value).toBe("");
  await act(async () => {
    generate().click();
  });
  expect(submitNodeTerminalPromptMock).toHaveBeenCalledTimes(1);
  await input("textarea", "second independent draft");
  expect(generate().disabled).toBe(false);
  await act(async () => {
    generate().click();
  });
  expect(submitNodeTerminalPromptMock).toHaveBeenCalledTimes(2);
  expect(submitNodeTerminalPromptMock.mock.calls.map(([req]) => req)).toMatchObject([
    { mode: "text", nodeId: "text-node", prompt: "", model: "model-a" },
    { mode: "text", nodeId: "text-node", prompt: "second independent draft", model: "model-a" },
  ]);
  expect(f.service.submitTurn).not.toHaveBeenCalled();
});

it("text keeps drafts on target switches and disables submission in read-only sessions", async () => {
  const { props, service } = fixture({
    getDataScopeId: () => "text-isolation",
  });
  const a = {
    ...props,
    mode: "text" as const,
    nodeId: "text-a",
    initialPrompt: "a",
  };
  await render(a);
  await input("textarea", "a edited");
  await render({ ...a, nodeId: "text-b", initialPrompt: "b" });
  expect(el.querySelector("textarea")!.value).toBe("");
  await render({ ...a, writable: false });
  expect(el.querySelector("textarea")!.value).toBe("a edited");
  expect(generate().disabled).toBe(true);
  expect(service.submitTurn).not.toHaveBeenCalled();
});

it("刷新按钮同时重读模型目录，而不只刷新连接列表", async () => {
  const { props, service } = fixture();
  props.sourceSelection!.onRefresh = vi.fn();
  props.sourceSelection!.connections = [
    { connectionId: "c1", label: "本地 OpenCode", ready: true, models: [] },
  ];
  vi.mocked(service.catalog).mockResolvedValue(
    ok({ models: [{ id: "p/m", label: "M (p)" }] }) as never,
  );
  await render(props);
  await act(async () => undefined);
  expect(service.catalog).toHaveBeenCalledTimes(1);
  const refresh = el.querySelector<HTMLButtonElement>(
    'button[aria-label="刷新助手"]',
  )!;
  await act(async () => {
    refresh.click();
  });
  await act(async () => undefined);
  expect(props.sourceSelection!.onRefresh).toHaveBeenCalledOnce();
  expect(service.catalog).toHaveBeenCalledTimes(2);
  await act(async () => {
    el.querySelector<HTMLButtonElement>('button[aria-label="来源与模型"]')!.click();
  });
  expect(document.body.textContent).toContain("M (p)");
});


