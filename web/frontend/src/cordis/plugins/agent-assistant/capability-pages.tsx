import type { ComponentType } from "react";
import type {
  AgentConnectionView,
  AgentTerminalCatalogSnapshot,
  ServiceConnectionView,
  TemporaryHostingRouteView
} from "@woohaa3/contracts";
import { Button, ServiceLogo, SettingsFeedback, Tooltip } from "@woohaa3/ui";
import {
  AgentIcon,
  BackIcon,
  BoxIcon,
  ChevronRightIcon,
  CloudIcon,
  ImageIcon,
  MusicIcon,
  PlusIcon,
  StarIcon,
  VideoIcon
} from "@woohaa3/ui/icons";
import type { BackendSettingsStore } from "../settings/backend-settings-store.js";
import { PluginIconMark } from "../settings/plugin-icons.js";
import { AgentHubView, toolDisplayName } from "./agent-hub-view.js";
import {
  capabilitySuppliers,
  type ActiveCapability,
  type CapabilityKind,
  type CapabilitySupplier
} from "./capability-directory.js";
import { HostingProviderList } from "./hosting-provider-list.js";
import { serviceSourceState } from "./service-directory.js";
import {
  ProviderBalanceSlot,
  sourceCapabilityTags,
  type ConfigurationContribution,
  type ProviderTemplate
} from "./source-drawers.js";

export type CapabilityPage = "overview" | "mcp" | "generation-history";

const capabilities = [
  { id: "agent", label: "Agent", description: "对话、理解与创作协作", icon: AgentIcon },
  { id: "image", label: "图片", description: "图像生成与编辑", icon: ImageIcon },
  { id: "video", label: "视频", description: "视频生成", icon: VideoIcon },
  { id: "audio", label: "音频", description: "语音与音频生成", icon: MusicIcon },
  { id: "model3d", label: "3D", description: "3D 内容生成", icon: BoxIcon },
  { id: "hosting", label: "临时图床", description: "给模型提供临时图片访问地址", icon: CloudIcon },
] as const;

function hostingCount(route: TemporaryHostingRouteView | null): string {
  if (!route) return "不可用";
  const providers = new Set(
    route.candidates
      .filter(candidate => candidate.configured)
      .map(candidate => candidate.ownerExtensionId ?? candidate.exposerId)
  );
  return `已配置 ${providers.size} 个提供商`;
}

function loginCapabilityTags(modelTypes: readonly string[] | undefined): Array<{ id: ActiveCapability; label: string }> {
  const types = modelTypes ?? [];
  const tags: Array<{ id: ActiveCapability; label: string }> = [];
  if (types.includes("language")) tags.push({ id: "agent", label: "Agent" });
  if (types.includes("image")) tags.push({ id: "image", label: "图片" });
  if (types.includes("video")) tags.push({ id: "video", label: "视频" });
  if (types.includes("audio")) tags.push({ id: "audio", label: "音频" });
  return tags;
}

export function CapabilityOverview({
  selectedCapability,
  onSelectCapability,
  local,
  remote,
  sources,
  providerGroups,
  configuredLoginMethods,
  balanceContributions,
  supportsServiceDirectory,
  loading,
  connectionError,
  sourceLoading,
  sourceError,
  contextual,
  onAdd,
  onOpenSource,
  onOpenLoginMethod,
  onOpenLegacyConnection,
  onUse,
  onRetry,
  temporaryHosting,
  settingsLoading,
  settingsError,
  onRetrySettings,
  onOpenHostingOwner,
  onConfigureHosting,
  hostingSettingsStore,
  catalog,
  onCatalogChange,
  onRefreshCatalog,
  onConfigurationSaved,
  onProviderSaved,
  LocalConfiguration,
}: {
  selectedCapability: CapabilityKind | null;
  onSelectCapability: (kind: CapabilityKind | null) => void;
  local: AgentConnectionView[];
  remote: AgentConnectionView[];
  sources: ServiceConnectionView[];
  providerGroups: readonly ProviderTemplate[];
  configuredLoginMethods: ReadonlyArray<{ id: string; entry: ConfigurationContribution }>;
  balanceContributions: ReadonlyArray<{ providerId: string; render: ComponentType }>;
  supportsServiceDirectory: boolean;
  loading: boolean;
  connectionError: string | null;
  sourceLoading: boolean;
  sourceError: string | null;
  contextual: boolean;
  onAdd: (capability?: ActiveCapability, providerOnly?: boolean) => void;
  onOpenSource: (id: string) => void;
  onOpenLoginMethod: (methodId: string) => void;
  onOpenLegacyConnection: (connectionId: string) => void;
  onUse: (connectionId: string) => void;
  onRetry: () => void;
  temporaryHosting: TemporaryHostingRouteView | null;
  settingsLoading: boolean;
  settingsError: string | null;
  onRetrySettings: () => void;
  onOpenHostingOwner: (ownerExtensionId: string) => void;
  onConfigureHosting: () => void;
  hostingSettingsStore?: BackendSettingsStore;
  catalog?: AgentTerminalCatalogSnapshot | null;
  onCatalogChange?: (snapshot: AgentTerminalCatalogSnapshot) => void;
  onRefreshCatalog?: () => Promise<AgentTerminalCatalogSnapshot | null>;
  onConfigurationSaved?: () => void;
  onProviderSaved?: () => void;
  LocalConfiguration?: ComponentType<{ connectionId?: string; onSaved?: (connectionId: string) => void }>;
}) {
  const capability = capabilities.find(item => item.id === selectedCapability);
  const placeholder = selectedCapability === "model3d";
  const suppliers = (kind: ActiveCapability) => capabilitySuppliers(kind, local, sources, remote);
  const pending = (kind: CapabilityKind) =>
    kind === "hosting" ? settingsLoading : sourceLoading || (kind === "agent" && loading);
  const failed = (kind: CapabilityKind) =>
    kind === "hosting" ? settingsError : sourceError || (kind === "agent" && connectionError);

  const openSupplier = (supplier: CapabilitySupplier) => {
    if (supplier.sourceId) onOpenSource(supplier.sourceId);
    else if (supplier.connectionId) onOpenLegacyConnection(supplier.connectionId);
  };

  const catalogLocalCount = catalog
    ? catalog.tools.filter(tool => tool.binarySource !== "none" && tool.enabled !== false).length +
      catalog.customTools.filter(tool => tool.enabled !== false).length
    : 0;
  const catalogProviderCount = catalog
    ? catalog.providerRecommendations.filter(rec => rec.credentialConfigured).length
    : 0;

  const counts = (kind: ActiveCapability, rows: CapabilitySupplier[]) =>
    kind === "agent"
      ? {
          local: Math.max(rows.filter(row => row.local && row.configured).length, catalogLocalCount),
          suppliers: Math.max(rows.filter(row => !row.local && row.configured).length, catalogProviderCount),
        }
      : { local: 0, suppliers: rows.filter(row => row.configured).length };

  const status = (kind: CapabilityKind, rows: CapabilitySupplier[]) => {
    if (pending(kind)) return "读取中…";
    if (failed(kind)) return "读取失败";
    if (kind === "hosting") return hostingCount(temporaryHosting);
    if (kind === "model3d") return "暂未接入";
    const value = counts(kind, rows);
    return kind === "agent"
      ? `已配置 ${value.local} 个本地 Agent · ${value.suppliers} 个提供商`
      : `已配置 ${value.suppliers} 个提供商`;
  };

  const hostingCandidates = temporaryHosting?.candidates.filter(candidate => candidate.configured) ?? [];
  const hostingUnavailable = settingsError ? null : temporaryHosting?.error ?? null;

  const providerIdOfSource = (source: ServiceConnectionView) =>
    source.bindings.find(binding => binding.consumer === "provider")?.consumerId;

  const iconOfSource = (source: ServiceConnectionView) => {
    const providerId = providerIdOfSource(source);
    return providerGroups.find(group => group.providerId === providerId)?.icon ?? (source.kind === "oauth" ? "identity" : "provider");
  };

  if (capability) {
    const rows = placeholder || capability.id === "hosting" ? [] : suppliers(capability.id as ActiveCapability);
    const showAgentHub = capability.id === "agent" && catalog != null;
    return <div data-capability-detail={capability.id}>
      <div className="agent-assistant__detail-bar">
        <nav className="agent-assistant__capability-breadcrumb">
          <Button size="sm" tone="ghost" icon={<BackIcon size={14} />} onClick={() => onSelectCapability(null)}>能力总览</Button>
          <span className="agent-assistant__breadcrumb-sep">/</span>
          <h2>{capability.label}</h2>
          {!placeholder && !showAgentHub ? (
            <span className="agent-assistant__detail-status">{status(capability.id, rows)}</span>
          ) : null}
        </nav>
        {!placeholder && !showAgentHub ? (
          capability.id === "hosting" ? (
            <div className="agent-assistant__actions">
              <Button size="sm" tone="ghost" onClick={onRetrySettings}>刷新状态</Button>
              <Button tone="primary" onClick={onConfigureHosting}>配置</Button>
            </div>
          ) : (
            <Button tone="primary" icon={<PlusIcon size={14} />} onClick={() => onAdd(capability.id as ActiveCapability)}>添加提供商</Button>
          )
        ) : null}
      </div>

      {placeholder ? (
        <div className="agent-assistant__capability-placeholder">
          <capability.icon size={36} />
          <h3>暂未接入</h3>
          <p>这里将集中展示提供 3D 生成能力的提供商。</p>
        </div>
      ) : showAgentHub ? (
        <AgentHubView
          catalog={catalog}
          onCatalogChange={onCatalogChange}
          onRefreshCatalog={onRefreshCatalog}
          onConfigureProvider={onOpenSource}
          onOpenMoreProviders={() => onAdd("agent", true)}
          onConfigurationSaved={onConfigurationSaved}
          onProviderSaved={onProviderSaved}
        />
      ) : capability.id === "hosting" ? <>
        {settingsError ? <SettingsFeedback tone="danger">{settingsError} <Button size="sm" onClick={onRetrySettings}>重试</Button></SettingsFeedback>
          : hostingUnavailable ? <SettingsFeedback tone="warning">{hostingUnavailable} <Button size="sm" tone="ghost" onClick={onRetrySettings}>重新读取</Button></SettingsFeedback>
          : null}
        {settingsLoading ? <p>正在读取临时图床…</p> : null}
        {!settingsLoading && !settingsError && temporaryHosting ? <>
          <HostingProviderList route={temporaryHosting} store={hostingSettingsStore} onOpenOwner={onOpenHostingOwner} />
          {temporaryHosting.lastFailure && !hostingCandidates.some(candidate => candidate.lastError) ? <SettingsFeedback tone="warning">最近失败：{temporaryHosting.lastFailure.message}</SettingsFeedback> : null}
        </> : null}
        {!settingsLoading && !settingsError && temporaryHosting && !hostingCandidates.length ? <div className="agent-assistant__empty-note">尚未配置临时图床来源。</div> : null}
      </> : <>
        {failed(capability.id) ? <SettingsFeedback tone="danger">{failed(capability.id)} <Button size="sm" onClick={onRetry}>重试</Button></SettingsFeedback> : null}
        {!pending(capability.id) && !failed(capability.id) && !rows.length && !(capability.id === "agent" && LocalConfiguration) ? (
          <div className="agent-assistant__empty-note">尚未配置{capability.label}能力的提供商。</div>
        ) : null}
        {capability.id === "agent" && LocalConfiguration ? (
          <div className="agent-assistant__agents-fallback">
            <div className="agent-assistant__section-heading"><h3>用本机 Agent 工具</h3></div>
            <LocalConfiguration onSaved={onProviderSaved} />
          </div>
        ) : null}
        {rows.length ? (
          <ul className="agent-assistant__list agent-assistant__source-list">
            {rows.map(supplier => {
              const source = supplier.sourceId ? sources.find(item => item.serviceConnectionId === supplier.sourceId) : undefined;
              const providerId = source ? providerIdOfSource(source) : undefined;
              const icon = source ? iconOfSource(source) : undefined;
              return <li key={supplier.id}>
                <div className="agent-assistant__identity">
                  <strong>
                    {icon ? <span className="agent-assistant__provider-mark"><PluginIconMark icon={icon} size={22} /></span> : null}
                    <span>{supplier.name}</span>
                  </strong>
                  <p className="agent-assistant__status">{supplier.status}</p>
                  {supplier.models.length ? (
                    <div className="agent-assistant__capability-models">
                      {supplier.models.map(model => <span key={model}>{model}</span>)}
                    </div>
                  ) : null}
                </div>
                <div className="agent-assistant__meta">
                  <ProviderBalanceSlot providerId={providerId} contributions={balanceContributions} />
                </div>
                <div className="agent-assistant__actions">
                  {!supplier.local ? <Button size="sm" tone="ghost" onClick={() => openSupplier(supplier)}>配置</Button> : null}
                  {capability.id === "agent" && !supplier.local && contextual ? (
                    <Button size="sm" tone="primary" disabled={!supplier.usable || !supplier.connectionId} onClick={() => supplier.connectionId && onUse(supplier.connectionId)}>使用</Button>
                  ) : null}
                </div>
              </li>;
            })}
          </ul>
        ) : null}
      </>}
    </div>;
  }

  const allConnections = [...local, ...remote];
  const activeSources = sources.filter(source => !source.removed);
  const legacyRemoteRows = supportsServiceDirectory ? [] : remote;
  const totalSourceCount = configuredLoginMethods.length + activeSources.length + legacyRemoteRows.length;

  const localToolChips: Array<{ id: string; label: string; tone: "ready" | "pending" | "disabled" }> = catalog
    ? [
        ...catalog.tools
          .filter(tool => tool.binarySource !== "none" || tool.installState === "installed")
          .map(tool => ({
            id: tool.toolId,
            label: toolDisplayName(tool.toolId, tool.label),
            tone: (tool.enabled === false ? "disabled" : tool.authDetected ? "ready" : "pending") as "ready" | "pending" | "disabled",
          })),
        ...catalog.customTools.map((tool, index) => ({
          id: `custom:${tool.label}:${index}`,
          label: tool.label,
          tone: (tool.enabled === false ? "disabled" : "ready") as "ready" | "pending" | "disabled",
        })),
      ]
    : local.map(connection => ({
        id: connection.connectionId,
        label: connection.name,
        tone: (connection.ready ? "ready" : "pending") as "ready" | "pending" | "disabled",
      }));

  const totalConfiguredCount = localToolChips.length + totalSourceCount;

  return <div className="agent-assistant__overview-flow">
    {sourceError ? <SettingsFeedback tone="danger">{sourceError} <Button size="sm" onClick={onRetry}>重试</Button></SettingsFeedback> : null}

    <div className="agent-assistant__capability-grid">{capabilities.map(item => {
      const reserved = item.id === "model3d";
      const rows = reserved || item.id === "hosting" ? [] : suppliers(item.id);
      const label = reserved ? "暂未接入" : status(item.id, rows);
      const split = !reserved && item.id === "agent" && !pending(item.id) && !failed(item.id);
      const counted = item.id === "agent" ? rows.filter(row => row.configured) : rows;
      const active = item.id !== "model3d" && item.id !== "hosting" ? item.id : null;
      const value = active ? counts(active, rows) : { local: 0, suppliers: 0 };
      const tooltip = item.id === "hosting"
        ? hostingCandidates.length
          ? hostingCandidates.map((candidate, index) => (
              <span key={candidate.exposerId}>
                <strong className="agent-assistant__hosting-name">
                  {candidate.label}
                  {index === 0 ? <span className="agent-assistant__hosting-priority" title="优先使用"><StarIcon size={14} /></span> : null}
                </strong>
                <span>{candidate.lastError ? "最近调用失败" : candidate.configured ? "已配置" : "未配置"}</span>
              </span>
            ))
          : "尚未配置提供商，点击查看详情。"
        : counted.length
          ? counted.map(row => <span key={row.id}><strong>{row.name}</strong><span>{row.status}</span></span>)
          : "尚未配置提供商，点击查看详情。";
      const empty = active !== null && !pending(item.id) && !failed(item.id) && value.local + value.suppliers === 0;

      return <button
        key={item.id}
        type="button"
        className="agent-assistant__capability-card"
        data-capability={item.id}
        data-placeholder={reserved}
        data-empty={empty}
        onClick={() => {
          if (empty && !rows.length && item.id !== "agent") onAdd(item.id as ActiveCapability);
          else onSelectCapability(item.id);
        }}
      >
        <span className="agent-assistant__capability-card-top">
          <item.icon size={24} />
          {empty && item.id !== "agent" ? <PlusIcon size={16} /> : <ChevronRightIcon size={16} />}
        </span>
        <strong>{item.label}</strong>
        <span className="agent-assistant__capability-description">{item.description}</span>
        {empty ? (
          <span className="agent-assistant__capability-add">
            <PlusIcon size={14} />
            {rows.length ? "完成配置" : item.id === "agent" ? "配置 Agent" : "添加提供商"}
          </span>
        ) : (
          <Tooltip disabled={reserved || pending(item.id) || Boolean(failed(item.id))} side="bottom" align="start" content={<div className="agent-assistant__supplier-tooltip">{tooltip}</div>}>
            <span className="agent-assistant__capability-count" data-split={split} data-error={!reserved && Boolean(failed(item.id))}>
              {split ? (
                <>
                  <span data-count="local">已配置 {value.local} 个本地 Agent</span>
                  <span data-count="suppliers">已配置 {value.suppliers} 个提供商</span>
                </>
              ) : label}
            </span>
          </Tooltip>
        )}
      </button>;
    })}</div>

    {totalConfiguredCount > 0 ? (
      <section className="agent-assistant__sources-section" data-overview-sources="true">
        <div className="agent-assistant__sources-head">
          <div className="agent-assistant__sources-title">
            <h3>已配置</h3>
            <span className="agent-assistant__count-pill">{totalConfiguredCount}</span>
          </div>
        </div>

        {localToolChips.length > 0 ? (
          <div className="agent-assistant__local-strip" data-overview-local-agents="true">
            <span className="agent-assistant__local-strip-label">本机 Agent</span>
            <div className="agent-assistant__local-chips">
              {localToolChips.map(tool => (
                <button
                  key={tool.id}
                  type="button"
                  className="agent-assistant__local-chip"
                  data-tone={tool.tone}
                  onClick={() => onSelectCapability("agent")}
                >
                  <span className="agent-assistant__local-dot" />
                  <span>{tool.label}</span>
                </button>
              ))}
            </div>
            <Button size="sm" tone="ghost" onClick={() => onSelectCapability("agent")}>
              管理 <ChevronRightIcon size={14} />
            </Button>
          </div>
        ) : null}

        {totalSourceCount > 0 ? (
          <ul className="agent-assistant__list agent-assistant__source-list">
            {configuredLoginMethods.map(method => {
              const tags = loginCapabilityTags(method.entry.modelTypes);
              return <li key={method.id}>
                <div className="agent-assistant__identity">
                  <strong>
                    <span className="agent-assistant__provider-mark"><PluginIconMark icon={method.entry.icon} size={22} /></span>
                    <span>{method.entry.label}</span>
                    {tags.length ? (
                      <span className="agent-assistant__source-caps">
                        {tags.map(tag => <span key={tag.id} data-cap={tag.id}>{tag.label}</span>)}
                      </span>
                    ) : null}
                  </strong>
                </div>
                <div className="agent-assistant__meta">
                  <ProviderBalanceSlot providerId={method.entry.providerId} contributions={balanceContributions} />
                  <span className="agent-assistant__state" data-tone="neutral">账号登录</span>
                </div>
                <div className="agent-assistant__actions">
                  <Button size="sm" tone="ghost" onClick={() => onOpenLoginMethod(method.id)}>配置</Button>
                </div>
              </li>;
            })}
            {activeSources.map(source => {
              const connection = allConnections.find(item => source.bindings.some(binding => binding.consumerId === item.connectionId));
              const state = serviceSourceState(source);
              const providerId = providerIdOfSource(source);
              const isPlatformProvider = source.scope === "site" || Boolean(providerId);
              const icon = iconOfSource(source);
              const rawTags = sourceCapabilityTags(source);
              const tags = rawTags.length ? rawTags : (!isPlatformProvider ? [{ id: "agent" as const, label: "Agent" }] : []);
              const sourceKindTag = !isPlatformProvider && source.kind === "api"
                ? { kind: "custom-api", label: "自定义 API" }
                : null;
              return <li key={source.serviceConnectionId}>
                <div className="agent-assistant__identity">
                  <strong>
                    <span className="agent-assistant__provider-mark">
                      {source.kind === "oauth"
                        ? <ServiceLogo service="chatgpt" size={20} />
                        : <PluginIconMark icon={icon} size={22} />}
                    </span>
                    <span>{source.name}</span>
                    {(tags.length > 0 || sourceKindTag) ? (
                      <span className="agent-assistant__source-caps">
                        {tags.map(tag => <span key={tag.id} data-cap={tag.id}>{tag.label}</span>)}
                        {sourceKindTag ? <span className="agent-assistant__source-kind" data-source-kind={sourceKindTag.kind}>{sourceKindTag.label}</span> : null}
                      </span>
                    ) : null}
                  </strong>
                </div>
                <div className="agent-assistant__meta">
                  <ProviderBalanceSlot providerId={providerId} contributions={balanceContributions} />
                  <span className="agent-assistant__state" data-tone={state.tone}>
                    {state.label}{source.managedByAdministrator ? " · 只读" : ""}
                  </span>
                </div>
                <div className="agent-assistant__actions">
                  <Button size="sm" tone="ghost" onClick={() => onOpenSource(source.serviceConnectionId)}>配置</Button>
                  {connection && contextual ? (
                    <Button size="sm" tone="primary" disabled={!connection.ready} onClick={() => onUse(connection.connectionId)}>使用</Button>
                  ) : null}
                </div>
              </li>;
            })}
            {legacyRemoteRows.map(connection => (
              <li key={connection.connectionId}>
                <div className="agent-assistant__identity">
                  <strong>
                    <span className="service-identity">
                      <ServiceLogo service={connection.authMode === "oauth" ? "chatgpt" : connection.adapterId} />
                      {connection.name}
                    </span>
                    <span className="agent-assistant__source-caps">
                      <span data-cap="agent">Agent</span>
                      {connection.authMode !== "oauth" ? (
                        <span className="agent-assistant__source-kind" data-source-kind="custom-api">自定义 API</span>
                      ) : null}
                    </span>
                  </strong>
                </div>
                <div className="agent-assistant__meta">
                  <span className="agent-assistant__state" data-tone={connection.ready ? "success" : "warning"}>
                    {connection.ready ? "可用" : connection.reason ?? "待配置"}
                  </span>
                </div>
                <div className="agent-assistant__actions">
                  <Button size="sm" tone="ghost" onClick={() => onOpenLegacyConnection(connection.connectionId)}>配置</Button>
                  {contextual ? (
                    <Button size="sm" tone="primary" disabled={!connection.ready} onClick={() => onUse(connection.connectionId)}>使用</Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    ) : null}
  </div>;
}
