/**
 * Gemini 3.1 Flash Image（Google / Nano Banana 2）。
 *
 * 原生 `aspect_ratio` + `image_size`（支持 `512` / `1K` / `2K` / `4K` 与 14 种画幅）；
 * 没有质量与数量档位，支持思考档位 `minimal`（默认）/ `high`。
 */
import { MB, imageCard } from "../../../card.js";
import { GOOGLE_EXTENDED_ASPECT_RATIOS } from "./google-spec.js";

export const gemini31FlashImage = imageCard({
  id: "gemini-3.1-flash-image",
  title: "Gemini 3.1 Flash Image",
  providerId: "aistudio",
  vendor: "google",
  providerModelId: "gemini-3.1-flash-image",
  docs: "https://aistudio.google.com/docs/models/gemini-3.1-flash-image",
  note: "Nano Banana 2：512px–4K、14 种画幅与 14 图参考",
  keeps: ["prompt", "referencesImage", "aspectRatio", "resolution"],
  google: {
    aliases: [
      "gemini-3.1-flash-image",
      "vertex-gemini-3.1-flash-image",
      "nanobanana2",
      "nanobanana-2",
      "nano-banana-2",
      "gemini-nano-banana-2"
    ],
    aspectRatios: GOOGLE_EXTENDED_ASPECT_RATIOS,
    resolutions: ["512", "1K", "2K", "4K"],
    defaultResolution: "1K",
    supportsTransparentBackground: false,
    supportsOutputFormat: false,
    thinkingLevels: ["minimal", "high"],
    defaultThinkingLevel: "minimal"
  },
  limits: {
    promptMaxChars: 48000,
    references: { image: { min: 0, max: 14, maxBytesPerItem: 20 * MB } }
  }
});
