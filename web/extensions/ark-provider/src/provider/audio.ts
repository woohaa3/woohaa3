import type { PptaskDescription } from '@sdppp/pptask';
import {
  BUILTIN_PRESET_CARDS,
  cardEnumValues,
  referenceInputCapabilityFromDescription,
  type PresetCard,
} from '@woohaa3/contracts';
import {
  ARK_PROVIDER_ID,
  assertArkModel,
  type ArkAudioMode,
  type ArkCatalogModel,
} from './catalog.js';

const DEFAULT_AUDIO_OUTPUT_FORMATS = ['mp3', 'wav', 'pcm', 'ogg_opus'] as const;
const DEFAULT_AUDIO_MODES: readonly ArkAudioMode[] = ['generate', 'separate_audio', 'dubbing_video'];
const AUDIO_SAMPLE_RATES = [8000, 16000, 24000, 32000, 44100, 48000] as const;

/**
 * 音频模型的卡片：Ark 目录只声明端点形状，**能力数字与模式全部来自模型卡片**
 * （`@woohaa3/contracts` 的 `cards/audio/ark/seed-audio-1.5.ts`）。
 */
function requireArkAudioCard(modelId: string): PresetCard {
  const canonicalId = assertArkModel(modelId, 'audio').id;
  const card = BUILTIN_PRESET_CARDS.find(
    (entry) => entry.modelType === 'audio' && entry.providerModelId === canonicalId,
  );
  if (card === undefined) {
    throw new Error(`Unsupported Ark model: ${modelId} (missing preset card)`);
  }
  return card;
}

function cardReferenceLimits(card: PresetCard): { maxImages: number; maxVideos: number; maxAudios: number } {
  const refs = card.limits?.references;
  return {
    maxImages: refs?.image?.max ?? 0,
    maxVideos: refs?.video?.max ?? 0,
    maxAudios: refs?.audio?.max ?? 0,
  };
}

function cardAudioModes(card: PresetCard): readonly ArkAudioMode[] {
  const raw = (card.narrow?.generationMode as { enum?: unknown } | undefined)?.enum;
  if (!Array.isArray(raw)) return DEFAULT_AUDIO_MODES;
  const modes = raw
    .map((entry) => (entry && typeof entry === 'object' ? (entry as { value?: unknown }).value : undefined))
    .filter((value): value is ArkAudioMode =>
      value === 'generate' || value === 'separate_audio' || value === 'dubbing_video',
    );
  return modes.length > 0 ? modes : DEFAULT_AUDIO_MODES;
}

function cardOutputFormats(card: PresetCard): readonly (typeof DEFAULT_AUDIO_OUTPUT_FORMATS)[number][] {
  const declared = (cardEnumValues(card, 'outputFormat') ?? DEFAULT_AUDIO_OUTPUT_FORMATS).filter(
    (value): value is (typeof DEFAULT_AUDIO_OUTPUT_FORMATS)[number] =>
      (DEFAULT_AUDIO_OUTPUT_FORMATS as readonly string[]).includes(value),
  );
  return declared.length > 0 ? declared : DEFAULT_AUDIO_OUTPUT_FORMATS;
}
const DIALOGUE_ENHANCEMENT_OPTIONS = [
  { value: 'off', label: '关闭' },
  { value: 'low', label: '轻度' },
  { value: 'medium', label: '中度' },
  { value: 'high', label: '强力' },
] as const;

const DUBBING_LANGUAGE_OPTIONS = [
  { value: 'zh', label: '中文' },
  { value: 'en', label: '英语' },
  { value: 'ja', label: '日语' },
  { value: 'ko', label: '韩语' },
  { value: 'de', label: '德语' },
  { value: 'fr', label: '法语' },
  { value: 'pt-BR', label: '葡萄牙语（巴西）' },
  { value: 'th', label: '泰语' },
  { value: 'id', label: '印度尼西亚语' },
  { value: 'vi', label: '越南语' },
  { value: 'ms', label: '马来语' },
  { value: 'fil', label: '菲律宾语' },
  { value: 'it', label: '意大利语' },
  { value: 'ru', label: '俄语' },
  { value: 'nl', label: '荷兰语' },
  { value: 'pl', label: '波兰语' },
  { value: 'tr', label: '土耳其语' },
  { value: 'sv', label: '瑞典语' },
  { value: 'es-ES', label: '西班牙语（西班牙）' },
  { value: 'es-MX', label: '西班牙语（墨西哥）' },
  { value: 'ar', label: '阿拉伯语' },
  { value: 'pt-PT', label: '葡萄牙语（葡萄牙）' },
  { value: 'fi', label: '芬兰语' },
  { value: 'da', label: '丹麦语' },
  { value: 'no', label: '挪威语' },
  { value: 'cs', label: '捷克语' },
  { value: 'hu', label: '匈牙利语' },
  { value: 'el', label: '希腊语' },
  { value: 'ro', label: '罗马尼亚语' },
  { value: 'hi', label: '印地语' },
] as const;

const DUBBING_LANGUAGES = DUBBING_LANGUAGE_OPTIONS.map((item) => item.value);
const DIALOGUE_ENHANCEMENTS = DIALOGUE_ENHANCEMENT_OPTIONS.map((item) => item.value);

const MODE_LABELS: Record<ArkAudioMode, string> = {
  generate: '音频生成',
  separate_audio: '音频分轨',
  dubbing_video: '视频翻配',
};

const AUDIO_REFERENCE_URL = /^(?:https?:\/\/|data:audio\/|speaker:\/\/|file:\/\/)/i;
const SEPARATE_AUDIO_URL = /^(?:https?:\/\/|data:audio\/)/i;
const IMAGE_REFERENCE_URL = /^(?:https?:\/\/|data:image\/)/i;
const VIDEO_REFERENCE_URL = /^(?:https?:\/\/|tos:\/\/)/i;

type Reference = { url: string; role: string };

/**
 * 构造 Seed Audio 1.5 同步生成请求体（`POST /api/v3/contents/generations`）。
 *
 * 四类互斥任务（文生音频 + 多模态参考生音频归入 `generate`；`separate_audio` 音频分轨；
 * `dubbing_video` 视频翻配）：
 * - `generate`：文本必填，最多 6 段参考音频 + 1 段参考视频 + 1 张参考图片；图片不能与音频或视频同时传入。
 * - `separate_audio`：文本必填 + 1 段待分轨音频（`role: separate_audio`），不支持图/视频/音色 ID 与语速/音量/音调。
 * - `dubbing_video`：1 段待翻配视频（`role: dubbing_video`）+ `dubbing_config`，不能传文本/图/音频，不支持语速/音量/音调。
 */
export function buildArkAudioRequestBody(
  modelId: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const spec = assertArkModel(modelId, 'audio').audio;
  if (!spec) throw new Error(`Unsupported Ark model: ${modelId}`);
  const card = requireArkAudioCard(modelId);
  const { maxImages, maxVideos, maxAudios } = cardReferenceLimits(card);
  const modes = cardAudioModes(card);
  const outputFormats = cardOutputFormats(card);

  const mode = readMode(input.generationMode, modes);
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  const imageRefs = collectReferences(input.urls ?? input.images, 'reference_image');
  const videoRefs = collectReferences(input.videoUrls, 'reference_video');
  const audioRefs = collectReferences(input.audioUrls, 'reference_audio');

  const content: Array<Record<string, unknown>> = [];

  if (mode === 'generate') {
    if (!prompt) throw new Error('提示词不能为空');
    if (imageRefs.length > maxImages) throw new Error(`参考图最多 ${maxImages} 张`);
    if (videoRefs.length > maxVideos) throw new Error(`参考视频最多 ${maxVideos} 个`);
    if (audioRefs.length > maxAudios) throw new Error(`参考音频最多 ${maxAudios} 个`);
    if (imageRefs.length > 0 && (audioRefs.length > 0 || videoRefs.length > 0)) {
      throw new Error('参考图片不能与参考音频或参考视频同时传入');
    }
    content.push({ type: 'text', text: prompt });
    for (const ref of imageRefs) {
      if (!IMAGE_REFERENCE_URL.test(ref.url)) {
        throw new Error('Seed Audio 图片参考需要可访问的 HTTP(S) 或 Base64 地址');
      }
      content.push({ type: 'image_url', role: 'reference_image', image_url: { url: ref.url } });
    }
    for (const ref of videoRefs) {
      if (!VIDEO_REFERENCE_URL.test(ref.url)) {
        throw new Error('Seed Audio 视频参考需要可访问的 HTTP(S) 或 TOS 地址');
      }
      content.push({ type: 'video_url', role: 'reference_video', video_url: { url: ref.url } });
    }
    for (const ref of audioRefs) {
      if (!AUDIO_REFERENCE_URL.test(ref.url)) {
        throw new Error('Seed Audio 音频参考需要可访问的 HTTP(S)、Base64、speaker:// 或 file:// 地址');
      }
      content.push({ type: 'audio_url', role: 'reference_audio', audio_url: { url: ref.url } });
    }
  } else if (mode === 'separate_audio') {
    if (!prompt) throw new Error('音频分轨需要填写提示词说明拆分要求');
    if (imageRefs.length > 0 || videoRefs.length > 0) {
      throw new Error('音频分轨不支持传入参考图片或参考视频');
    }
    if (audioRefs.length !== 1) {
      throw new Error('音频分轨需要且仅支持传入 1 段待分轨音频');
    }
    const audioRef = audioRefs[0]!;
    if (!SEPARATE_AUDIO_URL.test(audioRef.url)) {
      throw new Error('音频分轨不支持音色 ID 或 file://，请传入 HTTP(S) 或 Base64 音频');
    }
    content.push({ type: 'text', text: prompt });
    content.push({ type: 'audio_url', role: 'separate_audio', audio_url: { url: audioRef.url } });
  } else {
    // dubbing_video：视频翻配不能传文本、图片、音频。
    if (imageRefs.length > 0 || audioRefs.length > 0) {
      throw new Error('视频翻配仅支持传入待翻配视频，不支持传入参考图片或参考音频');
    }
    if (videoRefs.length !== 1) {
      throw new Error('视频翻配需要且仅支持传入 1 段待翻配视频');
    }
    const videoRef = videoRefs[0]!;
    if (!VIDEO_REFERENCE_URL.test(videoRef.url)) {
      throw new Error('Seed Audio 视频翻配需要可访问的 HTTP(S) 或 TOS 地址');
    }
    content.push({ type: 'video_url', role: 'dubbing_video', video_url: { url: videoRef.url } });
  }

  const outputFormat = explicitEnum(
    input.output_format ?? input.outputFormat,
    outputFormats,
    outputFormats[0]!,
    '输出格式',
  );
  const sampleRate = readSampleRate(input.sample_rate ?? input.sampleRate, outputFormat);
  const audioConfig: Record<string, unknown> = { sample_rate: sampleRate };

  if (mode === 'generate') {
    const speechRate = readIntInRange(input.speech_rate ?? input.speechRate, -50, 100, '语速');
    const loudnessRate = readIntInRange(input.loudness_rate ?? input.loudnessRate, -50, 100, '音量');
    const pitchRate = readIntInRange(input.pitch_rate ?? input.pitchRate, -12, 12, '音调');
    if (speechRate !== undefined) audioConfig.speech_rate = speechRate;
    if (loudnessRate !== undefined) audioConfig.loudness_rate = loudnessRate;
    if (pitchRate !== undefined) audioConfig.pitch_rate = pitchRate;
  }

  const body: Record<string, unknown> = {
    model: modelId,
    content,
    output_format: outputFormat,
    audio_config: audioConfig,
  };

  if (mode === 'dubbing_video') {
    const targetLanguage = explicitEnum(
      input.target_language ?? input.targetLanguage,
      DUBBING_LANGUAGES,
      'zh',
      '目标语言',
    );
    const dialogueEnhancement = explicitEnum(
      input.dialogue_enhancement ?? input.dialogueEnhancement,
      DIALOGUE_ENHANCEMENTS,
      'off',
      '人声增强',
    );
    const dubbingConfig: Record<string, unknown> = {
      target_language: targetLanguage,
      ...(dialogueEnhancement !== 'off' ? { dialogue_enhancement: dialogueEnhancement } : {}),
    };
    const rawCustomSubtitle = input.custom_subtitle ?? input.customSubtitle;
    const rawGlossaries = input.glossaries;
    if (rawCustomSubtitle && rawGlossaries) {
      throw new Error('视频翻配的外部字幕与术语表不能同时传入');
    }
    if (rawCustomSubtitle && typeof rawCustomSubtitle === 'object') {
      dubbingConfig.custom_subtitle = rawCustomSubtitle;
    }
    if (Array.isArray(rawGlossaries) && rawGlossaries.length > 0) {
      dubbingConfig.glossaries = rawGlossaries;
    }
    body.dubbing_config = dubbingConfig;
  }

  if (typeof input.watermark === 'boolean') {
    body.watermark = input.watermark;
  }

  return body;
}

/**
 * 规整方舟 `/contents/generations` 音频响应为 pptask `audioResult` 可稳定消费的形态。
 *
 * 方舟响应的音频位于 `content.audios[].url`（对象数组），且同级可能携带 `content.video_url`
 * 与 `content.subtitles`。这里显式提取音频 URL 列表，防止通用扫描误抓取视频或字幕地址。
 */
export function normalizeArkAudioResponse(response: Record<string, unknown>): Record<string, unknown> {
  const content = response.content && typeof response.content === 'object'
    ? (response.content as Record<string, unknown>)
    : undefined;
  const rawAudios = Array.isArray(content?.audios) ? content.audios : [];
  const audios: string[] = [];
  const tracks: Array<{ type?: string; description?: string }> = [];
  for (const item of rawAudios) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (typeof record.url !== 'string' || !record.url.trim()) continue;
    audios.push(record.url.trim());
    tracks.push({
      ...(typeof record.type === 'string' && record.type ? { type: record.type } : {}),
      ...(typeof record.description === 'string' && record.description ? { description: record.description } : {}),
    });
  }
  if (audios.length === 0) {
    throw new Error('Ark 未返回音频产物');
  }
  const usage = response.usage && typeof response.usage === 'object'
    ? (response.usage as Record<string, unknown>)
    : undefined;
  const rawDurationMs = typeof usage?.final_duration_ms === 'number'
    ? usage.final_duration_ms
    : typeof usage?.duration_ms === 'number'
      ? usage.duration_ms
      : undefined;
  const durationSeconds = rawDurationMs !== undefined && Number.isFinite(rawDurationMs) && rawDurationMs >= 0
    ? rawDurationMs / 1000
    : undefined;

  return {
    audios,
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(usage ? { usage } : {}),
    ...(tracks.some((track) => track.type || track.description) ? { tracks } : {}),
    ...(typeof response.output_format === 'string' ? { outputFormat: response.output_format } : {}),
  };
}

export function describeArkAudio(modelId: string, model: ArkCatalogModel): PptaskDescription {
  const spec = model.audio;
  if (!spec) throw new Error(`Unsupported Ark model: ${modelId}`);
  const card = requireArkAudioCard(modelId);
  const { maxImages, maxVideos, maxAudios } = cardReferenceLimits(card);
  const modes = cardAudioModes(card);
  const outputFormats = cardOutputFormats(card);

  const hideGenerateTuning = [
    { field: 'generationMode', equals: 'separate_audio' },
    { field: 'generationMode', equals: 'dubbing_video' },
  ];
  const hideDubbingOptions = [
    { field: 'generationMode', equals: 'generate' },
    { field: 'generationMode', equals: 'separate_audio' },
  ];

  const properties: Record<string, unknown> = {
    prompt: { type: 'string', title: '提示词', 'x-component': 'Input.TextArea' },
    urls: referenceSchema('参考图', 'reference-image', maxImages),
    videoUrls: referenceSchema('参考视频', 'reference-video', maxVideos),
    audioUrls: referenceSchema('参考音频', 'reference-audio', maxAudios),
    generationMode: {
      type: 'string',
      title: '模式',
      default: modes[0],
      enum: modes.map((value) => ({ value, label: MODE_LABELS[value] })),
      'x-pptask-presentation': {
        section: 'common',
        order: 0,
        summaryOrder: 10,
        control: 'segmented',
      },
    },
    targetLanguage: {
      type: 'string',
      title: '目标语言',
      default: 'zh',
      enum: [...DUBBING_LANGUAGE_OPTIONS],
      'x-hidden-when': hideDubbingOptions,
      'x-pptask-presentation': {
        section: 'common',
        order: 10,
        summaryOrder: 20,
        control: 'search-select',
      },
    },
    dialogueEnhancement: {
      type: 'string',
      title: '人声增强',
      default: 'off',
      enum: [...DIALOGUE_ENHANCEMENT_OPTIONS],
      'x-hidden-when': hideDubbingOptions,
      'x-pptask-presentation': {
        section: 'common',
        order: 20,
        control: 'segmented',
      },
    },
    outputFormat: {
      type: 'string',
      title: '输出格式',
      default: outputFormats[0],
      enum: outputFormats.map((value) => ({
        value,
        label: value === 'ogg_opus' ? 'OGG Opus' : value.toUpperCase(),
      })),
      'x-pptask-presentation': {
        section: 'common',
        order: 30,
        summaryOrder: 30,
        semanticId: 'media.output-format',
        control: 'segmented',
      },
    },
    sampleRate: {
      type: 'string',
      title: '采样率',
      default: '44100',
      enum: AUDIO_SAMPLE_RATES.map((value) => ({ value: String(value), label: `${value} Hz` })),
      'x-pptask-presentation': {
        section: 'advanced',
        order: 10,
        control: 'search-select',
      },
    },
    speechRate: {
      type: 'number',
      title: '语速',
      default: 0,
      minimum: -50,
      maximum: 100,
      step: 5,
      'x-hidden-when': hideGenerateTuning,
      'x-pptask-presentation': {
        section: 'advanced',
        order: 20,
        control: 'slider',
      },
    },
    loudnessRate: {
      type: 'number',
      title: '音量',
      default: 0,
      minimum: -50,
      maximum: 100,
      step: 5,
      'x-hidden-when': hideGenerateTuning,
      'x-pptask-presentation': {
        section: 'advanced',
        order: 30,
        control: 'slider',
      },
    },
    pitchRate: {
      type: 'number',
      title: '音调',
      default: 0,
      minimum: -12,
      maximum: 12,
      step: 1,
      'x-hidden-when': hideGenerateTuning,
      'x-pptask-presentation': {
        section: 'advanced',
        order: 40,
        control: 'slider',
      },
    },
    watermark: {
      type: 'boolean',
      title: '音频水印',
      default: false,
      'x-component': 'Switch',
      'x-pptask-presentation': {
        section: 'advanced',
        order: 50,
        control: 'switch',
      },
    },
  };

  const baseBindings = referenceInputCapabilityFromDescription({ inputSchema: { properties } }).bindings;
  const bindings = baseBindings.map((binding) => {
    if (binding.field === 'videoUrls') {
      return {
        ...binding,
        mediaTypes: ['video/mp4', 'video/quicktime'],
        valueFormat: 'reference' as const,
      };
    }
    if (binding.field === 'audioUrls') {
      return {
        ...binding,
        roles: ['reference_audio', 'voice_sample'],
        valueFormat: 'reference' as const,
      };
    }
    return { ...binding, valueFormat: 'reference' as const };
  });

  return {
    providerId: ARK_PROVIDER_ID,
    modelId,
    modelType: 'audio',
    title: model.title,
    inputSchema: {
      type: 'object',
      properties,
    },
    defaultInput: {
      prompt: '',
      urls: [],
      videoUrls: [],
      audioUrls: [],
      generationMode: modes[0],
      targetLanguage: 'zh',
      dialogueEnhancement: 'off',
      outputFormat: outputFormats[0],
      sampleRate: '44100',
      speechRate: 0,
      loudnessRate: 0,
      pitchRate: 0,
      watermark: false,
    },
    capabilities: {
      mediaKind: 'audio',
      operations: ['text-to-audio', 'video-to-audio', 'audio-separation', 'video-dubbing'],
      cancel: false,
      referenceInput: { bindings },
    },
  };
}

function readMode(value: unknown, modes: readonly ArkAudioMode[]): ArkAudioMode {
  return typeof value === 'string' && (modes as readonly string[]).includes(value)
    ? (value as ArkAudioMode)
    : modes[0]!;
}

function collectReferences(value: unknown, defaultRole: string): Reference[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): Reference[] => {
    if (typeof item === 'string') return [{ url: item, role: defaultRole }];
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.url !== 'string') return [];
    return [{ url: record.url, role: typeof record.role === 'string' ? record.role : defaultRole }];
  });
}

function readSampleRate(value: unknown, outputFormat: (typeof DEFAULT_AUDIO_OUTPUT_FORMATS)[number]): number {
  if (outputFormat === 'ogg_opus') return 48000;
  if (value == null || value === '') return 44100;
  const num = Number(value);
  if (Number.isInteger(num) && (AUDIO_SAMPLE_RATES as readonly number[]).includes(num)) return num;
  throw new Error(`采样率只支持 ${AUDIO_SAMPLE_RATES.join('、')}`);
}

function readIntInRange(value: unknown, min: number, max: number, label: string): number | undefined {
  if (value == null || value === '') return undefined;
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`${label}必须是 ${min} 到 ${max} 之间的整数`);
  }
  return num;
}

function explicitEnum<T extends string>(value: unknown, values: readonly T[], fallback: T, label: string): T {
  if (value == null || value === '') return fallback;
  if (typeof value === 'string' && (values as readonly string[]).includes(value)) return value as T;
  throw new Error(`${label}只支持 ${values.join('、')}`);
}

function referenceSchema(title: string, semantic: string, maxItems: number): Record<string, unknown> {
  return {
    type: 'array',
    title,
    maxItems,
    'x-pptask-semantic': semantic,
    'x-component': 'Upload',
  };
}
