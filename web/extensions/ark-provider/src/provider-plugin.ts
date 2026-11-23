/**
 * `woohaa3-provider-v1` 独立子进程入口：Ark（火山方舟）Provider。
 */
import { adaptPptaskProviderToPlugin, runProviderPluginStdio } from "@woohaa3/provider-sdk";
import { createArkRegistration } from "./backend.js";
import { ARK_DEFAULT_BASE_URL, ARK_PLUGIN_ID, arkModelDefinitions, endpointsFromConfig } from "./shared.js";
import { resolveArkAssetConfig } from "./assets.js";

function readConfig(config: Record<string, unknown>) {
  const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  const rawBase =
    typeof config.baseUrl === "string"
      ? config.baseUrl
      : typeof config.baseURL === "string"
        ? config.baseURL
        : ARK_DEFAULT_BASE_URL;
  const baseUrl = rawBase.trim() || ARK_DEFAULT_BASE_URL;
  const { endpoints } = endpointsFromConfig(config as never);
  const assets = resolveArkAssetConfig(config as never, {
    ...(typeof config.assetAccessKeyId === "string" ? { accessKeyId: config.assetAccessKeyId } : {}),
    ...(typeof config.assetSecretAccessKey === "string" ? { secretAccessKey: config.assetSecretAccessKey } : {})
  });
  return { apiKey, baseUrl, endpoints, assets };
}

runProviderPluginStdio(
  adaptPptaskProviderToPlugin({
    name: ARK_PLUGIN_ID,
    version: "1.2.0",
    description: "Ark（火山方舟）文本、图片与视频生成 Provider",
    capabilities: ["language", "image", "video", "catalog"],
    staticModels: arkModelDefinitions({}).map((m) => ({
      id: m.providerModelId,
      display_name: m.title ?? m.providerModelId,
      kind: m.modelType,
      modalities: [m.modelType]
    })),
    createProvider(config) {
      const { apiKey, baseUrl, endpoints, assets } = readConfig(config);
      if (!apiKey) throw new Error("Ark 缺少 API Key");
      const reg = createArkRegistration({ apiKey, baseUrl, endpoints, ...(assets ? { assets } : {}) });
      if (!reg.provider) throw new Error("Ark Provider 未就绪");
      return reg.provider;
    },
    async discoverCatalog(config) {
      const { endpoints } = readConfig(config);
      return {
        models: arkModelDefinitions(endpoints).map((m) => ({
          id: m.providerModelId,
          display_name: m.title ?? m.providerModelId,
          kind: m.modelType,
          modalities: [m.modelType]
        }))
      };
    }
  })
);
