/**
 * 参考素材 items 投影（change: add-reference-inputs-and-mentions，任务 3.1 / design D6）。
 *
 * 纯函数：按目标节点的直接 mappings 投影出可展示的参考 chips 数据：source、显式资产子集、
 * 媒体类型、角色、稳定预览资格、ready/等待/失效状态与 blocking reason。
 *
 * chips 是权威拓扑的 UI 投影；mention 候选只从**可确定类型**的 slot 构造。两者共用本投影。
 */
import {
  decodeWorldCamera,
  worldCameraShotContext,
  alignRoleToDeclaredSlot,
  declaredReferenceSlots,
  ensureWoohaa3CanvasInputMappingSlotId,
  inferWoohaa3CanvasInputRole,
  sortWoohaa3CanvasInputMappings,
  type CanvasNodeData,
  type CanvasNodeInputMapping,
  type CanvasReferenceMediaKind,
  type CanvasTaskInputBinding,
  type ServerCanvas,
  type StoredAsset,
  type Woohaa3CanvasMentionType
} from "@woohaa3/contracts";
import { resolveCanonicalMediaUrl } from "../../services/media-remote.js";

/** `empty` 表示模型声明了这个槽位但用户还没填素材。 */
export type ReferenceItemStatus = "ready" | "waiting" | "invalid" | "empty";

export type ReferenceItem = {
  /** 空槽位没有真实 mapping，slotId 为空串。 */
  slotId: string;
  /** 空槽位没有来源节点。 */
  sourceNodeId: string;
  role: string;
  /** mention token 类型（可确定时）；文字角色为 input_text。 */
  mentionType: Woohaa3CanvasMentionType;
  label: string;
  mediaKind: CanvasReferenceMediaKind | "text" | null;
  /** 稳定同源预览地址（仅展示用，不参与权威解析）。 */
  previewUrl: string | null;
  assetId: string | null;
  status: ReferenceItemStatus;
  /** 阻止执行的原因（无则为 null）。 */
  blockingReason: string | null;
  /**
   * 模型声明了这个槽位且要求必填。
   *
   * 与 `status` 分开：一个已填充但上游尚未就绪的必填槽位是 `waiting` + `required`，
   * 两者的修复动作不同（补素材 vs 等上游）。
   */
  required?: boolean;
};

export type ReferenceProjection = {
  items: ReferenceItem[];
  /** 与 bindings 相关的阻止原因（如模型不接受某类型）。 */
  blockingReasons: string[];
};

/** 由 mapping 投影参考 items（保持稳定顺序）。 */
export function resolveReferenceItems(options: {
  canvas: ServerCanvas;
  nodeId: string;
  /** 无目录绑定的 authoring 入口可省略；普通任务仍传绑定并验证模型能力。 */
  bindings?: CanvasTaskInputBinding[];
}): ReferenceProjection {
  const { canvas, nodeId, bindings } = options;
  const nodeData = canvas.nodeData as Record<string, CanvasNodeData | undefined>;
  const items: ReferenceItem[] = [];
  const blockingReasons: string[] = [];
  let ordinal = 0;

  const mappings = collectDirectMappings(canvas, nodeId);
  /**
   * 已被占用的角色。初始只收**被模型接受的显式声明**：
   * 连线的推断角色（图片源默认 `reference_image`）若模型根本不接受，它并不真正占用
   * 任何槽位，把它们算进占用会让自动对齐永远找不到可用槽位。
   */
  const claimedRoles = new Set(
    mappings
      .map((mapping) => mapping.role)
      .filter((role) => bindings?.some((entry) => entry.roles.includes(role)) ?? true)
  );

  for (const mapping of mappings) {
    const mentionType = mentionTypeForMapping(mapping);
    ordinal += 1;
    const label = referenceLabel(mapping, mentionType, ordinal);
    const slotId = mapping.slotId ?? "";
    if (mentionType === "input_text") {
      const text = textNodeContent(nodeData[mapping.sourceNodeId], canvas.assets);
      items.push({
        slotId,
        sourceNodeId: mapping.sourceNodeId,
        role: mapping.role,
        mentionType,
        label,
        mediaKind: "text",
        previewUrl: null,
        assetId: null,
        status: text === "" ? "waiting" : "ready",
        blockingReason: null
      });
      continue;
    }
    if (canvas.document.nodes.some(node => node.id === mapping.sourceNodeId && node.type === "world-camera")) {
      const camera = decodeWorldCamera(nodeData[mapping.sourceNodeId]?.worldCamera);
      // 镜头类型由动画上下文派生：动态镜头在参考区显示为“视频 N”，静态才是“图片 N”。
      const dynamic = camera.ok && worldCameraShotContext(canvas, camera.value)?.kind === "dynamic";
      const referenceRole = dynamic ? "reference_video" : mapping.role;
      const effectiveMention: Woohaa3CanvasMentionType = dynamic ? "input_video" : mentionType;
      const effectiveLabel = typeof mapping.label === "string" && mapping.label !== ""
        ? mapping.label
        : referenceLabel({ ...mapping, role: referenceRole }, effectiveMention, ordinal);
      const acceptable = bindings === undefined || bindings.some(entry => entry.roles.includes(referenceRole)
        && entry.mediaKinds.includes(dynamic ? "video" : "image")
        && entry.mediaTypes.includes(dynamic ? "video/mp4" : "image/png"));
      const reason = !camera.ok
        ? "上游镜头配置无效"
        : !acceptable
          ? dynamic ? "所选模型不接受镜头视频参考" : "所选模型不接受镜头图像参考"
          : null;
      // 镜头像素由宿主/页面在提交时按当前取景冻结；配置合法且模型接受时即可引用（可 @）。
      items.push({ slotId, sourceNodeId: mapping.sourceNodeId, role: referenceRole, mentionType: effectiveMention,
        label: effectiveLabel, mediaKind: dynamic ? "video" : "image", previewUrl: null, assetId: null,
        status: reason ? "invalid" : "ready", blockingReason: reason });
      if (reason) blockingReasons.push(reason);
      continue;
    }
    const resolved = resolveMappingAsset(canvas, mapping);
    if (!resolved) {
      items.push({
        slotId,
        sourceNodeId: mapping.sourceNodeId,
        role: mapping.role,
        mentionType,
        label,
        mediaKind: null,
        previewUrl: null,
        assetId: null,
        status: "waiting",
        blockingReason: `上游节点 ${mapping.sourceNodeId} 还没有可用输出`
      });
      continue;
    }
    // 连线推断的角色可能不是模型声明的槽位（图片源默认 reference_image，而工作流只声明
    // control_image）。对齐到模型唯一可用的同类槽位，否则用户会看到"模型不支持"的假错误。
    const effectiveRole = alignRoleToDeclaredSlot({
      inferredRole: mapping.role,
      mediaKind: resolved.mediaKind,
      bindings,
      claimedRoles
    });
    const binding = bindings?.find(
      (entry) =>
        entry.roles.includes(effectiveRole) &&
        entry.mediaKinds.includes(resolved.mediaKind) &&
        entry.mediaTypes.includes(resolved.mediaType)
    );
    const acceptable = bindings === undefined || binding !== undefined;
    const item: ReferenceItem = {
      slotId,
      sourceNodeId: mapping.sourceNodeId,
      role: effectiveRole,
      mentionType,
      // 对齐到声明槽位后要跟着换名字：模型说的是「控制图」，tile 却写「图片 1」，
      // 用户看到的就是一个语义对不上的位置。
      label: tileLabel({ mapping, mentionType, ordinal, effectiveRole, bindings }),
      mediaKind: resolved.mediaKind,
      previewUrl: resolved.previewUrl,
      assetId: resolved.assetId,
      status: resolved.ready && acceptable ? "ready" : resolved.ready ? "invalid" : "waiting",
      blockingReason: acceptable
        ? null
        : `所选模型不接受参考角色「${effectiveRole}」或媒体类型「${resolved.mediaType}」`
    };
    items.push(item);
    // 对齐结果要记进占用集合：后面的连线不能再被归到同一个槽位。
    claimedRoles.add(effectiveRole);
    if (item.blockingReason) blockingReasons.push(item.blockingReason);
  }

  appendEmptySlots(items, blockingReasons, bindings, new Set(items.map((item) => item.role)));

  return { items, blockingReasons };
}

/**
 * 追加「模型声明了但还没填」的槽位。
 *
 * 只在有 bindings 时做：authoring 入口不传绑定，也就没有「声明」，追加空槽会凭空
 * 造出用户没见过的输入位。
 *
 * 已填充的判定按 role 而不是按数量：一个同类素材组（多张参考图）共享一个落点，
 * 填了一张就该认为这个槽位已经填过。数量上限由 bindings 的 maxItems 表达，不在这里拦。
 */
function appendEmptySlots(
  items: ReferenceItem[],
  blockingReasons: string[],
  bindings: readonly CanvasTaskInputBinding[] | undefined,
  filledRoles: ReadonlySet<string>
): void {
  if (bindings === undefined) return;
  for (const slot of declaredReferenceSlots(bindings)) {
    if (filledRoles.has(slot.role)) continue;
    // 只有显式声明的槽位才渲染空位；兜底绑定表达的是"这类模型可以接"。
    if (!slot.declared) continue;
    // 文字槽位不是素材槽位：它由上游文字节点承担，不该在参考区出现一个空位。
    if (slot.mediaKind !== "image" && slot.mediaKind !== "video" && slot.mediaKind !== "audio") continue;
    const reason = slot.required ? `缺少必填参考槽位：${slot.label}` : null;
    items.push({
      slotId: "",
      sourceNodeId: "",
      role: slot.role,
      mentionType: mentionTypeForMediaKind(slot.mediaKind),
      label: slot.label,
      mediaKind: slot.mediaKind,
      previewUrl: null,
      assetId: null,
      status: "empty",
      blockingReason: reason,
      ...(slot.required ? { required: true } : {})
    });
    if (reason) blockingReasons.push(reason);
  }
}

/** 媒体类别 → mention 类型。空槽位据此决定图标，也决定填进去后会生成什么 token。 */
export function mentionTypeForMediaKind(
  kind: CanvasReferenceMediaKind
): Woohaa3CanvasMentionType {
  if (kind === "video") return "input_video";
  if (kind === "audio") return "input_audio";
  return "input_image";
}

/** mapping 当前指向的稳定资产解析结果。 */
type ResolvedMapping = {
  assetId: string;
  mediaKind: CanvasReferenceMediaKind;
  mediaType: string;
  previewUrl: string | null;
  ready: boolean;
};

function resolveMappingAsset(canvas: ServerCanvas, mapping: CanvasNodeInputMapping): ResolvedMapping | null {
  if (mapping.role === "text_prompt") return null;
  const nodeData = canvas.nodeData as Record<string, CanvasNodeData | undefined>;
  const explicit = (mapping.sourceAssetIds ?? []).filter((id): id is string => typeof id === "string" && id !== "");
  const assetIds =
    explicit.length > 0
      ? explicit
      : [nodeData[mapping.sourceNodeId]?.outputAssetId].filter((id): id is string => typeof id === "string" && id !== "");
  if (assetIds.length === 0) return null;
  const assetId = assetIds[0]!;
  const asset = canvas.assets.find((entry) => entry.id === assetId);
  if (!asset) return null;
  const mediaKind = asset.mediaKind;
  if (mediaKind !== "image" && mediaKind !== "video" && mediaKind !== "audio") return null;
  const storageKey = readStorageKey(asset);
  const mediaType = storageKey ? readMediaType(asset, storageKey) : "image/png";
  return {
    assetId,
    mediaKind,
    mediaType,
    previewUrl: readPreviewUrl(asset, canvas.id),
    ready: asset.status === "ready" && storageKey !== null
  };
}

/** 只接受稳定同源媒体 URL 作为预览（不参与权威解析）；画布内预览带画布读提示。 */
function readPreviewUrl(asset: StoredAsset, canvasId?: string): string | null {
  return resolveCanonicalMediaUrl(asset, canvasId);
}

function readStorageKey(asset: StoredAsset): string | null {
  const key = asset.metadata?.storageKey;
  return typeof key === "string" && key !== "" ? key : null;
}

const EXTENSION_MEDIA_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4"
};

function readMediaType(asset: StoredAsset, storageKey: string): string {
  const contentType = asset.metadata?.contentType;
  if (typeof contentType === "string" && contentType !== "") {
    return contentType.split(";")[0]!.trim().toLowerCase();
  }
  const extension = storageKey.split(".").pop()?.toLowerCase() ?? "";
  return EXTENSION_MEDIA_TYPES[extension] ?? "image/png";
}

function textNodeContent(data: CanvasNodeData | undefined, assets: readonly StoredAsset[]): string {
  const assetId = data?.outputAssetId;
  const asset = typeof assetId === "string" ? assets.find((entry) => entry.id === assetId) : undefined;
  const generated = asset?.mediaKind === "text" ? asset.text?.trim() ?? "" : "";
  if (generated !== "") return generated;
  const prompt = data?.prompt ?? data?.panelPrompt ?? "";
  return typeof prompt === "string" ? prompt.trim() : "";
}

/** 目标节点直接 mapping（仅保留合法 incoming source，稳定排序 + 补 slot）。 */
export function collectDirectMappings(canvas: ServerCanvas, nodeId: string): CanvasNodeInputMapping[] {
  const nodeData = canvas.nodeData as Record<string, CanvasNodeData | undefined>;
  const incoming = canvas.document.edges
    .filter((edge) => edge.target === nodeId)
    .map((edge) => edge.source);
  const sourceSet = new Set(incoming);
  const nodeById = new Map(canvas.document.nodes.map((node) => [node.id, node]));
  const declared = (nodeData[nodeId]?.inputMapping ?? [])
    .filter((mapping) => sourceSet.has(mapping.sourceNodeId));
  const declaredSources = new Set(declared.map((mapping) => mapping.sourceNodeId));
  const synthesized = incoming
    .filter((sourceNodeId) => !declaredSources.has(sourceNodeId))
    .map((sourceNodeId, index) =>
      ensureWoohaa3CanvasInputMappingSlotId({
        sourceNodeId,
        role: inferWoohaa3CanvasInputRole({
          sourceNode: nodeById.get(sourceNodeId) ?? { id: sourceNodeId, type: "custom" },
          targetNode: { id: nodeId, type: nodeById.get(nodeId)?.type ?? "custom" },
          sourceData: nodeData[sourceNodeId],
          readNodeData: id => nodeData[id],
          targetData: nodeData[nodeId],
          existingRoles: declared.map((mapping) => mapping.role)
        }),
        sortKey: String(declared.length + index)
      })
    );
  return [...sortWoohaa3CanvasInputMappings(declared), ...synthesized];
}

function mentionTypeForMapping(mapping: CanvasNodeInputMapping): Woohaa3CanvasMentionType {
  if (mapping.role === "text_prompt") return "input_text";
  if (mapping.role.includes("video")) return "input_video";
  if (mapping.role.includes("audio") || mapping.role.includes("voice") || mapping.role.includes("music")) {
    return "input_audio";
  }
  return "input_image";
}

function referenceLabel(mapping: CanvasNodeInputMapping, type: Woohaa3CanvasMentionType, ordinal: number): string {
  if (typeof mapping.label === "string" && mapping.label !== "") return mapping.label;
  const noun = type === "input_image" ? "图片" : type === "input_video" ? "视频" : type === "input_audio" ? "音频" : "文本";
  return `${noun} ${ordinal}`;
}

/**
 * tile 的展示名。
 *
 * 优先级：mapping 自带的 label → 模型对该**对齐后**槽位声明的 label → 按类型编号兜底。
 *
 * 第三档的编号只描述"这是第几张图"，说不出它被当成什么用。一旦连线被对齐到模型声明的
 * 槽位（图片源默认 `reference_image` → 工作流声明的 `control_image`），就必须换成槽位名：
 * 否则用户连的是控制图，面板却写着「图片 1」，看起来像是走错了位置。
 */
function tileLabel(options: {
  mapping: CanvasNodeInputMapping;
  mentionType: Woohaa3CanvasMentionType;
  ordinal: number;
  effectiveRole: string;
  bindings: readonly CanvasTaskInputBinding[] | undefined;
}): string {
  const { mapping, mentionType, ordinal, effectiveRole, bindings } = options;
  if (typeof mapping.label === "string" && mapping.label !== "") return mapping.label;
  if (bindings !== undefined && effectiveRole !== mapping.role) {
    const slot = declaredReferenceSlots(bindings).find((entry) => entry.role === effectiveRole);
    if (slot) return slot.label;
  }
  return referenceLabel(mapping, mentionType, ordinal);
}
