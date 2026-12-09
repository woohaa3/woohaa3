/**
 * Nano Banana 3（Google AI Studio / Gemini Nano Banana 3）。
 *
 * 最新旗舰生图与编辑模型（`gemini-nano-banana-3`）：
 * - 支持 14 种画幅（含 `1:4` / `4:1` / `1:8` / `8:1`）与 `1K` / `2K` / `4K` / `8K` 分辨率（默认 `1K`）；
 * - 原生 Alpha 透明通道（`response_format.background`: `auto` / `transparent` / `opaque`），
 *   其中 `transparent` 要求输出格式为 PNG（配 JPEG 上游返回 400 INVALID_ARGUMENT）；
 * - 原生分层矢量 SVG（`generation_config.image_config.task: "svg_layering"`），输出 `image/svg+xml`
 *   及伴生合成 `image/png` 预览；
 * - 最多 14 张参考图（最多 10 个物体 + 4 个角色一致性）；
 * - 支持可配置思考档位 `minimal` / `medium`（默认）/ `high`。
 */
import { MB, imageCard } from "../../../card.js";
import { GOOGLE_EXTENDED_ASPECT_RATIOS } from "./google-spec.js";

export const nanoBanana3 = imageCard({
  id: "nano-banana-3",
  title: "Nano Banana 3",
  providerId: "aistudio",
  vendor: "google",
  providerModelId: "gemini-nano-banana-3",
  docs: "https://aistudio.google.com/docs/models/gemini-nano-banana-3",
  note: "旗舰多模态生图与编辑：最高 8K、14 图参考、原生透明背景与分层 SVG",
  keeps: ["prompt", "referencesImage", "aspectRatio", "resolution", "background", "outputFormat"],
  google: {
    aliases: [
      "gemini-nano-banana-3",
      "nanobanana3",
      "nanobanana-3",
      "nano-banana-3",
      "vertex-gemini-nano-banana-3"
    ],
    aspectRatios: GOOGLE_EXTENDED_ASPECT_RATIOS,
    resolutions: ["1K", "2K", "4K", "8K"],
    defaultResolution: "1K",
    supportsTransparentBackground: true,
    supportsOutputFormat: true,
    outputFormats: ["png", "jpeg", "svg"],
    defaultOutputFormat: "png",
    thinkingLevels: ["minimal", "medium", "high"],
    defaultThinkingLevel: "medium"
  },
  limits: {
    promptMaxChars: 48000,
    references: { image: { min: 0, max: 14, maxBytesPerItem: 20 * MB } }
  }
});
