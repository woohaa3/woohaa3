/**
 * Google AI Studio 生图执行（Interactions API）。
 *
 * 同步接口：`POST {origin}/v1beta/interactions`（`x-goog-api-key` + `Api-Revision: 2026-05-20`）。
 * 参考图按来源分别处理：
 * - `data:image/...;base64,...`：直接解码成内联 `{ type: "image", mime_type, data }`；
 * - Gemini Files API URI：直接以 `{ type: "image", uri, mime_type? }` 传递；
 * - 其它外部 HTTPS URL（如 COS / 临时图床）：经插件受控 `fetch` 下载后内联为 Base64。
 */
import type { PptaskDescription, PptaskModelType, PptaskProvider } from "@sdppp/pptask";
import {
  createHttpProvider,
  jsonRequest,
  mergeHeaders,
  normalizeProviderConfig,
  ProviderHttpError,
  requestJson,
  type CommonProviderOptions,
  type HttpExecutionContext,
  type HttpProviderProtocol,
  type NormalizedProviderConfig
} from "@sdppp/pptask/providers/shared";
import { findAiStudioModel, type AiStudioModelSpec } from "./catalog.js";
import {
  aiStudioErrorMessage,
  buildAiStudioInteractionBody,
  describeAiStudioModel,
  extractReferenceInputs,
  readAiStudioImages,
  type AiStudioImageInputBlock
} from "./schema.js";
import {
  AISTUDIO_API_REVISION,
  AISTUDIO_INTERACTIONS_PATH,
  AISTUDIO_PROVIDER_ID,
  DEFAULT_AISTUDIO_BASE_URL,
  aiStudioOrigin
} from "./shared.js";
import { isAiStudioFileUri } from "./upload.js";

export type AiStudioProviderOptions = CommonProviderOptions & {
  apiKey: string;
  /** 可选：读取已由 `uploadReference` 上传的文件 URI 对应的 MIME 类型。 */
  lookupUploadedMimeType?: (uri: string) => string | undefined;
};

export function createAiStudioProvider(options: AiStudioProviderOptions): PptaskProvider {
  const config = normalizeProviderConfig(AISTUDIO_PROVIDER_ID, options, DEFAULT_AISTUDIO_BASE_URL);
  const origin = aiStudioOrigin(config.baseURL || DEFAULT_AISTUDIO_BASE_URL);

  const protocol: HttpProviderProtocol = {
    providerId: AISTUDIO_PROVIDER_ID,
    fetch: config.fetch,
    modelTypes: ["image"],
    mode: () => "sync",
    validateModel(modelId, modelType) {
      if (modelType !== "image") {
        throw new Error(`Google AI Studio 只接入生图，不支持 ${modelType} 模型：${modelId}`);
      }
      requireModel(modelId);
    },
    async execute(context) {
      return executeImage(context, config, origin, options.lookupUploadedMimeType);
    },
    async status() {
      throw new Error("Google AI Studio 生图是同步接口，没有可查询的任务");
    },
    describe: async (modelId, modelType) => describeModel(modelId, modelType)
  };

  return createHttpProvider(protocol, {
    apiKey: config.apiKey,
    baseURL: origin,
    fetch: config.fetch
  });
}

export function describeModel(modelId: string, modelType: PptaskModelType = "image"): PptaskDescription {
  const model = requireModel(modelId);
  const description = describeAiStudioModel(model);
  return {
    providerId: AISTUDIO_PROVIDER_ID,
    modelId: model.providerModelId,
    modelType,
    ...(description.title ? { title: description.title } : {}),
    ...(description.inputSchema ? { inputSchema: description.inputSchema } : {}),
    ...(description.defaultInput ? { defaultInput: description.defaultInput } : {}),
    capabilities: {
      mediaKind: "image",
      operations: model.maxReferenceImages > 0 ? ["text-to-image", "image-to-image"] : ["text-to-image"],
      cancel: false
    }
  };
}

async function executeImage(
  context: HttpExecutionContext,
  config: NormalizedProviderConfig,
  origin: string,
  lookupUploadedMimeType?: (uri: string) => string | undefined
): Promise<unknown> {
  const model = requireModel(context.modelId);
  const rawRefs = extractReferenceInputs(context.input, model.maxReferenceImages);
  const references = await Promise.all(
    rawRefs.map((ref) => resolveReferenceBlock(ref, origin, config.fetch, context.signal, lookupUploadedMimeType))
  );
  const body = buildAiStudioInteractionBody(model, context.input, references);
  const payload = await postInteraction(config, origin, body, context);
  const images = readAiStudioImages(payload);
  if (images.length === 0) {
    const reason = aiStudioErrorMessage(payload);
    throw new Error(reason || "Google AI Studio 没有返回图片");
  }
  return { data: images };
}

async function resolveReferenceBlock(
  ref: string,
  origin: string,
  fetchImpl: typeof globalThis.fetch,
  signal: AbortSignal | undefined,
  lookupUploadedMimeType?: (uri: string) => string | undefined
): Promise<AiStudioImageInputBlock> {
  const dataMatch = /^data:(image\/[^;,]+);base64,(.+)$/i.exec(ref);
  if (dataMatch) {
    const mime = dataMatch[1]!.toLowerCase();
    if (mime === "image/svg+xml") {
      throw new Error("Google AI Studio 暂不支持将 SVG 矢量图作为参考图输入；请改用光栅图片或伴生 PNG 预览");
    }
    return { type: "image", mime_type: mime, data: dataMatch[2]! };
  }

  if (isAiStudioFileUri(ref, origin)) {
    const mime = lookupUploadedMimeType?.(ref);
    if (mime?.toLowerCase() === "image/svg+xml") {
      throw new Error("Google AI Studio 暂不支持将 SVG 矢量图作为参考图输入；请改用光栅图片或伴生 PNG 预览");
    }
    return mime ? { type: "image", uri: ref, mime_type: mime } : { type: "image", uri: ref };
  }

  // 外部 HTTPS URL（如 COS / 临时图床）：经受控 fetch 拉取并内联 Base64，避免上游拉不到私有链接。
  const response = await fetchImpl(ref, { method: "GET", signal });
  if (!response.ok) {
    throw new Error(`下载参考图失败（HTTP ${response.status}）`);
  }
  const contentType = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (contentType === "image/svg+xml") {
    throw new Error("Google AI Studio 暂不支持将 SVG 矢量图作为参考图输入；请改用光栅图片或伴生 PNG 预览");
  }
  const mimeType = contentType.startsWith("image/") ? contentType : "image/png";
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { type: "image", mime_type: mimeType, data: Buffer.from(bytes).toString("base64") };
}

async function postInteraction(
  config: NormalizedProviderConfig,
  origin: string,
  body: unknown,
  context: HttpExecutionContext
): Promise<unknown> {
  try {
    return await requestJson(
      config.fetch,
      AISTUDIO_PROVIDER_ID,
      jsonRequest(
        `${origin}${AISTUDIO_INTERACTIONS_PATH}`,
        body,
        mergeHeaders(
          {
            "x-goog-api-key": config.apiKey ?? "",
            "api-revision": AISTUDIO_API_REVISION
          },
          context.headers
        )
      ),
      context.signal
    );
  } catch (error) {
    if (error instanceof ProviderHttpError && error.bodyText) {
      const reason = aiStudioErrorMessage(parseJson(error.bodyText));
      if (reason !== "") throw new Error(`${reason}（HTTP ${error.status}）`);
    }
    throw error;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function requireModel(modelId: string): AiStudioModelSpec {
  const model = findAiStudioModel(modelId);
  if (!model) throw new Error(`Google AI Studio 模型未登记：${modelId}`);
  return model;
}
