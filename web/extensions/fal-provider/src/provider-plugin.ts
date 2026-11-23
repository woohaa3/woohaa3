/**
 * `woohaa3-provider-v1` 独立子进程入口：fal.ai Provider。
 */
import { adaptPptaskProviderToPlugin, runProviderPluginStdio } from "@woohaa3/provider-sdk";
import { createFalRegistration } from "./backend.js";
import { discoverFalModels } from "./discovery.js";
import { falModelDefinitions } from "./schema.js";
import { DEFAULT_FAL_BASE_URL, FAL_PLUGIN_ID, parseModelIds } from "./shared.js";

function readConfig(config: Record<string, unknown>) {
  const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  const rawBase =
    typeof config.baseUrl === "string"
      ? config.baseUrl
      : typeof config.baseURL === "string"
        ? config.baseURL
        : DEFAULT_FAL_BASE_URL;
  const baseUrl = rawBase.trim() || DEFAULT_FAL_BASE_URL;
  const models = typeof config.models === "string" ? config.models : "";
  return { apiKey, baseUrl, models };
}

runProviderPluginStdio(
  adaptPptaskProviderToPlugin({
    name: FAL_PLUGIN_ID,
    version: "1.1.0",
    description: "fal.ai 队列生成 Provider（图片 / 视频 / 音频 / 文本）",
    capabilities: ["language", "image", "video", "audio", "catalog"],
    createProvider(config) {
      const { apiKey, baseUrl, models } = readConfig(config);
      if (!apiKey) throw new Error("fal.ai 缺少 API Key");
      const { registration } = createFalRegistration({ apiKey, baseUrl, models });
      if (!registration.provider) throw new Error("fal.ai Provider 未就绪");
      return registration.provider;
    },
    async discoverCatalog(config) {
      const { models } = readConfig(config);
      const parsed = parseModelIds(models);
      if (!parsed.ok || parsed.ids.length === 0) return { models: [] };
      const discovered = await discoverFalModels({ modelIds: parsed.ids, timeoutMs: 15_000 });
      if (!discovered.ok) throw new Error(discovered.message);
      return {
        models: falModelDefinitions(discovered.models).map((m) => ({
          id: m.providerModelId,
          display_name: m.title ?? m.providerModelId,
          kind: m.modelType,
          modalities: [m.modelType]
        }))
      };
    }
  })
);
