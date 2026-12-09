/**
 * Google AI Studio（Gemini API）Provider 后端插件入口。
 *
 * 声明 `providers.aistudio` 配置段，向 `ctx.generation` 注册 Nano Banana 系列生图模型。
 * 模型目录直接来自契约层卡片（`@woohaa3/contracts` 的 `cards/image/google/`）；`GET /v1beta/models`
 * 仅用于连通性测试与设置页对账。参考图通过 Gemini Files API 直传（`uploadReference`），无需
 * 额外配置临时图床即可做多图编辑。
 */
import {
  credentialEpoch,
  defineConfigSchema,
  type ExtensionPlugin,
  type GenerationModelDefinition,
  type GenerationModelDescription,
  type GenerationProvider
} from "@woohaa3/contracts";
import { createGuardedFetch, createProviderLifecycleFetch, registerModelRefreshRoute } from "@woohaa3/provider-sdk";
import { AISTUDIO_IMAGE_MODELS } from "./catalog.js";
import { discoverAiStudioModels } from "./discovery.js";
import { createAiStudioProvider, describeModel } from "./provider.js";
import { describeAiStudioModel } from "./schema.js";
import {
  AISTUDIO_PLUGIN_ID,
  AISTUDIO_PROVIDER_ID,
  DEFAULT_AISTUDIO_BASE_URL,
  aiStudioOrigin
} from "./shared.js";
import { uploadAiStudioReference } from "./upload.js";

/** 官方建议对 4K / 8K + high thinking 配至少 300s 超时；这里取 10 分钟。 */
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const MAX_UPLOADED_MIME_CACHE = 512;

/** 设置页「可用模型」的刷新入口。 */
const REFRESH_PATH = "/api/providers/aistudio/refresh";

export const AISTUDIO_CONFIG = defineConfigSchema({
  apiKey: {
    kind: "string",
    secret: true,
    reload: "hot",
    legacyEnv: "GEMINI_API_KEY",
    label: "API Key",
    description: "Google AI Studio / Gemini API Key（在 aistudio.google.com 获取，请求头 x-goog-api-key）"
  },
  baseUrl: {
    kind: "url",
    protocols: ["https:", "http:"],
    default: DEFAULT_AISTUDIO_BASE_URL,
    reload: "hot",
    legacyEnv: "GEMINI_BASE_URL",
    label: "API 地址",
    description: "默认 https://generativelanguage.googleapis.com；走自定义反向代理时可改写"
  }
});

export type AiStudioRegistrationInput = {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof globalThis.fetch;
};

export type AiStudioPluginDependencies = Pick<AiStudioRegistrationInput, "timeoutMs" | "maxBytes" | "fetchImpl">;

/** 卡片目录 → 生成模块的模型定义。 */
export function aiStudioModelDefinitions(): GenerationModelDefinition[] {
  return AISTUDIO_IMAGE_MODELS.map((model) => {
    const description = describeAiStudioModel(model);
    return {
      providerId: AISTUDIO_PROVIDER_ID,
      providerModelId: model.providerModelId,
      modelType: "image" as const,
      ...(description.title ? { title: description.title } : {}),
      ...(description.inputSchema ? { inputSchema: description.inputSchema } : {}),
      ...(description.defaultInput ? { defaultInput: description.defaultInput } : {}),
      promptRequirement: "required" as const,
      cancel: "local" as const
    };
  });
}

/**
 * `available` 需要 API Key 与地址。未配置时仍注册，便于设置页展示并给出缺凭据诊断。
 */
export function createAiStudioRegistration(input: AiStudioRegistrationInput): GenerationProvider {
  const apiKey = (input.apiKey ?? "").trim();
  const baseUrl = aiStudioOrigin(input.baseUrl?.trim() || DEFAULT_AISTUDIO_BASE_URL);
  const available = apiKey !== "" && baseUrl !== "";
  const guarded = createGuardedFetch({
    baseUrl,
    maxBytes: input.maxBytes ?? DEFAULT_MAX_BYTES,
    timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    allowedContentTypes: ["image/"],
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {})
  });
  const uploadedMimeTypes = new Map<string, string>();
  const rememberMimeType = (uri: string, mimeType: string): void => {
    if (uploadedMimeTypes.size >= MAX_UPLOADED_MIME_CACHE) {
      const oldest = uploadedMimeTypes.keys().next().value;
      if (oldest !== undefined) uploadedMimeTypes.delete(oldest);
    }
    uploadedMimeTypes.set(uri, mimeType);
  };

  return {
    extensionId: AISTUDIO_PLUGIN_ID,
    providerId: AISTUDIO_PROVIDER_ID,
    available,
    provider: available
      ? createAiStudioProvider({
          apiKey,
          baseURL: baseUrl,
          fetch: guarded,
          lookupUploadedMimeType: (uri) => uploadedMimeTypes.get(uri)
        })
      : undefined,
    ...(available
      ? {
          uploadReference: async ({ bytes, contentType, reference }) => {
            if (reference.mediaKind && reference.mediaKind !== "image") return undefined;
            const normalizedType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
            if (!normalizedType.startsWith("image/") || normalizedType === "image/svg+xml") return undefined;
            const uploaded = await uploadAiStudioReference({
              origin: baseUrl,
              apiKey,
              bytes,
              contentType,
              apiFetch: guarded,
              ...(input.fetchImpl ? { uploadFetch: input.fetchImpl } : {})
            });
            rememberMimeType(uploaded.uri, uploaded.mimeType);
            return { url: uploaded.uri };
          }
        }
      : {}),
    credentialEpoch: credentialEpoch(apiKey),
    models: aiStudioModelDefinitions(),
    describeModel: (model) =>
      describeModel(model.providerModelId, model.modelType) as GenerationModelDescription | undefined
  };
}

export function createAiStudioProviderPlugin(
  deps: AiStudioPluginDependencies = {}
): ExtensionPlugin<typeof AISTUDIO_CONFIG.fields> {
  return {
    name: AISTUDIO_PLUGIN_ID,
    label: "Google AI Studio",
    configPrefix: "providers.aistudio",
    website: "https://aistudio.google.com",
    modelTypes: ["image"],
    modelRefresh: {
      path: REFRESH_PATH,
      hint: "模型清单以内置卡片为准（画幅、分辨率档位、透明背景与参考图上限只有卡片有）。这里拉一次 Google AI Studio 的模型列表做对账：检查卡片里登记的模型是否可用，以及是否有新生图模型尚未建卡。"
    },
    inject: ["log", "generation", "gateway", "access"],
    Config: AISTUDIO_CONFIG,
    health: (config) => {
      const apiKey = (config.apiKey ?? "").trim();
      if (apiKey !== "") return undefined;
      return {
        state: "degraded" as const,
        diagnostics: [
          {
            code: "provider-credentials-missing",
            message: "未配置 API Key，Google AI Studio 模型当前不可执行"
          }
        ]
      };
    },
    async testConnection(config) {
      const apiKey = (config.apiKey ?? "").trim();
      if (!apiKey) return { ok: false, message: "请先填写 Google AI Studio API Key" };
      const origin = aiStudioOrigin(config.baseUrl?.trim() || DEFAULT_AISTUDIO_BASE_URL);
      const result = await discoverAiStudioModels({
        baseUrl: origin,
        apiKey,
        known: AISTUDIO_IMAGE_MODELS.map((model) => model.providerModelId),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        timeoutMs: 10_000
      });
      if (!result.ok) return { ok: false, message: result.message };
      return { ok: true, message: `测试通过，上游返回 ${result.models.length} 个生图模型` };
    },
    async apply(ctx, config) {
      const apiKey = config.apiKey?.trim() ?? "";
      const baseUrl = config.baseUrl;
      const origin = aiStudioOrigin(baseUrl?.trim() || DEFAULT_AISTUDIO_BASE_URL);
      const log = ctx.log.scope(AISTUDIO_PLUGIN_ID);
      const registration = createAiStudioRegistration({
        ...deps,
        fetchImpl: createProviderLifecycleFetch(ctx, deps.fetchImpl),
        ...(apiKey ? { apiKey } : {}),
        baseUrl
      });

      const refresh = async (): Promise<
        { ok: true; modelCount: number; message?: string } | { ok: false; message: string }
      > => {
        if (!registration.available) return { ok: false, message: "先配置 API Key 与地址" };
        const result = await discoverAiStudioModels({
          baseUrl: origin,
          apiKey,
          known: AISTUDIO_IMAGE_MODELS.map((model) => model.providerModelId),
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {})
        });
        if (!result.ok) {
          log({ event: "aistudio-model-discovery-failed", message: result.message });
          return result;
        }

        const unavailable = result.complete
          ? new Set(result.missing.map((id) => id.toLowerCase()))
          : new Set<string>();
        for (const model of registration.models) {
          const off = unavailable.has(model.providerModelId.toLowerCase());
          model.executable = !off;
        }

        const parts = [`上游返回 ${result.models.length} 个生图模型`];
        if (unavailable.size > 0) parts.push(`上游未返回、已标记不可执行：${result.missing.join("、")}`);
        if (result.uncovered.length > 0) parts.push(`上游有但卡片未覆盖：${result.uncovered.join("、")}`);
        if (!result.complete) parts.push("模型列表未翻完，本次不做可用性判定");
        const message = parts.join("；");
        log({
          event: "aistudio-models-discovered",
          modelCount: result.models.length,
          missing: result.missing,
          uncovered: result.uncovered,
          complete: result.complete
        });
        return { ok: true, modelCount: registration.models.length, message };
      };

      if (registration.available) await refresh();
      ctx.effect(() => ctx.generation.register(registration));
      registerModelRefreshRoute(ctx, { path: REFRESH_PATH, refresh });
      log({
        event: "aistudio-plugin-activated",
        available: registration.available,
        modelCount: registration.models.length,
        origin
      });
    }
  };
}
