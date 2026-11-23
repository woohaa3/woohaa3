/**
 * `woohaa3-provider-v1` 独立子进程入口：grsai Provider。
 */
import { adaptPptaskProviderToPlugin, runProviderPluginStdio } from "@woohaa3/provider-sdk";
import { createGrsaiRegistration } from "./backend.js";
import { discoverGrsaiModels, grsaiModelDefinitions } from "./discovery.js";
import { DEFAULT_GRSAI_BASE_URL, GRSAI_PLUGIN_ID } from "./shared.js";

function readConfig(config: Record<string, unknown>) {
  const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  const rawBase =
    typeof config.baseUrl === "string"
      ? config.baseUrl
      : typeof config.baseURL === "string"
        ? config.baseURL
        : DEFAULT_GRSAI_BASE_URL;
  const baseUrl = rawBase.trim() || DEFAULT_GRSAI_BASE_URL;
  return { apiKey, baseUrl };
}

runProviderPluginStdio(
  adaptPptaskProviderToPlugin({
    name: GRSAI_PLUGIN_ID,
    version: "1.1.0",
    description: "grsai 生成 Provider（绘图 / 文本）",
    capabilities: ["language", "image", "catalog"],
    createProvider(config) {
      const { apiKey, baseUrl } = readConfig(config);
      if (!apiKey) throw new Error("grsai 缺少 API Key");
      const { registration } = createGrsaiRegistration({ apiKey, baseUrl });
      if (!registration.provider) throw new Error("grsai Provider 未就绪");
      return registration.provider;
    },
    async discoverCatalog(config) {
      const { baseUrl } = readConfig(config);
      const discovered = await discoverGrsaiModels({ baseUrl, timeoutMs: 15_000 });
      if (!discovered.ok) throw new Error(discovered.message);
      return {
        models: grsaiModelDefinitions(discovered.models).map((m) => ({
          id: m.providerModelId,
          display_name: m.title ?? m.providerModelId,
          kind: m.modelType,
          modalities: [m.modelType]
        }))
      };
    }
  })
);
