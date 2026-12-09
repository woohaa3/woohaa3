import { describe, expect, it, vi } from "vitest";
import {
  AISTUDIO_CONFIG,
  aiStudioModelDefinitions,
  createAiStudioProviderPlugin,
  createAiStudioRegistration
} from "../src/backend.js";
import { AISTUDIO_IMAGE_MODELS } from "../src/catalog.js";

const SECRET = "AIza-super-secret-key";

type AiStudioConfig = {
  apiKey?: string;
  baseUrl: string;
};

function configOf(input: Record<string, unknown>): AiStudioConfig {
  const parsed = AISTUDIO_CONFIG["~standard"].validate(input);
  if (!("value" in parsed)) throw new Error("配置校验失败");
  return parsed.value as AiStudioConfig;
}

function makeContext() {
  const events: Array<Record<string, unknown>> = [];
  const registered: Array<{ available: boolean; models: Array<{ providerModelId: string; executable?: boolean }> }> = [];
  const routes: Array<{ order: number }> = [];
  const ctx = {
    log: { scope: () => (event: Record<string, unknown>) => events.push(event) },
    generation: {
      register: (provider: never) => {
        registered.push(provider);
        return () => undefined;
      }
    },
    gateway: {
      route: (order: number, _handler: never) => {
        routes.push({ order });
        return () => undefined;
      }
    },
    access: {},
    effect: (execute: () => unknown) => execute()
  } as never;
  return { ctx, events, registered, routes };
}

function listing(modelIds: string[]) {
  return Response.json({
    models: modelIds.map((id) => ({ name: `models/${id}`, displayName: id }))
  });
}

describe("Google AI Studio 插件装配", () => {
  it("配置项声明 apiKey（secret + GEMINI_API_KEY）与 baseUrl", () => {
    expect(Object.keys(AISTUDIO_CONFIG.fields)).toEqual(["apiKey", "baseUrl"]);
    expect(AISTUDIO_CONFIG.fields.apiKey).toMatchObject({ kind: "string", secret: true, legacyEnv: "GEMINI_API_KEY" });
    expect(AISTUDIO_CONFIG.fields.baseUrl).toMatchObject({
      default: "https://generativelanguage.googleapis.com",
      legacyEnv: "GEMINI_BASE_URL"
    });
  });

  it("注册卡片目录，所有模型均为 image 且带有 schema 与默认值", () => {
    const definitions = aiStudioModelDefinitions();
    expect(definitions.map((d) => d.providerModelId)).toEqual(
      AISTUDIO_IMAGE_MODELS.map((m) => m.providerModelId)
    );
    for (const definition of definitions) {
      expect(definition.providerId).toBe("aistudio");
      expect(definition.modelType).toBe("image");
      expect(definition.promptRequirement).toBe("required");
      expect(definition.cancel).toBe("local");
      expect(definition.inputSchema).toBeDefined();
    }
  });

  it("无 Key 时仍注册目录供设置页展示，不发网络请求", async () => {
    const fetchImpl = vi.fn(async () => listing([]));
    const { ctx, registered } = makeContext();
    const plugin = createAiStudioProviderPlugin({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await plugin.apply(ctx, configOf({}));

    expect(registered).toHaveLength(1);
    expect(registered[0]?.available).toBe(false);
    expect(registered[0]?.models).toHaveLength(AISTUDIO_IMAGE_MODELS.length);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("激活时对账并注册刷新路由，上游未返回的模型标记不可执行", async () => {
    const fetchImpl = vi.fn(async () => listing(["gemini-nano-banana-3", "gemini-nano-banana-2.1"]));
    const { ctx, events, routes, registered } = makeContext();
    const plugin = createAiStudioProviderPlugin({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(plugin.modelRefresh?.path).toBe("/api/providers/aistudio/refresh");

    await plugin.apply(ctx, configOf({ apiKey: SECRET }));

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(routes).toHaveLength(1);
    expect(events.map((e) => e.event)).toContain("aistudio-models-discovered");
    expect(events.map((e) => e.event)).toContain("aistudio-plugin-activated");

    const executableOf = (id: string) =>
      registered[0]?.models.find((m) => m.providerModelId === id)?.executable;
    expect(executableOf("gemini-nano-banana-3")).toBe(true);
    expect(executableOf("gemini-nano-banana-2.1")).toBe(true);
    expect(executableOf("gemini-2.5-flash-image")).toBe(false);
  });

  it("缺 Key 时健康状态为 degraded + provider-credentials-missing", () => {
    const plugin = createAiStudioProviderPlugin();
    expect(plugin.health?.(configOf({ apiKey: SECRET }))).toBeUndefined();
    expect(plugin.health?.(configOf({ apiKey: "" }))).toEqual({
      state: "degraded",
      diagnostics: [
        { code: "provider-credentials-missing", message: "未配置 API Key，Google AI Studio 模型当前不可执行" }
      ]
    });
  });

  it("testConnection 校验凭据并报告发现到的生图模型数量", async () => {
    const fetchImpl = vi.fn(async () => listing(["gemini-nano-banana-3"]));
    const plugin = createAiStudioProviderPlugin({ fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(await plugin.testConnection?.(configOf({ apiKey: "" }))).toEqual({
      ok: false,
      message: "请先填写 Google AI Studio API Key"
    });
    expect(await plugin.testConnection?.(configOf({ apiKey: SECRET }))).toEqual({
      ok: true,
      message: "测试通过，上游返回 1 个生图模型"
    });
  });

  it("未配置 Key 时不暴露 provider 与 uploadReference，配置后两者均就绪", () => {
    const off = createAiStudioRegistration({ apiKey: "" });
    expect(off.available).toBe(false);
    expect(off.provider).toBeUndefined();
    expect(off.uploadReference).toBeUndefined();

    const on = createAiStudioRegistration({ apiKey: SECRET });
    expect(on.available).toBe(true);
    expect(on.provider).toBeDefined();
    expect(on.uploadReference).toBeDefined();
  });

  it("凭据不外泄到日志事件", async () => {
    const fetchImpl = vi.fn(async () => new Response(`invalid key: ${SECRET}`, { status: 403 }));
    const { ctx, events } = makeContext();
    const plugin = createAiStudioProviderPlugin({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await plugin.apply(ctx, configOf({ apiKey: SECRET }));
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });
});
