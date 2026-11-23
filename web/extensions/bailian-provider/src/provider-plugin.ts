/**
 * `woohaa3-provider-v1` 独立子进程入口：阿里云百炼（Bailian / DashScope）Provider。
 */
import { adaptPptaskProviderToPlugin, runProviderPluginStdio } from "@woohaa3/provider-sdk";
import { createBailianRegistration } from "./backend.js";
import { BAILIAN_IMAGE_MODELS } from "./catalog.js";
import { BAILIAN_PLUGIN_ID, DEFAULT_BAILIAN_BASE_URL, DEFAULT_BAILIAN_REGION } from "./shared.js";

function readConfig(config: Record<string, unknown>) {
  const apiKey = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  const workspaceId = typeof config.workspaceId === "string" ? config.workspaceId.trim() : "";
  const region = typeof config.region === "string" && config.region.trim() ? config.region.trim() : DEFAULT_BAILIAN_REGION;
  const rawBase =
    typeof config.baseUrl === "string"
      ? config.baseUrl
      : typeof config.baseURL === "string"
        ? config.baseURL
        : DEFAULT_BAILIAN_BASE_URL;
  const baseUrl = rawBase.trim() || DEFAULT_BAILIAN_BASE_URL;
  return { apiKey, workspaceId, region, baseUrl };
}

runProviderPluginStdio(
  adaptPptaskProviderToPlugin({
    name: BAILIAN_PLUGIN_ID,
    version: "1.1.0",
    description: "阿里云百炼（DashScope）生图 Provider",
    capabilities: ["image", "catalog"],
    staticModels: BAILIAN_IMAGE_MODELS.map((m) => ({
      id: m.id,
      display_name: m.title ?? m.id,
      kind: "image",
      modalities: ["image"]
    })),
    createProvider(config) {
      const { apiKey, workspaceId, region, baseUrl } = readConfig(config);
      if (!apiKey) throw new Error("百炼缺少 API Key");
      const reg = createBailianRegistration({ apiKey, workspaceId, region, baseUrl });
      if (!reg.provider) throw new Error("百炼 Provider 未就绪");
      return reg.provider;
    },
    async discoverCatalog() {
      return {
        models: BAILIAN_IMAGE_MODELS.map((m) => ({
          id: m.id,
          display_name: m.title ?? m.id,
          kind: "image",
          modalities: ["image"]
        }))
      };
    }
  })
);
