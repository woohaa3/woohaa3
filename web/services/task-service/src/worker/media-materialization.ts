/**
 * Task worker 运行时：provider 二进制输出的 Media 持久化
 * （自 `runtime.ts` 拆出，change: 2026-10-09-refactor-large-source-files-and-remove-compatibility，R25）。
 *
 * 不变式：所有二进制生成结果先经 Media Service 转存为稳定对象，之后才写 succeeded；
 * 转存失败记录为 failed，绝不落 succeeded。**受控下载地址只是取字节的一种来源**：本地
 * provider 的输出字节已经落在 durable 记录里，URL 转存失败时先用同一份字节再转存一次
 * （见 materializeOutputs），provider 临时地址的抖动不得把已生成的结果判死。
 *
 * **一次生成可能给多张产物**（图层拆分：1 张底图 + N 个图层）。转存按全量逐张进行，
 * 结果写进 `result.outputs`；只关心一份结果的消费方仍读顶层字段（= 主产物）。
 */
import type { ExecutionRecord } from "@sdppp/pptask-worker-server/history";
import type { PptaskTaskStore } from "@sdppp/pptask-worker-server";
import {
  CANVAS_TASK_LIMITS,
  isGenerationStableMediaResult,
  isSomaMotionMetadata,
  readImageMediaType,
  type GenerationStableMediaResult,
  type TaskResultSummary,
  type TaskResultOutput,
  type MediaMetadata
} from "@woohaa3/contracts";
import { projectExecutionRecord, readDurationFromRecord } from "./execution-projection.js";
import type { BinaryModelType, MaterializationContext, TaskAssociation } from "./types.js";

/**
 * 转存失败的**安全诊断**：只保留稳定 code 与上游/传输 HTTP 状态。
 *
 * 绝不把 provider 临时 URL、签名地址、凭据或原始异常消息写进任务错误/日志；可行动信息由
 * 状态码或稳定 code 表达（change: 2026-11-06-fix-media-output-readiness）。
 */
export type SafeMediaFailure = {
  code: string;
  status?: number;
  message: string;
};

export function safeMediaFailure(
  error: unknown,
  modelType: BinaryModelType,
  stage: "import" | "adopt" = "import"
): SafeMediaFailure {
  const code = safeMediaCode(error) ?? (stage === "adopt" ? "media-verify-failed" : "media-import-failed");
  const status = safeMediaStatus(error);
  const label = stage === "adopt" ? "结果核验失败" : "结果转存失败";
  const detail = status !== undefined
    ? `HTTP ${status}`
    : code;
  return {
    code,
    ...(status !== undefined ? { status } : {}),
    message: `provider ${modelType} ${label}（${detail}）`
  };
}

function safeMediaCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const value = (error as { code?: unknown }).code;
  if (typeof value !== "string") return undefined;
  return /^[a-z][a-z0-9._-]{0,60}$/i.test(value) ? value : undefined;
}

function safeMediaStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const value = (error as { status?: unknown }).status;
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599
    ? value
    : undefined;
}

/**
 * 判断本次成功结果属于哪种二进制媒体。
 *
 * `modelType` 可能缺失（provider 事件历史上并非必填），此时从稳定媒体 contentType、输出
 * 类型回推；回推不出来才按非媒体处理。缺失时直接写 succeeded 正是「先成功后补媒体」窗口的
 * 来源之一（N04）。
 */
export function inferBinaryModelType(record: ExecutionRecord): BinaryModelType | undefined {
  if (record.modelType === "image" || record.modelType === "video" || record.modelType === "audio" || record.modelType === "motion") {
    return record.modelType;
  }
  const stable = readStableMediaResult(record);
  const stableType = stable?.media.contentType.toLowerCase();
  if (stableType === "application/x-npz") return "motion";
  if (stableType?.startsWith("video/")) return "video";
  if (stableType?.startsWith("audio/")) return "audio";
  if (stableType?.startsWith("image/")) return "image";
  const output = (record.result?.outputs ?? []).find(
    (entry) => entry.kind === "image" || entry.kind === "video" || entry.kind === "audio" || (entry.kind as string) === "motion"
  );
  if (output?.kind === "image" || output?.kind === "video" || output?.kind === "audio" || (output?.kind as string) === "motion") return output!.kind as BinaryModelType;
  return undefined;
}

/**
 * 在开始异步转存前先投影「媒体准备中」。
 *
 * 任务保持非终态（running），结果摘要显式标记 `mediaState: "materializing"`；UI 与画布
 * 补偿据此显示准备态并禁用成功入口，而不会先看到一个没有媒体身份的 succeeded。
 */
export function projectMaterializingRecord(
  options: MaterializationContext,
  record: ExecutionRecord,
  association: Partial<TaskAssociation> | undefined,
  modelType: BinaryModelType
): void {
  projectExecutionRecord(
    options.history,
    record,
    association,
    { mediaKind: modelType, mediaState: "materializing" },
    "running",
    undefined,
    { omitFinishedAt: true, skipEventAppend: true }
  );
  options.logger?.({ event: "media-output-materializing", taskKey: record.id, modelType });
}

/** 视频结果：主视频 URL + 从 provider 原始结果读取可选海报（末帧）与时长。 */
export async function materializeVideoResult(
  options: MaterializationContext,
  record: ExecutionRecord,
  association: Partial<TaskAssociation> | undefined,
  videoUrl: string
): Promise<void> {
  const raw = await options.taskStore.find(record.id).catch(() => null);
  const posterUrl = readRawPosterUrl(raw?.result);
  const duration = readRawDurationSeconds(raw?.result);
  await materializeBinaryResult(options, record, association, {
    kind: "url",
    url: videoUrl,
    modelType: "video",
    ...(posterUrl ? { posterUrl } : {})
  }, duration);
}

/** 从 provider 原始结果读取海报/末帧 URL（providerMetadata 或顶层）。 */
export function readRawPosterUrl(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  const direct = raw.posterUrl ?? raw.lastFrameUrl ?? raw.last_frame_url;
  if (typeof direct === "string" && /^https:\/\//i.test(direct)) return direct;
  const metadata = raw.providerMetadata;
  if (isRecord(metadata)) {
    for (const entry of Object.values(metadata)) {
      if (!isRecord(entry)) continue;
      const candidate = entry.posterUrl ?? entry.lastFrameUrl ?? entry.last_frame_url;
      if (typeof candidate === "string" && /^https:\/\//i.test(candidate)) return candidate;
    }
  }
  return undefined;
}

/** 从 provider 原始结果读取时长。 */
export function readRawDurationSeconds(raw: unknown): number | undefined {
  if (!isRecord(raw)) return undefined;
  for (const candidate of [raw.durationSeconds, raw.duration, isRecord(raw.usage) ? raw.usage.durationSeconds : undefined]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) return candidate;
  }
  return undefined;
}

/**
 * 本次材料化属于哪张画布。
 *
 * 优先取 submit 路径登记的业务关联（`resolveAssociation`）；没有注入解析器时回退到 durable
 * worker task 记录的 `context`——submit 时把 `TaskAssociation` 原样写在那里，重启/恢复后
 * 仍能读到。两者都没有（扩展任务、历史遗留任务）时保持无作用域，Media 走主存储。
 */
async function readCanvasIdForMaterialization(
  options: MaterializationContext,
  record: ExecutionRecord,
  association: Partial<TaskAssociation> | undefined
): Promise<string | undefined> {
  if (association?.canvasId) return association.canvasId;
  const raw = await options.taskStore.find(record.id).catch(() => null);
  const context = raw?.context;
  if (!isRecord(context)) return undefined;
  const canvasId = context.canvasId;
  return typeof canvasId === "string" && canvasId.length > 0 ? canvasId : undefined;
}

/**
 * 识别「已被服务端持久化」的稳定媒体结果（change: 2026-10-20-reserve-remote-generation-provider）。
 *
 * Provider（典型是远端托管生成）直接返回 `{ media: { storageKey, ... } }`，不返回字节或 URL；
 * pptask 的 execution 投影把 provider 原始 JSON 放在 `result.value`（`display` 保留对象形状）。
 * 非法形状一律返回 undefined，调用方回落到既有 URL/bytes 路径。
 */
export function readStableMediaResult(record: ExecutionRecord): GenerationStableMediaResult | undefined {
  const value = record.result?.value;
  return isGenerationStableMediaResult(value) ? value : undefined;
}

/**
 * 采用（verify-and-adopt）已持久化的稳定媒体结果：**不搬字节**。
 *
 * 先用 Media 的 `verify` 按画布作用域确认对象可读且 metadata 一致，命中后直接写
 * `TaskResultSummary`（metadata 以实测为准）；不命中/不可读按 `MediaImportError` 失败，
 * 绝不落「无产物的 succeeded」。
 */
export async function materializeStableMediaResult(
  options: MaterializationContext,
  record: ExecutionRecord,
  association: Partial<TaskAssociation> | undefined,
  media: GenerationStableMediaResult["media"]
): Promise<void> {
  const modelType = stableModelType(record);
  // 画布作用域：远端画布的结果对象只在托管存储里，不带作用域会 stat 到主存储。
  const canvasId = await readCanvasIdForMaterialization(options, record, association);
  const scope = canvasId ? { canvasId } : {};
  try {
    if ((modelType === "motion" || media.contentType === "application/x-npz") && (media.contentType !== "application/x-npz" || !isGenerationStableMediaResult({ media }))) {
      throw Object.assign(new Error("Generated motion requires canonical metadata"), { code: "motion-metadata-invalid" });
    }
    // 两条采纳路径，按「Provider 给没给 locator」选：
    // - 给了 locator：结果在别的后端（远端托管存储），必须由存储层按 locator 取字节，
    //   媒体层再内容寻址导入；这是唯一能跨后端读的路径。
    // - 没给：字节本来就在本机存储里，按稳定键核验即可（旧行为，保持不变）。
    const adopt = async (
      key: string,
      locator: string | undefined,
      expected: { contentType: string; size: number; checksum?: string }
    ) =>
      locator
        ? options.mediaClient!.importFromLocator({
            locator,
            ...scope,
            expected: {
              contentType: expected.contentType,
              size: expected.size,
              ...(expected.checksum ? { checksum: expected.checksum } : {})
            }
          })
        : adoptStableObject(options, key, expected, scope);
    const metadata = await adopt(media.storageKey, media.locator, media);
    const adoptedExtras: MediaMetadata[] = [];
    if (Array.isArray(media.extraOutputs) && media.extraOutputs.length > 0) {
      for (const extra of media.extraOutputs) {
        adoptedExtras.push(await adopt(extra.storageKey ?? "", extra.locator, extra));
      }
    }
    const outputs: TaskResultOutput[] | undefined =
      adoptedExtras.length > 0
        ? [metadata, ...adoptedExtras].map((entry, index) => ({
            index,
            storageKey: entry.storageKey,
            contentType: entry.contentType,
            size: entry.size,
            checksum: entry.checksum
          }))
        : undefined;
    const poster = media.poster ? await adopt(media.poster.storageKey ?? "", media.poster.locator, media.poster) : undefined;
    const durationSeconds = media.durationSeconds ?? readDurationFromRecord(record);
    options.logger?.({ event: "media-output-adopted", taskKey: record.id, via: media.locator ? "locator" : "storage-key" });
    projectExecutionRecord(
      options.history,
      record,
      association,
      resultFromMedia(
        { ...metadata, mediaKind: metadata.mediaKind },
        {
          mediaKind: modelType,
          ...(media.motion ? { motion: media.motion, fps: media.motion.fps } : {}),
          ...(media.fps !== undefined ? { fps: media.fps } : {}),
          ...(poster ? { poster } : {}),
          ...(durationSeconds !== undefined ? { durationSeconds } : {}),
          ...(outputs ? { outputs } : {})
        }
      ),
      "succeeded"
    );
  } catch (error) {
    const failure = safeMediaFailure(error, modelType, "adopt");
    options.logger?.({ event: "media-output-adopt-failed", taskKey: record.id, code: failure.code, ...(failure.status !== undefined ? { status: failure.status } : {}) });
    // 与 import 路径同一不变式：核验失败不得落 succeeded（provider 已执行，但产物不可确认）。
    projectExecutionRecord(
      options.history,
      record,
      association,
      { mediaKind: modelType },
      "failed",
      {
        name: "MediaImportError",
        message: failure.message,
        ...(failure.status !== undefined ? { status: failure.status } : {}),
        code: failure.code
      }
    );
  }
}

/** 稳定媒体对象的预期 metadata（逐项比对；checksum 缺省时不比对）。 */
async function adoptStableObject(
  options: MaterializationContext,
  storageKey: string,
  expected: { contentType: string; size: number; checksum?: string },
  scope: { canvasId?: string }
): Promise<MediaMetadata> {
  const verified = await options.mediaClient!.verify(
    storageKey,
    {
      contentType: expected.contentType,
      size: expected.size,
      ...(expected.checksum ? { checksum: expected.checksum } : {})
    },
    scope
  );
  if (!verified.exists) throw new Error("稳定媒体对象不存在");
  if (!verified.matches || !verified.metadata) throw new Error("稳定媒体对象 metadata 不匹配");
  return verified.metadata;
}

/** 稳定媒体结果的模型类别（record 缺 modelType 时按图片处理，与 resultFromMedia 缺省一致）。 */
function stableModelType(record: ExecutionRecord): BinaryModelType {
  return record.modelType === "video" || record.modelType === "audio" || record.modelType === "motion" ? record.modelType : "image";
}

/**
 * 一份待转存的二进制来源：受控地址、durable 记录里的字节，或已归档的稳定引用。
 *
 * `media` 分支是图层拆分等多产物结果的常态：落库前已经归档（见 worker/result-archive.ts），
 * 这里只需要按引用 verify-and-adopt，不搬字节。
 */
export type OutputSource =
  | { kind: "url"; url: string }
  | { kind: "bytes"; bytesBase64: string; contentType: string }
  | { kind: "media"; media: StableMediaRef };

/** 已归档条目的稳定身份（`GenerationStableMediaResult.media` 的位置与 metadata 子集）。 */
export type StableMediaRef = {
  storageKey: string;
  locator?: string;
  contentType: string;
  size: number;
  checksum?: string;
};

/**
 * 受控转存 provider 的**全部**二进制输出；成功写稳定 metadata，失败写 failed。
 *
 * 图层拆分（Seedream 5.5 `layer_decomposition`）一次给 1 张底图 + N 个图层，每张都是独立
 * PNG。只转存第一张会让画布只拿到一张图（真实缺陷：Live2D 拆分出来是一块白底板，全部
 * 图层被丢弃）。这里逐张转存并写进 `result.outputs`，`outputs[0]` 同时作为主产物落在顶层
 * 字段，单产物消费方行为不变。
 *
 * 失败边界：**主产物失败 = 任务失败**（保持既有语义，绝不落「无产物 succeeded」）；非主产物
 * 单张失败只记日志并从 `outputs` 里省略，不让一个图层的 CDN 抖动毁掉整套结果。
 */
export async function materializeOutputs(
  options: MaterializationContext,
  record: ExecutionRecord,
  association: Partial<TaskAssociation> | undefined,
  input: {
    modelType: BinaryModelType;
    sources: readonly OutputSource[];
    posterUrl?: string;
    durationSeconds?: number;
    /** 全部来源都是 provider 地址时，失败后是否回退 durable 字节（内部递调用置 false 防环）。 */
    allowStoreFallback?: boolean;
  }
): Promise<void> {
  const modelType = input.modelType;
  const maxBytes = maxBytesFor(modelType);
  // 画布作用域：同一次材料化的主媒体与视频海报都属于同一张画布。
  const canvasId = await readCanvasIdForMaterialization(options, record, association);
  const scope = canvasId ? { canvasId } : {};
  const sources = input.sources;
  if (sources.length === 0) {
    projectFailedMedia(options, record, association, modelType, {
      name: "MediaImportError",
      message: `provider ${modelType} 结果缺少可转存来源`,
      code: "media-source-missing"
    });
    return;
  }
  /**
   * 单份来源落到稳定媒体：地址走受控下载，字节走内容寻址，已归档条目只做 verify-and-adopt。
   *
   * 三条分支共用一个循环，`outputs` 的序号因此始终等于 provider 输出顺序。
   */
  const importOneSource = async (source: OutputSource): Promise<MediaMetadata> => {
    if (source.kind === "url") return options.mediaClient!.importFromUrl({ url: source.url, maxBytes, ...scope });
    if (source.kind === "bytes") {
      return options.mediaClient!.importBytes({
        bytesBase64: source.bytesBase64,
        contentType: source.contentType,
        maxBytes,
        ...scope
      });
    }
    // 已归档（多产物落库前转存过）：按引用核验，不搬字节。
    return adoptStableObject(options, source.media.storageKey, source.media, scope);
  };
  try {
    const imported: Array<MediaMetadata | undefined> = [];
    let primaryError: unknown;
    for (const [index, source] of sources.entries()) {
      try {
        imported[index] = await importOneSource(source);
      } catch (error) {
        if (index === 0) primaryError = error;
        else options.logger?.({ event: "media-output-item-failed", taskKey: record.id, code: safeMediaFailure(error, modelType).code });
      }
    }
    const metadata = imported[0];
    if (!metadata) throw primaryError ?? new Error(`provider ${modelType} 首个结果转存失败`);
    // 视频海报/末帧：作为独立图片对象转存。
    let poster: MediaMetadata | undefined;
    if (input.posterUrl) {
      poster = await options.mediaClient!.importFromUrl({
        url: input.posterUrl,
        maxBytes: maxBytesFor("image"),
        ...scope
      });
    }
    const outputs = imported.flatMap((entry, index) => (entry ? [outputFromMedia(entry, index)] : []));
    const importedCount = outputs.length;
    options.logger?.({
      event: "media-output-imported",
      taskKey: record.id,
      ...(importedCount > 1 ? { pending: importedCount } : {})
    });
    projectExecutionRecord(
      options.history,
      record,
      association,
      resultFromMedia(metadata, {
        poster,
        durationSeconds: input.durationSeconds ?? readDurationFromRecord(record),
        ...(importedCount > 1 ? { outputs } : {})
      }),
      "succeeded"
    );
  } catch (error) {
    // 受控下载失败不等于「结果拿不到」：本地 provider 的输出字节已由 pptask 归一化后落在
    // durable 记录里（`result.images` / `result.audios`）。超时、403、地址过期或 CDN 抖动
    // 都会把「产物已在手」的任务判死（2026-10-22 现场：6.9MB 图片的字节就在记录里、sha256
    // 一致，同一地址二次下载超时 → 任务 failed）。与重启对账的「优先字节，其次地址」对齐：
    // URL 失败后先用同一份字节再转存一次。视频不回退：大对象只接受地址（见
    // materializeBinaryBytesFromStore）。
    const allUrls = sources.every((source) => source.kind === "url");
    if (allUrls && modelType !== "video" && input.allowStoreFallback !== false) {
      const adopted = await importStoredBytesAfterUrlFailure(options, record, association, modelType, error);
      if (adopted) return;
    }
    const failure = safeMediaFailure(error, modelType);
    options.logger?.({ event: "media-output-import-failed", taskKey: record.id, code: failure.code, ...(failure.status !== undefined ? { status: failure.status } : {}) });
    // 转存失败：succeeded 不得落地，记录为失败（provider 已执行，但结果未持久化）。
    projectFailedMedia(options, record, association, modelType, {
      name: "MediaImportError",
      message: failure.message,
      ...(failure.status !== undefined ? { status: failure.status } : {}),
      code: failure.code
    });
  }
}

/** 统一的「二进制结果转存失败」终态写法：绝不落「无产物的 succeeded」。 */
function projectFailedMedia(
  options: MaterializationContext,
  record: ExecutionRecord,
  association: Partial<TaskAssociation> | undefined,
  modelType: BinaryModelType,
  error: { name: string; message: string; status?: number; code?: string }
): void {
  projectExecutionRecord(options.history, record, association, { mediaKind: modelType }, "failed", error);
}

/**
 * URL 转存失败后用 durable 记录里的字节再转存一次（image / audio）。
 *
 * 单次读取、不轮询：走到这里时 worker 的 `saveTask` 早已落盘（URL 转存本身就要等下载超时），
 * 而一次 93MB 级记录解析的代价不允许按 100ms 轮询重复。
 *
 * 返回 `false` 表示没有可用字节或按字节转存也失败，调用方保持既有 failed 终态。
 */
async function importStoredBytesAfterUrlFailure(
  options: MaterializationContext,
  record: ExecutionRecord,
  association: Partial<TaskAssociation> | undefined,
  modelType: "image" | "audio" | "motion",
  urlError: unknown
): Promise<boolean> {
  const stored = await readStoredBinarySources(options.taskStore, record.id, modelType).catch(() => [] as StoredBinarySources);
  if (stored.length === 0) {
    options.logger?.({
      event: "media-output-import-bytes-unavailable",
      taskKey: record.id,
      code: safeMediaFailure(urlError, modelType).code
    });
    return false;
  }
  try {
    // 落库前已归档（SqliteTaskStore 的负载变换）：按稳定引用 verify-and-adopt，不搬字节；
    // 未归档记录走字节转存。两条都交给 materializeOutputs，多产物一次转全。
    await materializeOutputs(options, record, association, { modelType, sources: stored });
    options.logger?.({
      event: stored.every((entry) => entry.kind === "media") ? "media-output-adopted-from-store" : "media-output-imported-from-store",
      taskKey: record.id
    });
    return true;
  } catch (error) {
    options.logger?.({ event: "media-output-import-bytes-failed", taskKey: record.id, code: safeMediaFailure(error, modelType).code });
    return false;
  }
}

/** 单产物转存的兼容入口（绝大多数 provider 只给一份结果）。 */
export async function materializeBinaryResult(
  options: MaterializationContext,
  record: ExecutionRecord,
  association: Partial<TaskAssociation> | undefined,
  input:
    | { kind: "url"; url: string; modelType: BinaryModelType; posterUrl?: string }
    | { kind: "bytes"; bytesBase64: string; contentType: string; modelType: "image" | "audio" | "motion" },
  durationSeconds?: number
): Promise<void> {
  await materializeOutputs(options, record, association, {
    modelType: input.modelType,
    sources: [
      input.kind === "url"
        ? { kind: "url", url: input.url }
        : { kind: "bytes", bytesBase64: input.bytesBase64, contentType: input.contentType }
    ],
    ...(input.kind === "url" && input.posterUrl ? { posterUrl: input.posterUrl } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {})
  });
}

/** 一份已转存的媒体 → 多产物数组里的一项（序号即 provider 输出顺序）。 */
export function outputFromMedia(metadata: MediaMetadata, index: number): TaskResultOutput {
  return {
    index,
    storageKey: metadata.storageKey,
    ...(metadata.contentType ? { contentType: metadata.contentType } : {}),
    size: metadata.size,
    ...(metadata.checksum ? { checksum: metadata.checksum } : {})
  };
}

/** provider 以 base64/bytes 返回：从 durable task store 的原始 result 取字节后转存。 */
export async function materializeBinaryBytesFromStore(
  options: MaterializationContext,
  record: ExecutionRecord,
  association: Partial<TaskAssociation> | undefined,
  modelType: BinaryModelType
): Promise<void> {
  if (modelType === "video") {
    // 视频大对象不允许按字节转存：只接受 URL 路径。provider 只给字节时不伪造成功，
    // 也不落空视频资产；记录可诊断的稳定失败原因（spec「视频结果不可回退字节」）。
    projectExecutionRecord(
      options.history,
      record,
      association,
      { mediaKind: "video" },
      "failed",
      {
        name: "MediaImportError",
        message: "provider video 结果只提供字节，无法转存为稳定视频（只接受受控视频地址）",
        code: "video-bytes-not-supported"
      }
    );
    return;
  }
  const stored = await readStoredBinarySourcesWithRetry(options.taskStore, record.id, modelType);
  if (stored.length === 0) {
    // 二进制任务既没有可转存来源、也没有稳定结果：不得落「无产物 succeeded」。
    projectExecutionRecord(
      options.history,
      record,
      association,
      { mediaKind: modelType },
      "failed",
      {
        name: "MediaImportError",
        message: `provider ${modelType} 结果缺少可转存来源`,
        code: "media-source-missing"
      }
    );
    return;
  }
  // 已归档的多产物在这里一次性走引用核验；未归档记录按字节逐张转存。
  // 这条路径就是 2.2GB / 640MB 那两个缺陷的修复落点：字节不再从 SQLite 读回来再 base64 传一遍。
  await materializeOutputs(options, record, association, { modelType, sources: stored });
}

/** durable 记录里的二进制来源：已归档的稳定引用，或未归档的原始字节（可以是多份）。 */
export type StoredBinarySources = OutputSource[];

/** 有界重试读取来源：worker 的 `saveTask` 紧随 succeeded 广播之后。 */
async function readStoredBinarySourcesWithRetry(
  taskStore: PptaskTaskStore,
  taskKey: string,
  modelType: BinaryModelType
): Promise<StoredBinarySources> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const stored = await readStoredBinarySources(taskStore, taskKey, modelType);
    if (stored.length > 0) return stored;
    if (Date.now() > deadline) return [];
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * 读 durable 记录里的二进制来源（全部产物）。
 *
 * 落地方式有两种：新记录在落库前已把字节归档成稳定引用（见 worker/result-archive.ts），
 * 老记录仍可能带原始字节（JSON 往返后是 `{"0":n,...}`）。两条都要认，否则升级后旧任务
 * 无法对账、新任务会走到「没有可转存来源」。
 */
export async function readStoredBinarySources(
  taskStore: PptaskTaskStore,
  taskKey: string,
  modelType: BinaryModelType
): Promise<StoredBinarySources> {
  const raw = await taskStore.find(taskKey).catch(() => null);
  // pptask persists the execution snapshot and the display result in separate
  // columns.  A terminal notification can race the second save, leaving only
  // `state.record.result` at the first recovery read.  Treat that snapshot as
  // an equally durable source; otherwise a provider byte result is projected
  // without an asset and the retry window cannot recover it once the result
  // column is never written (old worker versions did this on shutdown).
  const result = raw?.result ?? readStateResult(raw?.state);
  return readRawBinarySources({ result }, modelType);
}

function readStateResult(state: unknown): unknown {
  if (!isRecord(state) || !isRecord(state.record)) return undefined;
  return state.record.result;
}

/**
 * 已归档记录的稳定引用（不搬字节）：优先 `outputs[]`（多产物），否则顶层 `media`。
 *
 * `outputs` 的项与 `GenerationStableMediaResult.media` 同形，可以直接进
 * `materializeOutputs` 的 `media` 分支做 verify-and-adopt。
 */
function archivedStableSources(result: unknown): OutputSource[] {
  if (!isRecord(result)) return [];
  const outputs = result.outputs;
  if (Array.isArray(outputs) && outputs.length > 0) {
    const sources: OutputSource[] = [];
    for (const entry of outputs) {
      if (!isRecord(entry) || typeof entry.storageKey !== "string" || entry.storageKey === "") continue;
      const contentType = typeof entry.contentType === "string" ? entry.contentType : "";
      const size = typeof entry.size === "number" && Number.isFinite(entry.size) ? entry.size : 0;
      sources.push({
        kind: "media",
        media: {
          storageKey: entry.storageKey,
          contentType,
          size,
          ...(typeof entry.locator === "string" && entry.locator !== "" ? { locator: entry.locator } : {}),
          ...(typeof entry.checksum === "string" && entry.checksum !== "" ? { checksum: entry.checksum } : {})
        }
      });
    }
    if (sources.length > 0) return sources;
  }
  const stable = isGenerationStableMediaResult(result) ? result.media : undefined;
  if (!stable) return [];
  return [{
    kind: "media",
    media: {
      storageKey: stable.storageKey,
      contentType: stable.contentType,
      size: stable.size,
      ...(stable.locator !== undefined ? { locator: stable.locator } : {}),
      ...(stable.checksum !== undefined ? { checksum: stable.checksum } : {})
    }
  }];
}

/**
 * 从 durable task store 的原始 result 恢复**全部**二进制来源（重启终态对账也用它）。
 *
 * 两种落地形态都要认：
 * - 已归档（新记录，见 worker/result-archive.ts）：`outputs[]` 是稳定引用，逐项
 *   verify-and-adopt，不搬字节；只有一份产物时退回顶层 `media`。
 * - 未归档（旧记录或归档失败）：`images` / `audios` 里的原始字节，JSON 往返后是
 *   `{"0":n,...}`。
 *
 * 图层拆分一次落多份，只取第一份会让重启后的对账把整套结果降级成一张图（2026-11-17 现场）。
 */
export function readRawBinarySources(
  task: { result?: unknown; state?: unknown } | null | undefined,
  modelType: BinaryModelType
): OutputSource[] {
  if (!task) return [];
  const result = task.result ?? readStateResult(task.state);
  const archived = archivedStableSources(result);
  if (archived.length > 0) return archived;
  const container = isRecord(result) ? (result as Record<string, unknown>) : undefined;
  if (!container) return [];
  const list = Array.isArray(container.motions) ? container.motions : Array.isArray(container.videos)
    ? container.videos
    : Array.isArray(container.audios)
      ? container.audios
      : container.images;
  if (!Array.isArray(list) || list.length === 0) return [];

  const maxBytes = maxBytesFor(modelType);
  const fallbackContentType = readProviderContentType(result, modelType);
  const sources: OutputSource[] = [];
  for (const item of list) {
    const bytes = toUint8Array(item, maxBytes);
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > maxBytes) break;
    const descriptor = bytesFromBase64Descriptor(item, maxBytes);
    // 字节是唯一权威事实：provider 只给地址时 `readProviderContentType` 只能退回默认
    // image/png，实际字节可能是 JPEG/WebP，按默认值落库会让下游按错误类型解析。
    const sniffed = modelType === "image" ? readImageMediaType(bytes) : null;
    sources.push({
      kind: "bytes",
      bytesBase64: Buffer.from(bytes).toString("base64"),
      contentType: sniffed ?? descriptor?.mediaType ?? fallbackContentType
    });
  }
  return sources;
}

/**
 * pptask normalizes provider audio/image bytes into a JSON-safe descriptor:
 * `{ type: "base64", data, mediaType }`.  Older records used raw Uint8Array
 * (or its JSON `{ "0": n, ... }` form).  Accept both at the durable boundary;
 * otherwise a valid WAV/MP3 is reported as "no transferable source".
 */
export function bytesFromBase64Descriptor(value: unknown, maxBytes = Number.POSITIVE_INFINITY): { bytes: Uint8Array; mediaType?: string } | null {
  if (!isRecord(value) || value.type !== "base64" || typeof value.data !== "string" || value.data.length === 0) return null;
  const encoded = value.data;
  // Reject before allocation: base64 expands 3 bytes to 4 chars.  Buffer.from
  // silently ignores malformed tails, so also require canonical alphabet,
  // padding and a byte-for-byte round trip.
  if (Number.isFinite(maxBytes) && encoded.length > 4 * Math.ceil(maxBytes / 3)) return null;
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
  const mediaType = typeof value.mediaType === "string" ? value.mediaType : undefined;
  try {
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.byteLength === 0 || decoded.byteLength > maxBytes) return null;
    if (decoded.toString("base64") !== encoded) return null;
    return { bytes: new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength), mediaType };
  } catch {
    return null;
  }
}

function maxBytesFor(modelType: BinaryModelType): number {
  if (modelType === "motion") return 32 * 1024 * 1024;
  if (modelType === "audio") return CANVAS_TASK_LIMITS.maxAudioOutputBytes;
  if (modelType === "video") return CANVAS_TASK_LIMITS.maxVideoOutputBytes;
  return CANVAS_TASK_LIMITS.maxImageOutputBytes;
}

function defaultContentTypeFor(modelType: BinaryModelType): string {
  if (modelType === "motion") return "application/x-npz";
  if (modelType === "audio") return "audio/mpeg";
  if (modelType === "video") return "video/mp4";
  return "image/png";
}

/** 从原始 provider result 的 providerMetadata 读取媒体类型（归档时也要用它定 contentType）。 */
export function readProviderContentType(raw: unknown, modelType: BinaryModelType): string {
  const container = isRecord(raw) ? (raw as Record<string, unknown>) : undefined;
  const direct = container
    ? (modelType === "image" ? container.images : modelType === "audio" ? container.audios : modelType === "motion" ? container.motions : container.videos)
    : undefined;
  const directFirst = Array.isArray(direct) ? direct[0] : undefined;
  // provider 结果里这个字段叫法不一致：runtime/provider 用 `mediaType`，Replicate 这类适配器用 `mimeType`。
  const directMediaType = isRecord(directFirst) ? directFirst.mediaType ?? directFirst.mimeType : undefined;
  if (typeof directMediaType === "string" && (directMediaType.startsWith(`${modelType}/`) || modelType === "motion" && directMediaType === "application/x-npz")) return directMediaType;
  const metadata = isRecord(raw) ? (raw as { providerMetadata?: unknown }).providerMetadata : undefined;
  if (isRecord(metadata)) {
    for (const entry of Object.values(metadata)) {
      if (!isRecord(entry)) continue;
      const list = (entry as { images?: unknown; audios?: unknown; videos?: unknown });
      const candidate = Array.isArray(list.images)
        ? list.images
        : Array.isArray(list.audios)
          ? list.audios
          : list.videos;
      const first = Array.isArray(candidate) ? candidate[0] : undefined;
      const mediaType = isRecord(first) ? first.mediaType ?? first.mimeType : undefined;
      if (typeof mediaType === "string" && mediaType.startsWith(`${modelType}/`)) return mediaType;
    }
  }
  return defaultContentTypeFor(modelType);
}

function toUint8Array(value: unknown, maxBytes: number): Uint8Array | null {
  const descriptor = bytesFromBase64Descriptor(value, maxBytes);
  if (descriptor) return descriptor.bytes;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  // JSON 往返会把 Uint8Array 变成 `{ "0": n, "1": n, ... }`；按索引重建。
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return null;
    if (!keys.every((key) => /^\d+$/.test(key))) return null;
    const bytes = new Uint8Array(keys.length);
    for (const key of keys) bytes[Number(key)] = Number((value as Record<string, unknown>)[key]) & 0xff;
    return bytes;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 供 submit 路径在 Media import 后写稳定结果 metadata 的辅助。 */
export function resultFromMedia(
  metadata: MediaMetadata,
  extras?: {
    poster?: MediaMetadata;
    durationSeconds?: number;
    mediaKind?: BinaryModelType;
    motion?: TaskResultSummary["motion"];
    fps?: number;
    /** 多产物（图层拆分等）；单产物调用方不传，历史里也就不出现这个字段。 */
    outputs?: readonly TaskResultOutput[];
  }
): TaskResultSummary {
  const mediaKind = extras?.mediaKind ?? (metadata.contentType === "application/x-npz" ? "motion" :
    metadata.mediaKind === "video" || metadata.mediaKind === "audio" || metadata.mediaKind === "image"
      ? metadata.mediaKind
      : "image");
  if (mediaKind === "motion" && !isSomaMotionMetadata(extras?.motion)) {
    throw Object.assign(new Error("Generated motion requires canonical metadata"), { code: "motion-metadata-invalid" });
  }
  return {
    mediaKind,
    storageKey: metadata.storageKey,
    contentType: metadata.contentType,
    size: metadata.size,
    checksum: metadata.checksum,
    ...(extras?.motion ? { motion: extras.motion } : {}),
    ...(extras?.fps !== undefined ? { fps: extras.fps } : {}),
    ...(extras?.durationSeconds !== undefined ? { durationSeconds: extras.durationSeconds } : {}),
    ...(extras?.poster
      ? {
          poster: {
            storageKey: extras.poster.storageKey,
            contentType: extras.poster.contentType,
            size: extras.poster.size,
            checksum: extras.poster.checksum
          }
        }
      : {}),
    ...(extras?.outputs && extras.outputs.length > 1 ? { outputs: [...extras.outputs] } : {})
  };
}
