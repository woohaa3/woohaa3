/**
 * Google AI Studio（Gemini API）Provider 的共享身份与端点常量。
 *
 * 生图基于官方推荐的 Interactions API（`POST /v1beta/interactions`，`Api-Revision: 2026-05-20`）；
 * 参考图支持 Gemini Files API 断点上传（`POST /upload/v1beta/files`）与内联 Base64，无需额外部署
 * 临时图床即可做多图编辑。本文件不含执行实现、网络或秘密。
 */
import type { ApplicationExtensionMetadata } from "@woohaa3/contracts";

export const AISTUDIO_PLUGIN_ID = "aistudio-provider";

export const AISTUDIO_PROVIDER_ID = "aistudio";

/** Google AI Studio / Gemini Developer API 默认域名。 */
export const DEFAULT_AISTUDIO_BASE_URL = "https://generativelanguage.googleapis.com";

/** Interactions API 同步生图与编辑入口。 */
export const AISTUDIO_INTERACTIONS_PATH = "/v1beta/interactions";

/** Interactions API 官方文档示例使用的修订头。 */
export const AISTUDIO_API_REVISION = "2026-05-20";

/** 模型列表入口（`GET /v1beta/models`，用于连通性测试与卡片对账）。 */
export const AISTUDIO_MODELS_PATH = "/v1beta/models";

/** Gemini Files API 断点上传入口（参考图直传 Google，免临时图床）。 */
export const AISTUDIO_FILES_UPLOAD_PATH = "/upload/v1beta/files";

export const AISTUDIO_PLUGIN_METADATA: ApplicationExtensionMetadata = {
  extensionId: AISTUDIO_PLUGIN_ID,
  name: "Google AI Studio Provider",
  description: "Google AI Studio（Gemini API）生图 Provider。填写 Gemini API Key 后可用 Nano Banana 3 / 2.1 / Pro 与 Gemini Flash Image 系列做文生图、多图参考编辑与原生透明背景生成。",
  version: "1.1.0",
  managementScope: "site",
  host: "backend",
  configSchema: { schemaId: "aistudio-provider-config", schemaVersion: 1 },
  dependencies: [],
  capabilities: [],
  defaultEnabled: true
};

/** 去掉末尾斜杠与误填的版本段，后续路径自己带 `/v1beta/...`。 */
export function aiStudioOrigin(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").replace(/\/v1(?:beta)?$/i, "");
}
