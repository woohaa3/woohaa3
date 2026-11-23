import { Component, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { AgentConnectionView, AgentTerminalCatalogSnapshot, ProviderTerminalRecommendation } from "@woohaa3/contracts";
import { useSlot } from "../../host.js";
import { useOptionalService } from "../../react.js";
import { Button, IconButton, SettingsFeedback } from "@woohaa3/ui";
import { CloseIcon, SparklesIcon } from "@woohaa3/ui/icons";
import { UiPortalScope } from "@woohaa3/ui/primitives";
import type { AgentConversationService } from "../../contract/agent-conversation.js";
import { fetchAgentCatalog } from "../../services/agent-terminals-client.js";
import type { BackendSettingsStore } from "../settings/backend-settings-store.js";
import { providerConfigGroups } from "../settings/plugin-groups.js";
import type { ActiveCapability, CapabilityKind } from "./capability-directory.js";
import { CapabilityOverview, type CapabilityPage } from "./capability-pages.js";
import { AgentAssistantShell } from "./dialog-shell.js";
import { HostingOwnerConfiguration, HostingSourceConfiguration } from "./hosting-configuration.js";
import { McpConnectionPanel, type McpPanelSnapshot } from "./mcp-connection-panel.js";
import { useServiceDirectory } from "./service-directory.js";
import {
  AssistantDrawer,
  SourceDrawers,
  type ConfigurationContribution,
  type ProviderTemplate
} from "./source-drawers.js";

type Payload = {
  canvasId?: string;
  nodeId?: string;
  kind?: string;
  page?: "add";
  connectionId?: string;
  section?: "generation-history" | "diagnostics";
};

function resolveInitialPage(payload: Payload): CapabilityPage {
  if (payload.section === "generation-history") return "generation-history";
  if (payload.kind === "mcp") return "mcp";
  return "overview";
}

function resolveInitialCapability(payload: Payload): CapabilityKind | null {
  if (payload.section || payload.kind === "mcp") return null;
  if (payload.kind === "installed") return "agent";
  return null;
}

function shouldOpenAddFromPayload(payload: Payload): boolean {
  if (payload.section || payload.connectionId) return false;
  return payload.page === "add" || ["generation", "api-key", "login"].includes(payload.kind ?? "");
}

function isLocalConnection(connection: AgentConnectionView) {
  return connection.authMode === "local-login" || connection.runCategory === "local-appserver";
}

export function AgentAssistant({
  service,
  payload,
  onClose,
  settingsStore,
  onConfigurationSaved,
  onHistoryClose,
}: {
  service: AgentConversationService;
  payload: Payload;
  onClose: () => void;
  settingsStore?: BackendSettingsStore;
  onConfigurationSaved?: () => void;
  onHistoryClose?: () => boolean;
}) {
  const contributions = useSlot("agent-assistant.configuration") as readonly ConfigurationContribution[];
  const balanceContributions = useSlot("agent-assistant.provider-balance");
  const historyContributions = useSlot("ai-center.generation-history");
  const History = historyContributions[0]?.render;

  const initialPage = resolveInitialPage(payload);
  const [page, setPage] = useState<CapabilityPage>(initialPage);
  const [selectedCapability, setSelectedCapability] = useState<CapabilityKind | null>(() => resolveInitialCapability(payload));
  const [historyVisited, setHistoryVisited] = useState(initialPage === "generation-history");
  const userNavigated = useRef(false);

  const [addDrawer, setAddDrawer] = useState<{ key: number; open: boolean; capability?: ActiveCapability; initialMethod?: string; providerOnly?: boolean }>(() => ({
    key: 1,
    open: shouldOpenAddFromPayload(payload),
    ...(payload.kind && ["api-key", "login"].includes(payload.kind) ? { initialMethod: payload.kind } : {}),
  }));
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const [selectedLegacyConnectionId, setSelectedLegacyConnectionId] = useState<string | null>(null);
  const [hostingConfiguration, setHostingConfiguration] = useState<{ ownerId?: string } | null>(null);

  const [connections, setConnections] = useState<AgentConnectionView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revision, refresh] = useState(0);
  const [mcp, setMcp] = useState<McpPanelSnapshot | null>(null);
  const [catalog, setCatalog] = useState<AgentTerminalCatalogSnapshot | null>(null);
  const [llmGuide, setLlmGuide] = useState<ProviderTerminalRecommendation | null>(null);
  const knownLlmProviderIds = useRef<Set<string> | null>(null);
  const viewRef = useRef<{ page: CapabilityPage; capability: CapabilityKind | null }>({
    page: initialPage,
    capability: resolveInitialCapability(payload),
  });
  viewRef.current = { page, capability: selectedCapability };

  const directoryState = useServiceDirectory(service, revision);
  const supportsServiceDirectory = Boolean(service.listServiceConnections || service.serviceConnectionDirectory);

  const settingsState = useSyncExternalStore(
    settingsStore?.subscribe ?? (() => () => {}),
    settingsStore?.getState ?? (() => null)
  );
  useEffect(() => { void settingsStore?.load(); }, [settingsStore]);

  const modelsService = useOptionalService("generationModelsStatus");
  const modelState = useSyncExternalStore(
    modelsService?.subscribe ?? (() => () => {}),
    modelsService?.getSnapshot ?? (() => null)
  );

  const nonLocalContributions = contributions.filter(entry => entry.kind !== "installed");
  const loginContributions = nonLocalContributions.filter(entry => entry.kind === "provider-login");
  const loginContributionIds = loginContributions.map(entry => entry.id).join("|");
  const [configuredLoginIds, setConfiguredLoginIds] = useState<ReadonlySet<string>>(
    () => new Set(loginContributions.filter(entry => entry.configured?.getSnapshot() ?? true).map(entry => entry.id))
  );
  useEffect(() => {
    const update = () =>
      setConfiguredLoginIds(
        new Set(loginContributions.filter(entry => entry.configured?.getSnapshot() ?? true).map(entry => entry.id))
      );
    update();
    const unsubscribes = loginContributions.flatMap(entry =>
      entry.configured ? [entry.configured.subscribe(update)] : []
    );
    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  }, [loginContributionIds]);

  const configuredLoginMethods = loginContributions
    .map(entry => ({ id: `login-provider:${entry.id}`, entry }))
    .filter(method => configuredLoginIds.has(method.entry.id));

  const providerGroups: ProviderTemplate[] = settingsState?.status === "ready"
    ? providerConfigGroups(settingsState.snapshot).flatMap(group =>
        group.providerId
          ? [{
              id: group.id,
              label: group.label,
              providerId: group.providerId,
              description: group.description,
              icon: group.icon,
              website: group.website,
              setupOrder: group.setupOrder,
              usesApiKey: group.entries.some(entry => entry.secret && entry.key.endsWith(".apiKey")),
              modelTypes:
                group.modelTypes ??
                (modelState
                  ? modelState.models
                      .filter(model => model.providerId === group.providerId && !model.tombstone)
                      .map(model => model.modelType)
                  : directoryState.directory?.providers
                      .find(provider => provider.providerId === group.providerId)
                      ?.models.map(model => model.type) ?? []),
            }]
          : []
      )
    : [];

  const refreshCatalog = useCallback(async (detectNewProvider = false): Promise<AgentTerminalCatalogSnapshot | null> => {
    const result = await fetchAgentCatalog();
    if (!result.ok) return null;
    const next = result.value;
    setCatalog(next);
    const configuredRecs = next.providerRecommendations.filter(rec => rec.credentialConfigured);
    const nextIds = new Set(configuredRecs.map(rec => rec.serviceConnectionId));
    if (knownLlmProviderIds.current === null) {
      knownLlmProviderIds.current = nextIds;
    } else if (detectNewProvider) {
      const added = configuredRecs.find(rec => !knownLlmProviderIds.current!.has(rec.serviceConnectionId));
      knownLlmProviderIds.current = nextIds;
      const inAgentDetail = viewRef.current.page === "overview" && viewRef.current.capability === "agent";
      if (added && !inAgentDetail) {
        setLlmGuide(added);
      }
    } else {
      knownLlmProviderIds.current = nextIds;
    }
    return next;
  }, []);

  useEffect(() => {
    void refreshCatalog(false);
  }, [refreshCatalog]);

  const closeAllDrawers = () => {
    setAddDrawer(current => (current.open ? { ...current, open: false } : current));
    setSelectedSourceId(null);
    setSelectedLegacyConnectionId(null);
    setHostingConfiguration(null);
  };

  const navigate = (next: CapabilityPage) => {
    userNavigated.current = true;
    closeAllDrawers();
    setPage(next);
    if (next === "overview") setSelectedCapability(null);
    if (next === "generation-history") setHistoryVisited(true);
  };

  const selectCapability = (kind: CapabilityKind | null) => {
    userNavigated.current = true;
    setSelectedCapability(kind);
    if (kind === "agent") setLlmGuide(null);
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void service.listConnections().then(result => {
      if (cancelled) return;
      if (result.ok) { setConnections(result.value); setError(null); }
      else setError(result.error);
    }).catch(() => {
      if (!cancelled) setError("连接读取失败，请重试。");
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [service, revision]);

  useEffect(() => {
    userNavigated.current = false;
    const nextPage = resolveInitialPage(payload);
    const nextCap = resolveInitialCapability(payload);
    setPage(nextPage);
    setSelectedCapability(nextCap);
    setHostingConfiguration(null);
    setSelectedSourceId(null);
    setSelectedLegacyConnectionId(null);
    setAddDrawer(current => ({
      key: current.key + 1,
      open: shouldOpenAddFromPayload(payload),
      ...(payload.kind && ["api-key", "login"].includes(payload.kind) ? { initialMethod: payload.kind } : {}),
    }));
    if (nextPage === "generation-history") setHistoryVisited(true);
  }, [payload]);

  const sources = directoryState.directory?.connections ?? [];

  useEffect(() => {
    if (!payload.connectionId || payload.section || userNavigated.current) return;
    const source = sources.find(
      item =>
        item.serviceConnectionId === payload.connectionId ||
        item.bindings.some(binding => binding.consumerId === payload.connectionId)
    );
    if (source) {
      setPage("overview");
      setSelectedSourceId(source.serviceConnectionId);
      setAddDrawer(current => (current.open ? { ...current, open: false } : current));
      return;
    }
    const connection = connections.find(item => item.connectionId === payload.connectionId);
    if (connection) {
      setPage("overview");
      if (isLocalConnection(connection)) {
        setSelectedCapability("agent");
      } else if (!supportsServiceDirectory) {
        setSelectedLegacyConnectionId(connection.connectionId);
      }
    }
  }, [payload, connections, sources, supportsServiceDirectory]);

  const saved = () => {
    onConfigurationSaved?.();
    refresh(value => value + 1);
    void refreshCatalog(true);
  };

  const choose = (connection: AgentConnectionView) => {
    if (!connection.ready) return;
    globalThis.dispatchEvent(
      new CustomEvent("woohaa3-agent-assistant-selection", {
        detail: { canvasId: payload.canvasId, nodeId: payload.nodeId, connectionId: connection.connectionId },
      })
    );
    onClose();
  };

  const chooseById = (connectionId: string) => {
    const connection = connections.find(item => item.connectionId === connectionId);
    if (connection) choose(connection);
  };

  const openAddDrawer = (capability?: ActiveCapability, initialMethod?: string, providerOnly = false) => {
    setSelectedSourceId(null);
    setSelectedLegacyConnectionId(null);
    setHostingConfiguration(null);
    setAddDrawer(current => {
      const sameMode =
        current.capability === capability &&
        current.initialMethod === initialMethod &&
        Boolean(current.providerOnly) === providerOnly;
      return {
        key: sameMode ? current.key : current.key + 1,
        open: true,
        ...(capability ? { capability } : {}),
        ...(initialMethod ? { initialMethod } : {}),
        ...(providerOnly ? { providerOnly: true } : {}),
      };
    });
  };

  const openSourceDrawer = (id: string) => {
    const matched = sources.find(
      item => item.serviceConnectionId === id || item.bindings.some(binding => binding.consumerId === id)
    );
    const resolvedId = matched?.serviceConnectionId ?? id;
    setAddDrawer(current => (current.open ? { ...current, open: false } : current));
    setSelectedLegacyConnectionId(null);
    setHostingConfiguration(null);
    setSelectedSourceId(resolvedId);
  };

  const openLegacyConnectionDrawer = (connectionId: string) => {
    setAddDrawer(current => (current.open ? { ...current, open: false } : current));
    setSelectedSourceId(null);
    setHostingConfiguration(null);
    setSelectedLegacyConnectionId(connectionId);
  };

  const hostingSaved = () => {
    setHostingConfiguration(null);
    saved();
  };

  const localConnections = connections.filter(isLocalConnection);
  const sourceConnections = connections.filter(connection => !isLocalConnection(connection));
  const localContribution = contributions.find(entry => entry.kind === "installed");
  const LocalConfiguration = localContribution?.render;

  const navigation: { id: CapabilityPage; label: string; count?: number }[] = [
    { id: "overview", label: "能力总览" },
    { id: "mcp", label: "MCP 服务", count: mcp?.configured },
    { id: "generation-history", label: "生成历史" },
  ];

  const headerNav = (
    <nav className="agent-assistant__topnav" aria-label="AI 能力中心导航">
      {navigation.map(item => (
        <button
          key={item.id}
          type="button"
          data-page={item.id}
          data-state={page === item.id ? "active" : "inactive"}
          onClick={() => navigate(item.id)}
        >
          <span>{item.label}</span>
          {item.count !== undefined ? <small>{item.count}</small> : null}
        </button>
      ))}
    </nav>
  );

  return <AgentAssistantShell onClose={onClose} headerNav={headerNav}>
    <div className="agent-assistant__content">
      {llmGuide ? (
        <div className="agent-assistant__llm-guide" data-agent-llm-guide="true">
          <SparklesIcon size={16} />
          <span>已注册可用对话模型，可在节点助手中直接选用</span>
          <div className="agent-assistant__llm-guide-actions">
            <Button size="sm" tone="primary" onClick={() => {
              setLlmGuide(null);
              closeAllDrawers();
              setPage("overview");
              setSelectedCapability("agent");
            }}>查看配置</Button>
            <IconButton size="sm" tone="ghost" label="关闭提示" onClick={() => setLlmGuide(null)}><CloseIcon size={14} /></IconButton>
          </div>
        </div>
      ) : null}

      <section hidden={page !== "overview"} className="agent-assistant__page" data-ai-page="overview">
        {error ? <SettingsFeedback tone="danger">{error} <Button size="sm" onClick={() => refresh(value => value + 1)}>重试</Button></SettingsFeedback> : null}
        <CapabilityOverview
          selectedCapability={selectedCapability}
          onSelectCapability={selectCapability}
          local={localConnections}
          remote={sourceConnections}
          sources={sources}
          providerGroups={providerGroups}
          configuredLoginMethods={configuredLoginMethods}
          balanceContributions={balanceContributions}
          supportsServiceDirectory={supportsServiceDirectory}
          loading={loading}
          connectionError={error}
          sourceLoading={directoryState.loading}
          sourceError={directoryState.error}
          contextual={Boolean(payload.canvasId && payload.nodeId)}
          onAdd={(capability, providerOnly) => openAddDrawer(capability, undefined, providerOnly)}
          onOpenSource={openSourceDrawer}
          onOpenLoginMethod={methodId => openAddDrawer(undefined, methodId)}
          onOpenLegacyConnection={openLegacyConnectionDrawer}
          onUse={chooseById}
          onRetry={() => refresh(value => value + 1)}
          temporaryHosting={settingsState?.status === "ready" ? settingsState.snapshot.extensionPoints?.temporaryHosting ?? null : null}
          settingsLoading={settingsState?.status === "loading"}
          settingsError={
            settingsState?.status === "error"
              ? settingsState.error
              : settingsState?.status === "unauthorized"
                ? "临时图床配置由管理员管理。"
                : null
          }
          hostingSettingsStore={settingsStore}
          onRetrySettings={() => void settingsStore?.load()}
          onOpenHostingOwner={ownerId => setHostingConfiguration({ ownerId })}
          onConfigureHosting={() => setHostingConfiguration({})}
          catalog={catalog}
          onCatalogChange={setCatalog}
          onRefreshCatalog={() => refreshCatalog(false)}
          onConfigurationSaved={onConfigurationSaved}
          onProviderSaved={saved}
          LocalConfiguration={LocalConfiguration}
        />
      </section>

      <section hidden={page !== "mcp"} className="agent-assistant__page" data-ai-page="mcp">
        <UiPortalScope>
          <McpConnectionPanel canvasId={payload.canvasId} onStatusChange={setMcp} refreshRevision={revision} />
        </UiPortalScope>
      </section>

      {historyVisited ? (
        <section hidden={page !== "generation-history"} className="agent-assistant__page agent-assistant__history" data-ai-page="generation-history">
          {!payload.canvasId ? (
            <p>从画布打开后查看生成历史。</p>
          ) : History ? (
            <HistoryBoundary key={`${payload.canvasId}:${historyContributions[0]?.id}`}>
              <Suspense fallback={<p>正在加载生成历史…</p>}>
                <History
                  canvasId={payload.canvasId}
                  active={page === "generation-history"}
                  onClose={onHistoryClose ?? (() => { onClose(); return true; })}
                />
              </Suspense>
            </HistoryBoundary>
          ) : (
            <SettingsFeedback tone="danger">生成历史不可用：历史模块未装配。</SettingsFeedback>
          )}
        </section>
      ) : null}

      <SourceDrawers
        service={service}
        connections={connections}
        contributions={nonLocalContributions}
        providerGroups={providerGroups}
        settingsStore={settingsStore}
        directoryState={directoryState}
        addDrawer={addDrawer}
        selectedSourceId={selectedSourceId}
        selectedLegacyConnectionId={selectedLegacyConnectionId}
        onCloseAdd={() => setAddDrawer(current => ({ ...current, open: false }))}
        onCloseSource={() => { setSelectedSourceId(null); setSelectedLegacyConnectionId(null); }}
        onSaved={saved}
        onAddSaved={() => { saved(); setAddDrawer(current => ({ key: current.key + 1, open: false })); }}
      />

      {hostingConfiguration ? (
        <AssistantDrawer
          title={
            hostingConfiguration.ownerId
              ? settingsState?.status === "ready"
                ? settingsState.snapshot.extensionPoints?.temporaryHosting?.candidates.find(
                    candidate => candidate.ownerExtensionId === hostingConfiguration.ownerId
                  )?.label ?? "来源配置"
                : "来源配置"
              : "临时图床配置"
          }
          onClose={() => setHostingConfiguration(null)}
        >
          {settingsState?.status === "ready" && settingsStore ? (
            hostingConfiguration.ownerId ? (
              <HostingOwnerConfiguration
                ownerId={hostingConfiguration.ownerId}
                snapshot={settingsState.snapshot}
                store={settingsStore}
                onSaved={hostingSaved}
              />
            ) : (
              <HostingSourceConfiguration
                snapshot={settingsState.snapshot}
                onOpenOwner={ownerId => setHostingConfiguration({ ownerId })}
              />
            )
          ) : (
            <SettingsFeedback tone="warning">
              {settingsState?.status === "error" ? settingsState.error : "临时图床配置暂不可用。"}
              <Button size="sm" onClick={() => void settingsStore?.load()}>重试</Button>
            </SettingsFeedback>
          )}
        </AssistantDrawer>
      ) : null}
    </div>
  </AgentAssistantShell>;
}

class HistoryBoundary extends Component<{ children: ReactNode }, { failed: boolean; revision: number }> {
  state = { failed: false, revision: 0 };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? (
      <SettingsFeedback tone="danger">
        生成历史模块加载失败。
        <Button onClick={() => this.setState({ failed: false, revision: this.state.revision + 1 })}>重新加载</Button>
      </SettingsFeedback>
    ) : (
      <div key={this.state.revision} className="agent-assistant__history-view">{this.props.children}</div>
    );
  }
}
