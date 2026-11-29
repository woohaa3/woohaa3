/**
 * Seedance 2.5（火山方舟）。
 *
 * 图 / 视频 / 音频三类参考都能用。值域（4–30 秒、三档分辨率）来自 `families/video` 的
 * `seedance-2.5` 家族，这里只声明「接哪些键」、「有哪些模式」与交互联动。
 *
 * 2.5 独有 `omni_reference_task_type`（默认 `auto`）：不声明类型时由模型按提示词判定，
 * 判出的类型与参数不兼容只能在**任务创建之后**异步失败（`InvalidParameter.TaskTypeConstraint`）。
 * 因此「编辑」「延长」作为显式模式暴露（提交阶段就校验）；并且 2.5 的「跟随输入」类任务
 * （首帧 / 首尾帧 / 编辑 / 延长）只接受自适应比例，固定比例必被上游拒 —— 这几档都隐藏比例。
 */
import { MB, videoCard } from "../../../card.js";

export const seedance25 = videoCard({
  id: "seedance-2.5",
  title: "Seedance 2.5",
  vendor: "ark",
  providerModelId: "seedance-2.5",
  docs: "https://docs.volcengine.com/docs/ark/seedance-2-5?lang=zh",
  note: "图 / 视频 / 音频三类参考；编辑与延长只接受自适应比例",
  keeps: [
    "prompt",
    "referencesImage",
    "referencesVideo",
    "referencesAudio",
    "generationMode",
    "durationSeconds",
    "aspectRatio",
    "resolution",
    "generateAudio",
    "outputFormat",
    "seed",
    "cameraFixed",
    "returnLastFrame"
  ],
  narrow: {
    generationMode: {
      enum: [
        { value: "omni_reference", label: "全能参考" },
        { value: "first_last_frame", label: "首尾帧" },
        { value: "edit_video", label: "视频编辑" },
        { value: "extend_video", label: "视频延长" }
      ]
    },
    durationSeconds: { hiddenWhen: [{ field: "generationMode", equals: "edit_video" }] },
    // 2.5 是第一个支持 mov（H.264 + yuv444p + PCM）的版本；编辑 / 延长场景官方推荐用它。
    outputFormat: { values: ["mp4", "mov"] },
    aspectRatio: {
      hiddenWhen: [
        { field: "generationMode", equals: "first_last_frame" },
        { field: "generationMode", equals: "edit_video" },
        { field: "generationMode", equals: "extend_video" }
      ]
    }
  },
  limits: {
    promptMaxChars: 2000,
    references: {
      image: { min: 0, max: 30, maxBytesPerItem: 10 * MB },
      video: { min: 0, max: 10, maxBytesPerItem: 50 * MB },
      audio: { min: 0, max: 10, maxBytesPerItem: 15 * MB }
    },
    combined: [{ kinds: ["image", "video"], max: 30, label: "参考图 + 参考视频" }]
  }
});
