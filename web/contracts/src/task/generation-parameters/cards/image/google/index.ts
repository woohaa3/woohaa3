/**
 * Google（AI Studio / Gemini Nano Banana）生图模型的出口。
 *
 * 卡片查找（`google-cards`）＋ 参数面板与请求字段投影（`google-projection`）＋ 规格类型
 * （`google-spec`）。`aistudio-provider`、`model-presets` 与 `image-parameters` 均从这里读。
 */
export {
  GOOGLE_AISTUDIO_CARDS,
  GOOGLE_IMAGE_CARDS,
  GOOGLE_IMAGE_PRESETS,
  googleImagePresetFor,
  googleSpecOfCard
} from "./google-cards.js";
export {
  googleBackgroundField,
  googleFamilySchema,
  googleGatewayRequestFields,
  googleOutputFormatField,
  googleThinkingLevelField
} from "./google-projection.js";
export {
  GOOGLE_EXTENDED_ASPECT_RATIOS,
  GOOGLE_STANDARD_ASPECT_RATIOS,
  type GoogleImagePreset,
  type GoogleOutputFormat,
  type GoogleThinkingLevel
} from "./google-spec.js";
