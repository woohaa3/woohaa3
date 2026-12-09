import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAccessEnforcer,
  createFakeRequestAuthenticator,
  testPrincipal,
  type AccessEnforcer,
  type ApplicationRequestAuthenticator
} from "@woohaa3/application-service";
import type { SettingsSnapshot, SiteAccessPolicy } from "@woohaa3/contracts";
import { createSettingsService, type SettingsService } from "../settings/settings-service.js";
import { createSettingsApiHandler } from "./settings-api.js";

/** 允许 `extensions.configure` 的测试站点策略（生产由 site-access 扩展提供）。 */
function allowAllSitePolicy(): SiteAccessPolicy {
  return {
    policyId: "test-site-access",
    policyVersion: () => "1",
    async allowedActions() {
      return ["extensions.configure"];
    },
    async authorize() {
      return { allowed: true };
    }
  };
}

function allowAllEnforcer(): AccessEnforcer {
  return createAccessEnforcer({ siteAccessPolicy: () => allowAllSitePolicy(), resourceAccessPolicy: () => null });
}

/** 本地单实例：访问控制关闭，设置面直接可用；认证器不应被调用。 */
const disabledAuth = {
  authenticator: createFakeRequestAuthenticator(() => { throw new Error("本地单实例不应认证"); }),
  accessEnforcer: createAccessEnforcer({
    runtime: {
      enabled: false,
      instance: { kind: "instance", id: "instance:test", ownerId: "dev-admin", credentialOwnerId: "principal:dev-admin" }
    },
    siteAccessPolicy: () => allowAllSitePolicy(),
    resourceAccessPolicy: () => null
  })
};

/** 站点部署：只有带管理员角色的请求建立主体。 */
const siteAuth = {
  authenticator: createFakeRequestAuthenticator((req) =>
    typeof req.headers["x-test-role"] === "string" ? testPrincipal("root", { identityProvider: "test" }) : null
  ),
  accessEnforcer: allowAllEnforcer()
};

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(
  auth: { authenticator: ApplicationRequestAuthenticator; accessEnforcer: AccessEnforcer },
  directoryControl?: import("../extensions/manifest.js").LoadedExtensionHost["directoryControl"],
  storageBackends?: () => readonly { backendId: string; label?: string; ownerExtensionId?: string }[],
  exposers?: () => readonly { exposerId: string; label?: string; ownerExtensionId?: string; temporaryHosting?: { category: "provider" | "builtin" } }[],
  temporaryHosting?: () => import("@woohaa3/contracts").TemporaryHostingRouteView
): Promise<{ base: string; settings: SettingsService; dir: string }> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "settings-api-"));
  const settings = await createSettingsService({
    configFile: path.join(dir, "config.yml"),
    secretsFile: path.join(dir, "secrets.yml"),
    watch: false
  });
  const handler = createSettingsApiHandler({ settings, directoryControl, storageBackends, exposers, temporaryHosting, authenticator: auth.authenticator, accessEnforcer: auth.accessEnforcer });
  const server = http.createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => fsp.rm(dir, { recursive: true, force: true }));
  cleanups.push(() => settings.close());
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/settings`, settings, dir };
}

describe("settings API", () => {
  it("目录安装/卸载校验请求并返回已安装清单", async () => {
    const calls: unknown[] = [];
    const row = { id: "sample", label: "样例", description: "", directory: "/plugins/sample", version: "1.2.0", writable: true };
    const { base } = await start(disabledAuth, {
      list: () => [row],
      setInstalled(id: string, installed: boolean) {
        calls.push([id, installed]);
        if (id !== "sample") throw new Error("插件目录不存在");
        row.directory = installed ? "/plugins/sample" : "/plugins/.sample";
      }
    });
    const request = (body: unknown) => fetch(`${base}/extensions`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    });
    expect((await request({ extensionId: "sample", installed: "false" })).status).toBe(400);
    expect(calls).toEqual([]);
    const result = await request({ extensionId: "sample", installed: false });
    expect(result.status).toBe(200);
    // 展示用的版本随安装清单原样透传给设置面（前端按 v<version> 显示）。
    expect((await result.json()).installedExtensions).toMatchObject([
      { id: "sample", directory: "/plugins/.sample", version: "1.2.0", writable: true }
    ]);
    expect((await request({ extensionId: "missing", installed: true })).status).toBe(409);
  });

  it("本地单实例：无需令牌即可读写，敏感值不回显", async () => {
    const { base, settings, dir } = await start(disabledAuth);
    // 用插件登记的配置段充当读写样本（宿主自带的 url/secret 配置项已随静态同步移除）。
    settings.register("providers.demo", {
      url: { kind: "url", protocols: ["ws:", "wss:"], reload: "hot", label: "地址", description: "" },
      token: { kind: "string", secret: true, reload: "hot", label: "令牌", description: "" }
    }, "演示", "demo-extension");
    expect((await fetch(base)).status).toBe(200);

    const headers = { "content-type": "application/json" };
    const put = await fetch(base, {
      method: "PUT",
      headers,
      body: JSON.stringify({ values: { "providers.demo.url": "wss://relay.local", "providers.demo.token": "alice" } })
    });
    expect(put.status).toBe(200);
    const snapshot = (await put.json()) as SettingsSnapshot;
    const byKey = Object.fromEntries(snapshot.settings.map((entry) => [entry.key, entry]));
    expect(byKey["providers.demo.url"]).toMatchObject({ value: "wss://relay.local", source: "file" });
    expect(byKey["providers.demo.token"]).toMatchObject({ value: null, configured: true, source: "secrets" });
    expect(snapshot.files.config).toBe(path.join(dir, "config.yml"));
    expect(settings.get("providers.demo.token" as never)).toBe("alice");

    const cleared = await fetch(base, { method: "PUT", headers, body: JSON.stringify({ values: { "providers.demo.url": null } }) });
    expect(((await cleared.json()) as SettingsSnapshot).settings.find((entry) => entry.key === "providers.demo.url")?.configured).toBe(false);
  });

  it("GET 快照带上宿主插件清单", async () => {
    const { base, settings } = await start(disabledAuth);
    settings.registerPlugin({ id: "log", label: "日志", description: "结构化日志出口", layer: "base" });
    settings.registerPlugin({ id: "sample", label: "样例", layer: "extension", configPrefix: "providers.sample", siteManaged: true });

    const response = await fetch(base);
    expect(response.status).toBe(200);
    const snapshot = (await response.json()) as SettingsSnapshot;
    expect(snapshot.plugins).toEqual([
      { id: "log", label: "日志", description: "结构化日志出口", layer: "base", settingCount: 0, siteManaged: false, provider: false },
      { id: "sample", label: "样例", description: "", layer: "extension", configPrefix: "providers.sample", settingCount: 0, siteManaged: true, provider: true }
    ]);
    // 没有存储注册表时仍然给出空集合，设置页据此知道「没有可选后端」而不是缺字段。
    // 没有存储注册表时仍然给出空集合（地址提供者同理），设置页据此知道「没有可选提供者」。
    expect(snapshot.extensionPoints).toEqual({ storage: [], exposer: [] });
  });

  it("GET 快照带上扩展点可用后端与提供者", async () => {
    const { base } = await start(disabledAuth, undefined, () => [
      { backendId: "local", label: "本地存储", ownerExtensionId: "local-storage" },
      { backendId: "cos", label: "COS", ownerExtensionId: "cos-storage" },
      { backendId: "custom" }
    ]);
    const snapshot = (await (await fetch(base)).json()) as SettingsSnapshot;
    expect(snapshot.extensionPoints?.storage).toEqual([
      { id: "local", label: "本地存储", ownerExtensionId: "local-storage" },
      { id: "cos", label: "COS", ownerExtensionId: "cos-storage" },
      { id: "custom", label: "custom", ownerExtensionId: null }
    ]);
  });

  it("临时图床快照只读投影来源类别、当前选择与最近失败", async () => {
    const { base } = await start(
      disabledAuth, undefined, undefined,
      () => [
        { exposerId: "runninghub-temporary", label: "RunningHub 临时图床", ownerExtensionId: "runninghub-provider", temporaryHosting: { category: "provider" } },
        { exposerId: "local-public", label: "内置临时图床", ownerExtensionId: "local-storage", temporaryHosting: { category: "builtin" } }
      ],
      () => ({
        mode: "auto", selectionSource: "auto", selectedId: "runninghub-temporary",
        candidates: [{ exposerId: "runninghub-temporary", label: "RunningHub 临时图床", category: "provider", ownerExtensionId: "runninghub-provider", priority: 10, configured: true, available: true, selected: true, lastError: "401" }],
        error: null, lastFailure: { exposerId: "runninghub-temporary", message: "401" }
      })
    );
    const snapshot = (await (await fetch(base)).json()) as SettingsSnapshot;
    expect(snapshot.extensionPoints?.exposer).toEqual([
      { id: "runninghub-temporary", label: "RunningHub 临时图床", ownerExtensionId: "runninghub-provider", temporaryCategory: "provider" },
      { id: "local-public", label: "内置临时图床", ownerExtensionId: "local-storage", temporaryCategory: "builtin" }
    ]);
    expect(snapshot.extensionPoints?.temporaryHosting).toMatchObject({ selectedId: "runninghub-temporary", lastFailure: { exposerId: "runninghub-temporary" } });
  });

  it("非法值返回逐项问题，不写入文件", async () => {
    const { base, settings, dir } = await start(disabledAuth);
    // 注册一个带协议约束的 url 字段：非法值必须在写盘前被拦下。
    settings.register("providers.demo", {
      url: { kind: "url", protocols: ["ws:", "wss:"], reload: "hot", label: "地址", description: "" }
    }, "演示", "demo-extension");
    const response = await fetch(base, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ values: { "providers.demo.url": "http://relay" } })
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { code: string; issues: Array<{ key: string }> };
    expect(body.code).toBe("config-invalid");
    expect(body.issues.map((issue) => issue.key)).toEqual(["providers.demo.url"]);
    await expect(fsp.access(path.join(dir, "config.yml"))).rejects.toThrow();
  });

  it("站点部署：只有管理员能读写", async () => {
    const { base } = await start(siteAuth);
    expect((await fetch(base)).status).toBe(401);
    expect((await fetch(base, { headers: { "x-test-role": "admin" } })).status).toBe(200);
    const denied = await fetch(base, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ values: {} }) });
    expect(denied.status).toBe(401);
  });

  it("扩展启停走 /extension-toggles：写配置文件并回显到快照", async () => {
    const { base, dir } = await start(disabledAuth);
    const put = await fetch(`${base}/extension-toggles`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ extensionId: "prompt-snippets", enabled: false })
    });
    expect(put.status).toBe(200);
    const snapshot = (await put.json()) as SettingsSnapshot;
    expect(snapshot.extensionToggles).toEqual({ "prompt-snippets": false });
    // 落在宿主配置文件，而不是浏览器存储。
    const text = await fsp.readFile(path.join(dir, "config.yml"), "utf8");
    expect(text).toContain("extensions:");
    expect(text).toContain("enabled: false");

    // 请求体非法被拒绝，且不污染配置。
    const bad = await fetch(`${base}/extension-toggles`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ extensionId: "prompt-snippets", enabled: "no" })
    });
    expect(bad.status).toBe(400);
    const get = await fetch(base);
    expect(((await get.json()) as SettingsSnapshot).extensionToggles).toEqual({ "prompt-snippets": false });
  });

  it("POST /test 调用插件的 testConnection 进行内存态测试且不写入配置文件", async () => {
    const { base, settings, dir } = await start(disabledAuth);
    settings.register(
      "providers.demo",
      {
        apiKey: { kind: "string", secret: true, reload: "hot", label: "API Key", description: "" },
        baseUrl: { kind: "url", protocols: ["https:"], default: "https://api.demo.example", reload: "hot", label: "地址", description: "" }
      },
      "演示",
      "demo-provider"
    );
    settings.registerPlugin({
      id: "demo-provider",
      label: "演示",
      layer: "extension",
      configPrefix: "providers.demo",
      async testConnection(config) {
        if (config.apiKey !== "good-key") return { ok: false, message: "Key 验证失败" };
        return { ok: true, message: `已连接 ${String(config.baseUrl)}` };
      }
    });

    const badResp = await fetch(`${base}/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ values: { "providers.demo.apiKey": "bad-key" } })
    });
    expect(badResp.status).toBe(200);
    expect(await badResp.json()).toEqual({ ok: false, message: "Key 验证失败" });

    const goodResp = await fetch(`${base}/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ values: { "providers.demo.apiKey": "good-key" } })
    });
    expect(goodResp.status).toBe(200);
    expect(await goodResp.json()).toEqual({ ok: true, message: "已连接 https://api.demo.example" });
    await expect(fsp.access(path.join(dir, "secrets.yml"))).rejects.toThrow();

    // 已保存密钥后，前端留空再点「测试」会传空串作为插件探测锚点，必须沿用已存密钥而非清空。
    const saved = await fetch(base, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ values: { "providers.demo.apiKey": "good-key" } })
    });
    expect(saved.status).toBe(200);

    const retest = await fetch(`${base}/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ values: { "providers.demo.apiKey": "" } })
    });
    expect(retest.status).toBe(200);
    expect(await retest.json()).toEqual({ ok: true, message: "已连接 https://api.demo.example" });

    // 显式传 null 才表示在本次内存测试里清空密钥。
    const clearTest = await fetch(`${base}/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ values: { "providers.demo.apiKey": null } })
    });
    expect(clearTest.status).toBe(200);
    expect(await clearTest.json()).toEqual({ ok: false, message: "Key 验证失败" });
  });

});