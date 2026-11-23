/**
 * 把任意 `@sdppp/pptask` `PptaskProvider` 适配为 `woohaa3-provider-v1` 进程外插件定义。
 *
 * 复用各扩展已有的 `createXxxProvider(...)` 实现，不在插件里复制第二份 HTTP 协议代码：
 * - 异步模型（带 `doStart` / `doStatus`）：将上游 `operation` 编码进不透明 `turn_id`（`op:<base64url>`），
 *   即使 `woohaa3-cli` 重启并重新拉起插件子进程，`provider.status` 仍可直接解码继续轮询。
 * - 同步模型（仅 `doGenerate`）：`provider.submit` 立即返回 `running` 并在子进程内后台执行，
 *   避免长耗时生图/语音请求阻塞 `provider.submit` 60s RPC 超时；`provider.status` 轮询获取结果。
 * - 产物落盘：所有二进制字节（图像/音频/视频）写入 `stagingDir` 并以真实 MIME 列入 `artifacts[]`，
 *   同时写入 `pptask-result.json`（`application/vnd.woohaa3.pptask-result+json`）以便宿主零损耗还原
 *   `PptaskResult`（含 `providerMetadata` / URLs / `warnings` / `media`）。
 */
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  writeStagedArtifact,
  type ProviderPluginArtifactRef,
  type ProviderPluginDefinition,
  type ProviderPluginModelDesc,
  type ProviderPluginStatusResult,
  type ProviderPluginSubmitRequest,
  type ProviderPluginSubmitResult
} from "./stdio-plugin.js";

export const PPTASK_RESULT_MEDIA_TYPE = "application/vnd.woohaa3.pptask-result+json";
export const BYTES_BASE64_MARKER = "__woohaa3BytesBase64";
export const STAGED_FILE_MARKER = "__woohaa3StagedFile";

export type PptaskAdapterModelType = "language" | "image" | "video" | "audio" | "motion";

export type PptaskLikeModel = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  doGenerate?(options: any): PromiseLike<unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  doStart?(options: any, context?: { jobId: string }): PromiseLike<{ operation: unknown; warnings?: unknown[]; providerMetadata?: unknown }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  doStatus?(options: any): PromiseLike<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  doCancel?(options: any): PromiseLike<void>;
};

export type PptaskLikeProvider = {
  languageModel?: (modelId: string) => PptaskLikeModel;
  imageModel?: (modelId: string) => PptaskLikeModel;
  videoModel?: (modelId: string) => PptaskLikeModel;
  audioModel?: (modelId: string) => PptaskLikeModel;
  speechModel?: (modelId: string) => PptaskLikeModel;
  motionModel?: (modelId: string) => PptaskLikeModel;
};

/** 供流式视频 Provider（如 LiteLLM）把视频字节直接流式写入 `stagingDir`。 */
export type StagedVideoMediaWriter = {
  writeStream(input: {
    bytes: AsyncIterable<Uint8Array>;
    contentType: string;
    maxBytes?: number;
    signal?: AbortSignal;
    canvasId?: string;
  }): Promise<{
    storageKey: string;
    contentType: string;
    size: number;
    checksum: string;
    stagedFile: string;
  }>;
};

export type PptaskPluginAdapterOptions = {
  name: string;
  version: string;
  description?: string;
  capabilities?: string[];
  staticModels?: ProviderPluginModelDesc[];
  configSchema?: Record<string, unknown>;
  /** 根据 vault 注入后的 config 构造 `PptaskProvider`（支持可选 `stagingDir` 流式媒体写入）。 */
  createProvider: (
    config: Record<string, unknown>,
    runtime?: { stagingDir?: string; mediaWriter?: StagedVideoMediaWriter }
  ) => PptaskLikeProvider;
  /** 可选动态模型发现（用于 `provider.catalog`）。 */
  discoverCatalog?: (config: Record<string, unknown>) => Promise<{ models: ProviderPluginModelDesc[] }>;
};

type EncodedAsyncOp = {
  m: string;
  t: PptaskAdapterModelType;
  o: unknown;
};

type PendingSyncJob = {
  turnId: string;
  modelType: PptaskAdapterModelType;
  controller: AbortController;
  state: "running" | "succeeded" | "failed" | "cancelled";
  result?: unknown;
  error?: string;
  stagedArtifacts?: ProviderPluginArtifactRef[];
};

const OP_PREFIX = "op:";
const SYNC_PREFIX = "sync:";

function encodeAsyncOp(op: EncodedAsyncOp): string {
  return OP_PREFIX + Buffer.from(JSON.stringify(op), "utf8").toString("base64url");
}

function decodeAsyncOp(token: string): EncodedAsyncOp | null {
  if (!token.startsWith(OP_PREFIX)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(token.slice(OP_PREFIX.length), "base64url").toString("utf8")) as EncodedAsyncOp;
    if (parsed && typeof parsed.m === "string" && typeof parsed.t === "string") return parsed;
  } catch {
    return null;
  }
  return null;
}

export function encodeBytesForRpc(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { [BYTES_BASE64_MARKER]: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") };
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => encodeBytesForRpc(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "abortSignal" || typeof entry === "function" || entry === undefined) continue;
      out[key] = encodeBytesForRpc(entry);
    }
    return out;
  }
  return value;
}

export function decodeBytesFromRpc(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => decodeBytesFromRpc(item));
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj[BYTES_BASE64_MARKER] === "string" && Object.keys(obj).length === 1) {
      return new Uint8Array(Buffer.from(obj[BYTES_BASE64_MARKER] as string, "base64"));
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(obj)) {
      out[key] = decodeBytesFromRpc(entry);
    }
    return out;
  }
  return value;
}

function resolveModel(provider: PptaskLikeProvider, modelType: PptaskAdapterModelType, modelId: string): PptaskLikeModel {
  switch (modelType) {
    case "language":
      if (!provider.languageModel) throw new Error(`Provider 不支持 language 模型: ${modelId}`);
      return provider.languageModel(modelId);
    case "image":
      if (!provider.imageModel) throw new Error(`Provider 不支持 image 模型: ${modelId}`);
      return provider.imageModel(modelId);
    case "video":
      if (!provider.videoModel) throw new Error(`Provider 不支持 video 模型: ${modelId}`);
      return provider.videoModel(modelId);
    case "audio": {
      const factory = provider.audioModel ?? provider.speechModel;
      if (!factory) throw new Error(`Provider 不支持 audio 模型: ${modelId}`);
      return factory(modelId);
    }
    case "motion":
      if (!provider.motionModel) throw new Error(`Provider 不支持 motion 模型: ${modelId}`);
      return provider.motionModel(modelId);
  }
}

function extensionForMediaType(mediaType: string, fallback: string): string {
  const lower = mediaType.toLowerCase();
  if (lower.includes("png")) return ".png";
  if (lower.includes("jpeg") || lower.includes("jpg")) return ".jpg";
  if (lower.includes("webp")) return ".webp";
  if (lower.includes("gif")) return ".gif";
  if (lower.includes("mp4")) return ".mp4";
  if (lower.includes("webm")) return ".webm";
  if (lower.includes("mpeg") || lower.includes("mp3")) return ".mp3";
  if (lower.includes("wav")) return ".wav";
  if (lower.includes("ogg")) return ".ogg";
  if (lower.includes("flac")) return ".flac";
  return fallback;
}

function defaultMediaTypeForModel(modelType: PptaskAdapterModelType): string {
  switch (modelType) {
    case "image":
      return "image/png";
    case "video":
      return "video/mp4";
    case "audio":
      return "audio/mpeg";
    default:
      return "application/octet-stream";
  }
}

function inferImageMediaType(bytes: Uint8Array): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45) {
    return "image/webp";
  }
  return "image/png";
}

function createStagingMediaWriter(stagingDir: string, collected: ProviderPluginArtifactRef[]): StagedVideoMediaWriter {
  let index = 0;
  return {
    async writeStream(input) {
      await mkdir(stagingDir, { recursive: true });
      const ext = extensionForMediaType(input.contentType, ".mp4");
      const filename = `stream-${index++}${ext}`;
      const absPath = path.join(stagingDir, filename);
      const hash = createHash("sha256");
      let totalBytes = 0;
      const out = createWriteStream(absPath);
      try {
        for await (const chunk of input.bytes) {
          if (input.signal?.aborted) throw new Error("aborted");
          totalBytes += chunk.byteLength;
          if (input.maxBytes && totalBytes > input.maxBytes) {
            throw new Error(`media stream exceeds maxBytes (${input.maxBytes})`);
          }
          hash.update(chunk);
          if (!out.write(chunk)) {
            await new Promise<void>((resolve, reject) => {
              out.once("drain", resolve);
              out.once("error", reject);
            });
          }
        }
        await new Promise<void>((resolve, reject) => {
          out.end((err?: Error | null) => (err ? reject(err) : resolve()));
        });
      } catch (err) {
        out.destroy();
        throw err;
      }
      const checksum = `sha256:${hash.digest("hex")}`;
      const info = await stat(absPath);
      collected.push({
        path: filename,
        media_type: input.contentType,
        size: info.size,
        checksum
      });
      return {
        storageKey: `staged:${filename}`,
        contentType: input.contentType,
        size: info.size,
        checksum,
        stagedFile: filename
      };
    }
  };
}

async function stageCompletedResult(
  stagingDir: string,
  modelType: PptaskAdapterModelType,
  rawResult: unknown,
  preStaged: ProviderPluginArtifactRef[] = []
): Promise<ProviderPluginArtifactRef[]> {
  const artifacts: ProviderPluginArtifactRef[] = [...preStaged];

  const stageBinary = async (bytes: Uint8Array, mediaType: string): Promise<Record<string, unknown>> => {
    const ext = extensionForMediaType(mediaType, ".bin").replace(/^\.+/, "");
    const ref = writeStagedArtifact(stagingDir, bytes, mediaType, ext);
    artifacts.push(ref);
    return { [STAGED_FILE_MARKER]: ref.path, mediaType };
  };

  const materializeField = async (value: unknown, keyHint?: string): Promise<unknown> => {
    if (value instanceof Uint8Array) {
      const mediaType = modelType === "image" ? inferImageMediaType(value) : defaultMediaTypeForModel(modelType);
      return stageBinary(value, mediaType);
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (Array.isArray(value)) {
      if (keyHint === "images") {
        const out = [];
        for (const item of value) {
          if (item instanceof Uint8Array) {
            out.push(await stageBinary(item, inferImageMediaType(item)));
          } else if (typeof item === "string" && !/^https?:\/\//i.test(item)) {
            const raw = item.startsWith("data:") ? item.slice(item.indexOf(",") + 1) : item;
            const bytes = new Uint8Array(Buffer.from(raw, "base64"));
            out.push(await stageBinary(bytes, inferImageMediaType(bytes)));
          } else {
            out.push(item);
          }
        }
        return out;
      }
      const out = [];
      for (const item of value) {
        out.push(await materializeField(item));
      }
      return out;
    }
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      if (keyHint === "audio" && typeof obj.data === "string" && obj.type === "base64") {
        const bytes = new Uint8Array(Buffer.from(obj.data, "base64"));
        const mediaType = typeof obj.mediaType === "string" ? obj.mediaType : "audio/mpeg";
        return { type: "base64", mediaType, data: await stageBinary(bytes, mediaType) };
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v === undefined || typeof v === "function") continue;
        if (k === "audio" && typeof v === "string" && !/^https?:\/\//i.test(v)) {
          const bytes = new Uint8Array(Buffer.from(v, "base64"));
          out[k] = await stageBinary(bytes, "audio/mpeg");
          continue;
        }
        if (k === "audios" && Array.isArray(v)) {
          const audiosOut = [];
          for (const item of v) {
            if (item && typeof item === "object" && (item as Record<string, unknown>).type === "base64" && typeof (item as Record<string, unknown>).data === "string") {
              const rec = item as Record<string, unknown>;
              const bytes = new Uint8Array(Buffer.from(rec.data as string, "base64"));
              const mediaType = typeof rec.mediaType === "string" ? rec.mediaType : "audio/mpeg";
              audiosOut.push({ type: "base64", mediaType, data: await stageBinary(bytes, mediaType) });
            } else {
              audiosOut.push(item);
            }
          }
          out[k] = audiosOut;
          continue;
        }
        out[k] = await materializeField(v, k);
      }
      return out;
    }
    return value;
  };

  const envelope = await materializeField(rawResult);
  const jsonBytes = new Uint8Array(Buffer.from(JSON.stringify({ modelType, result: envelope }), "utf8"));
  const envelopeRef = writeStagedArtifact(stagingDir, jsonBytes, PPTASK_RESULT_MEDIA_TYPE, "json");
  artifacts.push(envelopeRef);
  return artifacts;
}

export function adaptPptaskProviderToPlugin(options: PptaskPluginAdapterOptions): ProviderPluginDefinition {
  const syncJobs = new Map<string, PendingSyncJob>();

  return {
    name: options.name,
    version: options.version,
    models: options.staticModels ?? [],
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),

    async catalog(config) {
      if (options.discoverCatalog) {
        return options.discoverCatalog(config);
      }
      return { models: options.staticModels ?? [] };
    },

    async submit(config: Record<string, unknown>, request: ProviderPluginSubmitRequest): Promise<ProviderPluginSubmitResult> {
      const input = (request.input && typeof request.input === "object" ? request.input : {}) as Record<string, unknown>;
      const modelType = (typeof input.modelType === "string" ? input.modelType : "image") as PptaskAdapterModelType;
      const rawOptions = (input.options && typeof input.options === "object" ? input.options : input) as Record<string, unknown>;
      const decodedOptions = decodeBytesFromRpc(rawOptions) as Record<string, unknown>;
      const provider = options.createProvider(config);
      const model = resolveModel(provider, modelType, request.model);

      if (typeof model.doStart === "function" && typeof model.doStatus === "function") {
        const started = await model.doStart(decodedOptions, { jobId: request.turn_id ?? randomUUID() });
        const turnId = encodeAsyncOp({
          m: request.model,
          t: modelType,
          o: started.operation
        });
        return { turn_id: turnId, status: "running" };
      }

      if (typeof model.doGenerate !== "function") {
        throw new Error(`模型 ${request.model}（${modelType}）既未提供 doStart 也未提供 doGenerate`);
      }

      const turnId = SYNC_PREFIX + (request.turn_id?.trim() || randomUUID());
      const controller = new AbortController();
      const job: PendingSyncJob = {
        turnId,
        modelType,
        controller,
        state: "running"
      };
      syncJobs.set(turnId, job);

      void Promise.resolve()
        .then(() => model.doGenerate!({ ...decodedOptions, abortSignal: controller.signal }))
        .then(
          (result) => {
            if (job.state === "running") {
              job.state = "succeeded";
              job.result = result;
            }
          },
          (error) => {
            if (job.state === "running") {
              job.state = controller.signal.aborted ? "cancelled" : "failed";
              job.error = error instanceof Error ? error.message : String(error);
            }
          }
        );

      return { turn_id: turnId, status: "running" };
    },

    async status(config: Record<string, unknown>, operation: string, stagingDir: string): Promise<ProviderPluginStatusResult> {
      const asyncOp = decodeAsyncOp(operation);
      if (asyncOp) {
        const preStaged: ProviderPluginArtifactRef[] = [];
        const mediaWriter = createStagingMediaWriter(stagingDir, preStaged);
        const provider = options.createProvider(config, { stagingDir, mediaWriter });
        const model = resolveModel(provider, asyncOp.t, asyncOp.m);
        if (typeof model.doStatus !== "function") {
          return { turn_id: operation, status: "failed", error: `模型 ${asyncOp.m} 不支持 doStatus` };
        }
        const st = await model.doStatus({ operation: asyncOp.o });
        const statusFlag = st.status;
        if (statusFlag === "pending" || statusFlag === "queued" || statusFlag === "running") {
          return {
            turn_id: operation,
            status: "running",
            ...(typeof st.phase === "string" ? { message: st.phase } : {})
          };
        }
        if (statusFlag === "error" || statusFlag === "failed") {
          return {
            turn_id: operation,
            status: "failed",
            error: typeof st.error === "string" ? st.error : "上游任务执行失败"
          };
        }
        if (statusFlag === "completed") {
          const { status: _ignored, ...rest } = st;
          const artifacts = await stageCompletedResult(stagingDir, asyncOp.t, rest, preStaged);
          return {
            turn_id: operation,
            status: "succeeded",
            artifacts
          };
        }
        return { turn_id: operation, status: "running" };
      }

      const job = syncJobs.get(operation);
      if (!job) {
        return {
          turn_id: operation,
          status: "failed",
          error: `同步任务不存在或已随进程重启失效: ${operation}`
        };
      }
      if (job.state === "running") {
        return { turn_id: operation, status: "running" };
      }
      if (job.state === "cancelled") {
        syncJobs.delete(operation);
        return { turn_id: operation, status: "cancelled" };
      }
      if (job.state === "failed") {
        const err = job.error ?? "任务执行失败";
        syncJobs.delete(operation);
        return { turn_id: operation, status: "failed", error: err };
      }
      if (!job.stagedArtifacts) {
        job.stagedArtifacts = await stageCompletedResult(stagingDir, job.modelType, job.result);
      }
      const artifacts = job.stagedArtifacts;
      syncJobs.delete(operation);
      return {
        turn_id: operation,
        status: "succeeded",
        artifacts
      };
    },

    async cancel(config: Record<string, unknown>, operation: string) {
      const asyncOp = decodeAsyncOp(operation);
      if (asyncOp) {
        const provider = options.createProvider(config);
        const model = resolveModel(provider, asyncOp.t, asyncOp.m);
        if (typeof model.doCancel === "function") {
          await model.doCancel({ operation: asyncOp.o });
        }
        return { cancelled: true };
      }
      const job = syncJobs.get(operation);
      if (job) {
        job.state = "cancelled";
        job.controller.abort();
        return { cancelled: true };
      }
      return { cancelled: false };
    }
  };
}
