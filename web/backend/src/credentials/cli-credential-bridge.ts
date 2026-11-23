/**
 * 宿主凭据 → `woohaa3-cli` 统一加密金库（`credentials-v1`）的无感迁移与双向同步桥。
 *
 * - 启动期一次性幂等调用 `credentials.importLegacy`，把历史 `woohaa.secrets.yml`
 *   与个人 `ServiceConnection` 凭据导入 `woohaa3-cli` `<stateDir>/credentials.sqlite`；
 *   保留原文件只读备份，且不覆盖用户已在 CLI 金库里更新过的密钥。
 * - 运行期订阅 `SettingsService` 中所有 `providers.*` 变更，即时同步到 `credentials.save`，
 *   使 `woohaa3-cli` 始终作为唯一最新的加密凭据权威。
 */
import { createHash } from "node:crypto";
import type {
  CliCredentialEndpoint,
  CliCredentialImportLegacyInput,
  CliCredentialImportLegacyResult,
  CliCredentialSaveInput,
  ServiceConnectionActor,
  ServiceConnectionRegistry
} from "@woohaa3/application-service";
import type { ServiceConnectionView } from "@woohaa3/contracts";
import type { SettingsService } from "../settings/settings-service.js";
import { resolveTerminalProviderCredential } from "../agent-terminals/provider.js";

export type CliVaultClient = {
  credentialsImportLegacy(params: CliCredentialImportLegacyInput): Promise<CliCredentialImportLegacyResult>;
  credentialsSave(params: CliCredentialSaveInput): Promise<unknown>;
};

export type CliCredentialBridgeDeps = {
  settings?: SettingsService | null;
  registry?: (Pick<ServiceConnectionRegistry, "list" | "get" | "resolve">) | null;
  actor: ServiceConnectionActor;
  client: CliVaultClient;
  logger?: (event: Record<string, unknown>) => void;
};

function secretFingerprint(secret: string): string {
  return createHash("sha256").update("woohaa3-bridge-fp:").update(secret).digest("hex").slice(0, 16);
}

function normalizeEndpoints(list: readonly { protocol: string; baseUrl: string }[]): CliCredentialEndpoint[] {
  const out: CliCredentialEndpoint[] = [];
  const seen = new Set<string>();
  for (const ep of list) {
    const protocol = ep.protocol.trim();
    const baseUrl = ep.baseUrl.trim().replace(/\/+$/, "");
    if (!protocol || !baseUrl) continue;
    const key = `${protocol}::${baseUrl}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ protocol, baseUrl });
  }
  return out;
}

function collectSettingsProviderEntries(settings: SettingsService): CliCredentialSaveInput[] {
  const described = settings.describe();
  const providerPrefixes = new Set<string>();
  for (const field of described) {
    const match = /^(providers\.[^.]+)\./.exec(field.key);
    if (match?.[1]) providerPrefixes.add(match[1]);
  }
  const pluginsByPrefix = new Map(
    settings
      .plugins()
      .filter((plugin) => typeof plugin.configPrefix === "string" && plugin.configPrefix.startsWith("providers."))
      .map((plugin) => [plugin.configPrefix!, plugin])
  );

  const entries: CliCredentialSaveInput[] = [];
  for (const prefix of [...providerPrefixes].sort()) {
    const providerId = prefix.slice("providers.".length);
    const section = settings.section(prefix);
    const rawKey = typeof section.apiKey === "string" ? section.apiKey.trim() : "";
    if (!rawKey) continue;
    const rawBaseUrl =
      typeof section.baseUrl === "string"
        ? section.baseUrl.trim()
        : typeof section.baseURL === "string"
          ? section.baseURL.trim()
          : "";
    const endpoints: CliCredentialEndpoint[] = [];
    if (rawBaseUrl) {
      endpoints.push({ protocol: `provider:${providerId}`, baseUrl: rawBaseUrl.replace(/\/+$/, "") });
    }
    const plugin = pluginsByPrefix.get(prefix);
    entries.push({
      id: `provider:${providerId}`,
      scope: "site",
      kind: "api",
      providerId,
      name: plugin?.label ?? providerId,
      endpoints,
      enabled: true,
      apiKey: rawKey
    });
  }
  return entries;
}

async function collectRegistryEntries(
  registry: Pick<ServiceConnectionRegistry, "list" | "get" | "resolve">,
  actor: ServiceConnectionActor
): Promise<CliCredentialSaveInput[]> {
  let connections: ServiceConnectionView[];
  try {
    connections = await registry.list(actor);
  } catch {
    return [];
  }
  const entries: CliCredentialSaveInput[] = [];
  for (const view of connections) {
    if (view.removed || !view.credentialConfigured) continue;
    let resolvedKey = "";
    try {
      const resolved = await resolveTerminalProviderCredential(registry, actor, view.serviceConnectionId);
      resolvedKey = resolved.apiKey.trim();
    } catch {
      // 非文本或暂不可解析的连接跳过（站点设置层已覆盖 `provider:<id>`）。
      continue;
    }
    if (!resolvedKey) continue;
    const providerEndpoint = view.endpoints.find((ep) => ep.protocol.startsWith("provider:"));
    const providerId = providerEndpoint
      ? providerEndpoint.protocol.slice("provider:".length)
      : view.serviceConnectionId;
    entries.push({
      id: view.serviceConnectionId,
      scope: view.scope === "personal" ? "personal" : "site",
      kind: view.kind || "api",
      providerId,
      name: view.name,
      endpoints: normalizeEndpoints(view.endpoints),
      enabled: view.enabled,
      apiKey: resolvedKey
    });
  }
  return entries;
}

export async function collectLegacyProviderCredentials(
  deps: Pick<CliCredentialBridgeDeps, "settings" | "registry" | "actor">
): Promise<{ entries: CliCredentialSaveInput[]; sourceHash: string }> {
  const byId = new Map<string, CliCredentialSaveInput>();
  if (deps.settings) {
    for (const entry of collectSettingsProviderEntries(deps.settings)) {
      byId.set(entry.id, entry);
    }
  }
  if (deps.registry) {
    for (const entry of await collectRegistryEntries(deps.registry, deps.actor)) {
      byId.set(entry.id, entry);
      // 同时补齐 `provider:<providerId>` 的标准对话端点（例如 TokenHub 的 `/v1`）
      const siteId = `provider:${entry.providerId}`;
      const existingSite = byId.get(siteId);
      if (existingSite && entry.endpoints?.length) {
        existingSite.endpoints = normalizeEndpoints([
          ...(existingSite.endpoints ?? []),
          ...entry.endpoints
        ]);
      }
    }
  }
  const entries = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  const hashInput = entries.map((e) => ({
    id: e.id,
    scope: e.scope,
    providerId: e.providerId,
    endpoints: e.endpoints,
    fp: e.apiKey ? secretFingerprint(e.apiKey) : ""
  }));
  const sourceHash = createHash("sha256").update(JSON.stringify(hashInput)).digest("hex");
  return { entries, sourceHash };
}

export async function syncLegacyCredentialsToCliVault(
  deps: CliCredentialBridgeDeps
): Promise<CliCredentialImportLegacyResult | null> {
  const { entries, sourceHash } = await collectLegacyProviderCredentials(deps);
  if (entries.length === 0) return null;
  try {
    const result = await deps.client.credentialsImportLegacy({
      sourceId: "legacy-host-v1",
      sourceHash,
      overwriteExisting: false,
      entries
    });
    deps.logger?.({
      event: "cli-credentials-legacy-synced",
      total: entries.length,
      imported: result.imported,
      skipped: result.skipped,
      alreadyMigrated: result.alreadyMigrated
    });
    return result;
  } catch (error) {
    deps.logger?.({
      event: "cli-credentials-legacy-sync-deferred",
      message: error instanceof Error ? error.message : String(error)
    });
    return null;
  }
}

export function startCliCredentialSync(deps: CliCredentialBridgeDeps): () => void {
  void syncLegacyCredentialsToCliVault(deps);
  if (!deps.settings) return () => undefined;
  const providerKeys = deps.settings
    .describe()
    .map((field) => field.key)
    .filter((key) => key.startsWith("providers."));
  if (providerKeys.length === 0) return () => undefined;

  return deps.settings.subscribe(providerKeys, () => {
    void (async () => {
      const { entries } = await collectLegacyProviderCredentials(deps);
      for (const entry of entries) {
        await deps.client.credentialsSave(entry).catch(() => undefined);
      }
    })();
  });
}
