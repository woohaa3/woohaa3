/**
 * Gemini 2.5 Flash Image（Google / 早期 Nano Banana）。
 *
 * 兼容保留模型（`gemini-2.5-flash-image`）：10 种标准画幅、仅 `1K` 输出；
 * 官方限制页写明最佳参考图上限为 3 张。
 */
import { MB, imageCard } from "../../../card.js";
import { GOOGLE_STANDARD_ASPECT_RATIOS } from "./google-spec.js";

export const gemini25FlashImage = imageCard({
  id: "gemini-2.5-flash-image",
  title: "Gemini 2.5 Flash Image",
  providerId: "aistudio",
  vendor: "google",
  providerModelId: "gemini-2.5-flash-image",
  docs: "https://aistudio.google.com/docs/models/gemini-2.5-flash-image",
  note: "初代 Nano Banana：仅 1K、最多 3 张参考图",
  keeps: ["prompt", "referencesImage", "aspectRatio", "resolution"],
  google: {
    aliases: [
      "gemini-2.5-flash-image",
      "gemini-2.5-flash-image-preview",
      "nano-banana",
      "nanobanana"
    ],
    aspectRatios: GOOGLE_STANDARD_ASPECT_RATIOS,
    resolutions: ["1K"],
    defaultResolution: "1K",
    supportsTransparentBackground: false,
    supportsOutputFormat: false
  },
  limits: {
    promptMaxChars: 48000,
    references: { image: { min: 0, max: 3, maxBytesPerItem: 20 * MB } }
  }
});
