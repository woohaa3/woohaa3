/**
 * `/api/agent-catalog` 快照聚合。daemon 不可用时降级为内置目录，不抛 500。
 */
import {
  BUILTIN_AGENT_CATALOG_TOOL_IDS,
  recommendedToolForWireApi,
  type AgentCatalogEntry,
  type AgentCatalogToolId,
  type AgentProviderWireApi,
  type AgentTerminalCatalogSnapshot,
  type AgentTerminalSessionView,
  type ProviderTerminalRecommendation,
  type ServiceConnectionView
} from "@woohaa3/contracts";
import type { AgentTerminalStoreData } from "./store.js";
import { wireApiForProtocol } from "./provider.js";

const BUILTIN_META: Record<Exclude<AgentCatalogToolId, "custom">, Pick<AgentCatalogEntry, "label" | "installable" | "supportsProviderInjection">> = {
  codex: { label: "Codex", installable: true, supportsProviderInjection: true },
  claude: { label: "Claude Code", installable: true, supportsProviderInjection: true },
  agy: { label: "Antigravity", installable: false, supportsProviderInjection: false },
  opencode: { label: "OpenCode", installable: true, supportsProviderInjection: true },
  codebuddy: { label: "CodeBuddy", installable: false, supportsProviderInjection: false },
  "dsh-tui": { label: "DSH TUI", installable: true, supportsProviderInjection: true }
};

export function builtinCatalogDefaults(): AgentCatalogEntry[] {
  return BUILTIN_AGENT_CATALOG_TOOL_IDS.map((toolId) => ({
    toolId,
    ...BUILTIN_META[toolId],
    enabled: true,
    binarySource: "none",
    binaryPath: null,
    version: null,
    authDetected: false,
    installState: "idle"
  }));
}

function asEntry(value: unknown): AgentCatalogEntry | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const toolId = raw.toolId ?? raw.tool_id;
  if (typeof toolId !== "string" || !(toolId in BUILTIN_META)) return null;
  const id = toolId as Exclude<AgentCatalogToolId, "custom">;
  const meta = BUILTIN_META[id];
  const source = raw.binarySource ?? raw.binary_source;
  const installState = raw.installState ?? raw.install_state;
  return {
    toolId: id,
    label: typeof raw.label === "string" && raw.label ? raw.label : meta.label,
    installable: typeof raw.installable === "boolean" ? raw.installable : meta.installable,
    binarySource: source === "managed" || source === "local" || source === "none" ? source : "none",
    binaryPath: typeof (raw.binaryPath ?? raw.binary_path) === "string" ? String(raw.binaryPath ?? raw.binary_path) : null,
    version: typeof raw.version === "string" ? raw.version : null,
    authDetected: raw.authDetected === true || raw.auth_detected === true,
    supportsProviderInjection: typeof raw.supportsProviderInjection === "boolean"
      ? raw.supportsProviderInjection
      : typeof raw.supports_provider_injection === "boolean"
        ? raw.supports_provider_injection
        : meta.supportsProviderInjection,
    ...(Array.isArray(raw.models) ? { models: raw.models.filter((item): item is string => typeof item === "string" && item.trim() !== "") } : {}),
    ...(typeof (raw.defaultModel ?? raw.default_model) === "string" ? { defaultModel: String(raw.defaultModel ?? raw.default_model) } : {}),
    installState: installState === "installing" || installState === "installed" || installState === "failed" || installState === "idle"
      ? installState
      : "idle",
    ...(typeof (raw.installProgress ?? raw.install_progress) === "number" ? { installProgress: Number(raw.installProgress ?? raw.install_progress) } : {}),
    ...(typeof (raw.installError ?? raw.install_error) === "string" ? { installError: String(raw.installError ?? raw.install_error) } : {})
  };
}

export function catalogEntriesFromProbe(result: unknown): AgentCatalogEntry[] {
  const tools = result && typeof result === "object" ? (result as { tools?: unknown }).tools : undefined;
  const probed = Array.isArray(tools) ? tools.flatMap((item) => {
    const entry = asEntry(item);
    return entry ? [entry] : [];
  }) : [];
  return BUILTIN_AGENT_CATALOG_TOOL_IDS.map((toolId) => probed.find((item) => item.toolId === toolId) ?? builtinCatalogDefaults().find((item) => item.toolId === toolId)!);
}

export function customCatalogEntries(store: AgentTerminalStoreData): Array<AgentCatalogEntry & { id: string; enabled: boolean }> {
  const disabled = new Set(store.disabledTools ?? []);
  return store.tools.map((tool) => ({
    id: tool.id,
    toolId: "custom" as const,
    label: tool.label,
    ...(tool.description ? { description: tool.description } : {}),
    enabled: !disabled.has(tool.id),
    installable: false,
    binarySource: "local" as const,
    binaryPath: tool.command[0] ?? null,
    version: null,
    authDetected: false,
    supportsProviderInjection: false,
    customCommand: tool.command,
    installState: "installed" as const
  }));
}

const AGENT_WIRE_PROTOCOLS = new Set<string>(["responses", "messages", "chat-completions"]);

function agentTextCapabilities(view: ServiceConnectionView) {
  const all = view.capabilities.filter((item) => item.purpose === "text");
  const wire = all.filter((item) => AGENT_WIRE_PROTOCOLS.has(item.protocol));
  return wire.length > 0 ? wire : all;
}

function preferredTextProtocol(view: ServiceConnectionView): string {
  const protocols = agentTextCapabilities(view).map((item) => item.protocol);
  if (protocols.includes("responses")) return "responses";
  if (protocols.includes("messages")) return "messages";
  return protocols[0] ?? "chat-completions";
}

function toolReady(tools: readonly AgentCatalogEntry[], toolId: Exclude<AgentCatalogToolId, "custom">): boolean {
  const entry = tools.find((item) => item.toolId === toolId);
  return entry?.binarySource === "managed" || entry?.binarySource === "local" || entry?.installState === "installed";
}

export function providerRecommendations(
  connections: readonly ServiceConnectionView[],
  tools: readonly AgentCatalogEntry[],
  overrides: AgentTerminalStoreData["overrides"]
): ProviderTerminalRecommendation[] {
  return connections.flatMap((view) => {
    if (view.removed || !view.enabled) return [];
    const text = agentTextCapabilities(view);
    if (text.length === 0) return [];
    const wireApi: AgentProviderWireApi = wireApiForProtocol(preferredTextProtocol(view));
    const recommendedToolId = recommendedToolForWireApi(wireApi);
    const override = overrides[view.serviceConnectionId];
    const overrideToolId = override === undefined ? null : override;
    const effectiveToolId = overrideToolId ?? recommendedToolId;
    const ready = toolReady(tools, effectiveToolId);
    const entry = tools.find((item) => item.toolId === effectiveToolId);
    const models = [...new Set(text.map((item) => item.modelId))];
    return [{
      serviceConnectionId: view.serviceConnectionId,
      name: view.name,
      llmModels: models,
      defaultModel: models[0] ?? null,
      wireApi,
      recommendedToolId,
      overrideToolId,
      effectiveToolId,
      toolReady: ready,
      canOneClickInstall: !ready && entry?.installable === true,
      credentialConfigured: view.credentialConfigured
    }];
  });
}

export function buildCatalogSnapshot(input: {
  probe: unknown | null;
  probeError?: string | null;
  store: AgentTerminalStoreData;
  connections: readonly ServiceConnectionView[];
  sessions: readonly AgentTerminalSessionView[];
  now?: string;
}): AgentTerminalCatalogSnapshot {
  const runtimeAvailable = input.probe !== null && !input.probeError;
  const disabled = new Set(input.store.disabledTools ?? []);
  const rawTools = runtimeAvailable ? catalogEntriesFromProbe(input.probe) : builtinCatalogDefaults();
  const tools = rawTools.map((entry) => ({
    ...entry,
    enabled: !disabled.has(entry.toolId)
  }));
  const customTools = customCatalogEntries(input.store);
  return {
    tools,
    customTools,
    providerRecommendations: providerRecommendations(input.connections, tools, input.store.overrides),
    activeSessions: [...input.sessions],
    runtimeAvailable,
    ...(input.probeError ? { runtimeError: input.probeError } : {}),
    observedAt: input.now ?? new Date().toISOString()
  };
}
