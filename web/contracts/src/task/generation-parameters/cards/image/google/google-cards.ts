/**
 * Google（AI Studio / Gemini Nano Banana）卡片 → 模型语义投影。
 *
 * **卡片是唯一事实来源**：每个版本的画幅、分辨率档位、透明背景、输出格式与思考档位都写在
 * 同目录的卡片里。`aistudio-provider`、`model-presets` 与 `image-parameters` 全部从这里读，
 * 不在别处维护第二份版本表。
 */
import type { PresetCard } from "../../../card.js";
import type { GoogleImagePreset } from "./google-spec.js";
import { gemini25FlashImage } from "./gemini-2.5-flash-image.js";
import { gemini3ProImage } from "./gemini-3-pro-image.js";
import { gemini31FlashImage } from "./gemini-3.1-flash-image.js";
import { gemini31FlashLiteImage } from "./gemini-3.1-flash-lite-image.js";
import { nanoBanana2 } from "./nano-banana-2.js";
import { nanoBanana21 } from "./nano-banana-2.1.js";
import { nanoBanana3 } from "./nano-banana-3.js";

/** 卡片声明的 Google 生图语义 → Provider 与家族共用形状。 */
export function googleSpecOfCard(card: PresetCard): GoogleImagePreset | undefined {
  const data = card.google;
  if (data === undefined) return undefined;
  return {
    ...data,
    id: card.id,
    providerModelId: card.providerModelId,
    // 参考图上限只存一份：卡片的 `limits`。
    maxReferenceImages: card.limits?.references?.image?.max ?? 0
  };
}

/**
 * Google AI Studio 官方生图目录（顺序即设置页与模型选择器顺序：最新旗舰在前）。
 *
 * 事实来源：<https://aistudio.google.com/docs/image-generation>
 */
export const GOOGLE_AISTUDIO_CARDS: readonly PresetCard[] = [
  nanoBanana3,
  nanoBanana21,
  gemini31FlashImage,
  gemini31FlashLiteImage,
  gemini3ProImage,
  gemini25FlashImage
];

/** 全部 Google 图片卡片（含网关别名卡 `nano-banana-2`）。 */
export const GOOGLE_IMAGE_CARDS: readonly PresetCard[] = [
  ...GOOGLE_AISTUDIO_CARDS,
  nanoBanana2
];

const GOOGLE_SPECS: readonly { card: PresetCard; spec: GoogleImagePreset }[] = GOOGLE_AISTUDIO_CARDS.flatMap(
  (card) => {
    const spec = googleSpecOfCard(card);
    return spec === undefined ? [] : [{ card, spec }];
  }
);

/** 所有已登记的 Google AI Studio 生图模型（卡片投影）。 */
export const GOOGLE_IMAGE_PRESETS: readonly GoogleImagePreset[] = GOOGLE_SPECS.map((entry) => entry.spec);

/**
 * 按模型 id（含跨通道常见别名，如 `nanobanana3` / `vertex-gemini-nano-banana-3`）匹配 Google 卡片投影；
 * 未命中返回 undefined。
 */
export function googleImagePresetFor(modelId: string): GoogleImagePreset | undefined {
  const normalized = modelId.trim().toLowerCase();
  if (normalized === "") return undefined;
  const exact = GOOGLE_SPECS.find(
    (entry) => entry.card.providerModelId.trim().toLowerCase() === normalized
  );
  if (exact !== undefined) return exact.spec;
  return GOOGLE_SPECS.find(
    (entry) => entry.spec.aliases?.some((alias) => alias.trim().toLowerCase() === normalized) ?? false
  )?.spec;
}
