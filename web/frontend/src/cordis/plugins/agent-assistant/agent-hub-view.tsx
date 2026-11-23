import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BUILTIN_AGENT_CATALOG_TOOL_IDS,
  type AgentCatalogEntry,
  type AgentCatalogToolId,
  type AgentTerminalCatalogSnapshot,
  type ProviderTerminalRecommendation,
} from "@woohaa3/contracts";
import { Button, IconButton, ServiceLogo, SettingsFeedback, Switch } from "@woohaa3/ui";
import { SelectInput, TextInput } from "@woohaa3/ui/forms";
import {
  AgentIcon,
  CheckIcon,
  DownloadIcon,
  PlusIcon,
  RefreshIcon,
  SettingsIcon,
  SparklesIcon,
  ToolsIcon,
  TrashIcon,
} from "@woohaa3/ui/icons";
import { appPublicUrl } from "../../services/app-base-path.js";
import {
  cancelAgentCatalogToolInstall,
  deleteCustomAgentTool,
  fetchAgentCatalog,
  installAgentCatalogTool,
  saveCustomAgentTool,
  setProviderToolOverride,
} from "../../services/agent-terminals-client.js";

type BuiltinToolId = Exclude<AgentCatalogToolId, "custom">;

const TOOL_LABELS: Record<BuiltinToolId, string> = {
  codex: "Codex",
  claude: "Claude Code",
  agy: "Antigravity",
  opencode: "OpenCode",
  codebuddy: "CodeBuddy",
  "dsh-tui": "DSH TUI",
};

const DEFAULT_INJECTABLE_TOOL_IDS: readonly BuiltinToolId[] = [
  "codex",
  "claude",
  "opencode",
  "dsh-tui",
];

const API_PRESETS = [
  { label: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  { label: "Anthropic", baseUrl: "https://api.anthropic.com" },
  { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
] as const;

type CustomCatalogEntry = AgentCatalogEntry & { id?: string };

export type AgentHubViewProps = {
  catalog?: AgentTerminalCatalogSnapshot | null;
  onCatalogChange?: (snapshot: AgentTerminalCatalogSnapshot) => void;
  onRefreshCatalog?: () => Promise<AgentTerminalCatalogSnapshot | null>;
  onConfigureProvider?: (serviceConnectionId: string) => void;
  onOpenMoreProviders?: () => void;
  onProviderSaved?: () => void;
  onConfigurationSaved?: () => void;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
};

export function toolDisplayName(toolId: AgentCatalogToolId, fallback?: string): string {
  if (fallback) return fallback;
  if (toolId === "custom") return "自定义工具";
  return TOOL_LABELS[toolId] ?? toolId;
}

export function parseCustomCommand(raw: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        result.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) result.push(current);
  return result;
}

function inferAdapterIdFromUrl(baseUrl: string): string {
  const lower = baseUrl.toLowerCase();
  if (lower.includes("anthropic.com") || lower.includes("claude")) return "anthropic-messages";
  if (lower.includes("api.openai.com")) return "openai-responses";
  return "compat-chat";
}

async function setAgentCatalogToolEnabled(
  toolId: string,
  enabled: boolean,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const response = await fetchImpl(
      appPublicUrl(`/api/agent-catalog/tools/${encodeURIComponent(toolId)}/enabled`),
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      },
    );
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    if (!response.ok) {
      const msg =
        (typeof parsed.message === "string" && parsed.message) ||
        (typeof parsed.error === "string" && parsed.error) ||
        `操作失败 (${response.status})`;
      return { ok: false, error: msg };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function ToolBrandMark({ toolId, size = 18 }: { toolId: AgentCatalogToolId; size?: number }) {
  if (toolId === "codex" || toolId === "opencode" || toolId === "codebuddy") {
    return <ServiceLogo service={toolId} size={size} />;
  }
  if (toolId === "claude") {
    return <ServiceLogo service="anthropic" size={size} />;
  }
  if (toolId === "agy") {
    return <SparklesIcon size={size} />;
  }
  if (toolId === "custom") {
    return <ToolsIcon size={size} />;
  }
  return <AgentIcon size={size} />;
}

function normalizeBuiltinTools(tools: readonly AgentCatalogEntry[]): AgentCatalogEntry[] {
  const byId = new Map<string, AgentCatalogEntry>();
  for (const item of tools) {
    if (item.toolId !== "custom") byId.set(item.toolId, item);
  }
  const merged = BUILTIN_AGENT_CATALOG_TOOL_IDS.map((toolId): AgentCatalogEntry => {
    const found = byId.get(toolId);
    if (found) return found;
    return {
      toolId,
      label: TOOL_LABELS[toolId],
      installable: toolId !== "agy" && toolId !== "codebuddy",
      binarySource: "none",
      binaryPath: null,
      version: null,
      authDetected: false,
      supportsProviderInjection: DEFAULT_INJECTABLE_TOOL_IDS.includes(toolId),
      installState: "idle",
    };
  });
  const rank = (entry: AgentCatalogEntry): number => {
    if (entry.binarySource !== "none" && entry.authDetected) return 0;
    if (entry.installState === "installing") return 1;
    if (entry.binarySource !== "none") return 2;
    return 3;
  };
  return merged
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index)
    .map((item) => item.entry);
}

function isToolInstalled(tool: AgentCatalogEntry | undefined): boolean {
  if (!tool) return false;
  return tool.binarySource !== "none" || tool.installState === "installed";
}

export function AgentHubView({
  catalog: externalCatalog,
  onCatalogChange,
  onRefreshCatalog,
  onConfigureProvider,
  onOpenMoreProviders,
  onProviderSaved,
  onConfigurationSaved,
  fetchImpl,
  pollIntervalMs = 1000,
}: AgentHubViewProps) {
  const [internalCatalog, setInternalCatalog] = useState<AgentTerminalCatalogSnapshot | null>(
    externalCatalog ?? null,
  );
  const [loading, setLoading] = useState(externalCatalog === undefined);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localInstalling, setLocalInstalling] = useState<ReadonlySet<BuiltinToolId>>(() => new Set());
  const [expandedAdvanced, setExpandedAdvanced] = useState<string | null>(null);
  const [overridingId, setOverridingId] = useState<string | null>(null);
  const [togglingToolId, setTogglingToolId] = useState<string | null>(null);

  // Quick API Key inline form
  const [showApiForm, setShowApiForm] = useState(false);
  const [apiBaseUrl, setApiBaseUrl] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const [apiSaving, setApiSaving] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);

  // Custom tool inline form
  const [showCustomForm, setShowCustomForm] = useState(false);
  const [customLabel, setCustomLabel] = useState("");
  const [customCommandText, setCustomCommandText] = useState("");
  const [customSaving, setCustomSaving] = useState(false);
  const [customError, setCustomError] = useState<string | null>(null);
  const [deletingCustomId, setDeletingCustomId] = useState<string | null>(null);

  const localToolsRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  const trackedInstallsRef = useRef<Set<BuiltinToolId>>(new Set());
  const onConfigurationSavedRef = useRef(onConfigurationSaved);
  onConfigurationSavedRef.current = onConfigurationSaved;

  const snapshot = externalCatalog !== undefined ? externalCatalog : internalCatalog;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (externalCatalog !== undefined) {
      setInternalCatalog(externalCatalog);
      setLoading(false);
    }
  }, [externalCatalog]);

  // 同步快照里已经处于 installing 的工具，确保轮询完成时触发目录刷新。
  useEffect(() => {
    if (!snapshot) return;
    for (const tool of snapshot.tools) {
      if (tool.toolId !== "custom" && tool.installState === "installing") {
        trackedInstallsRef.current.add(tool.toolId);
      }
    }
  }, [snapshot]);

  const applySnapshot = useCallback(
    (next: AgentTerminalCatalogSnapshot) => {
      if (!mountedRef.current) return;
      setInternalCatalog(next);
      onCatalogChange?.(next);
    },
    [onCatalogChange],
  );

  const refreshCatalog = useCallback(async (): Promise<AgentTerminalCatalogSnapshot | null> => {
    setRefreshing(true);
    try {
      if (onRefreshCatalog) {
        const next = await onRefreshCatalog();
        if (next && mountedRef.current) {
          setInternalCatalog(next);
          setError(null);
        }
        return next;
      }
      const result = await fetchAgentCatalog(fetchImpl);
      if (!mountedRef.current) return null;
      if (result.ok) {
        applySnapshot(result.value);
        setError(null);
        return result.value;
      }
      setError(result.error);
      return null;
    } finally {
      if (mountedRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [applySnapshot, fetchImpl, onRefreshCatalog]);

  useEffect(() => {
    if (externalCatalog !== undefined) return;
    void refreshCatalog();
  }, [externalCatalog, refreshCatalog]);

  const reconcileInstallProgress = useCallback((next: AgentTerminalCatalogSnapshot) => {
    let completedAny = false;
    const finishedIds: BuiltinToolId[] = [];
    for (const toolId of trackedInstallsRef.current) {
      const entry = next.tools.find((item) => item.toolId === toolId);
      if (!entry) continue;
      if (entry.installState === "failed") {
        finishedIds.push(toolId);
        setError(entry.installError || `${toolDisplayName(toolId)} 安装失败`);
      } else if (isToolInstalled(entry)) {
        finishedIds.push(toolId);
        completedAny = true;
      } else if (entry.installState === "idle") {
        finishedIds.push(toolId);
      }
    }
    if (finishedIds.length > 0) {
      for (const id of finishedIds) trackedInstallsRef.current.delete(id);
      setLocalInstalling((prev) => {
        if (prev.size === 0) return prev;
        const copy = new Set(prev);
        for (const id of finishedIds) copy.delete(id);
        return copy;
      });
    }
    if (completedAny) {
      onConfigurationSavedRef.current?.();
    }
  }, []);

  const hasInstallingInSnapshot = Boolean(
    snapshot?.tools.some((tool) => tool.installState === "installing"),
  );
  const shouldPoll = hasInstallingInSnapshot || localInstalling.size > 0;
  const refreshCatalogRef = useRef(refreshCatalog);
  refreshCatalogRef.current = refreshCatalog;
  const reconcileInstallProgressRef = useRef(reconcileInstallProgress);
  reconcileInstallProgressRef.current = reconcileInstallProgress;

  useEffect(() => {
    if (!shouldPoll) return;
    let active = true;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const tick = async () => {
      if (!active || !mountedRef.current) return;
      const next = await refreshCatalogRef.current();
      if (!active || !mountedRef.current) return;
      if (next) {
        reconcileInstallProgressRef.current(next);
      }
      if (active && mountedRef.current) {
        timer = globalThis.setTimeout(() => void tick(), pollIntervalMs);
      }
    };
    timer = globalThis.setTimeout(() => void tick(), pollIntervalMs);
    return () => {
      active = false;
      if (timer !== undefined) globalThis.clearTimeout(timer);
    };
  }, [pollIntervalMs, shouldPoll]);

  const sortedTools = useMemo(
    () => normalizeBuiltinTools(snapshot?.tools ?? []),
    [snapshot?.tools],
  );
  const customTools = (snapshot?.customTools ?? []) as readonly CustomCatalogEntry[];
  const providerRecommendations = snapshot?.providerRecommendations ?? [];

  const injectableTools = useMemo(() => {
    const fromCatalog = sortedTools.filter(
      (tool): tool is AgentCatalogEntry & { toolId: BuiltinToolId } =>
        tool.toolId !== "custom" && tool.supportsProviderInjection,
    );
    if (fromCatalog.length > 0) return fromCatalog;
    return DEFAULT_INJECTABLE_TOOL_IDS.map((toolId) => ({
      toolId,
      label: TOOL_LABELS[toolId],
    }));
  }, [sortedTools]);

  const toolById = useMemo(() => {
    const map = new Map<string, AgentCatalogEntry>();
    for (const tool of sortedTools) map.set(tool.toolId, tool);
    return map;
  }, [sortedTools]);

  const hasConfiguredProvider = providerRecommendations.some((rec) => rec.credentialConfigured);
  const hasReadyLocalTool =
    sortedTools.some((tool) => tool.binarySource !== "none" && tool.enabled !== false) ||
    customTools.some((tool) => tool.enabled !== false);
  const isColdStart = !loading && snapshot !== null && !hasConfiguredProvider && !hasReadyLocalTool;

  const handleInstallTool = async (toolId: BuiltinToolId) => {
    setError(null);
    trackedInstallsRef.current.add(toolId);
    setLocalInstalling((prev) => new Set(prev).add(toolId));
    const result = await installAgentCatalogTool(toolId, fetchImpl);
    if (!mountedRef.current) return;
    if (!result.ok) {
      trackedInstallsRef.current.delete(toolId);
      setLocalInstalling((prev) => {
        const copy = new Set(prev);
        copy.delete(toolId);
        return copy;
      });
      setError(result.error);
      return;
    }
    const next = await refreshCatalog();
    if (!mountedRef.current || !next) return;
    reconcileInstallProgress(next);
  };

  const handleCancelInstall = async (toolId: BuiltinToolId) => {
    setError(null);
    trackedInstallsRef.current.delete(toolId);
    setLocalInstalling((prev) => {
      const copy = new Set(prev);
      copy.delete(toolId);
      return copy;
    });
    const result = await cancelAgentCatalogToolInstall(toolId, fetchImpl);
    if (!mountedRef.current) return;
    if (!result.ok) setError(result.error);
    await refreshCatalog();
  };

  const handleToggleToolEnabled = async (toolId: string, enabled: boolean) => {
    setTogglingToolId(toolId);
    setError(null);
    try {
      const result = await setAgentCatalogToolEnabled(toolId, enabled, fetchImpl);
      if (!mountedRef.current) return;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      await refreshCatalog();
      if (!mountedRef.current) return;
      onConfigurationSaved?.();
    } finally {
      if (mountedRef.current) setTogglingToolId(null);
    }
  };

  const handleOverrideChange = async (
    rec: ProviderTerminalRecommendation,
    nextValue: string,
  ) => {
    const overrideToolId = nextValue === "__auto__" ? null : (nextValue as BuiltinToolId);
    setOverridingId(rec.serviceConnectionId);
    setError(null);
    try {
      const result = await setProviderToolOverride(
        { serviceConnectionId: rec.serviceConnectionId, overrideToolId },
        fetchImpl,
      );
      if (!mountedRef.current) return;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      await refreshCatalog();
      if (!mountedRef.current) return;
      onConfigurationSaved?.();
    } finally {
      if (mountedRef.current) setOverridingId(null);
    }
  };

  const handleQuickApiSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const baseUrl = apiBaseUrl.trim();
    const secret = apiSecret.trim();
    if (!baseUrl || !secret || apiSaving) return;
    setApiSaving(true);
    setApiError(null);
    try {
      const doFetch = fetchImpl ?? globalThis.fetch;
      const response = await doFetch(appPublicUrl("/api/sdk-agent/configure"), {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          adapterId: inferAdapterIdFromUrl(baseUrl),
          baseUrl,
          secret,
        }),
      });
      const text = await response.text();
      const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      if (!mountedRef.current) return;
      if (!response.ok) {
        const msg =
          (typeof parsed.message === "string" && parsed.message) ||
          (typeof parsed.error === "string" && parsed.error) ||
          `保存失败 (${response.status})`;
        setApiError(msg);
        return;
      }
      setApiSecret("");
      setApiBaseUrl("");
      setShowApiForm(false);
      if (onProviderSaved) onProviderSaved();
      else onConfigurationSaved?.();
      await refreshCatalog();
    } catch (err) {
      if (mountedRef.current) {
        setApiError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) setApiSaving(false);
    }
  };

  const handleSaveCustomTool = async (event: React.FormEvent) => {
    event.preventDefault();
    const label = customLabel.trim();
    const command = parseCustomCommand(customCommandText.trim());
    if (!label || command.length === 0 || customSaving) {
      setCustomError("请填写名称与启动命令");
      return;
    }
    setCustomSaving(true);
    setCustomError(null);
    try {
      const result = await saveCustomAgentTool({ label, command }, fetchImpl);
      if (!mountedRef.current) return;
      if (!result.ok) {
        setCustomError(result.error);
        return;
      }
      setCustomLabel("");
      setCustomCommandText("");
      setShowCustomForm(false);
      await refreshCatalog();
      if (!mountedRef.current) return;
      onConfigurationSaved?.();
    } finally {
      if (mountedRef.current) setCustomSaving(false);
    }
  };

  const handleDeleteCustomTool = async (id: string) => {
    setDeletingCustomId(id);
    setError(null);
    try {
      const result = await deleteCustomAgentTool(id, fetchImpl);
      if (!mountedRef.current) return;
      if (!result.ok) {
        setError(result.error);
        return;
      }
      await refreshCatalog();
      if (!mountedRef.current) return;
      onConfigurationSaved?.();
    } finally {
      if (mountedRef.current) setDeletingCustomId(null);
    }
  };

  if (loading && !snapshot) {
    return <div className="agent-hub__loading">正在检测 Agent 环境…</div>;
  }

  return (
    <div className="agent-hub" data-agent-hub="true">
      {error ? (
        <SettingsFeedback tone="danger">
          {error}{" "}
          <Button size="sm" onClick={() => void refreshCatalog()}>
            重试
          </Button>
        </SettingsFeedback>
      ) : null}

      {snapshot?.runtimeAvailable === false && snapshot.runtimeError ? (
        <SettingsFeedback tone="warning">{snapshot.runtimeError}</SettingsFeedback>
      ) : null}

      {isColdStart ? (
        <div className="agent-hub__cold-start" data-agent-hub-cold-start="true">
          <div className="agent-hub__cold-card">
            <strong>用本机 Agent 工具</strong>
            <Button
              size="sm"
              tone="primary"
              icon={<DownloadIcon size={14} />}
              onClick={() => localToolsRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" })}
            >
              从目录安装工具
            </Button>
          </div>
          <div className="agent-hub__cold-card">
            <strong>用我的模型 API</strong>
            <Button
              size="sm"
              icon={<PlusIcon size={14} />}
              onClick={() => setShowApiForm(true)}
            >
              填写 API 密钥
            </Button>
          </div>
        </div>
      ) : null}

      <section
        ref={localToolsRef}
        className="agent-hub__section"
        data-agent-hub-section="local-tools"
      >
        <div className="agent-hub__section-head">
          <h3>用本机 Agent 工具</h3>
          <div className="agent-hub__section-actions">
            <Button
              size="sm"
              tone="ghost"
              className="agent-hub__add-custom-trigger"
              icon={<PlusIcon size={14} />}
              onClick={() => {
                setShowCustomForm((open) => !open);
                setCustomError(null);
              }}
            >
              自定义工具
            </Button>
            <IconButton
              size="sm"
              tone="ghost"
              label="重新检测"
              loading={refreshing}
              onClick={() => void refreshCatalog()}
            >
              <RefreshIcon size={15} />
            </IconButton>
          </div>
        </div>

        {showCustomForm ? (
          <form
            className="agent-hub__quick-form agent-hub__custom-form"
            data-add-custom-tool="true"
            data-expanded="true"
            onSubmit={(event) => void handleSaveCustomTool(event)}
          >
            <div className="agent-hub__quick-fields">
              <label className="agent-hub__field">
                <span>工具名称</span>
                <TextInput
                  placeholder="工具名称"
                  aria-label="工具名称"
                  value={customLabel}
                  onChange={(event) => setCustomLabel(event.target.value)}
                />
              </label>
              <label className="agent-hub__field">
                <span>启动命令</span>
                <TextInput
                  placeholder="启动命令，如 aider --model gpt-4o"
                  aria-label="启动命令"
                  value={customCommandText}
                  onChange={(event) => setCustomCommandText(event.target.value)}
                />
              </label>
            </div>
            {customError ? <div className="agent-hub__tool-error">{customError}</div> : null}
            <div className="agent-hub__quick-actions">
              <Button
                size="sm"
                tone="ghost"
                type="button"
                onClick={() => {
                  setShowCustomForm(false);
                  setCustomError(null);
                }}
              >
                取消
              </Button>
              <Button size="sm" tone="primary" type="submit" loading={customSaving}>
                保存
              </Button>
            </div>
          </form>
        ) : null}

        <div className="agent-hub__tool-grid">
          {sortedTools.map((tool) => {
            const toolId = tool.toolId as BuiltinToolId;
            const installed = isToolInstalled(tool);
            const ready = installed && tool.authDetected;
            const enabled = tool.enabled !== false;
            const installing =
              tool.installState === "installing" || localInstalling.has(toolId);
            const progress =
              typeof tool.installProgress === "number" ? Math.round(tool.installProgress) : null;

            return (
              <div
                key={toolId}
                className="agent-hub__tool-card"
                data-tool-id={toolId}
                data-tool-ready={ready ? "true" : "false"}
                data-tool-enabled={installed ? (enabled ? "true" : "false") : undefined}
                data-install-state={installing ? "installing" : tool.installState}
              >
                <div className="agent-hub__tool-head">
                  <span className="agent-hub__tool-mark">
                    <ToolBrandMark toolId={toolId} size={18} />
                  </span>
                  <strong>{toolDisplayName(toolId, tool.label)}</strong>
                  {ready ? (
                    <span className="agent-hub__ready-badge">
                      <CheckIcon size={12} />
                      已就绪
                    </span>
                  ) : installed ? (
                    <span className="agent-hub__status-tag" data-tone="pending-auth">
                      待登录
                    </span>
                  ) : null}
                </div>

                {installing ? (
                  <div className="agent-hub__install-box">
                    <div className="agent-hub__progress-track">
                      <div
                        className="agent-hub__progress-fill"
                        style={{ width: `${progress ?? 20}%` }}
                      />
                    </div>
                    <div className="agent-hub__tool-footer">
                      <span className="agent-hub__install-status">
                        {progress !== null ? `${progress}%` : "安装中…"}
                      </span>
                      <Button
                        size="sm"
                        tone="ghost"
                        onClick={() => void handleCancelInstall(toolId)}
                      >
                        取消
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    {tool.installState === "failed" && tool.installError ? (
                      <div className="agent-hub__tool-error">{tool.installError}</div>
                    ) : null}
                    <div className="agent-hub__tool-footer">
                      {tool.version ? (
                        <span className="agent-hub__version" title={tool.version}>{tool.version}</span>
                      ) : (
                        <span />
                      )}
                      {installed ? (
                        <div className="agent-hub__tool-toggle">
                          <span className="agent-hub__toggle-label">
                            {enabled ? "已启用" : "已停用"}
                          </span>
                          <Switch
                            checked={enabled}
                            disabled={togglingToolId === toolId}
                            aria-label={`${enabled ? "停用" : "启用"} ${toolDisplayName(toolId, tool.label)}`}
                            data-tool-enabled-switch={toolId}
                            onCheckedChange={(checked) =>
                              void handleToggleToolEnabled(toolId, checked)
                            }
                          />
                        </div>
                      ) : tool.installable ? (
                        <Button
                          size="sm"
                          icon={<DownloadIcon size={13} />}
                          onClick={() => void handleInstallTool(toolId)}
                        >
                          安装
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          tone="ghost"
                          loading={refreshing}
                          onClick={() => void refreshCatalog()}
                        >
                          重新检测
                        </Button>
                      )}
                    </div>
                  </>
                )}
              </div>
            );
          })}

          {customTools.map((tool, index) => {
            const customId = tool.id ?? `${tool.label}:${index}`;
            const commandText = tool.customCommand?.join(" ") ?? tool.binaryPath ?? "";
            const enabled = tool.enabled !== false;
            return (
              <div
                key={customId}
                className="agent-hub__tool-card agent-hub__tool-card--custom"
                data-custom-tool={customId}
                data-tool-enabled={enabled ? "true" : "false"}
              >
                <div className="agent-hub__tool-head">
                  <span className="agent-hub__tool-mark">
                    <ToolsIcon size={16} />
                  </span>
                  <strong>{tool.label}</strong>
                  <IconButton
                    size="sm"
                    tone="ghost"
                    label="删除自定义工具"
                    disabled={deletingCustomId === customId}
                    onClick={() => void handleDeleteCustomTool(customId)}
                  >
                    <TrashIcon size={14} />
                  </IconButton>
                </div>
                {commandText ? (
                  <code className="agent-hub__custom-cmd">{commandText}</code>
                ) : null}
                <div className="agent-hub__tool-footer">
                  <span />
                  <div className="agent-hub__tool-toggle">
                    <span className="agent-hub__toggle-label">
                      {enabled ? "已启用" : "已停用"}
                    </span>
                    <Switch
                      checked={enabled}
                      disabled={togglingToolId === customId}
                      aria-label={`${enabled ? "停用" : "启用"} ${tool.label}`}
                      data-tool-enabled-switch={customId}
                      onCheckedChange={(checked) =>
                        void handleToggleToolEnabled(customId, checked)
                      }
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <section className="agent-hub__section" data-agent-hub-section="providers">
        <div className="agent-hub__section-head">
          <h3>用我的模型 API</h3>
          <div className="agent-hub__section-actions">
            {onOpenMoreProviders ? (
              <Button size="sm" tone="ghost" onClick={onOpenMoreProviders}>
                更多提供商
              </Button>
            ) : null}
            <Button
              size="sm"
              icon={<PlusIcon size={14} />}
              onClick={() => {
                setShowApiForm((open) => !open);
                setApiError(null);
              }}
            >
              添加 API 密钥
            </Button>
          </div>
        </div>

        {showApiForm ? (
          <form
            className="agent-hub__quick-form"
            data-quick-api-form="true"
            onSubmit={(event) => void handleQuickApiSubmit(event)}
          >
            <div className="agent-hub__presets">
              {API_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="agent-hub__preset-chip"
                  data-active={apiBaseUrl === preset.baseUrl}
                  onClick={() => setApiBaseUrl(preset.baseUrl)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <div className="agent-hub__quick-fields">
              <label className="agent-hub__field">
                <span>服务地址</span>
                <TextInput
                  type="url"
                  required
                  value={apiBaseUrl}
                  placeholder="https://api.openai.com/v1"
                  onChange={(event) => setApiBaseUrl(event.target.value)}
                />
              </label>
              <label className="agent-hub__field">
                <span>API 密钥</span>
                <TextInput
                  type="password"
                  required
                  value={apiSecret}
                  placeholder="sk-..."
                  onChange={(event) => setApiSecret(event.target.value)}
                />
              </label>
            </div>
            {apiError ? <SettingsFeedback tone="danger">{apiError}</SettingsFeedback> : null}
            <div className="agent-hub__quick-actions">
              <Button size="sm" tone="ghost" type="button" onClick={() => setShowApiForm(false)}>
                取消
              </Button>
              <Button size="sm" tone="primary" type="submit" loading={apiSaving}>
                保存
              </Button>
            </div>
          </form>
        ) : null}

        {providerRecommendations.length > 0 ? (
          <div className="agent-hub__provider-list">
            {providerRecommendations.map((rec) => {
              const effectiveTool = toolById.get(rec.effectiveToolId);
              const isInstalling =
                effectiveTool?.installState === "installing" ||
                localInstalling.has(rec.effectiveToolId);
              const progress =
                typeof effectiveTool?.installProgress === "number"
                  ? Math.round(effectiveTool.installProgress)
                  : null;
              const isExpanded = expandedAdvanced === rec.serviceConnectionId;
              const overrideValue = rec.overrideToolId ?? "__auto__";
              const overrideOptions = [
                {
                  value: "__auto__",
                  label: `自动推荐 (${toolDisplayName(rec.recommendedToolId)})`,
                },
                ...injectableTools.map((tool) => ({
                  value: tool.toolId,
                  label: toolDisplayName(tool.toolId, tool.label),
                })),
              ];

              return (
                <div
                  key={rec.serviceConnectionId}
                  className="agent-hub__provider-item"
                  data-provider-rec={rec.serviceConnectionId}
                >
                  <div className="agent-hub__provider-row">
                    <div className="agent-hub__provider-info">
                      <strong>{rec.name}</strong>
                      <div className="agent-hub__provider-meta">
                        <span className="agent-hub__meta-chip">
                          {rec.llmModels.length} 个模型
                        </span>
                        <span className="agent-hub__engine-chip" data-engine={rec.effectiveToolId}>
                          <ToolBrandMark toolId={rec.effectiveToolId} size={13} />
                          <span>{toolDisplayName(rec.effectiveToolId, effectiveTool?.label)}</span>
                        </span>
                      </div>
                    </div>

                    <div className="agent-hub__provider-actions">
                      {rec.credentialConfigured && rec.toolReady ? (
                        <span className="agent-hub__ready-badge" data-provider-status="ready">
                          <CheckIcon size={12} />
                          已就绪
                        </span>
                      ) : rec.credentialConfigured && !rec.toolReady && isInstalling ? (
                        <>
                          <span className="agent-hub__install-status">
                            {progress !== null ? `安装中 ${progress}%` : "安装中…"}
                          </span>
                          <Button
                            size="sm"
                            tone="ghost"
                            onClick={() => void handleCancelInstall(rec.effectiveToolId)}
                          >
                            取消
                          </Button>
                        </>
                      ) : rec.credentialConfigured && !rec.toolReady && rec.canOneClickInstall ? (
                        <Button
                          size="sm"
                          tone="primary"
                          icon={<DownloadIcon size={13} />}
                          onClick={() => void handleInstallTool(rec.effectiveToolId)}
                        >
                          准备引擎
                        </Button>
                      ) : !rec.credentialConfigured ? (
                        <Button
                          size="sm"
                          onClick={() => onConfigureProvider?.(rec.serviceConnectionId)}
                        >
                          配置密钥
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          tone="ghost"
                          loading={refreshing}
                          onClick={() => void refreshCatalog()}
                        >
                          重新检测
                        </Button>
                      )}

                      {rec.credentialConfigured ? (
                        <Button
                          size="sm"
                          tone="ghost"
                          onClick={() => onConfigureProvider?.(rec.serviceConnectionId)}
                        >
                          配置
                        </Button>
                      ) : null}

                      <IconButton
                        size="sm"
                        tone="ghost"
                        label="高级"
                        pressed={isExpanded}
                        data-advanced-toggle={rec.serviceConnectionId}
                        onClick={() =>
                          setExpandedAdvanced((current) =>
                            current === rec.serviceConnectionId ? null : rec.serviceConnectionId,
                          )
                        }
                      >
                        <SettingsIcon size={15} />
                      </IconButton>
                    </div>
                  </div>

                  {isExpanded ? (
                    <div
                      className="agent-hub__advanced-row"
                      data-advanced-panel={rec.serviceConnectionId}
                    >
                      <span className="agent-hub__advanced-label">驱动引擎</span>
                      <SelectInput
                        label="驱动引擎"
                        value={overrideValue}
                        disabled={overridingId === rec.serviceConnectionId}
                        options={overrideOptions}
                        onValueChange={(value) => void handleOverrideChange(rec, value)}
                      />
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : !showApiForm && !isColdStart ? (
          <div className="agent-hub__empty-bar">
            <span>尚未配置对话模型 API</span>
            <Button
              size="sm"
              tone="primary"
              icon={<PlusIcon size={14} />}
              onClick={() => setShowApiForm(true)}
            >
              添加 API 密钥
            </Button>
          </div>
        ) : null}
      </section>
    </div>
  );
}
