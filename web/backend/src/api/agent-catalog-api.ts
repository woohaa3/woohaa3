/**
 * `GET /api/agent-catalog` 与一键安装。
 *
 * daemon 不可用时降级为内置目录，不返回 500。自定义工具与 Provider 覆盖仍由终端 HTTP 面写入。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServiceConnectionActor, ServiceConnectionRegistry } from "@woohaa3/application-service";
import type { OriginGuardResult } from "../http/origin-guard.js";
import type { AgentRuntimeClient } from "../agent-terminals/client.js";
import { buildCatalogSnapshot } from "../agent-terminals/catalog.js";
import type { AgentTerminalStore } from "../agent-terminals/store.js";

const INSTALLABLE = new Set(["codex", "claude", "opencode", "dsh-tui", "agy", "codebuddy"]);
const MAX_BODY_BYTES = 64 * 1024;

export type AgentCatalogApiDeps = {
  client: AgentRuntimeClient;
  store: AgentTerminalStore;
  registry?: Pick<ServiceConnectionRegistry, "list"> | null;
  actorFor: (req: IncomingMessage) => Promise<ServiceConnectionActor>;
  originGuard: (req: IncomingMessage) => OriginGuardResult;
  now?: () => string;
};

function pathnameOf(url: string | undefined): string {
  return new URL(url ?? "/", "http://localhost").pathname;
}

function send(res: ServerResponse, status: number, value: unknown): void {
  const payload = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(payload))
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.byteLength;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("请求体过大"), { code: "too-large" });
    chunks.push(buf);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw Object.assign(new Error("请求体不是 JSON"), { code: "invalid" });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "目录请求失败";
}

function decodeToolId(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 && decoded.length <= 128 ? decoded : null;
  } catch {
    return null;
  }
}

export function createAgentCatalogHandler(deps: AgentCatalogApiDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const pathname = pathnameOf(req.url);
    const method = (req.method ?? "GET").toUpperCase();
    const install = /^\/api\/agent-catalog\/tools\/([^/]+)\/(install|cancel)$/.exec(pathname);
    const toggle = /^\/api\/agent-catalog\/tools\/([^/]+)\/enabled$/.exec(pathname);
    const snapshot = pathname === "/api/agent-catalog";
    if (!snapshot && !install && !toggle) return false;
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const origin = deps.originGuard(req);
      if (!origin.ok) {
        send(res, 403, { code: origin.code, message: origin.message });
        return true;
      }
    }
    try {
      if (snapshot && method === "GET") {
        send(res, 200, await catalogSnapshot(req, deps));
        return true;
      }
      if (toggle && method === "POST") {
        const toolId = decodeToolId(toggle[1]!);
        if (!toolId) {
          send(res, 400, { code: "invalid", message: "工具标识无效" });
          return true;
        }
        const body = await readJson(req);
        if (!body || typeof body !== "object" || Array.isArray(body) || typeof (body as Record<string, unknown>).enabled !== "boolean") {
          send(res, 400, { code: "invalid", message: "缺少 enabled 布尔值" });
          return true;
        }
        const enabled = (body as { enabled: boolean }).enabled;
        deps.store.setToolEnabled(toolId, enabled);
        send(res, 200, { ok: true, toolId, enabled });
        return true;
      }
      if (install && method === "POST") {
        const toolId = decodeToolId(install[1]!);
        const action = install[2]!;
        if (!toolId || !INSTALLABLE.has(toolId)) {
          send(res, 400, { code: "invalid", message: "工具标识无效" });
          return true;
        }
        if (action === "install") {
          send(res, 202, await deps.client.pkgRpc("pkg.install", { id: toolId, async: true }));
          return true;
        }
        send(res, 200, await deps.client.pkgRpc("pkg.cancel", { id: toolId }));
        return true;
      }
      send(res, 404, { code: "not-found", message: "未知的目录路由" });
      return true;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "catalog-failed";
      const status = code === "unauthorized"
        ? 401
        : code === "forbidden"
          ? 403
          : code === "invalid"
            ? 400
            : code === "too-large"
              ? 413
              : 502;
      send(res, status, { code, message: messageOf(error) });
      return true;
    }
  };
}

async function catalogSnapshot(req: IncomingMessage, deps: AgentCatalogApiDeps) {
  const actor = await deps.actorFor(req).catch((error: unknown) => {
    throw Object.assign(error instanceof Error ? error : new Error("需要已认证用户"), { code: "unauthorized" });
  });
  let probe: unknown | null = null;
  let probeError: string | null = null;
  try {
    probe = await deps.client.pkgCatalogProbe();
  } catch (error) {
    probeError = messageOf(error);
  }
  let sessions: Array<Record<string, unknown>> = [];
  if (!probeError) {
    try {
      sessions = (await deps.client.terminalList()).sessions;
    } catch (error) {
      probeError = messageOf(error);
      probe = null;
    }
  }
  const connections = deps.registry ? await deps.registry.list(actor) : [];
  return buildCatalogSnapshot({
    probe,
    probeError,
    store: deps.store.read(),
    connections,
    sessions: sessions as never,
    ...(deps.now ? { now: deps.now() } : {})
  });
}
