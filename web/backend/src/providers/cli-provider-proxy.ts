/**
 * 宿主侧 `woohaa3-cli` 媒体 Provider 代理（`woohaa3-provider-v1`）。
 *
 * 把 `woohaa3-cli` daemon 托管的进程外 Provider 插件包装成标准 `@sdppp/pptask` `PptaskProvider`，
 * 让 `task-service` 的队列、租约、历史、画布回执与 `MediaService` 持久化链路零改动运行在
 * `woohaa3-cli` 底座之上：
 * - 密钥零经 IPC：只传 `credentialId`（站点 `provider:<id>` 或个人 `serviceConnectionId`）与非密配置，
 *   由 `woohaa3-cli` 从加密 SQLite 金库解封注入子进程。
 * - 产物落盘与回流：从 `stagingDir` 还原 `pptask-result.json` 与二进制媒体字节（或流式导入视频）。
 */
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  createPptaskProvider,
  type PptaskDescription,
  type PptaskModelType,
  type PptaskProvider
} from "@sdppp/pptask";
import type { MediaMetadata } from "@woohaa3/contracts";
import {
  PPTASK_RESULT_MEDIA_TYPE,
  STAGED_FILE_MARKER,
  encodeBytesForRpc
} from "@woohaa3/provider-sdk";
import type { AgentRuntimeClient } from "../agent-terminals/client.js";

export type CliProviderRpcClient = Pick<
  AgentRuntimeClient,
  "providerList" | "providerSubmit" | "providerStatus" | "providerCancel" | "credentialsGet"
>;

export type CliProxyProviderOptions = {
  providerId: string;
  extensionId: string;
  client: CliProviderRpcClient;
  /** `woohaa3-cli` 金库凭据 id（缺省 `provider:<providerId>`）。 */
  credentialId?: string;
  /** 非密配置（如 `baseUrl`），严禁传明文 `apiKey`。 */
  nonSecretConfig?: Record<string, unknown>;
  describeModel?: (modelId: string, modelType: PptaskModelType) => PptaskDescription | undefined;
  /** 流式视频产物写入宿主 `MediaService`（如 LiteLLM `staged:<file>`）。 */
  ingestStagedStream?: (input: {
    filePath: string;
    contentType: string;
    canvasId?: string;
  }) => Promise<MediaMetadata>;
  pollIntervalMs?: number;
};

type ProxyOperation = {
  provider: string;
  turnId: string;
  jobId: string;
  modelType: PptaskModelType;
  canvasId?: string;
};

type RawArtifactRef = {
  path?: string;
  media_type?: string;
  size?: number;
  checksum?: string;
};

function safeResolveStaged(stagingDir: string, relPath: string): string {
  const root = path.resolve(stagingDir);
  const resolved = path.resolve(root, relPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`非法产物路径（越界 stagingDir）：${relPath}`);
  }
  return resolved;
}

async function rehydrateValue(
  value: unknown,
  stagingDir: string,
  ingestStagedStream: CliProxyProviderOptions["ingestStagedStream"],
  canvasId?: string,
  parentKey?: string
): Promise<unknown> {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      out.push(await rehydrateValue(item, stagingDir, ingestStagedStream, canvasId, parentKey));
    }
    return out;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj[STAGED_FILE_MARKER] === "string") {
      const fullPath = safeResolveStaged(stagingDir, obj[STAGED_FILE_MARKER] as string);
      const buf = await readFile(fullPath);
      if (parentKey === "data") {
        return buf.toString("base64");
      }
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    // 流式视频媒体引用（如 LiteLLM `storageKey: "staged:<filename>"`）直接流式导入 MediaService
    if (
      parentKey === "media" &&
      typeof obj.storageKey === "string" &&
      obj.storageKey.startsWith("staged:") &&
      ingestStagedStream
    ) {
      const rel = obj.storageKey.slice("staged:".length);
      const fullPath = safeResolveStaged(stagingDir, rel);
      const contentType = typeof obj.contentType === "string" ? obj.contentType : "video/mp4";
      return ingestStagedStream({ filePath: fullPath, contentType, ...(canvasId ? { canvasId } : {}) });
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === "timestamp" && typeof v === "string") {
        const dt = new Date(v);
        out[k] = Number.isNaN(dt.getTime()) ? v : dt;
        continue;
      }
      out[k] = await rehydrateValue(v, stagingDir, ingestStagedStream, canvasId, k);
    }
    return out;
  }
  return value;
}

async function materializeStatusResult(
  raw: Record<string, unknown>,
  op: ProxyOperation,
  ingestStagedStream: CliProxyProviderOptions["ingestStagedStream"]
): Promise<Record<string, unknown>> {
  const stagingDir =
    typeof raw.stagingDir === "string"
      ? raw.stagingDir
      : typeof raw.staging_dir === "string"
        ? raw.staging_dir
        : "";
  const artifacts = Array.isArray(raw.artifacts) ? (raw.artifacts as RawArtifactRef[]) : [];
  const envelopeRef = artifacts.find(
    (item) => item?.media_type === PPTASK_RESULT_MEDIA_TYPE && typeof item.path === "string"
  );
  if (envelopeRef?.path && stagingDir) {
    const envPath = safeResolveStaged(stagingDir, envelopeRef.path);
    const parsed = JSON.parse(await readFile(envPath, "utf8")) as { result?: Record<string, unknown> };
    const hydrated = (await rehydrateValue(
      parsed.result ?? {},
      stagingDir,
      ingestStagedStream,
      op.canvasId
    )) as Record<string, unknown>;
    return hydrated;
  }

  // 兜底：若第三方插件只返回裸文件 artifacts（无 pptask-result.json），按模型类型装配标准结果。
  if (op.modelType === "image" && stagingDir) {
    const images: Uint8Array[] = [];
    for (const ref of artifacts) {
      if (typeof ref.path !== "string" || !ref.media_type?.startsWith("image/")) continue;
      const buf = await readFile(safeResolveStaged(stagingDir, ref.path));
      images.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    }
    return { images, warnings: [], response: { timestamp: new Date(), modelId: op.provider, headers: undefined } };
  }
  if (op.modelType === "audio" && stagingDir) {
    const first = artifacts.find((ref) => typeof ref.path === "string" && ref.media_type?.startsWith("audio/"));
    if (first?.path) {
      const buf = await readFile(safeResolveStaged(stagingDir, first.path));
      return {
        audio: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        warnings: [],
        response: { timestamp: new Date(), modelId: op.provider, headers: undefined }
      };
    }
  }
  return { warnings: [], response: { timestamp: new Date(), modelId: op.provider, headers: undefined } };
}

export function createCliProxyPptaskProvider(options: CliProxyProviderOptions): PptaskProvider {
  const credentialId = options.credentialId ?? `provider:${options.providerId}`;
  const cleanConfig = sanitizeNonSecretConfig(options.nonSecretConfig);

  const makeModelOps = (modelId: string, modelType: PptaskModelType) => ({
    async doStart(callOptions: Record<string, unknown>, context?: { jobId: string }) {
      if (!options.client.providerSubmit) {
        throw new Error("woohaa3-cli 客户端不支持 provider.submit");
      }
      const canvasId = extractCanvasId(callOptions);
      const jobId = context?.jobId ?? `${options.providerId}:${Date.now()}`;
      const submitted = await options.client.providerSubmit({
        provider: options.extensionId,
        jobId,
        credentialId,
        ...(cleanConfig ? { config: cleanConfig } : {}),
        request: {
          model: modelId,
          kind: "generation",
          turn_id: jobId,
          input: {
            modelType,
            options: encodeBytesForRpc(callOptions)
          }
        }
      });
      const turnId =
        typeof submitted.turn_id === "string"
          ? submitted.turn_id
          : typeof submitted.turnId === "string"
            ? submitted.turnId
            : jobId;
      const operation: ProxyOperation = {
        provider: options.extensionId,
        turnId,
        jobId,
        modelType,
        ...(canvasId ? { canvasId } : {})
      };
      return {
        operation,
        warnings: [],
        response: { timestamp: new Date(), modelId, headers: undefined }
      };
    },

    async doStatus({ operation }: { operation: unknown }) {
      if (!options.client.providerStatus) {
        throw new Error("woohaa3-cli 客户端不支持 provider.status");
      }
      const op = operation as ProxyOperation;
      const status = await options.client.providerStatus({
        provider: op.provider,
        jobId: op.jobId,
        operation: op.turnId,
        credentialId,
        ...(cleanConfig ? { config: cleanConfig } : {})
      });
      const state = typeof status.status === "string" ? status.status.toLowerCase() : "running";
      if (state === "queued" || state === "running" || state === "pending") {
        return {
          status: "pending" as const,
          phase: state === "queued" ? ("queued" as const) : ("running" as const),
          ...(typeof status.progress === "number" ? { progress: status.progress } : {})
        };
      }
      if (state === "failed" || state === "error" || state === "cancelled") {
        const message =
          typeof status.error === "string" && status.error.trim()
            ? status.error
            : typeof status.message === "string" && status.message.trim()
              ? status.message
              : state === "cancelled"
                ? "任务已取消"
                : "Provider 任务执行失败";
        return { status: "error" as const, error: message };
      }
      const materialized = await materializeStatusResult(status, op, options.ingestStagedStream);
      return {
        status: "completed" as const,
        ...materialized
      };
    },

    async doCancel({ operation }: { operation: unknown }) {
      if (!options.client.providerCancel) return;
      const op = operation as ProxyOperation;
      await options.client
        .providerCancel({
          provider: op.provider,
          operation: op.turnId,
          credentialId,
          ...(cleanConfig ? { config: cleanConfig } : {})
        })
        .catch(() => undefined);
    },

    ...(options.describeModel
      ? {
          doDescribe: async () => {
            const desc = options.describeModel!(modelId, modelType);
            if (!desc) {
              return { providerId: options.providerId, modelId, modelType, title: modelId };
            }
            return desc;
          }
        }
      : {})
  });

  return createPptaskProvider({
    providerId: options.providerId,
    pollIntervalMs: options.pollIntervalMs ?? 800,
    languageModel: (modelId) => ({
      supportedUrls: {},
      ...makeModelOps(modelId, "language")
    }) as never,
    imageModel: (modelId) => ({
      maxImagesPerCall: undefined,
      ...makeModelOps(modelId, "image")
    }) as never,
    videoModel: (modelId) => ({
      maxVideosPerCall: 1,
      ...makeModelOps(modelId, "video")
    }) as never,
    audioModel: (modelId) => makeModelOps(modelId, "audio") as never
  });
}

function sanitizeNonSecretConfig(config: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!config) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(config)) {
    const lower = k.toLowerCase();
    if (lower.includes("apikey") || lower.includes("api_key") || lower.includes("secret") || lower.includes("token")) {
      continue;
    }
    if (v !== undefined) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractCanvasId(callOptions: Record<string, unknown>): string | undefined {
  const po = callOptions.providerOptions;
  if (!po || typeof po !== "object") return undefined;
  for (const section of Object.values(po as Record<string, unknown>)) {
    if (section && typeof section === "object" && typeof (section as Record<string, unknown>).canvasId === "string") {
      return (section as Record<string, string>).canvasId;
    }
  }
  return undefined;
}

export function createFileStreamMediaIngester(writeStream: (input: {
  bytes: AsyncIterable<Uint8Array>;
  contentType: string;
  canvasId?: string;
}) => Promise<MediaMetadata>): NonNullable<CliProxyProviderOptions["ingestStagedStream"]> {
  return async ({ filePath, contentType, canvasId }) => {
    const stream = createReadStream(filePath);
    async function* chunks(): AsyncIterable<Uint8Array> {
      for await (const chunk of stream) {
        yield chunk instanceof Uint8Array ? chunk : new Uint8Array(Buffer.from(chunk));
      }
    }
    return writeStream({
      bytes: chunks(),
      contentType,
      ...(canvasId ? { canvasId } : {})
    });
  };
}

/**
 * 发现 `woohaa3-cli` 已装载的 `woohaa3-provider-v1` 插件集合（带短 TTL 缓存，支持新插件重载）。
 */
export type CliProviderDiscovery = {
  /** 返回当前已知的插件列表（按 extensionId 与 short providerId 均可命中）。 */
  hasPlugin(extensionId: string, providerId?: string): boolean;
  /** 刷新已发现插件列表（不抛异常，CLI 不可达时静默保持空集合）。 */
  refresh(): Promise<void>;
};

export function createCliProviderDiscovery(
  client: Pick<AgentRuntimeClient, "providerList"> | null | undefined,
  ttlMs = 30_000
): CliProviderDiscovery {
  const known = new Set<string>();
  let lastRefreshedAt = 0;
  let inflight: Promise<void> | null = null;

  const refresh = async () => {
    if (!client?.providerList) return;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const res = await client.providerList!();
        known.clear();
        for (const p of res.providers ?? []) {
          const rec = p as Record<string, unknown>;
          for (const key of ["extensionId", "extension_id", "providerId", "provider_id"]) {
            const val = rec[key];
            if (typeof val === "string" && val.trim()) known.add(val.trim());
          }
          const prefix = typeof rec.configPrefix === "string" ? rec.configPrefix : typeof rec.config_prefix === "string" ? rec.config_prefix : "";
          if (prefix.startsWith("providers.")) {
            known.add(prefix.slice("providers.".length));
          }
        }
        lastRefreshedAt = Date.now();
      } catch {
        // CLI 未启动或暂不可达时不阻断宿主启动
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };

  return {
    hasPlugin(extensionId, providerId) {
      if (Date.now() - lastRefreshedAt > ttlMs && !inflight) {
        void refresh();
      }
      if (known.has(extensionId)) return true;
      if (providerId && known.has(providerId)) return true;
      return false;
    },
    refresh
  };
}
