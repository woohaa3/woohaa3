/**
 * Google AI Studio 生图模型目录：**从契约层的卡片读出来的视图**，不是另一份真相。
 *
 * 卡片住在 `@woohaa3/contracts` 的 `task/generation-parameters/cards/image/google/`：画幅、
 * 分辨率档位、原生透明背景、输出格式、思考深度与参考图上限全部只在卡片里写一次。
 * 家族（`image-parameters`）、跨 Provider 预设（`model-presets`）与本 Provider 共用同一份，
 * 所以新增或调整型号只改卡片，本文件不用动。
 *
 * 事实来源（2026-12-09 核对）：
 * - 生图总览 <https://aistudio.google.com/docs/image-generation>
 * - 模型列表 <https://aistudio.google.com/api-reference/models/list-models>
 * - Interactions API <https://aistudio.google.com/api-reference/interactions-api/create-interaction>
 */
import {
  GOOGLE_AISTUDIO_CARDS,
  googleSpecOfCard,
  type GoogleImagePreset
} from "@woohaa3/contracts";

/**
 * 执行路径要的模型形状：卡片投影（`GoogleImagePreset`）加上展示标题与文档链接。
 */
export type AiStudioModelSpec = GoogleImagePreset & {
  /** 设置页与模型选择器里的名字。 */
  title: string;
  /** 卡片的一句话差异说明（可选）。 */
  note?: string;
  /** 官方文档地址（卡片必填）。 */
  docs: string;
};

function specOfCard(card: (typeof GOOGLE_AISTUDIO_CARDS)[number]): AiStudioModelSpec | undefined {
  const spec = googleSpecOfCard(card);
  if (spec === undefined) return undefined;
  return {
    ...spec,
    title: card.title,
    docs: card.docs,
    ...(card.note === undefined ? {} : { note: card.note })
  };
}

/** 目录（顺序由卡片目录决定：最新旗舰 Nano Banana 3 在最前）。 */
export const AISTUDIO_IMAGE_MODELS: readonly AiStudioModelSpec[] = GOOGLE_AISTUDIO_CARDS.flatMap(
  (card) => {
    const spec = specOfCard(card);
    return spec === undefined ? [] : [spec];
  }
);

/** 按上游模型 id（如 `gemini-nano-banana-3`）精确查找；未登记返回 undefined。 */
export function findAiStudioModel(modelId: string): AiStudioModelSpec | undefined {
  const normalized = modelId.trim().toLowerCase();
  if (normalized === "") return undefined;
  return AISTUDIO_IMAGE_MODELS.find((model) => model.providerModelId.toLowerCase() === normalized);
}
