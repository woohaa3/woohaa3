/**
 * Google AI Studio 生图的参数面板、Interactions API 请求体组装与响应解析。
 *
 * 面板的语义控件全部来自契约层的卡片投影（`googleFamilySchema` + `googleThinkingLevelField`）：
 * 比例、分辨率、透明背景、输出格式与思考深度都以卡片为唯一真源，本文件不硬编码任何模型数字。
 *
 * 请求形状严格对齐官方 Interactions API 文档（<https://aistudio.google.com/docs/image-generation>）：
 * - `model`: 上游模型 id（如 `gemini-nano-banana-3`）；
 * - `store: false`: 单次无状态调用，不在 Google 侧长期保存交互记录；
 * - `input`: `[{ type: "text", text }, ...imageBlocks]`；
 * - `response_format`: `{ type: "image", aspect_ratio?, image_size?, background?, mime_type? }`；
 * - `generation_config`: `{ thinking_level }`（仅模型支持且指定了合法档位时下发；绝不下发
 *   `max_output_tokens` / `temperature` / `top_p`，官方文档明确指出它们在 Nano Banana 上已弃用或会导致失败）。
 */
import {
  googleFamilySchema,
  googleThinkingLevelField,
  isAdaptiveParameterValue,
  type GenerationModelDescription,
  type GoogleThinkingLevel
} from "@woohaa3/contracts";
import type { AiStudioModelSpec } from "./catalog.js";

/** 已解析完成的参考图块：要么是内联 Base64，要么是 Gemini Files API URI。 */
export type AiStudioImageInputBlock =
  | { type: "image"; mime_type: string; data: string }
  | { type: "image"; uri: string; mime_type?: string };

/** 从响应提取出的单张图片输出（pptask 可直接消费 `b64_json` 或 `url`）。 */
export type AiStudioImageOutput =
  | { b64_json: string; mimeType: string }
  | { url: string; mimeType?: string };

export function describeAiStudioModel(model: AiStudioModelSpec): GenerationModelDescription {
  return {
    title: model.title,
    inputSchema: aiStudioInputSchema(model),
    defaultInput: aiStudioDefaultInput(model),
    promptRequirement: "required"
  };
}

export function aiStudioInputSchema(model: AiStudioModelSpec): Record<string, unknown> {
  const projected = googleFamilySchema(model);
  const thinkingField = googleThinkingLevelField(model);
  const properties: Record<string, unknown> = {
    prompt: promptSchema(),
    ...(model.maxReferenceImages > 0 ? { urls: referenceSchema(model.maxReferenceImages) } : {}),
    ...projected.properties,
    ...(thinkingField !== undefined ? { thinkingLevel: thinkingField } : {})
  };
  return { type: "object", required: ["prompt"], properties };
}

export function aiStudioDefaultInput(model: AiStudioModelSpec): Record<string, unknown> {
  const projected = googleFamilySchema(model);
  const defaultThinking = model.thinkingLevels && model.thinkingLevels.length > 0
    ? (model.defaultThinkingLevel ?? model.thinkingLevels[0])
    : undefined;
  return {
    prompt: "",
    ...(model.maxReferenceImages > 0 ? { urls: [] } : {}),
    ...projected.defaults,
    ...(defaultThinking !== undefined ? { thinkingLevel: defaultThinking } : {})
  };
}

/**
 * 提取并去重原始输入中的参考图地址（支持公网 URL、Files API URI 与 `data:image/...`）。
 */
export function extractReferenceInputs(raw: Record<string, unknown>, maxItems: number): string[] {
  if (maxItems <= 0) return [];
  const source = raw.urls ?? raw.images;
  const values = source === undefined ? [] : Array.isArray(source) ? source : [source];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    const candidate = typeof item === "string"
      ? item.trim()
      : record(item) && typeof record(item)!.url === "string"
        ? (record(item)!.url as string).trim()
        : "";
    if (!/^(https?:\/\/|data:image\/)/i.test(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * 组装 Interactions API 请求体。
 */
export function buildAiStudioInteractionBody(
  model: AiStudioModelSpec,
  raw: Record<string, unknown>,
  references: readonly AiStudioImageInputBlock[] = []
): Record<string, unknown> {
  const prompt = promptText(raw);
  if (prompt === "") throw new Error("Google AI Studio 生图需要提示词");

  const input: Array<Record<string, unknown>> = [
    { type: "text", text: prompt },
    ...references.slice(0, model.maxReferenceImages)
  ];

  const responseFormat: Record<string, unknown> = { type: "image" };
  const ratio = readText(raw.aspectRatio ?? raw.aspect_ratio);
  if (ratio !== undefined && !isAdaptiveParameterValue(ratio) && model.aspectRatios.includes(ratio)) {
    responseFormat.aspect_ratio = ratio;
  }

  const resolution = readText(raw.resolution ?? raw.imageSize ?? raw.image_size);
  if (resolution !== undefined && model.resolutions.includes(resolution)) {
    responseFormat.image_size = resolution;
  }

  const background = model.supportsTransparentBackground ? readText(raw.background)?.toLowerCase() : undefined;
  const allowedFormats = model.outputFormats && model.outputFormats.length > 0 ? model.outputFormats : ["png", "jpeg"];
  const format = model.supportsOutputFormat ? readText(raw.outputFormat ?? raw.output_format)?.toLowerCase() : undefined;
  const wantsSvg =
    model.supportsOutputFormat &&
    background !== "transparent" &&
    format === "svg" &&
    allowedFormats.includes("svg");

  if (!wantsSvg && (background === "auto" || background === "transparent" || background === "opaque")) {
    responseFormat.background = background;
  } else if (wantsSvg && background === "opaque") {
    responseFormat.background = background;
  }

  if (model.supportsOutputFormat && !wantsSvg) {
    // 官方限制：transparent 配 image/jpeg 会返回 400 INVALID_ARGUMENT，这里兜底强制 image/png。
    if (background === "transparent") {
      responseFormat.mime_type = "image/png";
    } else if (format === "png") {
      responseFormat.mime_type = "image/png";
    } else if (format === "jpeg" || format === "jpg") {
      responseFormat.mime_type = "image/jpeg";
    }
  }

  const body: Record<string, unknown> = {
    model: model.providerModelId,
    store: false,
    input,
    response_format: responseFormat
  };

  const generationConfig: Record<string, unknown> = {};
  if (wantsSvg) {
    generationConfig.image_config = { task: "svg_layering" };
  }
  if (model.thinkingLevels && model.thinkingLevels.length > 0) {
    const requested = readText(raw.thinkingLevel ?? raw.thinking_level)?.toLowerCase() as GoogleThinkingLevel | undefined;
    if (requested !== undefined && model.thinkingLevels.includes(requested)) {
      generationConfig.thinking_level = requested;
    }
  }
  if (Object.keys(generationConfig).length > 0) {
    body.generation_config = generationConfig;
  }

  return body;
}

/**
 * 从 Interactions API 响应中提取生成的图片。
 *
 * 兼容三种合法形状：
 * 1. 标准 Interactions API：`steps[].type === "model_output"` → `content[].type === "image"`；
 * 2. 扁平 `outputs[]`：`outputs[].type === "image"`；
 * 3. 兼容转发代理的 `generateContent`：`candidates[].content.parts[].inlineData|inline_data`。
 */
export function readAiStudioImages(payload: unknown): AiStudioImageOutput[] {
  const root = record(payload);
  if (!root) return [];
  const images: AiStudioImageOutput[] = [];
  const seen = new Set<string>();

  const pushBase64 = (data: unknown, mime: unknown): void => {
    if (typeof data !== "string") return;
    const trimmed = data.trim();
    if (trimmed === "" || seen.has(`b64:${trimmed}`)) return;
    seen.add(`b64:${trimmed}`);
    const mimeType = typeof mime === "string" && mime.trim() !== "" ? mime.trim() : "image/png";
    images.push({ b64_json: trimmed, mimeType });
  };

  const pushUri = (uri: unknown, mime: unknown): void => {
    if (typeof uri !== "string") return;
    const trimmed = uri.trim();
    if (!/^https?:\/\//i.test(trimmed) || seen.has(`uri:${trimmed}`)) return;
    seen.add(`uri:${trimmed}`);
    const mimeType = typeof mime === "string" && mime.trim() !== "" ? mime.trim() : undefined;
    images.push(mimeType ? { url: trimmed, mimeType } : { url: trimmed });
  };

  const inspectContentBlock = (rawBlock: unknown): void => {
    const block = record(rawBlock);
    if (!block) return;
    if (block.type === "image") {
      if (typeof block.data === "string" && block.data.trim() !== "") {
        pushBase64(block.data, block.mime_type ?? block.mimeType);
      } else if (typeof block.uri === "string" && block.uri.trim() !== "") {
        pushUri(block.uri, block.mime_type ?? block.mimeType);
      }
      return;
    }
    const inline = record(block.inlineData ?? block.inline_data);
    if (inline) pushBase64(inline.data, inline.mimeType ?? inline.mime_type);
  };

  if (Array.isArray(root.steps)) {
    for (const rawStep of root.steps) {
      const step = record(rawStep);
      if (!step || step.type !== "model_output" || !Array.isArray(step.content)) continue;
      for (const block of step.content) inspectContentBlock(block);
    }
  }

  if (images.length === 0 && Array.isArray(root.outputs)) {
    for (const block of root.outputs) inspectContentBlock(block);
  }

  if (images.length === 0 && Array.isArray(root.candidates)) {
    for (const rawCandidate of root.candidates) {
      const content = record(record(rawCandidate)?.content);
      if (!content || !Array.isArray(content.parts)) continue;
      for (const part of content.parts) inspectContentBlock(part);
    }
  }

  // 当同一响应同时返回 SVG 原件与伴生光栅预览（如 Nano Banana 3 svg_layering）时，
  // 两者全部保留，并将 image/svg+xml 固定排在主序 index 0、伴生光栅预览排在其后。
  if (images.length > 1 && images.some((item) => isSvgMimeType(item.mimeType))) {
    const svgs = images.filter((item) => isSvgMimeType(item.mimeType));
    const others = images.filter((item) => !isSvgMimeType(item.mimeType));
    return [...svgs, ...others];
  }

  return images;
}

function isSvgMimeType(mimeType: string | undefined): boolean {
  return typeof mimeType === "string" && mimeType.split(";")[0]?.trim().toLowerCase() === "image/svg+xml";
}

/**
 * 解析 Google AI Studio 错误载荷（标准 `{ error: { code, message, status } }` 或交互失败态）。
 */
export function aiStudioErrorMessage(payload: unknown): string {
  const root = record(payload);
  if (!root) return "";
  const err = record(root.error);
  const message = readText(err?.message ?? root.message) ?? "";
  const status = readText(err?.status ?? err?.code) ?? "";
  if (message === "") {
    if (root.status === "failed") return "Google AI Studio 图像生成失败";
    return "";
  }
  if (status === "RESOURCE_EXHAUSTED" || /quota|rate.?limit/i.test(message)) {
    return `${message}（Google AI Studio 配额或限流，稍后重试）`;
  }
  if (status === "PERMISSION_DENIED" || status === "UNAUTHENTICATED" || /api.?key/i.test(message)) {
    return `${message}（请检查 Google AI Studio API Key 及模型权限）`;
  }
  return status !== "" ? `${message}（${status}）` : message;
}

function promptText(raw: Record<string, unknown>): string {
  const value = raw.prompt ?? raw.text;
  return typeof value === "string" ? value.trim() : "";
}

function readText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function promptSchema(): Record<string, unknown> {
  return { type: "string", title: "提示词", "x-component": "Input.TextArea", "x-component-props": { rows: 4 } };
}

function referenceSchema(maxItems: number): Record<string, unknown> {
  return {
    type: "array",
    title: "参考图",
    maxItems,
    "x-pptask-semantic": "reference-image",
    "x-component": "Upload",
    "x-component-props": { maxCount: maxItems }
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
