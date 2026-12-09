/**
 * Google AI Studio 参考图上传（Gemini Files API 断点上传，凭据不出插件）。
 *
 * 两步（<https://aistudio.google.com/docs/files>）：
 * 1. `POST {origin}/upload/v1beta/files`（`X-Goog-Upload-Protocol: resumable`、`start`）拿到响应头
 *    `x-goog-upload-url`；
 * 2. `POST {uploadUrl}`（`X-Goog-Upload-Offset: 0`、`upload, finalize`）上传原始字节，返回
 *    `{ file: { uri, mimeType } }`。
 *
 * 好处：本地存储用户无需配置 COS / 临时图床即可直接使用多图参考编辑，且任务账本只保存轻量 URI，
 * 不把十几张大图的 Base64 塞进 SQLite。
 */
import { assertPublicHttpsUrl } from "@woohaa3/provider-sdk";
import { AISTUDIO_FILES_UPLOAD_PATH, aiStudioOrigin } from "./shared.js";

export type AiStudioUploadInput = {
  origin: string;
  apiKey: string;
  bytes: Uint8Array;
  contentType: string;
  displayName?: string;
  /** 受控 fetch：用于可信 origin 上的初始化（以及同源上传）。 */
  apiFetch: typeof globalThis.fetch;
  /** 原始 fetch：用于跨主机但已校验过的公网 HTTPS 上传目标（绝不带 `x-goog-api-key`）。 */
  uploadFetch?: typeof globalThis.fetch;
};

export type AiStudioUploadResult = {
  uri: string;
  mimeType: string;
};

export async function uploadAiStudioReference(input: AiStudioUploadInput): Promise<AiStudioUploadResult> {
  const origin = aiStudioOrigin(input.origin);
  const contentType = normalizeImageMime(input.contentType);
  const startUrl = `${origin}${AISTUDIO_FILES_UPLOAD_PATH}`;

  const startResponse = await input.apiFetch(startUrl, {
    method: "POST",
    headers: {
      "x-goog-api-key": input.apiKey,
      "x-goog-upload-protocol": "resumable",
      "x-goog-upload-command": "start",
      "x-goog-upload-header-content-length": String(input.bytes.byteLength),
      "x-goog-upload-header-content-type": contentType,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      file: {
        display_name: input.displayName ?? "woohaa-reference-image"
      }
    })
  });
  if (!startResponse.ok) {
    throw new Error(`Google AI Studio Files 上传初始化失败（HTTP ${startResponse.status}）`);
  }

  const uploadUrlHeader = startResponse.headers.get("x-goog-upload-url")?.trim() ?? "";
  if (uploadUrlHeader === "") {
    throw new Error("Google AI Studio Files 上传初始化响应缺少 x-goog-upload-url");
  }

  const resolvedUploadUrl = new URL(uploadUrlHeader, `${origin}/`);
  const sameOrigin = resolvedUploadUrl.origin === new URL(`${origin}/`).origin;
  const targetFetch = sameOrigin
    ? input.apiFetch
    : (assertPublicHttpsUrl(resolvedUploadUrl.toString()), input.uploadFetch ?? input.apiFetch);

  // 显式拷贝到独立 Uint8Array：BodyInit 不接受共享缓冲视图。
  const payload = new Uint8Array(input.bytes);
  const uploadResponse = await targetFetch(resolvedUploadUrl.toString(), {
    method: "POST",
    headers: {
      "content-length": String(payload.byteLength),
      "x-goog-upload-offset": "0",
      "x-goog-upload-command": "upload, finalize"
    },
    body: payload
  });
  if (!uploadResponse.ok) {
    throw new Error(`Google AI Studio Files 参考图上传失败（HTTP ${uploadResponse.status}）`);
  }

  const json = (await uploadResponse.json()) as {
    file?: { uri?: unknown; mimeType?: unknown };
    uri?: unknown;
    mimeType?: unknown;
  } | null;
  const uri = typeof json?.file?.uri === "string"
    ? json.file.uri.trim()
    : typeof json?.uri === "string"
      ? json.uri.trim()
      : "";
  if (uri === "") {
    throw new Error("Google AI Studio Files 上传响应缺少 file.uri");
  }
  const mimeType = typeof json?.file?.mimeType === "string" && json.file.mimeType.trim() !== ""
    ? json.file.mimeType.trim()
    : typeof json?.mimeType === "string" && json.mimeType.trim() !== ""
      ? json.mimeType.trim()
      : contentType;

  return { uri, mimeType };
}

/** 判断一个 URL 是否为 Gemini Files API 的文件 URI（可直接传 `uri` 给 Interactions API）。 */
export function isAiStudioFileUri(value: string, origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (!/^\/v1(?:beta)?\/files\/[^/]+/i.test(parsed.pathname)) return false;
  const configuredOrigin = safeOrigin(origin);
  return parsed.origin === configuredOrigin || parsed.hostname === "generativelanguage.googleapis.com";
}

function normalizeImageMime(contentType: string): string {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime.startsWith("image/") ? mime : "image/png";
}

function safeOrigin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}
