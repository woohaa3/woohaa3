/**
 * Google（AI Studio / Gemini Nano Banana）生图模型的参数投影：**面板 schema + 请求字段**。
 *
 * 与 `alibaba-projection` / `seedream-projection` 同构：
 * - `googleFamilySchema`：通用语义控件（比例 / 分辨率 / 可选透明背景与输出格式）；
 * - `googleGatewayRequestFields`：给 LiteLLM / 网关使用的 flat 字段（`aspect_ratio` /
 *   `image_size` / 可选 `background` / `output_format`）；
 * - `googleThinkingLevelField`：给直连 AI Studio Interactions API 使用的高级思考档位控件。
 *
 * 所有能力数字一律来自卡片投影出来的 `GoogleImagePreset`，本文件不硬编码版本表。
 */
import {
  ADAPTIVE_PARAMETER_VALUE,
  aspectRatioField,
  backgroundField,
  isAdaptiveParameterValue,
  resolutionField
} from "../../../../parameter-schema.js";
import type { GoogleImagePreset, GoogleOutputFormat, GoogleThinkingLevel } from "./google-spec.js";

const OUTPUT_FORMAT_LABELS: Readonly<Record<GoogleOutputFormat, string>> = {
  png: "PNG",
  jpeg: "JPEG",
  svg: "SVG"
};

const THINKING_LEVEL_LABELS: Readonly<Record<GoogleThinkingLevel, string>> = {
  minimal: "极简（快速）",
  medium: "均衡（默认）",
  high: "深度思考"
};

/**
 * 面板 schema：比例（含自适应）+ 分辨率 + 透明背景与输出格式（模型支持时，如 Nano Banana 3）。
 */
export function googleFamilySchema(spec: GoogleImagePreset): {
  properties: Record<string, unknown>;
  defaults: Record<string, unknown>;
} {
  const formats: readonly GoogleOutputFormat[] = spec.outputFormats && spec.outputFormats.length > 0
    ? spec.outputFormats
    : ["png", "jpeg"];
  const defaultOutputFormat = spec.defaultOutputFormat ?? formats[0] ?? "png";
  return {
    properties: {
      resolution: resolutionField({
        tiers: spec.resolutions,
        fallback: spec.defaultResolution,
        title: "图片分辨率"
      }),
      aspectRatio: aspectRatioField({
        ratios: spec.aspectRatios,
        fallback: ADAPTIVE_PARAMETER_VALUE,
        adaptive: true,
        title: "图片比例"
      }),
      ...(spec.supportsTransparentBackground ? { background: googleBackgroundField() } : {}),
      ...(spec.supportsOutputFormat ? { outputFormat: googleOutputFormatField(defaultOutputFormat, formats) } : {})
    },
    defaults: {
      resolution: spec.defaultResolution,
      aspectRatio: ADAPTIVE_PARAMETER_VALUE,
      ...(spec.supportsTransparentBackground ? { background: "auto" } : {}),
      ...(spec.supportsOutputFormat ? { outputFormat: defaultOutputFormat } : {})
    }
  };
}

/**
 * 原生透明背景控件（Nano Banana 3）。
 *
 * 官方限制：`background: "transparent"` 配 `mime_type: "image/jpeg"` 返回 400 INVALID_ARGUMENT，
 * 因此透明选项声明 `requires: { outputFormat: "png" }`，选中透明时面板自动切到 PNG 并锁定。
 */
export function googleBackgroundField(): Record<string, unknown> {
  return backgroundField({
    values: [
      { value: "auto", label: "自动" },
      { value: "transparent", label: "透明", requires: { outputFormat: "png" } },
      { value: "opaque", label: "不透明" }
    ],
    fallback: "auto",
    title: "背景"
  });
}

/** 输出格式控件（按卡片声明的 `outputFormats` 投影，如 Nano Banana 3 支持 PNG / JPEG / SVG）。 */
export function googleOutputFormatField(
  fallback: GoogleOutputFormat = "png",
  formats: readonly GoogleOutputFormat[] = ["png", "jpeg"]
): Record<string, unknown> {
  return {
    type: "string",
    title: "输出格式",
    default: fallback,
    "x-component": "Select",
    "x-pptask-presentation": { section: "advanced", semanticId: "media.output-format" },
    enum: formats.map((value) => ({
      value,
      label: OUTPUT_FORMAT_LABELS[value]
    }))
  };
}

/**
 * AI Studio 直连的思考档位控件（放在高级参数区，保持常用区精简）。
 *
 * 仅在卡片声明了 `thinkingLevels` 时返回，否则返回 undefined。
 */
export function googleThinkingLevelField(spec: GoogleImagePreset): Record<string, unknown> | undefined {
  if (!spec.thinkingLevels || spec.thinkingLevels.length === 0) return undefined;
  const fallback = spec.defaultThinkingLevel ?? spec.thinkingLevels[0];
  return {
    type: "string",
    title: "思考深度",
    ...(fallback !== undefined ? { default: fallback } : {}),
    "x-component": "Select",
    "x-pptask-presentation": { section: "advanced", semanticId: "google.thinking-level" },
    enum: spec.thinkingLevels.map((value) => ({
      value,
      label: THINKING_LEVEL_LABELS[value]
    }))
  };
}

/**
 * 网关 / LiteLLM `/images/generations|edits` 请求字段翻译。
 *
 * 透明背景保护与 GPT Image / Seedream 同口径：用户选了 `transparent` 时把 `output_format`
 * 提升为 `png`，避免绕过面板的旧草稿或直接 API 调用触发上游 400。
 */
export function googleGatewayRequestFields(
  spec: GoogleImagePreset,
  input: Record<string, unknown>
): Record<string, string | number> {
  const fields: Record<string, string | number> = {};
  const ratio = readText(input.aspectRatio ?? input.aspect_ratio);
  if (ratio !== undefined && !isAdaptiveParameterValue(ratio) && spec.aspectRatios.includes(ratio)) {
    fields.aspect_ratio = ratio;
  }
  const resolution = readText(input.resolution ?? input.image_size ?? input.imageSize);
  if (resolution !== undefined && spec.resolutions.includes(resolution)) {
    fields.image_size = resolution;
  }
  const background = spec.supportsTransparentBackground ? readText(input.background) : undefined;
  if (background === "transparent" || background === "opaque") {
    fields.background = background;
  }
  if (spec.supportsOutputFormat) {
    const allowedFormats: readonly GoogleOutputFormat[] =
      spec.outputFormats && spec.outputFormats.length > 0 ? spec.outputFormats : ["png", "jpeg"];
    const format = readText(input.outputFormat ?? input.output_format)?.toLowerCase() as GoogleOutputFormat | undefined;
    if (background === "transparent") {
      fields.output_format = "png";
    } else if (format !== undefined && allowedFormats.includes(format)) {
      fields.output_format = format;
    }
  }
  return fields;
}

function readText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
