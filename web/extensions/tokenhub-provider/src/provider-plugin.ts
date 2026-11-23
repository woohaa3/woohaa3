/**
 * `woohaa3-provider-v1` 独立子进程入口：TokenHub Provider。
 *
 * 由 `woohaa3-cli` daemon 按需拉起，通过 stdio JSON-RPC 2.0 承接
 * `provider.manifest` / `provider.catalog` / `provider.submit` / `provider.status` / `provider.cancel`。
 */
import { adaptPptaskProviderToPlugin, createGuardedFetch, runProviderPluginStdio } from "@woohaa3/provider-sdk";
import { discoverTokenHubModels, tokenHubModelDefinitions } from "./discovery.js";
import { createTokenHubProvider } from "./provider.js";
import { DEFAULT_TOKENHUB_BASE_URL, TOKENHUB_PLUGIN_ID } from "./shared.js";

const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

function readConfig(config: Record<string, unknown>) {
  const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  const rawBase =
    typeof config.baseUrl === "string"
      ? config.baseUrl
      : typeof config.baseURL === "string"
        ? config.baseURL
        : DEFAULT_TOKENHUB_BASE_URL;
  const baseUrl = rawBase.trim() || DEFAULT_TOKENHUB_BASE_URL;
  return { apiKey, baseUrl };
}

runProviderPluginStdio(
  adaptPptaskProviderToPlugin({
    name: TOKENHUB_PLUGIN_ID,
    version: "1.1.0",
    description: "腾讯云 TokenHub 生成 Provider（文本 / 图片 / 视频）",
    capabilities: ["language", "image", "video", "catalog"],
    createProvider(config) {
      const { apiKey, baseUrl } = readConfig(config);
      if (!apiKey) throw new Error("TokenHub 缺少 API Key");
      return createTokenHubProvider({
        apiKey,
        baseURL: baseUrl,
        fetch: createGuardedFetch({
          baseUrl,
          maxBytes: DEFAULT_MAX_BYTES,
          timeoutMs: DEFAULT_TIMEOUT_MS,
          allowedContentTypes: ["image/", "audio/"]
        })
      } as never);
    },
    async discoverCatalog(config) {
      const { apiKey, baseUrl } = readConfig(config);
      if (!apiKey) return { models: [] };
      const discovered = await discoverTokenHubModels({ baseUrl, apiKey, timeoutMs: 15_000 });
      if (!discovered.ok) throw new Error(discovered.message);
      return {
        models: tokenHubModelDefinitions(discovered.models).map((m) => ({
          id: m.providerModelId,
          display_name: m.title ?? m.providerModelId,
          kind: m.modelType,
          modalities: [m.modelType]
        }))
      };
    }
  })
);
