/**
 * Canvas 权威 mention 解析与 prompt 编译
 * （change: add-reference-inputs-and-mentions，任务 5.1–5.4 / design D4/D5/D9）。
 *
 * 从**当前 published Y.Doc**（非 Frontend 提交）构造直接 slot 候选，校验 token 的类型、
 * 画布归属、ready 状态与 storageKey。编译规则：
 * - `input_text` token 原位展开为权威文字内容；
 * - 媒体 token 渲染为稳定可读文字（如“图片 1”）；
 * - 直接媒体输入先按 mapping 顺序解析；
 * - 直接文字 source 明确 mention 的 ready 媒体作为 carried inputs 追加（一层，按 asset ID 去重）。
 */
import {
  SVG_MEDIA_TYPE,
  alignRoleToDeclaredSlot,
  collectWoohaa3CanvasMentions,
  decodeWorldCamera,
  declaredReferenceSlots,
  worldCameraShotContext,
  ensureWoohaa3CanvasInputMappingSlotId,
  inferWoohaa3CanvasInputRole,
  renderWoohaa3CanvasMentionProviderText,
  sortWoohaa3CanvasInputMappings,
  type Woohaa3CanvasMentionType,
  type CanvasNodeData,
  type CanvasNodeInputMapping,
  type CanvasReferenceMediaKind,
  type CanvasTaskInput,
  type CanvasTaskInputBinding,
  type ServerCanvas,
  type StoredAsset,
  type Woohaa3CanvasMention
} from "@woohaa3/contracts";

const EXTENSION_MEDIA_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4"
};

export type MentionCandidate = {
  slotId: string;
  type: Woohaa3CanvasMentionType;
  role: string;
  sourceNodeId: string;
  label: string;
  /** 该 slot 当前解析出的稳定媒体（文字 slot 为 text 资产）。 */
  input: CanvasTaskInput | null;
  /** 文字 slot 的权威文字内容（仅 input_text 有效）。 */
  text?: string;
};

export type MentionResolution =
  | { kind: "ok"; providerText: string; inputs: CanvasTaskInput[]; candidates: MentionCandidate[] }
  | { kind: "invalid-mention"; message: string };

/**
 * 有效 authored prompt 的来源：
 * - 目标自身 authored 非空 → 用目标 authored（token 归属目标自身 mappings）；
 * - 目标 authored 为空且直接连接文字节点 → 用文字内容（token 归属文字节点自身 mappings，
 *   图片任务的上游文字回退语义）。
 */
type EffectivePrompt = {
  text: string;
  /** token 指向哪个节点上的 slot（默认目标；上游文字回退时为文字 source 汇总）。 */
  candidateNodeIds: string[];
};

function resolveEffectivePrompt(canvas: ServerCanvas, nodeId: string, authored: string): EffectivePrompt {
  const trimmed = authored.trim();
  if (trimmed !== "") return { text: authored, candidateNodeIds: [nodeId] };
  const nodeData = canvas.nodeData as Record<string, CanvasNodeData | undefined>;
  const textSources = canvas.document.edges
    .filter((edge) => edge.target === nodeId)
    .map((edge) => edge.source)
    .filter((sourceId) => canvas.document.nodes.find((node) => node.id === sourceId)?.type === "text");
  if (textSources.length === 0) return { text: authored, candidateNodeIds: [nodeId] };
  const parts = textSources.map((sourceId) => textNodeContent(nodeData[sourceId], canvas.assets));
  return { text: parts.filter((part) => part !== "").join("\n\n"), candidateNodeIds: textSources };
}

/** 直接 slot 候选（当前节点直接 mapping，含文字）。 */
export function collectDirectMentionCandidates(
  canvas: ServerCanvas,
  nodeId: string,
  cameraInputs?: ReadonlyMap<string, CanvasTaskInput>,
  bindings?: readonly CanvasTaskInputBinding[]
): MentionCandidate[] {
  const candidates: MentionCandidate[] = [];
  let ordinal = 0;
  const nodeData = canvas.nodeData as Record<string, CanvasNodeData | undefined>;
  const mappings = collectDirectMappings(canvas, nodeId);
  // 与参考区投影同一规则：被模型接受的显式角色才算占位，推断角色不占。
  const claimedRoles = new Set(
    mappings
      .map((mapping) => mapping.role)
      .filter((role) => bindings?.some((entry) => entry.roles.includes(role)) ?? true)
  );
  for (const mapping of mappings) {
    let kind = mentionTypeForMapping(mapping);
    let role = mapping.role;
    const isCamera = canvas.document.nodes.some(node => node.id === mapping.sourceNodeId && node.type === "world-camera");
    if (isCamera) {
      // 镜头槽类型按动画上下文派生：动态镜头是视频槽，静态仍是图片槽。
      const camera = decodeWorldCamera(nodeData[mapping.sourceNodeId]?.worldCamera);
      if (camera.ok && worldCameraShotContext(canvas, camera.value)?.kind === "dynamic") {
        kind = "input_video";
        role = "reference_video";
      }
    }
    ordinal += 1;
    const resolved = resolveMappingAsset(canvas, mapping);
    const slotId = mapping.slotId;
    if (typeof slotId !== "string" || slotId === "") continue;
    const cameraInput = cameraInputs?.get(mapping.sourceNodeId);
    /**
     * token 标签与角色都要跟着模型声明的槽位走：连线推断出 `reference_image`，
     * 而工作流只声明 `control_image` 时，prompt 里出现「图片 1」同样对不上位置。
     * 只对齐媒体槽位：文字槽不参与参考区，也不该被归到控制图之类的位置上。
     */
    const alignKind = kind === "input_image"
      ? "image"
      : kind === "input_video"
        ? "video"
        : kind === "input_audio"
          ? "audio"
          : null;
    if (alignKind !== null && !isCamera) {
      role = alignRoleToDeclaredSlot({ inferredRole: role, mediaKind: alignKind, bindings, claimedRoles });
      claimedRoles.add(role);
    }
    candidates.push({
      slotId,
      type: kind,
      role,
      sourceNodeId: mapping.sourceNodeId,
      label: mentionLabel(kind, ordinal, mapping, role, bindings),
      input: cameraInput
        ? { ...cameraInput, role }
        : resolved?.input
          ? { ...resolved.input, role }
          : null,
      ...(kind === "input_text" && resolved?.text !== undefined ? { text: resolved.text } : {})
    });
  }
  return candidates;
}

/**
 * 权威解析与编译（任务 5.1 / 5.2 / 5.3）。
 *
 * `authored` 是本次请求的 authored prompt（可能为空）。图片节点空 authored 时先按既有
 * 规则计算 effective prompt（上游文字内容），再做 token 编译。
 */
export function resolveMentionsAndCompile(options: {
  canvas: ServerCanvas;
  nodeId: string;
  authored: string;
  bindings: CanvasTaskInputBinding[];
  /** 直接媒体输入（由 input-resolution 解析，需与 carried inputs 合并去重）。 */
  directInputs: CanvasTaskInput[];
  cameraInputs?: ReadonlyMap<string, CanvasTaskInput>;
}): MentionResolution {
  const { canvas, nodeId, bindings } = options;
  const candidates = collectDirectMentionCandidates(canvas, nodeId, options.cameraInputs, bindings);

  // 有效 prompt 与 token 的归属节点（上游文字回退时 token 属于文字节点自身 mappings）。
  const effective = resolveEffectivePrompt(canvas, nodeId, options.authored);
  const ownerCandidates = new Map<string, MentionCandidate>();
  for (const ownerId of effective.candidateNodeIds) {
    const ownerSlots = ownerId === nodeId ? candidates : collectDirectMentionCandidates(canvas, ownerId);
    for (const candidate of ownerSlots) ownerCandidates.set(candidate.slotId, candidate);
  }

  // 1) 校验 effective prompt 中的 token（不信任 Frontend 候选）。
  for (const mention of collectWoohaa3CanvasMentions(effective.text)) {
    const candidate = ownerCandidates.get(mention.slotId);
    if (!candidate) {
      return { kind: "invalid-mention", message: `提示词引用了不存在的输入槽：${mention.label || mention.slotId}` };
    }
    if (candidate.type !== mention.type) {
      return { kind: "invalid-mention", message: `输入槽类型不匹配：${mention.label || mention.slotId}` };
    }
    if (candidate.type !== "input_text" && candidate.input === null) {
      return { kind: "invalid-mention", message: `被引用的素材尚未就绪：${mention.label || mention.slotId}` };
    }
  }

  // 2) 直接媒体输入（保持顺序）+ carried inputs（一层文字 source）。
  const direct = options.directInputs;
  const carried = collectCarriedInputs(canvas, nodeId, bindings);
  const merged = mergeInputs(direct, carried);

  // 3) binding 校验（合并后统一校验，不静默丢弃）。
  const bindingProblem = validateMergedInputs(merged, bindings);
  if (bindingProblem) return { kind: "invalid-mention", message: bindingProblem };

  // 4) Provider 文本：文字 token 原位展开，媒体 token 渲染为可读文字。
  const { text: providerText } = renderWoohaa3CanvasMentionProviderText(effective.text, {
    resolveText: (slotId) => {
      const candidate = ownerCandidates.get(slotId);
      return candidate?.type === "input_text" ? candidate.text ?? "" : null;
    },
    resolveMediaLabel: (mention: Woohaa3CanvasMention) => mention.label
  });

  return { kind: "ok", providerText, inputs: merged, candidates };
}

/**
 * 目标节点直接连接的文字 source 中，明确 mention 且属于该文字节点直接 mapping 的 ready 媒体。
 * 只展开一层，不递归（design D5）。
 */
export function collectCarriedInputs(
  canvas: ServerCanvas,
  nodeId: string,
  bindings?: readonly CanvasTaskInputBinding[]
): CanvasTaskInput[] {
  const nodeData = canvas.nodeData as Record<string, CanvasNodeData | undefined>;
  const textSources = canvas.document.edges
    .filter((edge) => edge.target === nodeId)
    .map((edge) => edge.source)
    .filter((sourceId) => canvas.document.nodes.find((node) => node.id === sourceId)?.type === "text");

  const carried: CanvasTaskInput[] = [];
  for (const textNodeId of textSources) {
    const authored = textNodeContent(nodeData[textNodeId], canvas.assets);
    if (authored === "") continue;
    const textCandidates = collectDirectMentionCandidates(canvas, textNodeId, undefined, bindings);
    const bySlot = new Map(textCandidates.map((candidate) => [candidate.slotId, candidate]));
    // 按 token 出现顺序追加。
    for (const mention of collectWoohaa3CanvasMentions(authored)) {
      const candidate = bySlot.get(mention.slotId);
      if (!candidate) continue;
      // 文字节点自身不产生媒体 carried input；只承载媒体 mention。
      if (candidate.type === "input_text") continue;
      if (candidate.type !== mention.type) continue;
      if (!candidate.input) continue;
      carried.push(candidate.input);
    }
  }
  return carried;
}

/** 合并直接输入与 carried inputs：保留直接输入的位置/role，按稳定 asset ID 去重。 */
export function mergeInputs(direct: readonly CanvasTaskInput[], carried: readonly CanvasTaskInput[]): CanvasTaskInput[] {
  const seen = new Set<string>();
  const merged: CanvasTaskInput[] = [];
  for (const input of [...direct, ...carried]) {
    if (seen.has(input.assetId)) continue;
    seen.add(input.assetId);
    merged.push(input);
  }
  return merged;
}

/** 合并后统一 binding 校验；返回阻止原因或 null。 */
function validateMergedInputs(inputs: readonly CanvasTaskInput[], bindings: CanvasTaskInputBinding[]): string | null {
  const counts = new Map<string, number>();
  for (const input of inputs) {
    if (input.mediaType === SVG_MEDIA_TYPE) {
      return "暂不支持将 SVG 矢量图作为参考图输入；请改用光栅图片或伴生 PNG 预览";
    }
    const mediaKind = input.mediaKind ?? mediaKindFromType(input.mediaType);
    const binding = bindings.find(
      (entry) =>
        entry.roles.includes(input.role) &&
        entry.mediaKinds.includes(mediaKind) &&
        entry.mediaTypes.includes(input.mediaType)
    );
    if (!binding) {
      return `所选模型不接受输入角色「${input.role}」或媒体类型「${input.mediaType}」`;
    }
    const used = (counts.get(binding.field) ?? 0) + 1;
    if (used > binding.maxItems) {
      return `输入数量 ${used} 超过模型对 ${binding.field} 的上限 ${binding.maxItems}`;
    }
    counts.set(binding.field, used);
  }
  return null;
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
function collectDirectMappings(canvas: ServerCanvas, nodeId: string): CanvasNodeInputMapping[] {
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

/** mapping → mention 类型（文字角色为 input_text，其余按 role 判定媒体类型）。 */
function mentionTypeForMapping(mapping: CanvasNodeInputMapping): Woohaa3CanvasMentionType {
  if (mapping.role === "text_prompt") return "input_text";
  const role = mapping.role;
  if (role.includes("video")) return "input_video";
  if (role.includes("audio") || role.includes("voice") || role.includes("music")) return "input_audio";
  return "input_image";
}

type ResolvedMappingAsset = { input: CanvasTaskInput | null; text?: string };

/** 解析 mapping 当前指向的稳定资产（显式 sourceAssetIds 优先，其次 source outputAssetId）。 */
function resolveMappingAsset(canvas: ServerCanvas, mapping: CanvasNodeInputMapping): ResolvedMappingAsset | null {
  const nodeData = canvas.nodeData as Record<string, CanvasNodeData | undefined>;
  if (mapping.role === "text_prompt") {
    const text = textNodeContent(nodeData[mapping.sourceNodeId], canvas.assets);
    return { input: null, text };
  }
  const explicit = (mapping.sourceAssetIds ?? []).filter((id): id is string => typeof id === "string" && id !== "");
  const assetIds = explicit.length > 0 ? explicit : [nodeData[mapping.sourceNodeId]?.outputAssetId].filter(
    (id): id is string => typeof id === "string" && id !== ""
  );
  if (assetIds.length === 0) return { input: null };
  const assetId = assetIds[0]!;
  const asset = canvas.assets.find((entry) => entry.id === assetId);
  if (!asset || asset.status !== "ready") return { input: null };
  const mediaKind = asset.mediaKind;
  if (mediaKind !== "image" && mediaKind !== "video" && mediaKind !== "audio") return { input: null };
  const storageKey = readStorageKey(asset);
  if (!storageKey) return { input: null };
  return {
    input: {
      assetId,
      role: mapping.role,
      storageKey,
      mediaType: readMediaType(asset, storageKey),
      mediaKind
    }
  };
}

function mentionLabel(
  type: Woohaa3CanvasMentionType,
  ordinal: number,
  mapping: CanvasNodeInputMapping,
  effectiveRole: string,
  bindings: readonly CanvasTaskInputBinding[] | undefined
): string {
  if (typeof mapping.label === "string" && mapping.label !== "") return mapping.label;
  // 角色被对齐到模型声明的槽位时用槽位名：token 里写「图片 1」会让 prompt 里指的
  // 位置和实际落点对不上。
  if (bindings !== undefined && effectiveRole !== mapping.role) {
    const slot = declaredReferenceSlots(bindings).find((entry) => entry.role === effectiveRole);
    if (slot) return slot.label;
  }
  const noun = type === "input_image" ? "图片" : type === "input_video" ? "视频" : type === "input_audio" ? "音频" : "文本";
  return `${noun} ${ordinal}`;
}

function readStorageKey(asset: StoredAsset): string | null {
  const key = asset.metadata?.storageKey;
  return typeof key === "string" && key !== "" ? key : null;
}

function readMediaType(asset: StoredAsset, storageKey: string): string {
  const contentType = asset.metadata?.contentType;
  if (typeof contentType === "string" && contentType !== "") {
    return contentType.split(";")[0].trim().toLowerCase();
  }
  const extension = storageKey.split(".").pop()?.toLowerCase() ?? "";
  return EXTENSION_MEDIA_TYPES[extension] ?? "image/png";
}

/** 由 mediaType 前缀推断 mediaKind（旧客户端缺 mediaKind 时的保守回退）。 */
function mediaKindFromType(mediaType: string): CanvasReferenceMediaKind {
  if (mediaType.startsWith("video/")) return "video";
  if (mediaType.startsWith("audio/")) return "audio";
  return "image";
}
