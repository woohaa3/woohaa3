/**
 * `woohaa3-provider-v1` 独立子进程入口：RunningHub Provider。
 */
import { adaptPptaskProviderToPlugin, runProviderPluginStdio } from "@woohaa3/provider-sdk";
import { createRunninghubProvider } from "./provider/index.js";
import { DEFAULT_LLM_BASE_URL } from "./provider/provider.js";
import { DEFAULT_RUNNINGHUB_API_BASE, RUNNINGHUB_PLUGIN_ID, runningHubRegistry } from "./shared.js";
import { discoverRunningHubModels, runningHubModelDefinitionsForRegion } from "./discovery.js";
import { discoverRunningHubLanguageModels, runningHubLanguageDefinitions, setRunningHubLanguageModels } from "./llm-catalog.js";
import {
  DEFAULT_RUNNINGHUB_REGION,
  isRunningHubRegion,
  runningHubApiBaseURL,
  runningHubCatalogURL,
  runningHubLLMBaseURL,
  runningHubLLMCatalogURL
} from "./region.js";

function readConfig(config: Record<string, unknown>) {
  const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  const region = isRunningHubRegion(config.region) ? config.region : DEFAULT_RUNNINGHUB_REGION;
  const apiBaseURL =
    typeof config.apiBaseURL === "string" && config.apiBaseURL.trim()
      ? config.apiBaseURL.trim()
      : runningHubApiBaseURL(region) || DEFAULT_RUNNINGHUB_API_BASE;
  const languageBaseURL =
    typeof config.languageBaseURL === "string" && config.languageBaseURL.trim()
      ? config.languageBaseURL.trim()
      : runningHubLLMBaseURL(region) || DEFAULT_LLM_BASE_URL;
  return { apiKey, region, apiBaseURL, languageBaseURL };
}

runProviderPluginStdio(
  adaptPptaskProviderToPlugin({
    name: RUNNINGHUB_PLUGIN_ID,
    version: "2.4.0",
    description: "RunningHub 模型 API 与文字模型 Provider",
    capabilities: ["language", "image", "video", "audio", "catalog"],
    staticModels: [
      ...runningHubModelDefinitionsForRegion(DEFAULT_RUNNINGHUB_REGION),
      ...runningHubLanguageDefinitions()
    ].map((m) => ({
      id: m.providerModelId,
      display_name: m.title ?? m.providerModelId,
      kind: m.modelType,
      modalities: [m.modelType]
    })),
    createProvider(config) {
      const { apiKey, apiBaseURL, languageBaseURL } = readConfig(config);
      if (!apiKey) throw new Error("RunningHub 缺少 API Key");
      return createRunninghubProvider({ apiKey, apiBaseURL, languageBaseURL } as never);
    },
    async discoverCatalog(config) {
      const { apiKey, region } = readConfig(config);
      const mediaModels = runningHubModelDefinitionsForRegion(region);
      let llmModels = runningHubLanguageDefinitions();
      if (apiKey) {
        await discoverRunningHubModels({
          base: runningHubRegistry().models,
          catalogUrl: runningHubCatalogURL(region)
        }).catch(() => undefined);
        const llm = await discoverRunningHubLanguageModels({
          url: runningHubLLMCatalogURL(region),
          timeoutMs: 10_000
        }).catch(() => null);
        if (llm?.ok) {
          setRunningHubLanguageModels(llm.models);
          llmModels = runningHubLanguageDefinitions();
        }
      }
      return {
        models: [...mediaModels, ...llmModels].map((m) => ({
          id: m.providerModelId,
          display_name: m.title ?? m.providerModelId,
          kind: m.modelType,
          modalities: [m.modelType]
        }))
      };
    }
  })
);
