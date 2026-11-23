/**
 * `woohaa3-provider-v1` 独立子进程入口：Replicate Provider。
 */
import { adaptPptaskProviderToPlugin, runProviderPluginStdio } from "@woohaa3/provider-sdk";
import { createReplicateRegistration } from "./backend.js";
import { discoverReplicateModels } from "./discovery.js";
import { replicateModelDefinitions } from "./schema.js";
import { DEFAULT_REPLICATE_BASE_URL, parseModelIds, REPLICATE_PLUGIN_ID } from "./shared.js";

function readConfig(config: Record<string, unknown>) {
  const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  const rawBase =
    typeof config.baseUrl === "string"
      ? config.baseUrl
      : typeof config.baseURL === "string"
        ? config.baseURL
        : DEFAULT_REPLICATE_BASE_URL;
  const baseUrl = rawBase.trim() || DEFAULT_REPLICATE_BASE_URL;
  const models = typeof config.models === "string" ? config.models : "";
  return { apiKey, baseUrl, models };
}

runProviderPluginStdio(
  adaptPptaskProviderToPlugin({
    name: REPLICATE_PLUGIN_ID,
    version: "1.1.0",
    description: "Replicate 预测生成 Provider（图片 / 视频 / 音频 / 文本）",
    capabilities: ["language", "image", "video", "audio", "catalog"],
    createProvider(config) {
      const { apiKey, baseUrl, models } = readConfig(config);
      if (!apiKey) throw new Error("Replicate 缺少 API Token");
      const { registration } = createReplicateRegistration({ apiKey, baseUrl, models });
      if (!registration.provider) throw new Error("Replicate Provider 未就绪");
      return registration.provider;
    },
    async discoverCatalog(config) {
      const { apiKey, baseUrl, models } = readConfig(config);
      const parsed = parseModelIds(models);
      if (!apiKey || !parsed.ok || parsed.ids.length === 0) return { models: [] };
      const discovered = await discoverReplicateModels({ baseUrl, apiKey, modelIds: parsed.ids, timeoutMs: 15_000 });
      if (!discovered.ok) throw new Error(discovered.message);
      return {
        models: replicateModelDefinitions(discovered.models).map((m) => ({
          id: m.providerModelId,
          display_name: m.title ?? m.providerModelId,
          kind: m.modelType,
          modalities: [m.modelType]
        }))
      };
    }
  })
);
