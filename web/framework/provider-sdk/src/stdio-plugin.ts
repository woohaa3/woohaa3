/**
 * `woohaa3-provider-v1` stdio JSON-RPC 2.0 薄插件运行时。
 *
 * 让现有 Node Provider 扩展（TokenHub / RunningHub / Cephalon / LiteLLM / Ark 等）只需写 ~20 行
 * 入口即可作为 `woohaa3-cli` 托管的独立进程运行，不重复实现 JSONL 协议帧、staging 落盘校验或错误编码。
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

export const PROVIDER_PROTOCOL_V1 = "woohaa3-provider-v1" as const;

export type ProviderPluginModelDesc = {
  id: string;
  display_name?: string;
  kind?: string;
  modalities?: string[];
  capabilities?: string[];
};

export type ProviderPluginArtifactRef = {
  path: string;
  media_type: string;
  size: number;
  checksum: string;
};

export type ProviderPluginSubmitRequest = {
  model: string;
  kind?: string;
  input?: Record<string, unknown>;
  session_id?: string;
  turn_id?: string;
  idempotency_key?: string;
  staging_dir?: string;
};

export type ProviderPluginSubmitResult = {
  turn_id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "unknown";
  external_job_id?: string;
  message?: string;
  artifacts?: ProviderPluginArtifactRef[];
};

export type ProviderPluginStatusResult = {
  turn_id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "unknown";
  progress?: number;
  message?: string;
  error?: string;
  artifacts?: ProviderPluginArtifactRef[];
};

export type ProviderPluginDefinition = {
  name: string;
  version: string;
  capabilities?: string[];
  models?: ProviderPluginModelDesc[];
  catalog?: (config: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  submit: (
    config: Record<string, unknown>,
    request: ProviderPluginSubmitRequest
  ) => Promise<ProviderPluginSubmitResult> | ProviderPluginSubmitResult;
  status: (
    config: Record<string, unknown>,
    operation: string,
    stagingDir: string
  ) => Promise<ProviderPluginStatusResult> | ProviderPluginStatusResult;
  cancel?: (
    config: Record<string, unknown>,
    operation: string
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
};

type JsonRpcRequestFrame = {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
};

type JsonRpcResponseFrame =
  | { jsonrpc: "2.0"; id: string | number; result: unknown }
  | { jsonrpc: "2.0"; id: string | number; error: { code: number; message: string; data?: unknown } };

/**
 * 将产物字节安全写入 `stagingDir` 下并返回带 `sha256:` 校验和的 `ProviderPluginArtifactRef`。
 */
export function writeStagedArtifact(
  stagingDir: string,
  bytes: Uint8Array,
  mediaType: string,
  extension?: string
): ProviderPluginArtifactRef {
  fs.mkdirSync(stagingDir, { recursive: true });
  const ext = (extension ?? inferExtension(mediaType)).replace(/^\.+/, "") || "bin";
  const filename = `artifact-${randomUUID().slice(0, 12)}.${ext}`;
  const fullPath = path.join(stagingDir, filename);
  fs.writeFileSync(fullPath, bytes);
  const sha = createHash("sha256").update(bytes).digest("hex");
  return {
    path: filename,
    media_type: mediaType,
    size: bytes.byteLength,
    checksum: `sha256:${sha}`
  };
}

function inferExtension(mediaType: string): string {
  const lower = mediaType.toLowerCase();
  if (lower.includes("png")) return "png";
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  if (lower.includes("mp4")) return "mp4";
  if (lower.includes("webm")) return "webm";
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  if (lower.includes("wav")) return "wav";
  return "bin";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function errorResponse(id: string | number, code: number, message: string, data?: unknown): JsonRpcResponseFrame {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) }
  };
}

/**
 * 处理单帧 `woohaa3-provider-v1` JSON-RPC 2.0 请求（便于单元测试与 stdio 循环复用）。
 */
export async function handleProviderPluginMessage(
  plugin: ProviderPluginDefinition,
  rawLine: string
): Promise<JsonRpcResponseFrame | null> {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  let frame: JsonRpcRequestFrame;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return errorResponse(0, -32600, "invalid request frame");
    }
    frame = parsed as JsonRpcRequestFrame;
  } catch (err) {
    return errorResponse(0, -32700, `parse error: ${err instanceof Error ? err.message : String(err)}`);
  }

  const id = frame.id ?? 0;
  const method = typeof frame.method === "string" ? frame.method.trim() : "";
  if (frame.jsonrpc !== "2.0" || !method) {
    return errorResponse(id, -32600, "invalid jsonrpc 2.0 request");
  }

  const params = asRecord(frame.params);
  const config = asRecord(params.config);

  try {
    switch (method) {
      case "provider.manifest": {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocol: PROVIDER_PROTOCOL_V1,
            name: plugin.name,
            version: plugin.version,
            models: (plugin.models ?? []).map((m) => ({
              id: m.id,
              display_name: m.display_name ?? m.id,
              ...(m.modalities ? { modalities: m.modalities } : m.kind ? { modalities: [m.kind] } : {})
            })),
            capabilities: plugin.capabilities ?? []
          }
        };
      }
      case "provider.catalog": {
        if (plugin.catalog) {
          return { jsonrpc: "2.0", id, result: await plugin.catalog(config) };
        }
        return {
          jsonrpc: "2.0",
          id,
          result: { models: plugin.models ?? [] }
        };
      }
      case "provider.submit": {
        const request = asRecord(params.request) as unknown as ProviderPluginSubmitRequest;
        if (!request.model || typeof request.model !== "string") {
          return errorResponse(id, -32602, "request.model is required");
        }
        const submitted = await plugin.submit(config, request);
        return { jsonrpc: "2.0", id, result: submitted };
      }
      case "provider.status": {
        const operation = typeof params.operation === "string" ? params.operation.trim() : "";
        const stagingDir =
          typeof params.staging_dir === "string"
            ? params.staging_dir
            : typeof params.stagingDir === "string"
              ? params.stagingDir
              : "";
        if (!operation) return errorResponse(id, -32602, "operation is required");
        const status = await plugin.status(config, operation, stagingDir);
        return { jsonrpc: "2.0", id, result: status };
      }
      case "provider.cancel": {
        const operation = typeof params.operation === "string" ? params.operation.trim() : "";
        if (!operation) return errorResponse(id, -32602, "operation is required");
        if (plugin.cancel) {
          return { jsonrpc: "2.0", id, result: await plugin.cancel(config, operation) };
        }
        return { jsonrpc: "2.0", id, result: { cancelled: true, operation } };
      }
      default:
        return errorResponse(id, -32601, `method not found: ${method}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code =
      err && typeof err === "object" && "rpcCode" in err && typeof (err as { rpcCode?: unknown }).rpcCode === "number"
        ? (err as { rpcCode: number }).rpcCode
        : -32000;
    const retryable =
      err && typeof err === "object" && "retryable" in err && typeof (err as { retryable?: unknown }).retryable === "boolean"
        ? (err as { retryable: boolean }).retryable
        : undefined;
    const httpStatus =
      err && typeof err === "object" && "status" in err && typeof (err as { status?: unknown }).status === "number"
        ? (err as { status: number }).status
        : undefined;
    return errorResponse(
      id,
      code,
      message,
      retryable !== undefined || httpStatus !== undefined
        ? { ...(retryable !== undefined ? { retryable } : {}), ...(httpStatus !== undefined ? { httpStatus } : {}) }
        : undefined
    );
  }
}

/**
 * 启动 `woohaa3-provider-v1` stdio JSONL 服务循环。
 * stdout 专用于协议帧；所有诊断日志必须走 stderr。
 */
export function runProviderPluginStdio(
  plugin: ProviderPluginDefinition,
  streams: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {}
): void {
  const input = streams.input ?? process.stdin;
  const output = streams.output ?? process.stdout;
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  output.on("error", () => {
    // 父进程关闭管道时静默退出，不把 EPIPE 变成未捕获异常。
  });
  let chain = Promise.resolve();
  rl.on("line", (line) => {
    chain = chain.then(async () => {
      const response = await handleProviderPluginMessage(plugin, line);
      if (response) {
        output.write(`${JSON.stringify(response)}\n`);
      }
    });
  });
}
