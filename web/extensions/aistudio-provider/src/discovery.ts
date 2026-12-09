/**
 * 从 Google AI Studio `GET /v1beta/models` 发现生图模型并与卡片对账。
 *
 * 鉴权一律走 `x-goog-api-key` 请求头（不拼进 `?key=` 查询参数，避免凭据出现在日志或异常 URL 里）。
 * 与百炼同口径：`ListModels` 只返回模型身份与 token 限制，给不出画幅、分辨率档位、透明背景等
 * 能力事实，因此注册表仍以卡片为准，发现结果只做对账（缺失时标 `executable = false`，未覆盖时提示）。
 */
import { AISTUDIO_MODELS_PATH, aiStudioOrigin } from "./shared.js";

const DISCOVERY_TIMEOUT_MS = 15_000;
const PAGE_SIZE = 1000;
const MAX_PAGES = 20;

export type AiStudioListedModel = {
  id: string;
  displayName: string;
  description?: string;
};

export type AiStudioDiscoveryResult =
  | {
      ok: true;
      /** 上游返回的生图模型（含卡片未覆盖的新生图模型）。 */
      models: readonly AiStudioListedModel[];
      /** 卡片已登记但上游这次未返回的 id。 */
      missing: readonly string[];
      /** 上游返回了生图模型、但卡片尚未覆盖的 id。 */
      uncovered: readonly string[];
      /** 清单是否翻完（没有残留 `nextPageToken`）；未翻完时不做不可用降级。 */
      complete: boolean;
    }
  | { ok: false; message: string };

/**
 * 判断 `ListModels` 中的模型 id 是否属于 Nano Banana / Gemini 原生生图模型。
 *
 * 排除已下线的 `imagen-*` 与纯向量/文本模型；卡片中已登记的 id 一律视为生图模型。
 */
export function isAiStudioImageModelId(id: string, knownLower?: ReadonlySet<string>): boolean {
  const lower = id.trim().toLowerCase();
  if (lower === "") return false;
  if (knownLower?.has(lower)) return true;
  if (lower.includes("imagen")) return false;
  return /nano-?banana|-image(?:$|-)/.test(lower);
}

/** 解析单页 `GET /v1beta/models` 响应。 */
export function parseAiStudioModelsPage(
  payload: unknown,
  knownLower?: ReadonlySet<string>
): { models: AiStudioListedModel[]; nextPageToken: string } {
  const root = isRecord(payload) ? payload : {};
  const raw = Array.isArray(root.models) ? root.models : [];
  const seen = new Set<string>();
  const models: AiStudioListedModel[] = [];

  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const rawName = typeof entry.name === "string" ? entry.name.trim() : "";
    const baseId = typeof entry.baseModelId === "string" ? entry.baseModelId.trim() : "";
    const id = rawName.replace(/^models\//, "") || baseId;
    if (id === "" || seen.has(id) || !isAiStudioImageModelId(id, knownLower)) continue;
    seen.add(id);
    const displayName = typeof entry.displayName === "string" && entry.displayName.trim() !== ""
      ? entry.displayName.trim()
      : id;
    models.push({
      id,
      displayName,
      ...(typeof entry.description === "string" && entry.description.trim() !== ""
        ? { description: entry.description.trim() }
        : {})
    });
  }

  const nextPageToken = typeof root.nextPageToken === "string" ? root.nextPageToken.trim() : "";
  return { models, nextPageToken };
}

export async function discoverAiStudioModels(options: {
  baseUrl: string;
  apiKey?: string;
  known?: readonly string[];
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
}): Promise<AiStudioDiscoveryResult> {
  const apiKey = (options.apiKey ?? "").trim();
  if (apiKey === "") return { ok: false, message: "先配置 API Key" };
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const origin = aiStudioOrigin(options.baseUrl);
  const known = new Map((options.known ?? []).map((id) => [id.trim().toLowerCase(), id.trim()] as const));
  const knownLower = new Set(known.keys());

  const collected: AiStudioListedModel[] = [];
  const seen = new Set<string>();
  let pageToken = "";
  let complete = false;

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const query = new URLSearchParams({ pageSize: String(PAGE_SIZE) });
    if (pageToken !== "") query.set("pageToken", pageToken);
    const url = `${origin}${AISTUDIO_MODELS_PATH}?${query.toString()}`;
    let payload: unknown;
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: {
          "x-goog-api-key": apiKey,
          accept: "application/json"
        },
        signal: AbortSignal.timeout(options.timeoutMs ?? DISCOVERY_TIMEOUT_MS)
      });
      if (!response.ok) {
        return { ok: false, message: `读取 Google AI Studio 模型列表失败（HTTP ${response.status}）` };
      }
      payload = await response.json();
    } catch (error) {
      return {
        ok: false,
        message: `读取 Google AI Studio 模型列表失败：${error instanceof Error ? error.message : String(error)}`
      };
    }

    const parsed = parseAiStudioModelsPage(payload, knownLower);
    for (const model of parsed.models) {
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      collected.push(model);
    }

    if (parsed.nextPageToken === "" || parsed.nextPageToken === pageToken) {
      complete = true;
      break;
    }
    pageToken = parsed.nextPageToken;
  }

  if (collected.length === 0) {
    return {
      ok: false,
      message: "模型列表里没有生图模型：确认 Gemini API Key 有效且当前账号已开通 Nano Banana 生图模型"
    };
  }

  const present = new Set(collected.map((model) => model.id.toLowerCase()));
  const missing = [...known].filter(([lower]) => !present.has(lower)).map(([, id]) => id);
  const uncovered = collected.map((model) => model.id).filter((id) => !known.has(id.toLowerCase()));

  return { ok: true, models: collected, missing, uncovered, complete };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
