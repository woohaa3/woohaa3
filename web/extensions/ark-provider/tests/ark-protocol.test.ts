import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_PRESET_CARDS, findAdaptiveOption, referenceInputCapabilityFromDescription } from '@woohaa3/contracts';
import {
  ARK_CATALOG,
  ARK_SEED_AUDIO_1_5_MODEL,
  ARK_SEEDREAM_5_5_MODEL,
  ARK_SEEDREAM_5_PRO_MODEL,
  arkApiRoot,
  buildArkAudioRequestBody,
  buildArkChatRequestBody,
  buildArkSeedreamRequestBody,
  buildSeedanceCreateBody,
  createArkProvider,
  describeArkModel,
  normalizeArkAudioResponse,
} from '../src/provider/index.js';

const SEEDANCE_25 = 'doubao-seedance-2-5-260628';
const SEEDANCE_20 = 'doubao-seedance-2-0-260128';
const SEEDANCE_FAST = 'doubao-seedance-2-0-fast-260128';
const SEEDREAM_LITE = 'doubao-seedream-5-0-260128';

describe('Ark catalog', () => {
  it('declares the frame roles that Seedance actually forwards', () => {
    const inputs=referenceInputCapabilityFromDescription(describeArkModel(SEEDANCE_25));
    expect(inputs.bindings.find(b=>b.field==='urls')?.roles).toEqual(['reference_image','first_frame','last_frame']);
    expect(inputs.bindings.some(b=>b.field==='videoUrls')).toBe(true);
    const fast=referenceInputCapabilityFromDescription(describeArkModel('doubao-seedance-1-0-pro-fast-251015'));
    expect(fast.roles).not.toContain('last_frame');
  });
  it('covers language, image, video and audio with public model ids', () => {
    const kinds = new Set(ARK_CATALOG.map((model) => model.kind));
    expect(kinds).toEqual(new Set(['language', 'image', 'video', 'audio']));
    expect(ARK_CATALOG.map((model) => model.id)).toContain(ARK_SEEDREAM_5_PRO_MODEL);
    expect(ARK_CATALOG.map((model) => model.id)).toContain(SEEDANCE_25);
    expect(ARK_CATALOG.map((model) => model.id)).toContain(ARK_SEED_AUDIO_1_5_MODEL);
    expect(ARK_CATALOG.map((model) => model.id)).toContain('doubao-seed-2-1-pro-260915');
    expect(ARK_CATALOG.some((model) => model.id.startsWith('ep-'))).toBe(false);
  });

  it('strips the legacy video task path back to the API root', () => {
    expect(arkApiRoot('https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks')).toBe(
      'https://ark.cn-beijing.volces.com/api/v3',
    );
  });

  it('describes Seedance 2.0 with an inclusive 4–15s range and 4k, and 2.5 without 4k', () => {
    const full = describeArkModel(SEEDANCE_20);
    const fast = describeArkModel(SEEDANCE_FAST);
    const next = describeArkModel(SEEDANCE_25);
    const fullProps = full.inputSchema?.properties as Record<string, any>;
    const fastProps = fast.inputSchema?.properties as Record<string, any>;
    const nextProps = next.inputSchema?.properties as Record<string, any>;
    expect(fullProps.durationSeconds).toMatchObject({ minimum: 4, maximum: 15 });
    expect(fullProps.resolution.enum.map((item: { value: string }) => item.value)).toContain('4k');
    expect(fastProps.resolution.enum.map((item: { value: string }) => item.value)).toEqual(['480p', '720p']);
    expect(nextProps.durationSeconds.maximum).toBe(30);
    expect(nextProps.resolution.enum.map((item: { value: string }) => item.value)).not.toContain('4k');
    expect(nextProps.urls.maxItems).toBe(30);
    expect(nextProps.audioUrls.maxItems).toBe(10);
  });

  it('exposes 视频延长 only on 2.5 and hides the ratio control there', () => {
    const props = describeArkModel(SEEDANCE_25).inputSchema?.properties as Record<string, any>;
    expect(props.generationMode.enum.map((item: { value: string }) => item.value)).toContain('extend_video');
    expect(props.ratio['x-hidden-when']).toEqual(
      expect.arrayContaining([{ field: 'generationMode', equals: 'extend_video' }]),
    );
    const twoProps = describeArkModel(SEEDANCE_20).inputSchema?.properties as Record<string, any>;
    expect(twoProps.generationMode.enum.map((item: { value: string }) => item.value)).not.toContain('extend_video');
  });

  it('keeps the catalog in sync with the Seedance 2.5 model card', () => {
    // 卡片是模型能力的声明处，目录是执行侧的投影：两处漂移会变成「面板能选、提交才报错」。
    const card = BUILTIN_PRESET_CARDS.find((entry) => entry.id === 'seedance-2.5');
    expect(card).toBeTruthy();
    const cardModes = (card!.narrow?.generationMode as { enum: Array<{ value: string }> }).enum
      .map((entry) => entry.value);
    const props = describeArkModel(SEEDANCE_25).inputSchema?.properties as Record<string, any>;
    expect(props.generationMode.enum.map((item: { value: string }) => item.value)).toEqual(cardModes);
    expect(props.urls.maxItems).toBe(card!.limits?.references?.image?.max);
    expect(props.videoUrls.maxItems).toBe(card!.limits?.references?.video?.max);
    expect(props.audioUrls.maxItems).toBe(card!.limits?.references?.audio?.max);
  });

  it('marks video ratio/resolution and sequential image size with shared semantics', () => {
    const videoProps = describeArkModel(SEEDANCE_20).inputSchema?.properties as Record<string, any>;
    expect(videoProps.ratio).toMatchObject({
      title: '比例',
      default: 'adaptive',
      'x-pptask-control': 'aspect-ratio',
      'x-hidden-when': [{ field: 'generationMode', equals: 'edit_video' }, { field: 'generationMode', equals: 'first_last_frame' }],
    });
    expect(findAdaptiveOption(videoProps.ratio.enum)).toEqual({ value: 'adaptive', label: '自适应' });
    expect(videoProps.ratio.enum.map((item: { value: string }) => item.value)).toEqual([
      'adaptive',
      '16:9',
      '9:16',
      '1:1',
      '4:3',
      '3:4',
      '21:9',
    ]);
    expect(videoProps.resolution).toMatchObject({
      title: '分辨率',
      default: '720p',
      'x-pptask-control': 'resolution',
    });

    const sequentialProps = describeArkModel(SEEDREAM_LITE).inputSchema?.properties as Record<string, any>;
    expect(sequentialProps.size).toMatchObject({
      title: '图片分辨率',
      default: '2K',
      'x-pptask-control': 'resolution',
    });
    expect(findAdaptiveOption(sequentialProps.size.enum)).toBeUndefined();
    // 即梦没有 aspect_ratio：比例只能靠 size 像素值兑换，所以给「比例 + 分辨率」。
    expect(sequentialProps.aspectRatio).toMatchObject({
      title: '图片比例',
      default: 'auto',
      'x-pptask-control': 'aspect-ratio',
    });
    expect(findAdaptiveOption(sequentialProps.aspectRatio.enum)).toEqual({ value: 'auto', label: '自适应' });
    expect(sequentialProps.aspectRatio.enum.map((item: { value: string }) => item.value)).toEqual([
      'auto', '1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9',
    ]);

    // pro family 也走档位选择；图层拆分时比例不参与（只能用档位）。
    const proProps = describeArkModel(ARK_SEEDREAM_5_PRO_MODEL).inputSchema?.properties as Record<string, any>;
    expect(proProps.size).toMatchObject({
      title: '图片分辨率',
      default: '2K',
      'x-pptask-control': 'resolution',
    });
    expect(proProps.size.enum.map((item: { value: string }) => item.value)).toEqual(['1K', '1.5K', '2K']);
    expect(proProps.aspectRatio).toMatchObject({
      default: 'auto',
      'x-pptask-control': 'aspect-ratio',
      'x-hidden-when': [{ field: 'layerDecomposition', equals: true }],
    });
    // 背景控件与网关链路共用卡片目录的投影：透明选项自带「输出必须是 PNG」的联动。
    expect(proProps.background).toMatchObject({ default: 'opaque', 'x-pptask-control': 'background' });
    const transparent = (proProps.background.enum as Array<{ value: string; 'x-pptask-requires'?: unknown }>)
      .find((item) => item.value === 'transparent');
    expect(transparent?.['x-pptask-requires']).toEqual({ outputFormat: 'png' });

    // 4.0 官方已给出「档位 × 宽高比」映射（1K 是 4.0 专属表），所以也提供比例控件。
    const fourProps = describeArkModel('doubao-seedream-4-0-250828').inputSchema?.properties as Record<string, any>;
    expect(fourProps.aspectRatio).toMatchObject({ default: 'auto', 'x-pptask-control': 'aspect-ratio' });
    expect(fourProps.size.enum.map((item: { value: string }) => item.value)).toEqual(['1K', '2K', '4K']);
    // 4.0 不认 output_format：面板不展示这个注定发不出去的控件。
    expect(fourProps.outputFormat).toBeUndefined();
  });
});

describe('Seedance request body', () => {
  it('keeps role order and accepts asset or https images', () => {
    const body = buildSeedanceCreateBody(SEEDANCE_25, {
      prompt: '镜头推进',
      generationMode: 'omni_reference',
      urls: [
        { url: 'asset://img-1', role: 'reference_image' },
        { url: 'asset://img-2', role: 'first_frame' },
      ],
      videoUrls: [{ url: 'https://cdn/ref.mp4', role: 'reference_video' }],
      audioUrls: [{ url: 'https://cdn/ref.mp3', role: 'reference_audio' }],
    });
    expect(body.model).toBe(SEEDANCE_25);
    expect(body.content).toEqual([
      { type: 'text', text: '镜头推进' },
      { type: 'image_url', role: 'reference_image', image_url: { url: 'asset://img-1' } },
      { type: 'image_url', role: 'first_frame', image_url: { url: 'asset://img-2' } },
      { type: 'video_url', role: 'reference_video', video_url: { url: 'https://cdn/ref.mp4' } },
      { type: 'audio_url', role: 'reference_audio', audio_url: { url: 'https://cdn/ref.mp3' } },
    ]);
  });

  it('uses the inclusive duration bounds and can turn audio off', () => {
    expect(buildSeedanceCreateBody(SEEDANCE_20, { prompt: 'p', durationSeconds: 15, resolution: '4k' })).toMatchObject({
      duration: 15,
      resolution: '4k',
    });
    expect(buildSeedanceCreateBody(SEEDANCE_25, { prompt: 'p', durationSeconds: 30, generateAudio: false })).toMatchObject({
      duration: 30,
      generate_audio: false,
    });
  });

  it('rejects 4k on Seedance 2.0 Fast and audio-only input on Seedance 2.0', () => {
    expect(() => buildSeedanceCreateBody(SEEDANCE_FAST, { prompt: 'p', resolution: '4k' })).toThrow(/分辨率/);
    expect(() => buildSeedanceCreateBody(SEEDANCE_20, {
      prompt: 'p',
      audioUrls: ['https://cdn/a.mp3'],
    })).toThrow(/音频/);
  });

  it('allows Seedance 2.5 to omit the prompt when only audio is attached', () => {
    const body = buildSeedanceCreateBody(SEEDANCE_25, { audioUrls: ['https://cdn/a.mp3'] });
    expect(body.content).toEqual([
      { type: 'audio_url', role: 'reference_audio', audio_url: { url: 'https://cdn/a.mp3' } },
    ]);
  });

  it('edit mode forces duration -1, adaptive ratio and requires a reference video', () => {
    expect(buildSeedanceCreateBody(SEEDANCE_25, {
      prompt: '改成夜晚',
      generationMode: 'edit_video',
      videoUrls: ['https://cdn/ref.mp4'],
      ratio: '16:9',
      durationSeconds: 10,
    })).toMatchObject({ duration: -1, ratio: 'adaptive', omni_reference_task_type: 'edit' });
    expect(() => buildSeedanceCreateBody(SEEDANCE_25, {
      prompt: '改成夜晚',
      generationMode: 'edit_video',
    })).toThrow(/视频编辑需要至少一段参考视频/);
  });

  it('extend mode declares the task type so Ark validates it at submit time', () => {
    expect(buildSeedanceCreateBody(SEEDANCE_25, {
      prompt: '延续这段视频的最后 5 秒',
      generationMode: 'extend_video',
      videoUrls: ['https://cdn/ref.mp4'],
      ratio: '16:9',
      durationSeconds: 8,
    })).toMatchObject({ duration: 8, ratio: 'adaptive', omni_reference_task_type: 'extend' });
    expect(() => buildSeedanceCreateBody(SEEDANCE_25, {
      prompt: '延续这段视频的最后 5 秒',
      generationMode: 'extend_video',
    })).toThrow(/视频延长需要至少一段参考视频/);
  });

  it('forces the adaptive ratio for frame roles on 2.5 but keeps the choice on 2.0', () => {
    const frames = { urls: [{ url: 'asset://img-1', role: 'first_frame' }], ratio: '16:9' };
    expect(buildSeedanceCreateBody(SEEDANCE_25, { prompt: 'p', ...frames })).toMatchObject({ ratio: 'adaptive' });
    expect(buildSeedanceCreateBody(SEEDANCE_20, { prompt: 'p', ...frames })).toMatchObject({ ratio: '16:9' });
  });

  it('rejects a non-https image and an empty text-to-video prompt', () => {
    expect(() => buildSeedanceCreateBody(SEEDANCE_20, { prompt: 'p', urls: ['http://cdn/x.png'] })).toThrow(/HTTPS/);
    expect(() => buildSeedanceCreateBody(SEEDANCE_20, { prompt: '  ' })).toThrow(/提示词/);
  });
});

describe('Seedream families', () => {
  it('lets lite models ask for a group and rejects that flag on 5.0 pro', () => {
    expect(buildArkSeedreamRequestBody(SEEDREAM_LITE, {
      prompt: '一组海报',
      sequentialImageGeneration: 'auto',
      sequentialMaxImages: 3,
      size: '3K',
    })).toMatchObject({
      model: SEEDREAM_LITE,
      sequential_image_generation: 'auto',
      sequential_image_generation_options: { max_images: 3 },
      size: '3K',
    });
    expect(() => buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, {
      prompt: 'p',
      sequentialImageGeneration: 'auto',
    })).toThrow('sequential_image_generation');
  });

  it('turns the chosen aspect ratio into the official pixel size', () => {
    // 即梦没有 aspect_ratio：固定比例必须写进 size 才是真的固定。
    // 官方按模型族给表：5.0 pro 的 2K 16:9 是 2816x1584（lite 族才是 2848x1600）。
    expect(buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, {
      prompt: 'p',
      aspectRatio: '16:9',
      size: '2K',
    })).toMatchObject({ size: '2816x1584' });

    expect(buildArkSeedreamRequestBody(SEEDREAM_LITE, {
      prompt: 'p',
      aspectRatio: '9:16',
      size: '3K',
    })).toMatchObject({ size: '2304x4096' });

    // 自适应（默认）仍下发档位，宽高比交给模型结合 prompt 决定。
    expect(buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, {
      prompt: 'p',
      aspectRatio: 'auto',
      size: '1.5K',
    })).toMatchObject({ size: '1.5K' });
  });

  it('rejects a ratio the version has no official pixel value for', () => {
    expect(() => buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, {
      prompt: 'p',
      aspectRatio: '1:1',
      size: '4K',
    })).toThrow(/does not support/);
    // 4.0 现在有官方比例表，所以 16:9 @ 2K 是合法的（lite 族的像素值）。
    expect(buildArkSeedreamRequestBody('doubao-seedream-4-0-250828', {
      prompt: 'p',
      aspectRatio: '16:9',
      size: '2K',
    })).toMatchObject({ size: '2848x1600' });
    // 但不在官方表里的画幅仍要报错，不能默默回退。
    expect(() => buildArkSeedreamRequestBody('doubao-seedream-4-0-250828', {
      prompt: 'p',
      aspectRatio: '5:4',
      size: '2K',
    })).toThrow(/does not support 5:4/);
  });

  it('ignores the aspect ratio under layer decomposition (presets only)', () => {
    expect(buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, {
      prompt: 'p',
      aspectRatio: '16:9',
      size: '2K',
      layerDecomposition: true,
      urls: ['https://cdn/one.png'],
    })).toMatchObject({ size: '2K', layer_decomposition: true });
  });

  it('rejects png output on Seedream 4.5', () => {
    expect(() => buildArkSeedreamRequestBody('doubao-seedream-4-5-251128', {
      prompt: 'p',
      outputFormat: 'png',
    })).toThrow('output_format');
  });
});

describe('Ark execution', () => {
  it('posts chat, image and video to the shared API root', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(`${init?.method ?? 'GET'} ${url}`);
      if (String(url).includes('/chat/completions')) {
        return Response.json({ choices: [{ message: { content: '你好' } }] });
      }
      if (String(url).includes('/images/generations')) return Response.json({ data: [{ b64_json: 'AQ==' }] });
      if (init?.method === 'POST') return Response.json({ id: 'task-1' });
      return Response.json({ status: 'succeeded', content: { video_url: 'https://cdn/out.mp4', last_frame_url: 'https://cdn/poster.png' } });
    });
    const provider = createArkProvider({ apiKey: 'key', baseURL: 'https://ark.example/api/v3/', fetch: fetchImpl });
    const text = await provider.languageModel('doubao-seed-2-1-lite-260915').doGenerate!({
      prompt: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    } as never);
    expect(text.content).toEqual([{ type: 'text', text: '你好' }]);
    expect(buildArkChatRequestBody('doubao-seed-2-1-lite-260915', { prompt: '你好', system: '简短' }).messages).toEqual([
      { role: 'system', content: '简短' },
      { role: 'user', content: '你好' },
    ]);

    const video = provider.videoModel(SEEDANCE_20);
    const started = await video.doStart!({ prompt: 'p', n: 1 } as never);
    expect(started.operation).toEqual({ taskId: 'task-1' });
    const status = await video.doStatus!({ operation: started.operation });
    expect(status.status).toBe('completed');
    if (status.status !== 'completed') return;
    expect(status.videos[0]).toMatchObject({ url: 'https://cdn/out.mp4' });
    expect(status.providerMetadata).toMatchObject({ ark: { posterUrl: 'https://cdn/poster.png' } });
    expect(urls).toEqual([
      'POST https://ark.example/api/v3/chat/completions',
      'POST https://ark.example/api/v3/contents/generations/tasks',
      'GET https://ark.example/api/v3/contents/generations/tasks/task-1',
    ]);
  });

  it('sends the configured endpoint id when provided, and falls back to the model id', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ id: 'task-1' });
    });
    const provider = createArkProvider({
      apiKey: 'key',
      fetch: fetchImpl,
      endpoints: { [SEEDANCE_20]: 'ep-20260101000000-video' },
    });
    await provider.videoModel(SEEDANCE_20).doStart!({ prompt: 'p', n: 1 } as never);
    expect(bodies[0]?.model).toBe('ep-20260101000000-video');
    // 没配接入点的模型照样能用：回落成公开 Model ID，而不是报错。
    await provider.videoModel(SEEDANCE_25).doStart!({ prompt: 'p', n: 1 } as never);
    expect(bodies[1]?.model).toBe(SEEDANCE_25);
  });

  it('materializes duplicate video reference images once and keeps order', async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      seen.push(JSON.stringify(body.content ?? body));
      return Response.json({ id: 'task-1' });
    });
    const materializeImage = vi.fn(async (url: string) => url.replace('https://cdn/', 'asset://'));
    const provider = createArkProvider({ apiKey: 'key', fetch: fetchImpl, materializeImage });
    await provider.videoModel(SEEDANCE_20).doStart!({
      prompt: 'p',
      providerOptions: {
        ark: {
          urls: [
            { url: 'https://cdn/image.png', role: 'first_frame' },
            { url: 'https://cdn/image.png', role: 'last_frame' },
            'asset://existing',
          ],
        },
      },
    } as never);
    expect(materializeImage).toHaveBeenCalledTimes(2);
    expect(JSON.parse(seen[0] ?? '[]')).toEqual([
      { type: 'text', text: 'p' },
      { type: 'image_url', role: 'first_frame', image_url: { url: 'asset://image.png' } },
      { type: 'image_url', role: 'last_frame', image_url: { url: 'asset://image.png' } },
      { type: 'image_url', role: 'reference_image', image_url: { url: 'asset://existing' } },
    ]);
  });
});


describe('Ark 同步图片与 Seedream 约束（原 vendor sync-providers 覆盖）', () => {
  const imageCall = (provider: ReturnType<typeof createArkProvider>, modelId: string) =>
    provider.imageModel(modelId).doGenerate!({ prompt: 'hello', n: 1, size: undefined, aspectRatio: undefined, seed: undefined, files: undefined, mask: undefined, providerOptions: {} });

  it('Seedream 同步图片走 /images/generations', async () => {
    const fetchMock = vi.fn(async () => Response.json({ data: [{ b64_json: 'Aw==' }] }));
    const provider = createArkProvider({ apiKey: 'key', fetch: fetchMock as typeof fetch });
    expect((await imageCall(provider, ARK_SEEDREAM_5_PRO_MODEL)).images[0]).toEqual(new Uint8Array([3]));
    const request = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(request[1].body))).toMatchObject({
      model: ARK_SEEDREAM_5_PRO_MODEL,
      prompt: 'hello',
      size: '2K',
      output_format: 'jpeg',
      response_format: 'url',
      background: 'opaque',
    });
  });

  it('validates Ark Seedream model constraints before sending a request', async () => {
    expect(() => buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, { prompt: '' }))
      .toThrow('requires a non-empty prompt');
    expect(() => buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, {
      layerDecomposition: true,
    })).toThrow('exactly one source image');
    expect(() => buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, {
      prompt: 'test',
      size: '512x512',
    })).toThrow('921600-4624220 pixels');
    expect(() => buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, {
      prompt: 'test',
      image: ['https://example.com/a.png'],
      background: 'transparent',
      outputFormat: 'jpeg',
    })).toThrow('requires output_format=png');

    // 5.0 flash 与 pro 同一批支持透明背景（官方「图片透明通道」的模型列表）。
    expect(buildArkSeedreamRequestBody('doubao-seedream-5-0-flash-260915', {
      prompt: 'test',
      image: ['https://example.com/a.png'],
      background: 'transparent',
      outputFormat: 'png',
    })).toMatchObject({ background: 'transparent', output_format: 'png' });
    // 4.5 / lite 没有这个参数，传了要报错而不是静默忽略。
    expect(() => buildArkSeedreamRequestBody('doubao-seedream-4-5-251128', {
      prompt: 'test',
      image: ['https://example.com/a.png'],
      background: 'transparent',
    })).toThrow('does not support transparent background');
  });

  it('rejects unsupported Ark models', () => {
    const provider = createArkProvider({ apiKey: 'key', fetch: vi.fn() as typeof fetch });
    expect(() => provider.imageModel('seedream')).toThrow('Unsupported Ark model');
  });
});

describe('Ark 图片请求字段的逐版本边界（按官方文档与实测 400 对齐）', () => {
  it('4.5 / 4.0 不下发 output_format：上游对这两个版本连 jpeg 也拒', () => {
    // 实测：`the parameter output_format is not supported by the current model`。
    // 这是曾经的真实缺陷——body 无条件带 output_format，4.0 / 4.5 每次都 400。
    for (const model of ['doubao-seedream-4-5-251128', 'doubao-seedream-4-0-250828']) {
      const body = buildArkSeedreamRequestBody(model, { prompt: 'a red apple', size: '2K' });
      expect(body).not.toHaveProperty('output_format');
      expect(body).toMatchObject({ prompt: 'a red apple' });
    }
    // 5.x 仍然照常下发。
    expect(buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, { prompt: 'p', size: '1K' }))
      .toMatchObject({ output_format: 'jpeg' });
  });

  it('极速提示词优化只有 5.0 pro 与 4.0 放行，其余版本拒绝而不是静默回退', () => {
    expect(buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, {
      prompt: 'p',
      optimizePromptMode: 'fast',
    })).toMatchObject({ optimize_prompt_options: { mode: 'fast' } });
    expect(buildArkSeedreamRequestBody('doubao-seedream-4-0-250828', {
      prompt: 'p',
      optimizePromptMode: 'fast',
    })).toMatchObject({ optimize_prompt_options: { mode: 'fast' } });
    // 实测 lite / 4.5 / 5.5 传 fast 都会被上游拒。
    for (const model of ['doubao-seedream-5-0-260128', 'doubao-seedream-4-5-251128', 'doubao-seedream-5-5-261028']) {
      expect(() => buildArkSeedreamRequestBody(model, {
        prompt: 'p',
        optimizePromptMode: 'fast',
      })).toThrow();
      expect(buildArkSeedreamRequestBody(model, {
        prompt: 'p',
        optimizePromptMode: 'standard',
      })).toMatchObject({ optimize_prompt_options: { mode: 'standard' } });
    }
  });

  it('Seedream 5.5：文生图也能要透明背景，且不需要图生图前提', () => {
    const body = buildArkSeedreamRequestBody('doubao-seedream-5-5-261028', {
      prompt: 'a red apple',
      background: 'transparent',
      outputFormat: 'png',
    });
    expect(body).toMatchObject({ background: 'transparent', output_format: 'png' });
    // 5.0 pro 仍然只能在「图生图 + 单张」时透明。
    expect(() => buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, {
      prompt: 'a red apple',
      background: 'transparent',
      outputFormat: 'png',
    })).toThrow('single-image editing mode');
  });

  it('图层拆分高级参数只对 5.5 下发，其他版本传了就报错', () => {
    const image = 'https://cdn/a.png';
    expect(buildArkSeedreamRequestBody('doubao-seedream-5-5-261028', {
      prompt: '拆图层',
      urls: [image],
      layerDecomposition: true,
      layerDecompositionMaxImages: 40,
      layerTextRecognition: true,
    })).toMatchObject({
      layer_decomposition: true,
      layer_decomposition_options: { max_images: 40, text_recognition: true },
    });
    // 5.0 pro 只有光杆布尔值：传 options 会被上游拒。
    expect(() => buildArkSeedreamRequestBody(ARK_SEEDREAM_5_PRO_MODEL, {
      prompt: '拆图层',
      urls: [image],
      layerDecomposition: true,
      layerDecompositionMaxImages: 8,
    })).toThrow(/only supported by Seedream 5.5/);
    // 5.5 的 max_images 官方区间是 [2, 100]。
    expect(() => buildArkSeedreamRequestBody('doubao-seedream-5-5-261028', {
      prompt: '拆图层',
      urls: [image],
      layerDecomposition: true,
      layerDecompositionMaxImages: 101,
    })).toThrow(/2-100/);
  });

  it('图层拆分与 background 互斥（上游实测 400，不再透传）', () => {
    const image = 'https://cdn/a.png';
    // 现场证据：上层勾了透明、请求带上 `background` 后上游直接拒——
    //   The parameter `background` ... is not supported with layer_decomposition.
    // 所以图层拆分时这个字段一个字符都不下发（不论用户选了透明还是不透明）。
    const transparent = buildArkSeedreamRequestBody('doubao-seedream-5-5-261028', {
      prompt: '按照live2d的标准拆分',
      urls: [image],
      size: '2K',
      outputFormat: 'png',
      layerDecomposition: true,
      layerDecompositionMaxImages: 30,
      background: 'transparent',
    });
    expect(transparent.layer_decomposition).toBe(true);
    expect(transparent).not.toHaveProperty('background');
    expect(transparent.output_format).toBe('png');
    const opaque = buildArkSeedreamRequestBody('doubao-seedream-5-5-261028', {
      prompt: '拆图层',
      urls: [image],
      layerDecomposition: true,
      background: 'opaque',
    });
    expect(opaque).not.toHaveProperty('background');
    // 非拆分时透明照常下发（5.5 文生图也能出原生 RGBA）。
    expect(buildArkSeedreamRequestBody('doubao-seedream-5-5-261028', {
      prompt: 'a red apple',
      background: 'transparent',
      outputFormat: 'png',
    })).toMatchObject({ background: 'transparent', output_format: 'png' });
  });

  it('Seedream 5.5 进了目录，并且和 pro 同族像素表', () => {
    expect(ARK_CATALOG.map((model) => model.id)).toContain(ARK_SEEDREAM_5_5_MODEL);
    const props = describeArkModel(ARK_SEEDREAM_5_5_MODEL).inputSchema?.properties as Record<string, any>;
    expect(props.size.enum.map((item: { value: string }) => item.value)).toEqual(['1K', '1.5K', '2K']);
    // 图层拆分的额外控件只在 5.5 出现。
    expect(props.layerDecompositionMaxImages).toMatchObject({ minimum: 2, maximum: 100 });
    expect(props.layerTextRecognition).toBeDefined();
  });
});

describe('Ark Seed Audio 1.5', () => {
  it('keeps the catalog in sync with the Seed Audio 1.5 model card', () => {
    const card = BUILTIN_PRESET_CARDS.find((entry) => entry.id === 'seed-audio-1.5');
    expect(card).toBeTruthy();
    expect(card!.providerModelId).toBe(ARK_SEED_AUDIO_1_5_MODEL);
    const cardModes = (card!.narrow?.generationMode as { enum: Array<{ value: string }> }).enum
      .map((entry) => entry.value);
    const cardFormats = (card!.narrow?.outputFormat as { values: string[] }).values;
    const props = describeArkModel(ARK_SEED_AUDIO_1_5_MODEL).inputSchema?.properties as Record<string, any>;
    expect(props.generationMode.enum.map((item: { value: string }) => item.value)).toEqual(cardModes);
    expect(props.outputFormat.enum.map((item: { value: string }) => item.value)).toEqual(cardFormats);
    expect(props.urls.maxItems).toBe(card!.limits?.references?.image?.max);
    expect(props.videoUrls.maxItems).toBe(card!.limits?.references?.video?.max);
    expect(props.audioUrls.maxItems).toBe(card!.limits?.references?.audio?.max);
    expect(props.generationMode['x-pptask-presentation']).toMatchObject({ section: 'common', control: 'segmented' });
    expect(props.outputFormat['x-pptask-presentation']).toMatchObject({ section: 'common', control: 'segmented' });
    expect(props.targetLanguage['x-pptask-presentation']).toMatchObject({ section: 'common', control: 'search-select' });
  });

  it('declares multimodal image, video (mp4/mov) and audio reference bindings', () => {
    const desc = describeArkModel(ARK_SEED_AUDIO_1_5_MODEL);
    expect(desc.modelType).toBe('audio');
    const capability = referenceInputCapabilityFromDescription(desc);
    const imageBinding = capability.bindings.find((b) => b.field === 'urls');
    const videoBinding = capability.bindings.find((b) => b.field === 'videoUrls');
    const audioBinding = capability.bindings.find((b) => b.field === 'audioUrls');
    expect(imageBinding).toMatchObject({ maxItems: 1, roles: ['reference_image'] });
    expect(videoBinding).toMatchObject({
      maxItems: 1,
      roles: ['reference_video'],
      mediaTypes: ['video/mp4', 'video/quicktime'],
    });
    expect(audioBinding).toMatchObject({
      maxItems: 6,
      roles: ['reference_audio', 'voice_sample'],
    });
  });

  it('builds multimodal generate body with video + audio references and enforces image exclusion', () => {
    const body = buildArkAudioRequestBody(ARK_SEED_AUDIO_1_5_MODEL, {
      prompt: '旁白绑定 @音频1，配合视频节奏配乐',
      videoUrls: [{ url: 'https://cdn.example/clip.mp4', role: 'reference_video' }],
      audioUrls: [{ url: 'https://cdn.example/voice.wav', role: 'voice_sample' }],
      outputFormat: 'wav',
      sampleRate: 44100,
      speechRate: 10,
      loudnessRate: -10,
      pitchRate: 2,
      watermark: true,
    });
    expect(body).toEqual({
      model: ARK_SEED_AUDIO_1_5_MODEL,
      content: [
        { type: 'text', text: '旁白绑定 @音频1，配合视频节奏配乐' },
        { type: 'video_url', role: 'reference_video', video_url: { url: 'https://cdn.example/clip.mp4' } },
        { type: 'audio_url', role: 'reference_audio', audio_url: { url: 'https://cdn.example/voice.wav' } },
      ],
      output_format: 'wav',
      audio_config: {
        sample_rate: 44100,
        speech_rate: 10,
        loudness_rate: -10,
        pitch_rate: 2,
      },
      watermark: true,
    });

    // 图片不能与音频或视频同时传入
    expect(() => buildArkAudioRequestBody(ARK_SEED_AUDIO_1_5_MODEL, {
      prompt: '配音',
      urls: ['https://cdn.example/cover.png'],
      videoUrls: ['https://cdn.example/clip.mp4'],
    })).toThrow(/不能与参考音频或参考视频同时传入/);

    // ogg_opus 仅支持 48000 采样率
    expect(buildArkAudioRequestBody(ARK_SEED_AUDIO_1_5_MODEL, {
      prompt: '纯文生音频',
      outputFormat: 'ogg_opus',
      sampleRate: 24000,
    })).toMatchObject({
      output_format: 'ogg_opus',
      audio_config: { sample_rate: 48000 },
    });
  });

  it('builds separate_audio body without speech/loudness/pitch tuning', () => {
    const body = buildArkAudioRequestBody(ARK_SEED_AUDIO_1_5_MODEL, {
      generationMode: 'separate_audio',
      prompt: '人声一轨，背景音乐一轨，音效一轨',
      audioUrls: [{ url: 'https://cdn.example/mix.mp3', role: 'reference_audio' }],
      outputFormat: 'wav',
      speechRate: 20,
      loudnessRate: 10,
      pitchRate: 3,
    });
    expect(body).toEqual({
      model: ARK_SEED_AUDIO_1_5_MODEL,
      content: [
        { type: 'text', text: '人声一轨，背景音乐一轨，音效一轨' },
        { type: 'audio_url', role: 'separate_audio', audio_url: { url: 'https://cdn.example/mix.mp3' } },
      ],
      output_format: 'wav',
      audio_config: { sample_rate: 44100 },
    });
    expect(() => buildArkAudioRequestBody(ARK_SEED_AUDIO_1_5_MODEL, {
      generationMode: 'separate_audio',
      prompt: '分轨',
      audioUrls: ['speaker://zh_female_test'],
    })).toThrow(/不支持音色 ID/);
  });

  it('builds dubbing_video body with dubbing_config and omits text', () => {
    const body = buildArkAudioRequestBody(ARK_SEED_AUDIO_1_5_MODEL, {
      generationMode: 'dubbing_video',
      prompt: '会被忽略的文本',
      videoUrls: [{ url: 'https://cdn.example/en.mp4', role: 'reference_video' }],
      targetLanguage: 'fr',
      dialogueEnhancement: 'medium',
      outputFormat: 'wav',
      speechRate: 15,
    });
    expect(body).toEqual({
      model: ARK_SEED_AUDIO_1_5_MODEL,
      content: [
        { type: 'video_url', role: 'dubbing_video', video_url: { url: 'https://cdn.example/en.mp4' } },
      ],
      output_format: 'wav',
      audio_config: { sample_rate: 44100 },
      dubbing_config: {
        target_language: 'fr',
        dialogue_enhancement: 'medium',
      },
    });
  });

  it('normalizes Ark audio response and ignores sibling video_url / subtitles', () => {
    const normalized = normalizeArkAudioResponse({
      id: 'cg-1',
      model: ARK_SEED_AUDIO_1_5_MODEL,
      content: {
        video_url: 'https://cdn.example/muxed.mp4',
        audios: [
          { url: 'https://cdn.example/speaker.wav', type: 'speaker', description: '人声' },
          { url: 'https://cdn.example/bgm.wav', type: 'bgm', description: '背景音乐' },
        ],
        subtitles: [{ format: 'srt', url: 'https://cdn.example/sub.srt' }],
      },
      output_format: 'wav',
      usage: { duration_ms: 18000, final_duration_ms: 18500 },
    });
    expect(normalized).toEqual({
      audios: ['https://cdn.example/speaker.wav', 'https://cdn.example/bgm.wav'],
      durationSeconds: 18.5,
      usage: { duration_ms: 18000, final_duration_ms: 18500 },
      tracks: [
        { type: 'speaker', description: '人声' },
        { type: 'bgm', description: '背景音乐' },
      ],
      outputFormat: 'wav',
    });
  });

  it('executes Seed Audio 1.5 synchronously against /contents/generations', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/contents/generations')) {
        requests.push({ url, body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({
          id: 'cg-audio-1',
          model: ARK_SEED_AUDIO_1_5_MODEL,
          content: {
            audios: [{ url: 'https://cdn.example/out.wav' }],
          },
          output_format: 'wav',
          usage: { duration_ms: 5000, final_duration_ms: 5000 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://cdn.example/out.wav') {
        return new Response(new Uint8Array([82, 73, 70, 70]), {
          status: 200,
          headers: { 'content-type': 'audio/wav' },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const provider = createArkProvider({
      apiKey: 'ark-test-key',
      fetch: fetchMock as unknown as typeof fetch,
      endpoints: { [ARK_SEED_AUDIO_1_5_MODEL]: 'ep-audio-15' },
    });
    const model = provider.audioModel!(ARK_SEED_AUDIO_1_5_MODEL);
    const result = await model.doGenerate({
      text: '风声与钢琴声',
      providerOptions: {
        ark: {
          prompt: '风声与钢琴声',
          videoUrls: [{ url: 'https://cdn.example/scene.mp4', role: 'reference_video' }],
          outputFormat: 'wav',
        },
      },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('https://ark.cn-beijing.volces.com/api/v3/contents/generations');
    expect(requests[0]!.body.model).toBe('ep-audio-15');
    expect(result.audios).toEqual([
      { type: 'url', url: 'https://cdn.example/out.wav', mediaType: 'audio/wav' },
    ]);
  });
});
