/**
 * `woohaa3-provider-v1` 独立子进程入口：端脑云（Cephalon Cloud）Provider。
 */
import { adaptPptaskProviderToPlugin, createGuardedFetch, runProviderPluginStdio } from "@woohaa3/provider-sdk";
import { cephalonModelDefinitions, discoverCephalonModels } from "./discovery.js";
import { createCephalonProvider } from "./provider.js";
import { CEPHALON_ORIGIN, CEPHALON_PLUGIN_ID } from "./shared.js";

const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;

function readApiKey(config: Record<string, unknown>): string {
  return typeof config.apiKey === "string" ? config.apiKey.trim() : "";
}

runProviderPluginStdio(
  adaptPptaskProviderToPlugin({
    name: CEPHALON_PLUGIN_ID,
    version: "1.1.0",
    description: "端脑云（Cephalon Cloud）生成 Provider（文本 / 图片 / 视频）",
    capabilities: ["language", "image", "video", "catalog"],
    createProvider(config) {
      const apiKey = readApiKey(config);
      if (!apiKey) throw new Error("端脑云缺少 API Key");
      return createCephalonProvider({
        apiKey,
        baseURL: CEPHALON_ORIGIN,
        fetch: createGuardedFetch({
          baseUrl: CEPHALON_ORIGIN,
          maxBytes: DEFAULT_MAX_BYTES,
          timeoutMs: DEFAULT_TIMEOUT_MS
        })
      } as never);
    },
    async discoverCatalog(config) {
      const apiKey = readApiKey(config);
      if (!apiKey) return { models: [] };
      const discovered = await discoverCephalonModels({ apiKey, timeoutMs: 15_000 });
      if (!discovered.ok) throw new Error(discovered.message);
      return {
        models: cephalonModelDefinitions(discovered.models).map((m) => ({
          id: m.providerModelId,
          display_name: m.title ?? m.providerModelId,
          kind: m.modelType,
          modalities: [m.modelType]
        }))
      };
    }
  })
);
