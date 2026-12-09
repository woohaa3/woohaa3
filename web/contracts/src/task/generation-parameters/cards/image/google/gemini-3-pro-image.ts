/**
 * Gemini 3 Pro Image（Google / Nano Banana Pro）。
 *
 * 高精度推理生图模型（`gemini-3-pro-image`）：10 种标准画幅、`1K` / `2K` / `4K` 输出、
 * 最多 14 张参考图（6 物体 + 5 角色 + 3 风格）。
 */
import { MB, imageCard } from "../../../card.js";
import { GOOGLE_STANDARD_ASPECT_RATIOS } from "./google-spec.js";

export const gemini3ProImage = imageCard({
  id: "gemini-3-pro-image",
  title: "Gemini 3 Pro Image",
  providerId: "aistudio",
  vendor: "google",
  providerModelId: "gemini-3-pro-image",
  docs: "https://aistudio.google.com/docs/models/gemini-3-pro-image",
  note: "Nano Banana Pro：复杂构图与高保真文字渲染、1K–4K",
  keeps: ["prompt", "referencesImage", "aspectRatio", "resolution"],
  google: {
    aliases: [
      "gemini-3-pro-image",
      "vertex-gemini-3-pro-image",
      "nano-banana-pro",
      "nano-banana-pro-preview",
      "nanobanana-pro"
    ],
    aspectRatios: GOOGLE_STANDARD_ASPECT_RATIOS,
    resolutions: ["1K", "2K", "4K"],
    defaultResolution: "1K",
    supportsTransparentBackground: false,
    supportsOutputFormat: false
  },
  limits: {
    promptMaxChars: 48000,
    references: { image: { min: 0, max: 14, maxBytesPerItem: 20 * MB } }
  }
});
