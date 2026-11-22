/**
 * 嵌入式 Herdr 终端与 AI 能力中心目录的前端 HTTP/事件客户端
 * （change: 2026-11-21-unified-embedded-agent-terminal-and-hub）。
 */
import type {
  AgentCatalogEntry,
  AgentCatalogToolId,
  AgentTerminalCatalogSnapshot,
  AgentTerminalSessionView,
  CreateAgentTerminalRequest,
  SendAgentTerminalContextRequest,
} from "@woohaa3/contracts";
import { appPublicUrl } from "./app-base-path.js";

export const AGENT_TERMINALS_BASE_PATH = "/api/agent-terminals";
export const AGENT_CATALOG_BASE_PATH = "/api/agent-catalog";

export const OPEN_AGENT_TERMINAL_EVENT = "woohaa3-open-agent-terminal";
export const SEND_CONTEXT_TO_AGENT_TERMINAL_EVENT = "woohaa3-send-to-agent-terminal";

export type OpenAgentTerminalDetail = {
  /** 已存在的会话 ID（直接切换聚焦）。 */
  sessionId?: string;
  /** 按画布节点聚焦已绑定的终端（没有 sessionId 时使用）。 */
  nodeId?: string;
  canvasId?: string;
  /** 尚未创建时直接按该规格拉起新会话。 */
  create?: CreateAgentTerminalRequest;
  /** 可选直接展示已创建好的 session 快照。 */
  session?: AgentTerminalSessionView;
};

export type SendContextToAgentTerminalDetail = {
  text: string;
  submit?: boolean;
  sessionId?: string;
  canvasId?: string;
  nodeId?: string;
};

export function dispatchOpenAgentTerminal(detail: OpenAgentTerminalDetail): void {
  globalThis.dispatchEvent(new CustomEvent<OpenAgentTerminalDetail>(OPEN_AGENT_TERMINAL_EVENT, { detail }));
}

export function dispatchSendContextToAgentTerminal(detail: SendContextToAgentTerminalDetail): void {
  globalThis.dispatchEvent(
    new CustomEvent<SendContextToAgentTerminalDetail>(SEND_CONTEXT_TO_AGENT_TERMINAL_EVENT, { detail }),
  );
}

export function agentTerminalWsUrl(sessionId: string): string {
  const path = appPublicUrl(`${AGENT_TERMINALS_BASE_PATH}/${encodeURIComponent(sessionId)}/ws`);
  if (typeof window === "undefined" || !window.location) return path;
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}${path.startsWith("/") ? path : `/${path}`}`;
}

export type ClientResult<T> = { ok: true; value: T } | { ok: false; error: string; status?: number };

async function requestJson<T>(
  path: string,
  init?: RequestInit,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ClientResult<T>> {
  try {
    const response = await fetchImpl(appPublicUrl(path), {
      credentials: "same-origin",
      headers: {
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
      ...init,
    });
    const text = await response.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!response.ok) {
      const msg =
        (typeof parsed.message === "string" && parsed.message) ||
        (typeof parsed.error === "string" && parsed.error) ||
        `请求失败 (${response.status})`;
      return { ok: false, error: msg, status: response.status };
    }
    return { ok: true, value: parsed as T };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function fetchAgentCatalog(
  fetchImpl?: typeof fetch,
): Promise<ClientResult<AgentTerminalCatalogSnapshot>> {
  return requestJson<AgentTerminalCatalogSnapshot>(AGENT_CATALOG_BASE_PATH, { method: "GET" }, fetchImpl);
}

export async function installAgentCatalogTool(
  toolId: Exclude<AgentCatalogToolId, "custom">,
  fetchImpl?: typeof fetch,
): Promise<ClientResult<{ ok: true }>> {
  return requestJson<{ ok: true }>(
    `${AGENT_CATALOG_BASE_PATH}/tools/${encodeURIComponent(toolId)}/install`,
    { method: "POST" },
    fetchImpl,
  );
}

export async function cancelAgentCatalogToolInstall(
  toolId: Exclude<AgentCatalogToolId, "custom">,
  fetchImpl?: typeof fetch,
): Promise<ClientResult<{ ok: true }>> {
  return requestJson<{ ok: true }>(
    `${AGENT_CATALOG_BASE_PATH}/tools/${encodeURIComponent(toolId)}/cancel`,
    { method: "POST" },
    fetchImpl,
  );
}

export async function saveCustomAgentTool(
  input: { id?: string; label: string; command: string[]; description?: string },
  fetchImpl?: typeof fetch,
): Promise<ClientResult<{ tool: AgentCatalogEntry }>> {
  return requestJson<{ tool: AgentCatalogEntry }>(
    `${AGENT_CATALOG_BASE_PATH}/custom-tools`,
    { method: "POST", body: JSON.stringify(input) },
    fetchImpl,
  );
}

export async function deleteCustomAgentTool(
  id: string,
  fetchImpl?: typeof fetch,
): Promise<ClientResult<{ ok: true }>> {
  return requestJson<{ ok: true }>(
    `${AGENT_CATALOG_BASE_PATH}/custom-tools/${encodeURIComponent(id)}`,
    { method: "DELETE" },
    fetchImpl,
  );
}

export async function setAgentCatalogToolEnabled(
  toolId: string,
  enabled: boolean,
  fetchImpl?: typeof fetch,
): Promise<ClientResult<{ ok: true }>> {
  return requestJson<{ ok: true }>(
    `${AGENT_CATALOG_BASE_PATH}/tools/${encodeURIComponent(toolId)}/enabled`,
    { method: "POST", body: JSON.stringify({ enabled }) },
    fetchImpl,
  );
}

export async function setProviderToolOverride(
  input: { serviceConnectionId: string; overrideToolId: Exclude<AgentCatalogToolId, "custom"> | null },
  fetchImpl?: typeof fetch,
): Promise<ClientResult<{ ok: true }>> {
  return requestJson<{ ok: true }>(
    `${AGENT_CATALOG_BASE_PATH}/provider-override`,
    { method: "POST", body: JSON.stringify(input) },
    fetchImpl,
  );
}

export type ListAgentTerminalsQuery = {
  includeFinished?: boolean;
  canvasId?: string;
  nodeId?: string;
};

export async function listAgentTerminals(
  includeFinishedOrQuery: boolean | ListAgentTerminalsQuery = false,
  fetchImpl?: typeof fetch,
): Promise<ClientResult<{ sessions: AgentTerminalSessionView[] }>> {
  const query = typeof includeFinishedOrQuery === "boolean"
    ? { includeFinished: includeFinishedOrQuery }
    : includeFinishedOrQuery;
  const params = new URLSearchParams();
  if (query.includeFinished) params.set("includeFinished", "1");
  if (query.canvasId) params.set("canvasId", query.canvasId);
  if (query.nodeId) params.set("nodeId", query.nodeId);
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  return requestJson<{ sessions: AgentTerminalSessionView[] }>(
    `${AGENT_TERMINALS_BASE_PATH}${suffix}`,
    { method: "GET" },
    fetchImpl,
  );
}

export async function createAgentTerminal(
  input: CreateAgentTerminalRequest,
  fetchImpl?: typeof fetch,
): Promise<ClientResult<{ session: AgentTerminalSessionView }>> {
  return requestJson<{ session: AgentTerminalSessionView }>(
    AGENT_TERMINALS_BASE_PATH,
    { method: "POST", body: JSON.stringify(input) },
    fetchImpl,
  );
}

export async function sendAgentTerminalContext(
  sessionId: string,
  input: SendAgentTerminalContextRequest,
  fetchImpl?: typeof fetch,
): Promise<ClientResult<{ ok: true }>> {
  return requestJson<{ ok: true }>(
    `${AGENT_TERMINALS_BASE_PATH}/${encodeURIComponent(sessionId)}/context`,
    { method: "POST", body: JSON.stringify(input) },
    fetchImpl,
  );
}

export async function interruptAgentTerminal(
  sessionId: string,
  fetchImpl?: typeof fetch,
): Promise<ClientResult<{ ok: true }>> {
  return requestJson<{ ok: true }>(
    `${AGENT_TERMINALS_BASE_PATH}/${encodeURIComponent(sessionId)}/interrupt`,
    { method: "POST" },
    fetchImpl,
  );
}

export async function killAgentTerminal(
  sessionId: string,
  fetchImpl?: typeof fetch,
): Promise<ClientResult<{ ok: true }>> {
  return requestJson<{ ok: true }>(
    `${AGENT_TERMINALS_BASE_PATH}/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
    fetchImpl,
  );
}
