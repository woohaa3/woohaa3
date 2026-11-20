import type { IncomingMessage, ServerResponse } from "node:http";
import { getRuntimeComponentManager } from "@woohaa3/runtime-components";
import { createOriginGuard } from "../http/origin-guard.js";
import {
  AGENT_CLI_COMPONENTS,
  createCliPkgClient,
  type CliPkgClient
} from "./cli-pkg-adapter.js";

type Manager = NonNullable<ReturnType<typeof getRuntimeComponentManager>>;
const PREFIX = "/api/runtime-components";

export type RuntimeComponentsHandlerOptions = {
  getManager?: () => Manager | undefined;
  allowedOrigins?: readonly string[];
  backend?: "legacy" | "cli";
  cliPkgClient?: CliPkgClient;
  identityPath?: string;
  stateDir?: string;
};

function normalizeCliComponent(c: {
  id: string;
  status?: string;
  stage?: string;
  source?: string;
  version?: string;
  entry?: string;
  path?: string;
  error?: string;
  progress?: { received: number; total: number };
  percent?: number;
  message?: string;
  installed?: boolean;
  available?: boolean;
  installing?: boolean;
}) {
  const status = c.status === "uninstalled" ? "missing" : (c.stage || c.status || "missing");
  const source = c.source === "system" ? "local" : (c.source || "npm-registry");
  return {
    id: c.id,
    version: c.version ?? "",
    source,
    status,
    ...(c.entry ? { entry: c.entry } : {}),
    ...(c.path ? { path: c.path } : {}),
    ...(c.error ? { error: c.error } : {}),
    ...(c.progress ? { progress: c.progress } : {}),
    ...(c.stage ? { stage: c.stage } : {}),
    ...(c.percent !== undefined ? { percent: c.percent } : {}),
    ...(c.message ? { message: c.message } : {}),
    ...(typeof c.installed === "boolean" ? { installed: c.installed } : {}),
    ...(typeof c.available === "boolean" ? { available: c.available } : {}),
    ...(typeof c.installing === "boolean" ? { installing: c.installing } : {})
  };
}

/** Installs outlive HTTP requests; cancelling is always an explicit action. */
export function createRuntimeComponentsHandler(options: RuntimeComponentsHandlerOptions = {}) {
  const installs = new Map<string, AbortController>();
  const originGuard = createOriginGuard(options.allowedOrigins);
  const getManager = options.getManager ?? getRuntimeComponentManager;

  const isCliMode = options.backend === "cli"
    || (options.backend === undefined && (process.env.WOOHAA3_EXECUTOR_BACKEND === "cli" || options.cliPkgClient !== undefined));

  let resolvedCliClient = options.cliPkgClient;
  const getCliClient = (): CliPkgClient => {
    if (!resolvedCliClient) {
      resolvedCliClient = createCliPkgClient({
        identityPath: options.identityPath,
        stateDir: options.stateDir
      });
    }
    return resolvedCliClient;
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) return false;
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(value));
    };
    const remote = req.socket.remoteAddress;
    if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
      send(403, { message: "运行时组件仅允许本机访问" }); return true;
    }
    const origin = originGuard(req);
    if (!origin.ok) { send(403, { message: origin.message }); return true; }
    const manager = getManager();
    if (!manager) {
      send(req.method === "GET" ? 200 : 409, {
        available: false,
        installEnabled: false,
        components: [],
        message: "管理员未启用运行时安装"
      });
      return true;
    }
    try {
      const installDisabled = manager.policy ? manager.policy().installEnabled === false : false;

      if (pathname === PREFIX && req.method === "GET") {
        if (isCliMode) {
          const cliListResult = await getCliClient().list();
          const cliComponents = (cliListResult.components ?? []).map(normalizeCliComponent);
          const managerComponents = manager.list ? (await manager.list()).filter((c) => !AGENT_CLI_COMPONENTS.has(c.id)) : [];
          const agentList = cliComponents.filter((c) => AGENT_CLI_COMPONENTS.has(c.id));
          const components = [...agentList, ...managerComponents];
          send(200, {
            available: !installDisabled,
            ...(installDisabled ? { installEnabled: false, message: "管理员未启用运行时安装" } : {}),
            ...(manager.policy ? { policy: manager.policy() } : {}),
            components,
            configPath: manager.configPath
          });
          return true;
        }

        send(200, {
          available: !installDisabled,
          ...(installDisabled ? { installEnabled: false, message: "管理员未启用运行时安装" } : {}),
          ...(manager.policy ? { policy: manager.policy() } : {}),
          components: await manager.list(),
          configPath: manager.configPath
        });
        return true;
      }

      const match = /^\/api\/runtime-components\/([a-z0-9-]+)\/(install|cancel|configure|remove|discover)$/.exec(pathname);
      if (!match || req.method !== "POST") { send(405, { message: "不支持的组件操作" }); return true; }
      const [, id, action] = match as unknown as [string, string, string];

      const isAgentCli = isCliMode && AGENT_CLI_COMPONENTS.has(id);

      if (!isAgentCli) {
        // Validate id against the lock before creating background state.
        await manager.inspect(id);
      }

      const readBody = async (): Promise<string | null> => {
        let value = "";
        for await (const chunk of req) {
          value += String(chunk);
          if (Buffer.byteLength(value) > 8192) return null;
        }
        return value;
      };

      if (action === "install") {
        if (installDisabled) {
          send(409, { message: "管理员未启用运行时安装" });
          return true;
        }
        if (isAgentCli) {
          await getCliClient().install({ id, async: true });
          send(202, { ok: true });
        } else {
          if (!installs.has(id)) {
            const controller = new AbortController();
            installs.set(id, controller);
            void manager.install(id, { signal: controller.signal }).catch(() => undefined).finally(() => installs.delete(id));
          }
          send(202, { ok: true });
        }
      } else if (action === "cancel") {
        if (isAgentCli) {
          await getCliClient().cancel({ id });
          send(200, { ok: true });
        } else {
          installs.get(id)?.abort();
          send(200, { ok: true });
        }
      } else if (action === "configure") {
        const configured = await readBody();
        if (configured === null) { send(413, { message: "配置内容过大" }); return true; }
        const value = JSON.parse(configured) as { source?: unknown; path?: unknown };
        if (!["managed", "npm-registry", "local"].includes(String(value.source)) || (value.path !== undefined && typeof value.path !== "string")) {
          send(400, { message: "请选择 npm registry、托管下载或本机程序" }); return true;
        }
        if (manager.configure) {
          await manager.configure(id, { source: value.source as "managed" | "npm-registry" | "local", ...(typeof value.path === "string" ? { path: value.path } : {}) });
        }
        send(200, { ok: true });
      } else if (action === "remove") {
        if (isAgentCli) {
          await getCliClient().remove({ id });
          send(200, { ok: true });
        } else {
          await manager.remove(id);
          send(200, { ok: true });
        }
      } else if (action === "discover") {
        // `selected` explains why an explicitly requested path is unusable (for example an npm shim
        // while PATH has no `node`); discovery alone only reports working candidates.
        const requested = await readBody();
        if (requested === null) { send(413, { message: "配置内容过大" }); return true; }
        const path = requested.trim() ? (JSON.parse(requested) as { path?: unknown }).path : undefined;

        if (isAgentCli) {
          const probe = await getCliClient().probeLocal({ id });
          const candidates: Array<{ entry: string; version?: string; source: string; kind: string }> = [];
          if (probe.available && (probe.executable_path || probe.path)) {
            candidates.push({
              entry: (probe.executable_path ?? probe.path)!,
              version: probe.version,
              source: probe.source === "system" ? "local" : (probe.source ?? "local"),
              kind: "executable"
            });
          }
          let selected: { path: string; error: string } | undefined;
          if (typeof path === "string" && path.trim()) {
            const trimmed = path.trim();
            if (manager.diagnose) {
              const state = await manager.diagnose(id, trimmed);
              if (state && "error" in state) {
                selected = { path: trimmed, error: state.error };
              }
            } else if (probe.error) {
              selected = { path: trimmed, error: probe.error };
            }
          }
          send(200, { candidates, ...(selected ? { selected } : {}) });
        } else {
          const state = typeof path === "string" && path.trim() ? await manager.diagnose(id, path.trim()) : undefined;
          send(200, { candidates: await manager.discoverLocal(id), ...(state && "error" in state ? { selected: { path, error: state.error } } : {}) });
        }
      }
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      send(code === "COMPONENT_IN_USE" || code === "COMPONENT_BUSY" ? 409 : 400, { code, message: error instanceof Error ? error.message : "组件操作失败" });
    }
    return true;
  };
}
