/**
 * `woohaa3-provider-v1` 独立子进程入口：SDPPPX 租户模板 Provider。
 *
 * SDPPPX 使用微信扫码会话认证（accessToken 经 vault 或配置传入），
 * 发现租户模板并代理提交与状态轮询。
 */
import { adaptPptaskProviderToPlugin, runProviderPluginStdio } from "@woohaa3/provider-sdk";
import { fetchSdpppxCatalog, type SdpppxTemplate } from "./backend/catalog.js";
import { readSdpppxConfig } from "./backend/config.js";
import { createSdpppxProvider } from "./backend/provider.js";
import { createSdpppxReferenceUploader } from "./backend/reference.js";
import { createMemorySessionStore, createSessionManager } from "./backend/session.js";
import { SDPPPX_PLUGIN_ID } from "./shared.js";

function createRuntime(config: Record<string, unknown>, templates: Map<string, SdpppxTemplate>) {
  const sdpppxConfig = readSdpppxConfig(process.env);
  const getConfig = () => sdpppxConfig;
  const store = createMemorySessionStore();
  const token = typeof config.apiKey === "string" ? config.apiKey.trim() : "";
  const session = createSessionManager({ config: getConfig, store });
  if (token) {
    void store.save({
      accessToken: token,
      refreshToken: "",
      expiresAt: Date.now() + 3600_000,
      userId: "cli-session"
    } as never);
  }
  const uploads = createSdpppxReferenceUploader({ config: getConfig, session });
  return {
    sdpppxConfig,
    token,
    runtime: createSdpppxProvider({
      config: getConfig,
      session,
      uploads,
      templates: () => templates
    })
  };
}

const cachedTemplates = new Map<string, SdpppxTemplate>();

runProviderPluginStdio(
  adaptPptaskProviderToPlugin({
    name: SDPPPX_PLUGIN_ID,
    version: "0.2.0",
    description: "SDPPPX 租户模板生成 Provider",
    capabilities: ["image", "video", "catalog"],
    createProvider(config) {
      return createRuntime(config, cachedTemplates).runtime.provider;
    },
    async discoverCatalog(config) {
      const { sdpppxConfig, token } = createRuntime(config, cachedTemplates);
      if (!token) return { models: [] };
      const list = await fetchSdpppxCatalog({ config: sdpppxConfig, accessToken: token });
      cachedTemplates.clear();
      for (const tpl of list) {
        cachedTemplates.set(tpl.templateId, tpl);
      }
      return {
        models: list.map((tpl) => ({
          id: tpl.templateId,
          display_name: tpl.title || tpl.templateId,
          kind: tpl.modelType,
          modalities: [tpl.modelType]
        }))
      };
    }
  })
);
