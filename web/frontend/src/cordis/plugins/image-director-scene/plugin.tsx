import { agentDirectory } from "../../services/assistant-execution/directory.js";
import { agentDirectoryModels } from "../../services/assistant-execution/selection.js";
import { AssistantConfiguration, ReasoningParameters } from "../../ui/assistant-execution/configuration.js";
import { generationIdentity, recordAcceptedGeneration } from "../../services/assistant-execution/recent.js";
import { AGENT_ROLE_BINDINGS } from "../../services/agent-role-bindings.js";
import type { Context, Plugin } from "@deepseek-ai/cordis";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AssistantComposer, AssistantToolbar } from "@woohaa3/ui/assistant";
import { Dialog } from "@woohaa3/ui/dialogs";
import { Button } from "@woohaa3/ui/primitives";
import { ImageIcon, SparklesIcon } from "@woohaa3/ui/icons";
import {
  canvasPointToGround,
  createHighEntropyId,
  decodeSceneAreaData,
  decodeTerminalConnectionId,
  effectiveCanvasNodeSize,
  IMAGE_DIRECTOR_SCENE_DEFAULT_PROMPT,
  reasoningEffortsOf,
  SHARED_WORLD_VERSION,
  type AgentCatalogToolId,
  type AgentReasoningEffort,
  type CanvasCommand,
  type CanvasNodeData,
  type GroundAabb,
  type GroundPoint,
  type ServerCanvas
} from "@woohaa3/contracts";
import { planInsertNode } from "../../../extension-api/command-planner.js";
import { submitNodeTerminalPrompt } from "../task-execution/agent-terminal-dock.js";
import { formatCanvasSelectionForTerminal } from "../task-execution/canvas-context-formatter.js";
import { definePlugin } from "../../plugin.js";
import { workingCanvasOf, woohaa3CanvasStore } from "../../services/canvas-state/index.js";
import { resolveCanonicalMediaUrl } from "../../services/media-remote.js";
import { beginDirectorSceneSelection, type DirectorSceneSelectionIntent } from "./scene-selection.js";
import { readAssistantPreference, rememberAssistantPreference } from "../../services/assistant-execution/selection.js";
import type { AgentConversationServiceHandle } from "../../services/agent-conversation-service.js";
import "./style.css";

export const IMAGE_DIRECTOR_PLUGIN_ID = "image-director-scene";
const LEGACY_CONNECTION_MIGRATION_REASON =
  "当前所选为旧版助手连接，已不支持直接执行，请切换本机 Agent 工具或模型提供商。";
const SCENE_AREA_HALF_SIZE = 2;
const SCENE_AREA_MARGIN = 0.5;
const SCENE_AREA_STEP = 4.5;

type Draft = { prompt: string; connectionId: string; model: string; variant: string; efforts?: Record<string, string> };
const drafts = new Map<string, Draft>();
const initial = (): Draft => ({ prompt: IMAGE_DIRECTOR_SCENE_DEFAULT_PROMPT, connectionId: "", model: "", variant: "" });

function imageReady(nodeId: string) {
  const canvas = workingCanvasOf(woohaa3CanvasStore.getState());
  const assetId = canvas?.nodeData[nodeId]?.outputAssetId;
  return !!canvas?.document.nodes.some(node => node.id === nodeId && node.type === "image")
    && !!canvas.assets.find(asset => asset.id === assetId && asset.status === "ready" && asset.mediaKind === "image");
}

function createdNodeIdOf(commands: readonly CanvasCommand[]): string | null {
  for (const command of commands) {
    if (command.type === "node.add") return command.node.id;
  }
  return null;
}

function sourceImageAnchor(canvas: ServerCanvas | null | undefined, nodeId: string): { x: number; y: number } {
  if (!canvas) return { x: 0, y: 0 };
  const byId = new Map(canvas.document.nodes.map((node) => [node.id, node]));
  const source = byId.get(nodeId);
  if (!source?.position) return { x: 0, y: 0 };
  let x = source.position.x;
  let y = source.position.y;
  let parentId = source.parentId;
  const seen = new Set([nodeId]);
  while (parentId) {
    const parent = byId.get(parentId);
    if (!parent?.position || seen.has(parentId)) break;
    seen.add(parentId);
    x += parent.position.x;
    y += parent.position.y;
    parentId = parent.parentId;
  }
  const size = effectiveCanvasNodeSize(source);
  return { x: x + size.width / 2, y: y + size.height + 32 };
}

function overlapsAabb(a: GroundAabb, b: GroundAabb): boolean {
  return !(
    a.max.u + SCENE_AREA_MARGIN <= b.min.u ||
    b.max.u + SCENE_AREA_MARGIN <= a.min.u ||
    a.max.v + SCENE_AREA_MARGIN <= b.min.v ||
    b.max.v + SCENE_AREA_MARGIN <= a.min.v
  );
}

function findSceneAreaCenter(canvas: ServerCanvas | null | undefined, base: GroundPoint): GroundPoint {
  const occupied: GroundAabb[] = [];
  if (canvas) {
    for (const node of canvas.document.nodes) {
      if (node.type !== "scene-area") continue;
      const decoded = decodeSceneAreaData(canvas.nodeData[node.id]?.sceneArea);
      if (decoded.ok) occupied.push(decoded.value.bounds);
    }
  }
  const fits = (center: GroundPoint) => {
    const candidate: GroundAabb = {
      min: { u: center.u - SCENE_AREA_HALF_SIZE, v: center.v - SCENE_AREA_HALF_SIZE },
      max: { u: center.u + SCENE_AREA_HALF_SIZE, v: center.v + SCENE_AREA_HALF_SIZE }
    };
    return occupied.every((existing) => !overlapsAabb(candidate, existing));
  };
  const preferred: GroundPoint = { u: base.u, v: base.v + SCENE_AREA_HALF_SIZE };
  if (fits(preferred)) return preferred;
  for (let ring = 1; ring <= 8; ring++) {
    for (let du = -ring; du <= ring; du++) {
      for (let dv = -ring; dv <= ring; dv++) {
        if (Math.abs(du) !== ring && Math.abs(dv) !== ring) continue;
        const candidate = { u: preferred.u + du * SCENE_AREA_STEP, v: preferred.v + dv * SCENE_AREA_STEP };
        if (fits(candidate)) return candidate;
      }
    }
  }
  return preferred;
}

export function ImageDirectorPanel({ ctx, canvasId, nodeId, visible, onClose, beginSelection }: { ctx: Context; canvasId: string; nodeId: string; visible: boolean; onClose: () => void; beginSelection?: () => DirectorSceneSelectionIntent }) {
  const service = ctx.get("agentConversationService" as never) as AgentConversationServiceHandle | undefined;
  const scope = service?.getDataScopeId?.() ?? "page";
  const key = JSON.stringify([scope, canvasId, nodeId]);
  const [draft, setDraft] = useState(() => {
    const preference = readAssistantPreference(scope);
    return drafts.get(key) ?? {
      ...initial(),
      connectionId: preference?.connectionId ?? "",
      model: preference?.model ?? "",
      variant: preference?.reasoningEffort ?? ""
    };
  });
  const draftRef = useRef(draft);
  const directory = service ? agentDirectory(service, scope) : null;
  const directoryView = useSyncExternalStore(directory?.subscribe ?? (() => () => {}), directory?.getSnapshot ?? (() => null), directory?.getSnapshot ?? (() => null));
  const connections = directoryView?.connections ?? [];
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<"connection" | "model" | null>(null);
  const [busy, setBusy] = useState(false);
  const refreshing = !!directoryView?.loadingMessage;
  const submitting = useRef(false);
  const live = useRef(true);
  const selectionIntent = useRef<DirectorSceneSelectionIntent | null>(null);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      selectionIntent.current?.cancel();
    };
  }, []);
  const update = (patch: Partial<Draft>) => {
    const previous = draftRef.current;
    const efforts = { ...previous.efforts, [generationIdentity(previous.connectionId, previous.model)]: previous.variant, ...patch.efforts };
    const next = { ...previous, ...patch, efforts };
    efforts[generationIdentity(next.connectionId, next.model)] = next.variant;
    draftRef.current = next; drafts.set(key, next); setDraft(next);
  };
  useEffect(() => { void directory?.load(); }, [directory]);
  const connection = connections.find(item => item.connectionId === draft.connectionId);
  const models = agentDirectoryModels(connection?.models, connection ? directoryView?.catalogs[connection.adapterId]?.models : undefined);
  const model = models.find(item => item.id === draft.model);
  useEffect(() => {
    if (model && draft.variant && !reasoningEffortsOf(model).includes(draft.variant as AgentReasoningEffort)) {
      update({ variant: "" });
      setError("新模型不支持原思考强度，已恢复默认");
    }
  }, [model, draft.variant]);
  const decodedTerminal = draft.connectionId ? decodeTerminalConnectionId(draft.connectionId) : null;
  const legacyConnectionSelected = Boolean(draft.connectionId && !decodedTerminal);
  const providerMissingModel = Boolean(decodedTerminal?.kind === "provider" && models.length > 0 && !model);
  const invalidEffort = Boolean(model && draft.variant && !reasoningEffortsOf(model).includes(draft.variant as AgentReasoningEffort));
  const selectionInvalid =
    !connection?.ready ||
    !decodedTerminal ||
    providerMissingModel ||
    invalidEffort;
  const canvas = workingCanvasOf(woohaa3CanvasStore.getState());
  const asset = canvas?.assets.find(item => item.id === canvas.nodeData[nodeId]?.outputAssetId);
  const thumbnail = resolveCanonicalMediaUrl(asset, canvasId);

  const submit = async () => {
    if (submitting.current || !ctx.canvasSession.isWritable() || !draft.prompt.trim()) return;
    if (legacyConnectionSelected) {
      setError(LEGACY_CONNECTION_MIGRATION_REASON);
      return;
    }
    if (!connection || !decodedTerminal || selectionInvalid) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    let createdNodeId: string | null = null;
    try {
      const currentCanvas = workingCanvasOf(woohaa3CanvasStore.getState()) ?? woohaa3CanvasStore.getState().canvas;
      const anchorPoint = sourceImageAnchor(currentCanvas, nodeId);
      const center = findSceneAreaCenter(currentCanvas, canvasPointToGround(anchorPoint));
      const areaId = createHighEntropyId("area");
      const scopeVersion = createHighEntropyId("scope-version");
      const sourceTitle = (currentCanvas?.nodeData[nodeId]?.title || asset?.title || "").trim();
      const areaTitle = sourceTitle ? `${sourceTitle} · 导演区` : "导演区";
      const nodeData: CanvasNodeData = {
        title: areaTitle,
        sceneArea: {
          kind: "scene-area",
          version: SHARED_WORLD_VERSION,
          areaId,
          scopeVersion,
          animationOrigin: { u: center.u, v: center.v },
          bounds: {
            min: { u: center.u - SCENE_AREA_HALF_SIZE, v: center.v - SCENE_AREA_HALF_SIZE },
            max: { u: center.u + SCENE_AREA_HALF_SIZE, v: center.v + SCENE_AREA_HALF_SIZE }
          }
        }
      };
      const commands = planInsertNode({
        nodeType: "scene-area",
        position: anchorPoint,
        nodeData
      });
      createdNodeId = createdNodeIdOf(commands);
      if (!createdNodeId) throw new Error("导演区节点规划失败");

      selectionIntent.current = beginSelection?.() ?? null;
      const recorded = await ctx.canvasEdit.record(commands, "创建导演区");
      if (!recorded.ok) {
        selectionIntent.current?.cancel();
        selectionIntent.current = null;
        if (live.current) setError(recorded.reason || "创建导演区失败");
        return;
      }

      if (selectionIntent.current) {
        selectionIntent.current.accept(createdNodeId);
        selectionIntent.current = null;
      } else {
        ctx.canvasRuntime?.controller?.()?.selectNode(createdNodeId);
      }

      const assetContext = formatCanvasSelectionForTerminal(currentCanvas, [nodeId]);
      const toolId: AgentCatalogToolId = decodedTerminal.kind === "custom" ? "custom" : decodedTerminal.toolId;
      const promptText = draft.prompt.trim();
      const result = await submitNodeTerminalPrompt({
        canvasId,
        nodeId: createdNodeId,
        nodeTitle: areaTitle,
        mode: "world",
        worldScope: { kind: "scene-area", areaId },
        allowSceneAreaExpansion: false,
        toolId,
        ...(decodedTerminal.kind === "custom" ? { customToolId: decodedTerminal.customToolId } : {}),
        ...(decodedTerminal.kind === "provider" ? { serviceConnectionId: decodedTerminal.serviceConnectionId } : {}),
        roleId: AGENT_ROLE_BINDINGS.sceneDirector,
        ...(draft.model.trim() ? { model: draft.model } : {}),
        prompt: promptText,
        assistantName: connection.name,
        referenceNodeIds: [nodeId],
        initialContext: [
          `目标画布: ${canvasId}`,
          `目标导演区节点: ${createdNodeId} (${areaTitle})`,
          `导演区 ID: ${areaId}`,
          `来源参考图片节点: ${nodeId}`,
          `角色: ${AGENT_ROLE_BINDINGS.sceneDirector}`,
          assetContext ? `图片资产上下文:\n${assetContext}` : `图片资产上下文: ${asset?.id ?? "（无）"}`,
          `用户提示:\n${promptText}`,
        ].join("\n"),
      });
      if (result.ok) {
        recordAcceptedGeneration(scope, "image-director", generationIdentity(connection.connectionId, draft.model));
        rememberAssistantPreference(scope, {
          sourceId: connection.adapterId,
          connectionId: connection.connectionId,
          model: draft.model,
          reasoningEffort: draft.variant as AgentReasoningEffort | ""
        });
        if (live.current) {
          drafts.delete(key);
          onClose();
        }
      } else if (live.current) {
        setError(result.error);
      }
    } catch (cause) {
      if (live.current) setError(cause instanceof Error ? cause.message : "创建未完成");
    } finally {
      if (!createdNodeId) {
        selectionIntent.current?.cancel();
        selectionIntent.current = null;
      }
      submitting.current = false;
      if (live.current) setBusy(false);
    }
  };

  const refresh = () => directory?.load(true);
  const start = (
    <Button tone="primary" loading={busy} disabled={selectionInvalid || !draft.prompt.trim()} onClick={() => void submit()}>
      生成
    </Button>
  );
  return <div className="image-director-panel" style={{ display: visible ? undefined : "none" }}>
    <Dialog.Content ariaLabel="生成模型与导演区" size="md" onOverlayClick={onClose}>
      <Dialog.Header onClose={onClose}><Dialog.Title>生成模型与导演区</Dialog.Title></Dialog.Header>
      <Dialog.Body className="image-director-body">
        <div className="image-director-source">
          {thumbnail ? <img src={thumbnail} alt="" /> : <span><ImageIcon /></span>}
          <span>{asset?.title || "图片素材"}</span>
        </div>
        <div className="image-director-settings">
          <AssistantComposer className="image-director-prompt" rows={6} disabled={busy} value={draft.prompt} placeholder="描述希望生成的场景，或修改默认提示词。" onChange={prompt => update({ prompt })} onSubmit={() => void submit()} />
          <AssistantToolbar
            disabled={busy}
            refreshing={refreshing}
            onRefresh={() => void refresh()}
            onManage={() => ctx.canvasNavigation.openDialog({ dialogId: "agent-assistant", payload: { canvasId } })}
            submit={start}
            assistant={service ? <AssistantConfiguration
              service={service}
              purpose="image-director"
              connectionId={draft.connectionId}
              model={draft.model}
              open={open === "connection"}
              onOpenChange={value => setOpen(value ? "connection" : null)}
              disabled={busy}
              reasonFor={(c) => {
                if (!decodeTerminalConnectionId(c.connectionId)) {
                  return "旧版助手连接已停用，请切换本机 Agent 工具或模型提供商";
                }
                return !c.ready ? c.reason || "助手尚未就绪" : undefined;
              }}
              onSelect={(c, id) => {
                const variant = c.connectionId === draft.connectionId && id === draft.model ? draft.variant : draft.efforts?.[generationIdentity(c.connectionId, id)] ?? "";
                const matchedModel = agentDirectoryModels(c.models, directoryView?.catalogs[c.adapterId]?.models).find(m => m.id === id);
                const options = matchedModel ? reasoningEffortsOf(matchedModel) : [];
                setError(draft.variant && !variant && !options.includes(draft.variant as AgentReasoningEffort) ? "新模型不支持原思考强度，已恢复默认" : null);
                update({ connectionId: c.connectionId, model: id, variant });
              }}
            /> : null}
            parameters={<ReasoningParameters value={draft.variant} options={model ? reasoningEffortsOf(model) : []} open={open === "model"} onOpenChange={value => setOpen(value ? "model" : null)} disabled={busy} onChange={value => update({ variant: value })} />}
          />
          <p className="image-director-hint">Enter 生成，Shift+Enter 换行</p>
        </div>
        {error && <div className="image-director-status">{error}</div>}
        {legacyConnectionSelected && <div className="image-director-status">{LEGACY_CONNECTION_MIGRATION_REASON}</div>}
        {draft.connectionId && !legacyConnectionSelected && selectionInvalid && <div className="image-director-status">所选助手或模型已不可用，请重新选择。</div>}
      </Dialog.Body>
    </Dialog.Content>
  </div>;
}

export function imageDirectorSceneExtension(options: { canvasId?: string } = {}): Plugin.Function<void> {
  return definePlugin((ctx: Context) => {
    let target: { canvasId: string; nodeId: string } | null = null;
    let cancelSelection = () => {};
    const beginSelection = () => {
      cancelSelection();
      const intent = beginDirectorSceneSelection(ctx, target!.canvasId);
      cancelSelection = intent.cancel;
      return intent;
    };
    const listeners = new Set<() => void>();
    const notify = () => listeners.forEach(listener => listener());
    const openTarget = (nodeId: string) => {
      const canvas = workingCanvasOf(woohaa3CanvasStore.getState());
      if (!canvas || (options.canvasId && canvas.id !== options.canvasId) || !ctx.canvasSession.isWritable() || !imageReady(nodeId)) return;
      cancelSelection();
      target = { canvasId: canvas.id, nodeId };
      notify();
    };
    function Overlay() {
      const [current, setCurrent] = useState(target);
      const conversation = ctx.get("agentConversationService" as never) as AgentConversationServiceHandle | undefined;
      useSyncExternalStore(conversation?.subscribe ?? (() => () => {}), conversation?.getSnapshot ?? (() => null), conversation?.getSnapshot ?? (() => null));
      const scope = conversation?.getDataScopeId?.() ?? "page";
      useEffect(() => {
        const listener = () => setCurrent(target);
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      }, []);
      return <>{current && <ImageDirectorPanel key={`${scope}:${current.canvasId}:${current.nodeId}`} ctx={ctx} {...current} visible beginSelection={beginSelection} onClose={() => { target = null; notify(); }} />}</>;
    }
    function FocusAction({ nodeId }: { nodeId: string }) {
      return imageReady(nodeId) ? <button type="button" title="生成模型与导演区" onClick={() => openTarget(nodeId)}><SparklesIcon /></button> : null;
    }
    const removeAction = ctx.slots.register("canvas.node-action", { id: IMAGE_DIRECTOR_PLUGIN_ID, owner: IMAGE_DIRECTOR_PLUGIN_ID, order: 20, describe: ({ nodeId, writable }) => imageReady(nodeId) ? { label: "转 3D", icon: "box", enabled: writable } : null, activate: ({ nodeId }) => openTarget(nodeId) });
    const removeMenu = ctx.slots.register("canvas.context-menu", { id: IMAGE_DIRECTOR_PLUGIN_ID, owner: IMAGE_DIRECTOR_PLUGIN_ID, items: ({ nodeId, writable }) => nodeId && imageReady(nodeId) ? [{ id: IMAGE_DIRECTOR_PLUGIN_ID, label: "生成模型与导演区", disabled: !writable }] : [], onSelect: (itemId, context) => { if (itemId === IMAGE_DIRECTOR_PLUGIN_ID && context.nodeId) openTarget(context.nodeId); } });
    const removeFocus = ctx.slots.register("canvas.focus-header", { id: IMAGE_DIRECTOR_PLUGIN_ID, owner: IMAGE_DIRECTOR_PLUGIN_ID, render: FocusAction });
    const removeOverlay = ctx.slots.register("canvas.overlay", { id: IMAGE_DIRECTOR_PLUGIN_ID, owner: IMAGE_DIRECTOR_PLUGIN_ID, priority: 30, render: () => <Overlay /> });
    ctx.effect(() => () => { cancelSelection(); removeAction(); removeMenu(); removeFocus(); removeOverlay(); }, IMAGE_DIRECTOR_PLUGIN_ID);
  }, { name: IMAGE_DIRECTOR_PLUGIN_ID, inject: ["slots", "canvasSession", "canvasNavigation", "canvasRuntime", "canvasEdit", "canvasLocate", "applicationRemote"] });
}
