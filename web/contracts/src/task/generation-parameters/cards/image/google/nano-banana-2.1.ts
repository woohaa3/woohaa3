/**
 * Nano Banana 2.1（Google AI Studio / Gemini Nano Banana 2.1）。
 *
 * 高效生图与对话式编辑模型（`gemini-nano-banana-2.1`）：
 * - 支持 14 种画幅（含 `1:4` / `4:1` / `1:8` / `8:1`）与 `1K` / `2K` / `4K` 分辨率（默认 `1K`）；
 * - 最多 14 张参考图；
 * - 支持思考档位 `minimal` / `medium`（默认）/ `high`。
 */
import { MB, imageCard } from "../../../card.js";
import { GOOGLE_EXTENDED_ASPECT_RATIOS } from "./google-spec.js";

export const nanoBanana21 = imageCard({
  id: "nano-banana-2.1",
  title: "Nano Banana 2.1",
  providerId: "aistudio",
  vendor: "google",
  providerModelId: "gemini-nano-banana-2.1",
  docs: "https://aistudio.google.com/docs/models/gemini-nano-banana-2.1",
  note: "高性价比多图编辑与排版：1K–4K、14 图参考",
  keeps: ["prompt", "referencesImage", "aspectRatio", "resolution"],
  google: {
    aliases: [
      "gemini-nano-banana-2.1",
      "nanobanana2.1",
      "nanobanana-2.1",
      "nano-banana-2.1",
      "vertex-gemini-nano-banana-2.1"
    ],
    aspectRatios: GOOGLE_EXTENDED_ASPECT_RATIOS,
    resolutions: ["1K", "2K", "4K"],
    defaultResolution: "1K",
    supportsTransparentBackground: false,
    supportsOutputFormat: false,
    thinkingLevels: ["minimal", "medium", "high"],
    defaultThinkingLevel: "medium"
  },
  limits: {
    promptMaxChars: 48000,
    references: { image: { min: 0, max: 14, maxBytesPerItem: 20 * MB } }
  }
});
