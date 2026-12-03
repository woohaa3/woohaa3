/**
 * Seed Audio 1.5（火山方舟）。
 *
 * 同步接口 `POST /api/v3/contents/generations`，支持四类互斥任务（音频生成含文生与
 * 多模态参考、音频分轨、视频翻配）。
 *
 * 能力边界与模式清单在这里声明，作为唯一真源；`ark-provider` 执行侧直接读取本卡片的
 * 参考上限、模式枚举与输出格式，不再在目录里重复维护一份数字。
 */
import { MB, audioCard } from "../../../card.js";

export const seedAudio15 = audioCard({
  id: "seed-audio-1.5",
  title: "Seed Audio 1.5",
  vendor: "ark",
  providerModelId: "doubao-seed-audio-1-5-261128",
  docs: "https://docs.volcengine.com/docs/ark/generate-audio-api?lang=zh",
  note: "文生 / 多模态参考（图 / 视 / 音）生音频、音频分轨与 30 语种视频翻配",
  keeps: [
    "prompt",
    "referencesImage",
    "referencesVideo",
    "referencesAudio",
    "generationMode",
    "outputFormat"
  ],
  narrow: {
    generationMode: {
      default: "generate",
      enum: [
        { value: "generate", label: "音频生成" },
        { value: "separate_audio", label: "音频分轨" },
        { value: "dubbing_video", label: "视频翻配" }
      ]
    },
    outputFormat: {
      default: "mp3",
      values: ["mp3", "wav", "pcm", "ogg_opus"]
    }
  },
  limits: {
    promptMaxChars: 10000,
    references: {
      image: { min: 0, max: 1, maxBytesPerItem: 10 * MB },
      video: { min: 0, max: 1, maxBytesPerItem: 200 * MB },
      audio: { min: 0, max: 6, maxBytesPerItem: 15 * MB }
    }
  }
});
