import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import type {
  AgentConnectionView,
  ServiceConnectionManagement,
  ServiceConnectionProtocol,
  ServiceConnectionView
} from "@woohaa3/contracts";
import { randomId } from "@woohaa3/contracts";
import { Button, IconButton, ServiceLogo, SettingsFeedback } from "@woohaa3/ui";
import { BackIcon, CloseIcon } from "@woohaa3/ui/icons";
import { UiPortalScope } from "@woohaa3/ui/primitives";
import { ContributionBoundary as Guard } from "../../contribution-boundary.js";
import type { AgentConversationService } from "../../contract/agent-conversation.js";
import type { BackendSettingsStore } from "../settings/backend-settings-store.js";
import { PluginIconMark } from "../settings/plugin-icons.js";
import type { ActiveCapability } from "./capability-directory.js";
import type { useServiceDirectory } from "./service-directory.js";

const GenerationProviders = lazy(() =>
  import("../settings/provider-settings-cards.js").then(module => ({ default: module.ProviderSettingsCards }))
);

const KINDS = [
  { id: "login", setupOrder: 40, label: "ChatGPT", title: "连接 ChatGPT", services: [], detail: "使用已有的 ChatGPT 账号登录并授权。" },
  { id: "api-key", setupOrder: 10, label: "我有 API Key", title: "连接自定义兼容服务", services: [], detail: "填写兼容服务的协议、地址和 API Key。" },
] as const;

export const MODEL_TYPE_LABELS = [["language", "文本"], ["image", "图片"], ["video", "视频"], ["audio", "音频"]] as const;

export type ConfigurationContribution = {
  id: string;
  owner?: string;
  kind: string;
  label: string;
  description?: string;
  icon?: string;
  modelTypes?: readonly string[];
  setupOrder?: number;
  providerId?: string;
  configured?: {
    getSnapshot: () => boolean;
    subscribe: (listener: () => void) => () => void;
  };
  render: ComponentType<{ connectionId?: string; onSaved?: (connectionId: string) => void }>;
};

export type ProviderTemplate = {
  id: string;
  label: string;
  providerId: string;
  description: string;
  icon?: string;
  website?: string;
  setupOrder?: number;
  usesApiKey: boolean;
  modelTypes: readonly string[];
};

export function sourceCapabilityTags(source: ServiceConnectionView): Array<{ id: ActiveCapability; label: string }> {
  const purposes = new Set<string>([
    ...source.capabilities.map(item => item.purpose),
    ...source.bindings.flatMap(item => item.purposes),
  ]);
  const tags: Array<{ id: ActiveCapability; label: string }> = [];
  if (purposes.has("text")) tags.push({ id: "agent", label: "Agent" });
  if (purposes.has("image")) tags.push({ id: "image", label: "图片" });
  if (purposes.has("video")) tags.push({ id: "video", label: "视频" });
  if (purposes.has("audio")) tags.push({ id: "audio", label: "音频" });
  return tags;
}

export function AssistantDrawer({ title, onClose, children, hidden = false, wide = false }: {
  title: string; onClose: () => void; children: ReactNode; hidden?: boolean; wide?: boolean;
}) {
  return <div className="agent-assistant__drawer-layer" hidden={hidden} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <aside className={`agent-assistant__drawer${wide ? " agent-assistant__drawer--wide" : ""}`}>
      <div className="agent-assistant__drawer-head"><h2>{title}</h2><IconButton size="sm" label="关闭详情" onClick={onClose}><CloseIcon size={16} /></IconButton></div>
      <div className="agent-assistant__drawer-body"><UiPortalScope>{children}</UiPortalScope></div>
    </aside>
  </div>;
}

export function ProviderBalanceSlot({ providerId, contributions }: {
  providerId: string | undefined;
  contributions: ReadonlyArray<{ providerId: string; render: ComponentType }>;
}) {
  const entry = providerId ? contributions.find(item => item.providerId === providerId) : undefined;
  if (!entry) return null;
  const Balance = entry.render;
  return <Guard entry={entry} slot="agent-assistant.provider-balance" fallback="hidden"><Balance /></Guard>;
}

function ModelTypeTags({ types }: { types: readonly string[] }) {
  const labels = MODEL_TYPE_LABELS.filter(([type]) => types.includes(type));
  return <span className="agent-assistant__model-types">{labels.length ? labels.map(([type, label]) => <span key={type} data-model-type={type}>{label}</span>) : <span>模型待发现</span>}</span>;
}

function ProviderWebsite({ website, children, className = "" }: { website?: string; children: ReactNode; className?: string }) {
  const href = website && /^https?:\/\//i.test(website) ? website : undefined;
  return <a className={`agent-assistant__provider-website ${className}`} href={href} target={href ? "_blank" : undefined} rel={href ? "noopener noreferrer" : undefined}>{children}</a>;
}

export function AddConnectionForm({ contributions, onSaved, providerGroups = [], settingsStore, initialKind, capability, providerOnly = false }: {
  contributions: ReadonlyArray<ConfigurationContribution>;
  onSaved: (connectionId: string) => void;
  providerGroups?: readonly ProviderTemplate[];
  settingsStore?: BackendSettingsStore;
  initialKind?: string;
  capability?: ActiveCapability;
  providerOnly?: boolean;
}) {
  const [selectedKind, setSelectedKind] = useState<string | null>(initialKind ?? null);
  const [visited, setVisited] = useState<string[]>(initialKind ? [initialKind] : []);
  const addRef = useRef<HTMLDivElement>(null);
  const selectionScrollTop = useRef(0);
  const selectMethod = (id: string) => {
    const container = addRef.current?.closest<HTMLElement>(".agent-assistant__drawer-body, .agent-assistant__page");
    selectionScrollTop.current = container?.scrollTop ?? 0;
    setSelectedKind(id);
    setVisited(current => current.includes(id) ? current : [...current, id]);
  };
  useEffect(() => {
    const container = addRef.current?.closest<HTMLElement>(".agent-assistant__drawer-body, .agent-assistant__page");
    if (container) container.scrollTop = selectedKind ? 0 : selectionScrollTop.current;
  }, [selectedKind]);
  const providerMethods = providerGroups.filter(group => !capability || group.modelTypes.includes(capability === "agent" ? "language" : capability));
  const loginProviderMethods = contributions
    .filter(entry => entry.kind === "provider-login")
    .filter(entry => !capability || (entry.modelTypes ?? []).includes(capability === "agent" ? "language" : capability))
    .map(entry => ({ type: "login-provider" as const, id: `login-provider:${entry.id}`, setupOrder: entry.setupOrder ?? 60, label: entry.label, entry }));
  const methods = [
    ...KINDS.filter(item => (!capability || capability === "agent") && (!providerOnly || item.id !== "api-key"))
      .map(item => ({ type: "connection" as const, id: item.id, setupOrder: item.setupOrder, item })),
    ...providerMethods.map(group => ({ type: "provider" as const, id: `provider:${group.providerId}`, setupOrder: group.setupOrder ?? 100, group })),
    ...loginProviderMethods,
  ].sort((a, b) => a.setupOrder - b.setupOrder);
  const knownSelection = selectedKind && methods.some(method => method.id === selectedKind) ? selectedKind : null;
  const selectedMethod = selectedKind
    ? KINDS.find(item => item.id === selectedKind)
      ?? providerMethods.find(group => `provider:${group.providerId}` === selectedKind)
      ?? loginProviderMethods.find(method => method.id === selectedKind)
    : null;
  const selectedLabel = selectedMethod?.label ?? null;
  return <div ref={addRef} className="agent-assistant__add" data-step={knownSelection ? "configuration" : "selection"}>
    <div className="agent-assistant__methods" hidden={knownSelection !== null}>{methods.map(method => {
      const { id } = method;
      if (method.type === "login-provider") {
        const { entry } = method;
        return <div key={id} className="agent-assistant__method agent-assistant__method--provider" data-kind={id} data-selected={knownSelection === id}>
          <ProviderWebsite><span className="agent-assistant__provider-mark"><PluginIconMark icon={entry.icon} size={22} /></span><strong>{entry.label}</strong></ProviderWebsite>
          <span className="agent-assistant__method-description">{entry.description ?? "使用已有账号登录并授权。"}</span>
          <div className="agent-assistant__method-footer"><ModelTypeTags types={entry.modelTypes ?? []} /><div className="agent-assistant__method-actions"><Button size="sm" tone="primary" onClick={() => selectMethod(id)}>配置</Button></div></div>
        </div>;
      }
      if (method.type === "provider") {
        const { group } = method;
        return <div key={id} className="agent-assistant__method agent-assistant__method--provider" data-kind={id} data-selected={knownSelection === id}>
          <ProviderWebsite website={group.website}><span className="agent-assistant__provider-mark"><PluginIconMark icon={group.icon} size={22} /></span><strong>{group.label}</strong></ProviderWebsite>
          <span className="agent-assistant__method-description">{group.description || "使用此提供商的现有配置。"}</span>
          <div className="agent-assistant__method-footer"><ModelTypeTags types={group.modelTypes} /><div className="agent-assistant__method-actions">{group.usesApiKey ? <ProviderWebsite website={group.website} className="agent-assistant__get-api-key">获取 API Key</ProviderWebsite> : null}<Button size="sm" tone="primary" onClick={() => selectMethod(id)}>配置</Button></div></div>
        </div>;
      }
      const { item } = method;
      const available = contributions.some(entry => entry.kind === id);
      const website = id === "login" ? "https://chatgpt.com" : undefined;
      if (id === "login") {
        return <div key={id} className="agent-assistant__method agent-assistant__method--provider" data-kind={id} data-selected={selectedKind === id} data-disabled={!available}>
          <ProviderWebsite website={website}><span className="agent-assistant__provider-mark"><ServiceLogo service="chatgpt" size={22} /></span><strong>{item.label}</strong></ProviderWebsite>
          <span className="agent-assistant__method-description">{available ? item.detail : "当前环境未启用"}</span>
          <div className="agent-assistant__method-footer"><ModelTypeTags types={["language"]} /><div className="agent-assistant__method-actions"><Button size="sm" tone="primary" disabled={!available} onClick={() => selectMethod(id)}>配置</Button></div></div>
        </div>;
      }
      return <div key={id} className="agent-assistant__method" data-kind={id} data-selected={selectedKind === id} data-disabled={!available}>
        <ProviderWebsite website={website}><strong>{item.label}</strong></ProviderWebsite>
        <span className="agent-assistant__method-description">{available ? item.detail : "当前环境未启用"}</span>
        <div className="agent-assistant__method-footer"><ModelTypeTags types={["language"]} /><Button size="sm" tone="primary" disabled={!available} onClick={() => selectMethod(id)}>配置</Button></div>
      </div>;
    })}</div>
    {capability && capability !== "agent" && !providerMethods.length && selectedKind === null ? <p className="agent-assistant__empty-note">当前没有可配置的{MODEL_TYPE_LABELS.find(([type]) => type === capability)?.[1]}提供商扩展。</p> : null}
    <div className="agent-assistant__forms" hidden={knownSelection === null}>
      <div className="agent-assistant__form-heading">
        <Button size="sm" tone="ghost" icon={<BackIcon size={14} />} onClick={() => setSelectedKind(null)}>返回选择</Button>
        <h3>{selectedLabel}</h3>
      </div>
      {visited.map(id => {
        const contribution = contributions.find(entry => entry.kind === id || (entry.kind === "provider-login" && id === `login-provider:${entry.id}`));
        const Entry = contribution?.render;
        const providerId = id.startsWith("provider:") ? id.slice("provider:".length) : undefined;
        // Keep the instance and its portal container together under the hidden owner.
        return <div key={id} data-form-kind={id} hidden={knownSelection !== id} className="agent-assistant__add-form">
          <UiPortalScope>{providerId && settingsStore ? <Suspense fallback={<p>正在读取 Provider 配置…</p>}><GenerationProviders store={settingsStore} compact providerId={providerId} onSaved={() => onSaved(providerId)} /></Suspense> : Entry ? <Entry onSaved={onSaved} /> : <p>当前环境未启用此连接的配置扩展。</p>}</UiPortalScope>
        </div>;
      })}
    </div>
  </div>;
}

export function SourceDrawers({
  service,
  connections,
  contributions,
  providerGroups,
  settingsStore,
  directoryState,
  addDrawer,
  selectedSourceId,
  selectedLegacyConnectionId,
  onCloseAdd,
  onCloseSource,
  onSaved,
  onAddSaved,
}: {
  service: AgentConversationService;
  connections: AgentConnectionView[];
  contributions: readonly ConfigurationContribution[];
  providerGroups: readonly ProviderTemplate[];
  settingsStore?: BackendSettingsStore;
  directoryState: ReturnType<typeof useServiceDirectory>;
  addDrawer: { key: number; open: boolean; capability?: ActiveCapability; initialMethod?: string; providerOnly?: boolean };
  selectedSourceId: string | null;
  selectedLegacyConnectionId: string | null;
  onCloseAdd: () => void;
  onCloseSource: () => void;
  onSaved: () => void;
  onAddSaved?: () => void;
}) {
  const { directory } = directoryState;
  const sources = directory?.connections ?? [];
  const [confirmation, setConfirmation] = useState<ServiceConnectionManagement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [addVisited, setAddVisited] = useState(addDrawer.open);
  const [visitedSources, setVisitedSources] = useState<string[]>(selectedSourceId ? [selectedSourceId] : []);
  const mergeOperations = useRef(new Map<string, string>());
  const settings = useSyncExternalStore(settingsStore?.subscribe ?? (() => () => {}), settingsStore?.getState ?? (() => null));

  useEffect(() => {
    if (addDrawer.open) setAddVisited(true);
  }, [addDrawer.open]);
  useEffect(() => {
    if (selectedSourceId) {
      setError(null);
      setConfirmation(null);
      setVisitedSources(current => current.includes(selectedSourceId) ? current : [...current, selectedSourceId]);
    }
  }, [selectedSourceId]);

  const confirmChange = async () => {
    if (!confirmation || !service.manageServiceConnection || busy) return;
    const action = confirmation.action;
    setBusy(true); setError(null);
    try {
      const result = await service.manageServiceConnection(confirmation);
      if (result.ok) {
        setConfirmation(null);
        if (action === "remove") onCloseSource();
        onSaved();
      } else {
        setError(result.error);
      }
    } catch {
      setError("操作未确认，请保留本次操作并重试。");
    } finally {
      setBusy(false);
    }
  };

  const currentSource = sources.find(source => source.serviceConnectionId === selectedSourceId);
  const selectedProvider = selectedSourceId?.startsWith("template:")
    ? selectedSourceId.slice("template:".length)
    : currentSource?.bindings.find(binding => binding.consumer === "provider")?.consumerId;

  const legacyConnection = selectedLegacyConnectionId
    ? connections.find(item => item.connectionId === selectedLegacyConnectionId)
    : undefined;
  const legacyContribution = legacyConnection
    ? contributions.find(entry => entry.owner === legacyConnection.extensionId)
    : undefined;
  const LegacyConfig = legacyContribution?.render;

  const addTitle = addDrawer.capability
    ? `添加${addDrawer.capability === "agent" ? " Agent" : MODEL_TYPE_LABELS.find(([type]) => type === addDrawer.capability)?.[1]}提供商`
    : "添加模型提供商";

  return <>
    {addVisited ? <AssistantDrawer title={addTitle} onClose={onCloseAdd} hidden={!addDrawer.open} wide>
      <AddConnectionForm
        key={addDrawer.key}
        capability={addDrawer.capability}
        initialKind={addDrawer.initialMethod}
        providerOnly={addDrawer.providerOnly}
        contributions={contributions}
        providerGroups={providerGroups}
        settingsStore={settingsStore}
        onSaved={() => { if (onAddSaved) onAddSaved(); else { onSaved(); onCloseAdd(); } }}
      />
      {settings?.status === "loading" ? <p>正在读取提供商…</p> : settings?.status === "error" ? <SettingsFeedback tone="danger">{settings.error} <Button size="sm" onClick={() => void settingsStore?.load()}>重试</Button></SettingsFeedback> : settings?.status === "unauthorized" ? <p>提供商配置由管理员管理。个人 API 与账号授权仍可使用。</p> : null}
    </AssistantDrawer> : null}

    {visitedSources.length > 0 || selectedLegacyConnectionId ? <AssistantDrawer title={currentSource?.name ?? legacyConnection?.name ?? "连接配置"} onClose={onCloseSource} hidden={!selectedSourceId && !selectedLegacyConnectionId}>
      {error ? <SettingsFeedback tone="danger">{error} <Button size="sm" onClick={onSaved}>重新读取</Button></SettingsFeedback> : null}
      {visitedSources.map(id => {
        const source = sources.find(item => item.serviceConnectionId === id);
        const provider = id.startsWith("template:") ? id.slice("template:".length) : source?.scope === "site" ? source.bindings.find(binding => binding.consumer === "provider")?.consumerId : undefined;
        const binding = source?.bindings.find(item => item.consumer === "agent" || item.consumer === "oauth");
        const Contribution = contributions.find(entry => entry.owner === binding?.extensionId)?.render;
        return <div key={id} hidden={selectedSourceId !== id}><UiPortalScope>
          {source ? <div className="agent-assistant__source-summary"><dl><div><dt>范围</dt><dd>{source.scope === "site" ? "站点共享" : "个人"}</dd></div><div><dt>认证</dt><dd>{source.kind === "oauth" ? "账号授权" : "API Key"}</dd></div><div><dt>用途绑定</dt><dd>{source.bindings.length} 个</dd></div></dl><p>修改认证后，旧回合和排队调用需要重新确认。</p></div> : null}
          {source && service.manageServiceConnection ? <>
            {!source.managedByAdministrator && !source.locked && source.kind === "api" ? <div className="agent-assistant__source-manage-actions">
              <Button size="sm" tone="ghost" onClick={() => setConfirmation({ action: "enabled", serviceConnectionId: id, configRevision: source.configRevision, credentialEpoch: source.credentialEpoch, enabled: !source.enabled })}>{source.enabled ? "停用来源" : "启用来源"}</Button>
              {source.scope === "personal" || !source.enabled ? <Button size="sm" tone="ghost" onClick={() => setConfirmation({ action: "remove", serviceConnectionId: id, configRevision: source.configRevision, credentialEpoch: source.credentialEpoch })}>移除来源</Button> : null}
            </div> : null}
            {!source.managedByAdministrator && !source.locked && source.kind === "api" ? <AdditionalProtocolForm source={source} onConfirm={setConfirmation} /> : null}
            {source.scope === "site" && !source.managedByAdministrator && !source.bindings.some(binding => binding.bindingId.startsWith("provider-assistant:")) && source.capabilities.some(capability => capability.purpose === "text" && capability.protocol === "chat-completions") ? <Button size="sm" onClick={() => setConfirmation({ action: "assistant", serviceConnectionId: id, configRevision: source.configRevision, credentialEpoch: source.credentialEpoch, enabled: !source.bindings.some(binding => binding.consumerId === "shared:chat-completions") })}>{source.bindings.some(binding => binding.consumerId === "shared:chat-completions") ? "关闭共享助手用途" : "开放共享助手用途"}</Button> : null}
            {source.scope === "personal" && source.kind === "api" ? <details><summary>绑定普通文本生成</summary><p>沿用 Provider 的模型身份，共用此来源的 Key。仅列出已适配的相同模型。</p>{directory?.providers.flatMap(provider => provider.models.filter(model => model.type === "language" && source.capabilities.some(capability => capability.purpose === "text" && capability.modelId === model.modelId && provider.protocols.includes(capability.protocol))).map(model => <Button key={model.modelKey} size="sm" onClick={() => setConfirmation({ action: "provider", serviceConnectionId: id, configRevision: source.configRevision, credentialEpoch: source.credentialEpoch, providerId: provider.providerId, modelId: model.modelId })}>{model.modelKey}</Button>))}</details> : null}
            {directory?.duplicates.filter(pair => pair.includes(id)).map(pair => {
              const otherId = pair.find(candidate => candidate !== id)!;
              const other = sources.find(source => source.serviceConnectionId === otherId);
              if (!other || source.managedByAdministrator || other.managedByAdministrator) return null;
              return <div key={otherId}><p>可能与「{other.name}」重复。相同地址也可以是不同账号；只在确认同一授权时合并。</p><Button size="sm" onClick={() => {
                const key = JSON.stringify([id, otherId, source.configRevision, other.configRevision]);
                let operationId = mergeOperations.current.get(key);
                if (!operationId) { operationId = randomId(); mergeOperations.current.set(key, operationId); }
                setConfirmation({ action: "merge", operationId, retainedId: id, removedId: otherId, retained: source, removed: other });
              }}>保留此来源并合并 {other.bindings.length} 个绑定</Button></div>;
            })}
          </> : null}
          {source?.managedByAdministrator ? <p>此共享来源由管理员管理。</p> : provider && settingsStore ? <Suspense fallback={<p>正在读取配置…</p>}><GenerationProviders store={settingsStore} compact providerId={provider} onSaved={() => { onSaved(); onCloseSource(); }} /></Suspense> : Contribution && binding ? <Contribution connectionId={binding.consumerId} onSaved={() => { onSaved(); onCloseSource(); }} /> : <p>当前来源未提供配置适配器，请启用对应扩展。</p>}
        </UiPortalScope></div>;
      })}
      {!selectedSourceId && selectedLegacyConnectionId ? (
        LegacyConfig ? <div className="agent-assistant__configuration"><LegacyConfig key={selectedLegacyConnectionId} connectionId={selectedLegacyConnectionId} onSaved={() => { onSaved(); onCloseSource(); }} /></div>
          : <p>当前环境未启用此连接的配置扩展。请在设置页由管理员启用后重试。</p>
      ) : null}
      {confirmation ? <div className="provider-connection__confirmation"><p>{confirmation.action === "protocol" ? "确认新增此协议入口并共用当前认证？请确认该地址属于同一受信任服务。手填模型只开放讨论，不授予目标工具权限。" : confirmation.action === "enabled" ? `确认${confirmation.enabled ? "启用" : "停用"}整个来源？将影响该来源的全部消费绑定和后续调用；已提交回执仍保留。` : confirmation.action === "merge" ? "确认使用保留来源的认证重绑消费者？原来源和历史保留；执行中的回合会阻止合并。" : confirmation.action === "assistant" ? "确认调整站点共享讨论用途？此操作影响已获站点使用权限的用户；不会授予作品写入或工具权限。" : confirmation.action === "remove" ? "确认移除来源？后续调用与旧工具授权将失效；已提交结果与历史保留。Provider 配置变化后可重新投影。" : "确认让此 Provider 使用当前来源？不会复制 Key，也不会发送生成请求。"}</p><Button size="sm" disabled={busy} onClick={() => setConfirmation(null)}>取消</Button><Button size="sm" disabled={busy} onClick={() => void confirmChange()}>确认</Button></div> : null}
      {selectedProvider && settings?.status === "unauthorized" ? <p>此共享来源由管理员管理。</p> : null}
    </AssistantDrawer> : null}
  </>;
}

function AdditionalProtocolForm({ source, onConfirm }: { source: ServiceConnectionView; onConfirm: (input: ServiceConnectionManagement) => void }) {
  const protocols = (["responses", "messages", "chat-completions", "gemini"] as const).filter(protocol => !source.endpoints.some(endpoint => endpoint.protocol === protocol));
  const [protocol, setProtocol] = useState<ServiceConnectionProtocol>(() => protocols[0] ?? "chat-completions");
  const [baseUrl, setBaseUrl] = useState("");
  const [models, setModels] = useState("");
  if (!protocols.length) return null;
  const selectedProtocol = protocols.includes(protocol as typeof protocols[number]) ? protocol : protocols[0]!;
  return <details><summary>更多协议入口</summary><form className="provider-connection" onSubmit={event => {
    event.preventDefault();
    onConfirm({ action: "protocol", serviceConnectionId: source.serviceConnectionId, configRevision: source.configRevision, credentialEpoch: source.credentialEpoch,
      endpoint: { protocol: selectedProtocol, baseUrl: baseUrl.trim() }, models: models.split(/[,，\n]/).map(model => model.trim()).filter(Boolean) });
  }}><p>同一受信任服务的多个协议共用当前 Key；不同账号或不同 Key 应新建来源。</p><label>API 协议<select value={selectedProtocol} onChange={event => setProtocol(event.target.value as typeof protocol)}>{protocols.map(protocol => <option key={protocol} value={protocol}>{protocol}</option>)}</select></label><label>Base URL<input required type="url" value={baseUrl} onChange={event => setBaseUrl(event.target.value)} /></label><label>模型 ID<input required value={models} onChange={event => setModels(event.target.value)} placeholder="多个模型用逗号分隔" /></label><Button size="sm" type="submit">保存协议入口</Button></form></details>;
}
