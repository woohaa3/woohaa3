/**
 * Google AI Studio / Gemini（Nano Banana）生图模型的能力语义形状。
 *
 * 事实来源（2026-12-09 核对）：
 * - 生图总览 <https://aistudio.google.com/docs/image-generation>
 * - 各模型文档页 <https://aistudio.google.com/docs/models/gemini-nano-banana-3> 等
 *
 * **卡片是唯一真源**：各版本的画幅、分辨率档位、透明背景、输出格式与思考档位都写在同目录
 * 的卡片里，本文件只定义共享常量与类型。
 */

/** Gemini 3 Pro / 3.1 Flash Lite / 2.5 Flash 共有的 10 种标准画幅。 */
export const GOOGLE_STANDARD_ASPECT_RATIOS = [
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9"
] as const;

/** Nano Banana 3 / 2.1 / 3.1 Flash Image 支持的 14 种画幅（含极端超宽/超高）。 */
export const GOOGLE_EXTENDED_ASPECT_RATIOS = [
  "1:1",
  "1:4",
  "1:8",
  "2:3",
  "3:2",
  "3:4",
  "4:1",
  "4:3",
  "4:5",
  "5:4",
  "8:1",
  "9:16",
  "16:9",
  "21:9"
] as const;

/** Interactions API `generation_config.thinking_level` 允许的档位。 */
export type GoogleThinkingLevel = "minimal" | "medium" | "high";

export type GoogleOutputFormat = "png" | "jpeg" | "svg";

/**
 * 卡片投影出来的 Google 生图模型能力真相。
 *
 * `id` / `providerModelId` / `maxReferenceImages` 分别从卡片根字段与 `limits` 派生，
 * 不在卡片 `google` 块里写第二遍。
 */
export type GoogleImagePreset = {
  id: string;
  providerModelId: string;
  /** 跨 Provider / 网关常见的别名（小写），用于家族与预设匹配。 */
  aliases?: readonly string[];
  aspectRatios: readonly string[];
  resolutions: readonly string[];
  defaultResolution: string;
  /** 是否支持原生透明背景（`response_format.background`: `auto` / `transparent` / `opaque`）。 */
  supportsTransparentBackground: boolean;
  /** 是否支持输出格式选择（`png` / `jpeg` / 可选 `svg`）。 */
  supportsOutputFormat: boolean;
  /** 允许的输出格式集合（缺省且 `supportsOutputFormat: true` 时为 `["png", "jpeg"]`）。 */
  outputFormats?: readonly GoogleOutputFormat[];
  defaultOutputFormat?: GoogleOutputFormat;
  /** 支持的思考档位；未声明表示该模型不支持配置 `thinking_level`。 */
  thinkingLevels?: readonly GoogleThinkingLevel[];
  defaultThinkingLevel?: GoogleThinkingLevel;
  maxReferenceImages: number;
};
