/**
 * `woohaa3-provider-v1` 独立子进程入口：DeepSeek 官方 Provider。
 */
import { adaptPptaskProviderToPlugin, runProviderPluginStdio } from "@woohaa3/provider-sdk";
import { createDeepSeekRegistration } from "./backend.js";
import { deepSeekModelDefinitions, discoverDeepSeekModels } from "./discovery.js";
import { DEEPSEEK_PLUGIN_ID } from "./shared.js";

function readApiKey(config: Record<string, unknown>): string {
  return typeof config.apiKey === "string" ? config.apiKey.trim() : "";
}

runProviderPluginStdio(
  adaptPptaskProviderToPlugin({
    name: DEEPSEEK_PLUGIN_ID,
    version: "1.1.0",
    description: "DeepSeek 官方文本生成 Provider",
    capabilities: ["language", "catalog"],
    createProvider(config) {
      const apiKey = readApiKey(config);
      if (!apiKey) throw new Error("DeepSeek 缺少 API Key");
      const { registration } = createDeepSeekRegistration({ apiKey });
      if (!registration.provider) throw new Error("DeepSeek Provider 未就绪");
      return registration.provider;
    },
    async discoverCatalog(config) {
      const apiKey = readApiKey(config);
      if (!apiKey) return { models: [] };
      const discovered = await discoverDeepSeekModels({ apiKey, timeoutMs: 15_000 });
      if (!discovered.ok) throw new Error(discovered.message);
      return {
        models: deepSeekModelDefinitions(discovered.models).map((m) => ({
          id: m.providerModelId,
          display_name: m.title ?? m.providerModelId,
          kind: m.modelType,
          modalities: [m.modelType]
        }))
      };
    }
  })
);
