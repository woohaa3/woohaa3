/**
 * Gemini 3.1 Flash Lite Image（Google / Nano Banana 2 Lite）。
 *
 * 极速低成本模型（`gemini-3.1-flash-lite-image`）：仅支持 `1K` 输出与 10 种标准画幅；
 * 官方说明未针对多参考图优化，这里给 3 张保守上限；支持思考档位 `minimal`（默认）/ `high`。
 */
import { MB, imageCard } from "../../../card.js";
import { GOOGLE_STANDARD_ASPECT_RATIOS } from "./google-spec.js";

export const gemini31FlashLiteImage = imageCard({
  id: "gemini-3.1-flash-lite-image",
  title: "Gemini 3.1 Flash Lite Image",
  providerId: "aistudio",
  vendor: "google",
  providerModelId: "gemini-3.1-flash-lite-image",
  docs: "https://aistudio.google.com/docs/models/gemini-3.1-flash-lite-image",
  note: "Nano Banana 2 Lite：极速低成本、仅 1K 输出",
  keeps: ["prompt", "referencesImage", "aspectRatio", "resolution"],
  google: {
    aliases: [
      "gemini-3.1-flash-lite-image",
      "vertex-gemini-3.1-flash-lite-image",
      "nano-banana-2-lite",
      "nanobanana-2-lite"
    ],
    aspectRatios: GOOGLE_STANDARD_ASPECT_RATIOS,
    resolutions: ["1K"],
    defaultResolution: "1K",
    supportsTransparentBackground: false,
    supportsOutputFormat: false,
    thinkingLevels: ["minimal", "high"],
    defaultThinkingLevel: "minimal"
  },
  limits: {
    promptMaxChars: 48000,
    references: { image: { min: 0, max: 3, maxBytesPerItem: 20 * MB } }
  }
});
