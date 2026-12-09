/**
 * 服务端画布任务投影器（任务 7.3–7.7 / design D10）。
 *
 * 职责边界（design D10 明确）：
 * - 任务的**队列、provider 调用、重试、恢复**仍由既有 `pptask-worker-server` 负责；
 * - 本模块只把 worker 的终态记录**投影**进权威 Y.Doc：校验、规范化、写单次 transaction。
 * - **不**实现第二套 scheduler / provider runner / 任务恢复队列。
 *
 * 幂等（spec「worker 结果投影可幂等补偿」）：
 * 投影 commandId 由 `workerTaskKey + 终态标识` 确定性生成，因此实时订阅、重启扫描与
 * 补偿扫描观察到同一终态时只会写一次。
 *
 * latest-run-wins：runId 已非节点 activeRunId 时丢弃节点结果，但**记录 receipt**，
 * 防止旧终态被永久重试。
 */
import { YJS_SYNC_PROTOCOL_VERSION } from "@woohaa3/contracts/canvas-yjs";
import { SHARED_WORLD_VERSION } from "@woohaa3/contracts";
import { findAgentNodeDescriptor } from "@woohaa3/contracts";
import { stableAuthorityVersion } from "../world-authoring/authority.js";
import type { CanvasRoom } from "./room.js";
import type { CanvasCommand } from "@woohaa3/contracts";
import type { CanvasNodeData, ServerCanvas, StoredAsset, StoredJob } from "@woohaa3/contracts";

/** worker 终态记录（从 pptask status/history 归一化而来）。 */
export type PptaskExecutionRecord = {
  /** worker 侧稳定 task key（本 change 里就是客户端生成的 runId）。 */
  taskKey: string;
  /** 终态标识：status + 版本/完成时间，参与 commandId 派生。 */
  status: "succeeded" | "failed" | "cancelled";
  /** 业务侧关联信息。 */
  canvasId: string;
  nodeId: string;
  runId: string;
  jobId: string;
  /**
   * 该次执行使用的模型身份（change: l0-generation-provenance）。
   *
   * 取自 Task 记录（per-run 权威，而不是画布 nodeData.modelKey —— 后者可能已被更新的
   * run 覆盖）。旧记录缺失时不写，绝不猜测。
   */
  modelKey?: string;
  /** 失败/取消时的安全错误信息。 */
  error?: string;
  /** 成功时的输出。 */
  output?: {
    mediaKind: "text" | "image" | "video" | "audio" | "motion";
    text?: string;
    asset?: StoredAsset;
    /** 视频海报资产（稳定引用）。 */
    posterAsset?: StoredAsset;
    durationSeconds?: number;
    /**
     * 一次生成的**全部**资产（顺序 = provider 输出顺序，`[0]` 与 `asset` 相同）。
     *
     * 图层拆分（Seedream 5.5 `layer_decomposition`）一次给 1 张底图 + N 个图层，每张都要
     * 落成独立卡片并由一个自动创建的 2D 组框住；只有 `asset` 会让画布只看到一张图
     * （真实缺陷：Live2D 拆分结果是一块白底板，全部图层被丢弃）。
     */
    assets?: StoredAsset[];
  };
  /** 终态发生时间（参与 terminal identity）。 */
  terminalAt: string;
};

export type ProjectionOutcome =
  | { status: "projected"; revision: number; noop: boolean }
  | { status: "duplicate"; revision: number }
  | { status: "skipped"; reason: "stale-run" | "unknown-node" }
  /** `permanent`：重试不可能成功（例如画布文档已不存在或已损坏），消费方应直接放弃而不是退避重试。 */
  | { status: "failed"; code: string; message: string; permanent?: boolean };

/**
 * 「这份画布文档重试多少次都一样」的失败码。
 *
 * `yDocToServerCanvas` 对悬空引用/格式不识别是**拒绝**而不是修剪（spec：Y.Doc 是权威状态，
 * 出现悬空引用说明文档已损坏，必须隔离而不是静默修剪）。这类失败按画布隔离，不能让它们
 * 把全局投影水位钉死。
 */
const CORRUPT_DOCUMENT_CODES: ReadonlySet<string> = new Set([
  "corrupt-document",
  "unsupported-format",
  "orphan-node-data",
  "dangling-edge-endpoint",
  "dangling-parent",
  "node-id-mismatch",
  "duplicate-job-id",
  "missing-meta-id",
  "invalid-revision"
]);

/** receipt 查询/记录：由注入的实现持久化（运维补偿用）。 */
export type ProjectionReceiptStore = {
  /** 是否已有该 projection 的 receipt。 */
  has(canvasId: string, projectionId: string): Promise<boolean>;
  record(input: {
    canvasId: string;
    projectionId: string;
    taskKey: string;
    status: PptaskExecutionRecord["status"];
    outcome: "projected" | "skipped-stale" | "skipped-unknown-node";
    revision: number | null;
    recordedAt: string;
  }): Promise<void>;
};

export type CanvasTaskProjectorOptions = {
  /** 按 canvasId 取 room（由 room registry 提供）。 */
  resolveRoom: (canvasId: string) => Promise<CanvasRoom | null>;
  receipts: ProjectionReceiptStore;
  /**
   * 成功终态的历史登记端口
   * （change: add-canvas-node-generation-history，任务 2.1）。
   *
   * 在 latest-run-wins 判定**之前**以 runId 幂等登记；旧 run 也保留为历史版本，
   * 但不覆盖当前节点。登记失败不阻断当前节点投影（由补偿扫描重试）。
   */
  registerHistory?: (record: PptaskExecutionRecord) => Promise<void>;
  /**
   * 失败/取消/中断归档端口
   * （change: 2026-10-12-unify-generation-history-strip，design D3）。
   *
   * 在 latest-run-wins 判定**之前**以 runId 幂等登记；旧 run 的失败也保留为不可恢复归档，
   * 但不覆盖当前节点。登记失败不阻断当前节点投影（由补偿扫描重试）。
   */
  registerFailure?: (record: PptaskExecutionRecord) => Promise<void>;
  /**
   * Skill 尝试结算端口（change: 2026-10-28-add-agent-skill-media-regeneration，任务 3.1）。
   *
   * 只接收权威终态记录；不阻断画布投影，查询路径可用 Canvas 权威状态再次复核。
   */
  onSettled?: (record: PptaskExecutionRecord) => void;
  now?: () => string;
};

/**
 * 确定性生成投影 commandId。
 *
 * 同一 worker task key + 同一终态 ⇒ 同一 commandId ⇒ room 的 commandId 幂等记录保证
 * 「至多改一次」。
 */
export function projectionCommandId(record: Pick<PptaskExecutionRecord, "taskKey" | "status" | "terminalAt">): string {
  return `projection:${record.taskKey}:${record.status}:${record.terminalAt}`;
}

/**
 * 「生成已完成但产物未落地」的可见失败补丁。
 *
 * 这是对旧行为的修正：旧代码在成功分支末尾用 `else` 兜底写
 * `result: { kind: "text", text: "" }`，导致图片节点拿到空文本结果——卡片永远空白、
 * 状态却是成功、连失败提示都没有（2026-11-10 现场）。
 *
 * 也不能只「跳过不改」：节点会永久停在 processing，用户同样什么都看不到。终态必须可见，
 * 并且要区分「产物没落地」与「生成失败」，否则用户会以为要重新生成。
 */
function emptySuccessFailurePatch(record: PptaskExecutionRecord, detail: string): CanvasCommand {
  const reason = `生成已完成但产物未落地（${detail}），请重试或到任务监控查看详情`;
  return {
    type: "nodeData.patch",
    nodeId: record.nodeId,
    value: {
      taskStatus: "failed",
      progress: 100,
      error: reason,
      errorMessage: reason,
      // 清掉可能残留的空文本兜底结果，避免卡片继续渲染成文本。
      // `null` 是「清除」语义，但 CanvasNodeData.result 类型不接受 null：
      // 与 upload-asset.ts 的 `result: null as never` 同一处理。
      result: null as never
    }
  };
}

/** 多产物布局：每行最多几张卡片（全部铺开，不做折叠）。 */
const MULTI_OUTPUT_COLUMNS = 5;
/** 卡片之间的间距。 */
const MULTI_OUTPUT_GAP = 40;
/** 组框内边距（组卡片要把成员完整包住）。 */
const MULTI_OUTPUT_GROUP_PADDING = 32;

/**
 * 一次生成的多张图片 → 独立卡片 + 一个自动创建的 2D 组。
 *
 * 图层拆分（Seedream 5.5 `layer_decomposition`）一次给 1 张底图 + N 个图层。只投影第一张
 * 时画布上只剩一块白底板（真实缺陷），所以这里把**每一张**都落成独立图片节点，并用
 * `workflow-group-2d` 框住整批——用户要的正是一套可整体拖动的图层集合。
 *
 * 四条硬约束：
 * - 组与成员节点 id 由 `runId + 序号` 确定性生成，投影重投只会撞同一批 id（幂等）；
 * - 成员表只写本次新建的节点（不吞掉节点已属的其它组，那是用户的选择）；
 * - 原任务节点仍是主产物的宿主：它保留 `outputAssetId` = 第一张，作为「生成入口」留在组外；
 * - **组必须连回源任务节点**（`connect.fromNodeId`）：组代表「这次生成的产物集合」，没有这条
 *   连线时画布上只有一个孤立的框，用户看不出它是谁生成的（2026-11-17 现场：图层拆分结果
 *   成组但完全没有连线）。边 ID 与组 ID 同源派生，重投撞同一个 id，走 commandId 幂等。
 */
function buildMultiOutputCommands(
  record: PptaskExecutionRecord,
  primaryAsset: StoredAsset,
  extraAssets: readonly StoredAsset[],
  currentCanvas: ServerCanvas,
  origin: { x: number; y: number },
  baseZIndex: number
): CanvasCommand[] {
  const commands: CanvasCommand[] = [];
  const assets = [primaryAsset, ...extraAssets];
  const isAudio = primaryAsset.mediaKind === "audio";
  const memberType = isAudio ? "audio" : "image";
  const size = findAgentNodeDescriptor(memberType)?.defaultSize
    ?? (isAudio ? { width: 320, height: 180 } : { width: 320, height: 320 });
  const columns = Math.min(MULTI_OUTPUT_COLUMNS, assets.length);
  const rows = Math.ceil(assets.length / columns);
  const memberIds: string[] = [];
  const existing = new Set(currentCanvas.document.nodes.map((node) => node.id));
  for (const [index, asset] of assets.entries()) {
    const memberId = multiOutputNodeId(record, index, memberType);
    memberIds.push(memberId);
    const column = index % columns;
    const row = Math.floor(index / columns);
    // 已在画布上的成员不再 `node.add`：reducer 对重复 id 直接 reject，会让整批投影失败
    // （旧画布重投时正是这个原因导致补偿永远补不上连线）。资产仍然 upsert，保证媒体可读。
    if (!existing.has(memberId)) {
      commands.push({
        type: "node.add",
        node: {
          id: memberId,
          type: memberType,
          position: {
            x: origin.x + column * (size.width + MULTI_OUTPUT_GAP),
            y: origin.y + row * (size.height + MULTI_OUTPUT_GAP)
          },
          width: size.width,
          height: size.height
        },
        nodeData: {
          title: asset.title ?? (isAudio ? `音轨 ${index + 1}` : `图层 ${index + 1}`),
          outputAssetId: asset.id,
          resourceKind: memberType,
          taskStatus: "successed"
        }
      });
    }
    commands.push({ type: "asset.upsert", asset });
  }
  const groupId = multiOutputGroupId(record, memberType);
  const groupWidth = columns * size.width + (columns - 1) * MULTI_OUTPUT_GAP + MULTI_OUTPUT_GROUP_PADDING * 2;
  const groupHeight = rows * size.height + (rows - 1) * MULTI_OUTPUT_GAP + MULTI_OUTPUT_GROUP_PADDING * 2;
  const workflowGroup = {
    kind: "workflow-group-2d" as const,
    version: SHARED_WORLD_VERSION,
    groupId,
    scopeVersion: stableAuthorityVersion("workflow-group-scope", { groupId, memberNodeIds: memberIds }),
    memberNodeIds: memberIds
  };
  const isSvgPreviewGroup =
    !isAudio &&
    assets.some((asset) => asset.metadata?.contentType === "image/svg+xml") &&
    assets.some((asset) => asset.metadata?.contentType !== "image/svg+xml");
  const groupTitle = isAudio ? "音频分轨" : isSvgPreviewGroup ? "矢量与预览" : "图层拆分";
  const edgeId = multiOutputEdgeId(record, memberType);
  if (!existing.has(groupId)) {
    commands.push({
      type: "node.add",
      node: {
        id: groupId,
        type: "workflow-group-2d",
        position: { x: origin.x - MULTI_OUTPUT_GROUP_PADDING, y: origin.y - MULTI_OUTPUT_GROUP_PADDING },
        width: groupWidth,
        height: groupHeight,
        zIndex: baseZIndex - 1
      },
      nodeData: { title: groupTitle, workflowGroup2d: workflowGroup } as unknown as CanvasNodeData,
      // 组 ← 源任务节点：表达「这一组是这次生成的产物」。source 是上游（生成节点），
      // target 是新建的组，与 canvas 的 edge 语义一致（source → target）。
      connect: { fromNodeId: record.nodeId, edgeId }
    });
  } else if (!currentCanvas.document.edges.some((edge) => edge.id === edgeId)) {
    // 组已存在但缺链接（旧版本投影留下的画布）：单独补边即可，不重建节点。
    commands.push({
      type: "edge.add",
      edge: { id: edgeId, source: record.nodeId, target: groupId }
    });
  }
  return commands;
}

/** 多产物成员节点的确定性 id（重投撞同一批 id，走 commandId 幂等）。 */
function multiOutputNodeId(record: PptaskExecutionRecord, index: number, kind: "image" | "audio" = "image"): string {
  return kind === "audio" ? `audio-${record.runId}-track-${index}` : `image-${record.runId}-layer-${index}`;
}

/** 多产物自动组的确定性 id。 */
function multiOutputGroupId(record: PptaskExecutionRecord, kind: "image" | "audio" = "image"): string {
  return kind === "audio" ? `group-${record.runId}-tracks` : `group-${record.runId}-layers`;
}

/** 「源任务节点 → 多产物组」这条边的确定性 id（客户端稳定 ID 约定）。 */
function multiOutputEdgeId(record: PptaskExecutionRecord, kind: "image" | "audio" = "image"): string {
  return `edge-${record.nodeId}-${multiOutputGroupId(record, kind)}`;
}

/**
 * 由终态记录构造命令批次内容。
 *
 * `currentCanvas` 用于 latest-run-wins 判定（runId 是否仍是 active run）与节点存在性检查。
 */
export function buildProjectionCommands(input: {
  record: PptaskExecutionRecord;
  currentCanvas: ServerCanvas;
}): { ok: true; commands: CanvasCommand[] } | { ok: false; reason: "stale-run" | "unknown-node"; message: string } {
  const { currentCanvas } = input;
  const record = withAcceptedJob(input.record, currentCanvas);
  const node = currentCanvas.nodeData[record.nodeId] as CanvasNodeData | undefined;
  if (!node || !currentCanvas.document.nodes.some((entry) => entry.id === record.nodeId)) {
    return { ok: false, reason: "unknown-node", message: `节点 ${record.nodeId} 不存在` };
  }

  // latest-run-wins：只有在节点 active run 仍是本 run 时才写节点结果。
  // 注意 activeRunId 缺失时（例如 begin 未落盘）保守地视为「不是当前 run」，
  // 避免把过期结果写进画布。
  if (node.activeRunId !== record.runId) {
    return {
      ok: false,
      reason: "stale-run",
      message: `run ${record.runId} 已不是节点 ${record.nodeId} 的 active run`
    };
  }

  const commands: CanvasCommand[] = [];

  if (record.status === "succeeded") {
    // 成功必须有可投影产物：二进制结果要带资产，文本结果要带 text 分支。
    // 缺产物时写成**可见的失败**，见下方分支的说明。
    const binaryOutput = record.output?.mediaKind === "image"
      || record.output?.mediaKind === "video"
      || record.output?.mediaKind === "audio"
      || record.output?.mediaKind === "motion";
    const mediaAsset = record.output?.asset;
    if (binaryOutput && !mediaAsset) {
      commands.push(emptySuccessFailurePatch(record, `${record.output?.mediaKind} 结果缺少资产`));
    } else if (binaryOutput && mediaAsset && record.output) {
      const output = record.output;
      // 多产物（图层拆分 / 音频分轨）：每份都落成独立卡片，并自动打成一个 2D 组。
      const extraAssets = (output.assets ?? []).filter((asset) => asset.id !== mediaAsset.id);
      if (extraAssets.length > 0 && (output.mediaKind === "image" || output.mediaKind === "audio")) {
        const canvasNode = currentCanvas.document.nodes.find((entry) => entry.id === record.nodeId);
        commands.push(...buildMultiOutputCommands(
          record,
          mediaAsset,
          extraAssets,
          currentCanvas,
          { x: canvasNode?.position?.x ?? 0, y: canvasNode?.position?.y ?? 0 },
          canvasNode?.zIndex ?? 0
        ));
        // 原任务节点仍是主产物宿主：成功态、outputAssetId 指第一张，作为「生成入口」留在组外。
        commands.push({
          type: "nodeData.patch",
          nodeId: record.nodeId,
          value: {
            taskStatus: "successed",
            outputAssetId: mediaAsset.id,
            resourceKind: mediaAsset.mediaKind,
            progress: 100,
            error: null,
            errorMessage: null
          }
        });
      } else {
        commands.push({ type: "asset.upsert", asset: mediaAsset });
        // 视频海报：独立图片资产，通过稳定 posterAssetId 关联。
        if (output.mediaKind === "video" && output.posterAsset) {
          commands.push({ type: "asset.upsert", asset: output.posterAsset });
        }
        commands.push({
          type: "nodeData.patch",
          nodeId: record.nodeId,
          value: {
            taskStatus: "successed",
            outputAssetId: mediaAsset.id,
            ...(output.mediaKind === "video" && output.posterAsset
              ? { posterAssetId: output.posterAsset.id }
              : {}),
            resourceKind: mediaAsset.mediaKind,
            ...(output.durationSeconds !== undefined
              ? { durationSeconds: output.durationSeconds }
              : {}),
            progress: 100,
            error: null,
            errorMessage: null
          }
        });
      }
    } else if (record.output?.mediaKind === "text") {
      // 文本结果：直接写进 nodeData（没有媒体 bytes，不需要 COS）。
      commands.push({
        type: "nodeData.patch",
        nodeId: record.nodeId,
        value: {
          taskStatus: "successed",
          progress: 100,
          error: null,
          errorMessage: null,
          result: { kind: "text", text: record.output.text ?? "" }
        }
      });
    } else {
      commands.push(emptySuccessFailurePatch(record, "成功记录没有可投影产物"));
    }
  } else {
    // failed / cancelled：保留原 outputAssetId（只更新任务状态与安全错误）。
    commands.push({
      type: "nodeData.patch",
      nodeId: record.nodeId,
      value: {
        taskStatus: record.status === "cancelled" ? "cancelled" : "failed",
        progress: 100,
        error: record.error ?? "任务未成功完成",
        errorMessage: record.error ?? "任务未成功完成"
      }
    });
  }

  // `job.upsert` replaces the whole job. Carry the accepted T10 framing binding
  // forward so a terminal projection does not erase the exact media/version the run
  // consumed (the task history keeps a copy, but the durable job must stay auditable).
  const acceptedJob = currentCanvas.jobs.find(
    (job) => job.id === record.jobId && job.nodeId === record.nodeId && job.runId === record.runId
  );
  commands.push({
    type: "job.upsert",
    job: {
      id: record.jobId,
      nodeId: record.nodeId,
      taskId: record.taskKey,
      runId: record.runId,
      // 模型身份随 job 落盘：产物 → provenance.runId → jobs[].taskId 之外还要能直接读模型
      // （change: l0-generation-provenance）。旧记录缺省即不写。
      ...(record.modelKey ? { modelKey: record.modelKey } : {}),
      ...(acceptedJob?.worldCapture ? { worldCapture: acceptedJob.worldCapture } : {}),
      status: record.status === "succeeded" ? "success" : "failed",
      error: record.status === "succeeded" ? undefined : record.error,
      updatedAt: record.terminalAt
    } satisfies StoredJob
  });

  return { ok: true, commands };
}

/** Prefer the accepted node/run/task association over a history-derived job id.
 * Old terminal records with no durable job keep their existing recovery identity.
 */
function withAcceptedJob(record: PptaskExecutionRecord, canvas: ServerCanvas): PptaskExecutionRecord {
  const candidates = canvas.jobs.filter(job =>
    job.nodeId === record.nodeId && job.runId === record.runId && job.taskId === record.taskKey
  );
  const job = candidates.find(job => job.id === record.jobId)
    ?? (candidates.length === 1 ? candidates[0] : undefined);
  return job && job.id !== record.jobId ? { ...record, jobId: job.id } : record;
}

/**
 * 画布任务投影器。
 *
 * 单个终态的投影流程：
 * 1. 查 receipt：已有则直接 duplicate（实时订阅与补偿扫描重复观察）。
 * 2. 取 room，导出当前规范聚合并解析已受理 job 身份。
 * 3. 登记历史，再做 latest-run-wins / 节点存在性校验。
 * 4. 经 room 提交命令批次（room 负责持久化先于广播与 commandId 幂等）。
 * 5. 记录 receipt（含 skipped 情况，避免旧终态永久重试）。
 */
export class CanvasTaskProjector {
  private readonly resolveRoom: (canvasId: string) => Promise<CanvasRoom | null>;
  private readonly receipts: ProjectionReceiptStore;
  private readonly registerHistory?: (record: PptaskExecutionRecord) => Promise<void>;
  private readonly registerFailure?: (record: PptaskExecutionRecord) => Promise<void>;
  private readonly onSettled?: (record: PptaskExecutionRecord) => void;
  private readonly now: () => string;

  constructor(options: CanvasTaskProjectorOptions) {
    this.resolveRoom = options.resolveRoom;
    this.receipts = options.receipts;
    this.registerHistory = options.registerHistory;
    this.registerFailure = options.registerFailure;
    this.onSettled = options.onSettled;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async project(record: PptaskExecutionRecord): Promise<ProjectionOutcome> {
    const projectionId = projectionCommandId(record);

    // 1) receipt 幂等：同一终态只处理一次。
    if (await this.receipts.has(record.canvasId, projectionId)) {
      return { status: "duplicate", revision: -1 };
    }

    // 2) Probe the authority when available to recover the accepted job identity.
    // Unavailable/deleted rooms must not skip the existing history/Skill callbacks.
    let room: CanvasRoom | null = null;
    let exported: ReturnType<CanvasRoom["exportCanvas"]> | undefined;
    let roomReadFailure: { error: unknown } | undefined;
    try {
      room = await this.resolveRoom(record.canvasId);
      exported = room?.exportCanvas();
    } catch (error) {
      roomReadFailure = { error };
    }
    if (exported?.ok) record = withAcceptedJob(record, exported.canvas);

    // 3) 终态先登记历史（独立于 latest-run-wins）：成功版本与失败/取消/中断归档都保留。
    // 失败登记失败不阻断当前节点投影；receipt 未写，补偿扫描会连同登记重试。
    if (record.status === "succeeded" && record.output && this.registerHistory) {
      try {
        await this.registerHistory(record);
      } catch {
        return { status: "failed", code: "history-register-failed", message: "节点历史登记失败" };
      }
    } else if (record.status !== "succeeded" && this.registerFailure) {
      try {
        await this.registerFailure(record);
      } catch {
        return { status: "failed", code: "failure-history-register-failed", message: "失败历史登记失败" };
      }
    }

    // Skill 步骤结算：迟到旧 run 只写自己的历史，不影响当前节点投影。
    try { this.onSettled?.(record); } catch { /* 查询复核兜底 */ }

    // Preserve terminal archival and settlement even when room projection cannot run.
    if (roomReadFailure) throw roomReadFailure.error;
    if (!room) {
      return { status: "failed", code: "room-not-found", message: `room ${record.canvasId} 不存在` };
    }
    if (!exported || !exported.ok) {
      if (exported?.code === "not-found") {
        return { status: "failed", code: "canvas-not-found", message: exported.message, permanent: true };
      }
      // 文档损坏（悬空引用等）不是「room 尚未装载」那类暂时问题：同一份 Y.Doc 重试多少次
      // 结果都一样。标成 permanent，让消费方按画布隔离而不是无限退避——否则单个损坏画布
      // 会把全局水位钉死，所有画布的任务回调一起停摆（2026-11-16 现场）。
      // 注意：这里**不**丢弃任务；画布修好后仍然需要投影，隔离范围由调用方决定。
      if (CORRUPT_DOCUMENT_CODES.has(exported?.code ?? "")) {
        return { status: "failed", code: exported!.code!, message: exported!.message, permanent: true };
      }
      return { status: "failed", code: "canvas-unavailable", message: exported?.message ?? "画布不可读" };
    }

    const built = buildProjectionCommands({ record, currentCanvas: exported.canvas });
    if (!built.ok) {
      // Each accepted run settles its job even when the node was deleted or has a newer run.
      const job = exported.canvas.jobs.find(job => job.id === record.jobId && job.nodeId === record.nodeId && job.runId === record.runId);
      if (job && (job.status === "draft" || job.status === "queued" || job.status === "running")) {
        const settled = await room.submit({ protocolVersion: YJS_SYNC_PROTOCOL_VERSION,
          canvasId: record.canvasId, commandId: `${projectionId}:job`, baseRevision: exported.canvas.revision,
          actorId: "task-projector", commands: [{ type: "job.upsert", job: { ...job,
            status: record.status === "succeeded" ? "success" : "failed", error: record.error, updatedAt: record.terminalAt } }] });
        if (!settled.ok) return { status: "failed", code: settled.code, message: settled.message };
      }
      // 跳过但仍记 receipt：旧终态不应被永久重试（design D10）。
      await this.receipts.record({
        canvasId: record.canvasId,
        projectionId,
        taskKey: record.taskKey,
        status: record.status,
        outcome: built.reason === "stale-run" ? "skipped-stale" : "skipped-unknown-node",
        revision: exported.canvas.revision,
        recordedAt: this.now()
      });
      return { status: "skipped", reason: built.reason };
    }

    // 4) 经 room 提交（room 会在最新 published 状态上串行执行并持久化）。
    const result = await room.submitDerived({
      commandId: projectionId,
      derive: canvas => {
        const latest = buildProjectionCommands({ record, currentCanvas: canvas });
        return latest.ok ? { ok: true, batch: { protocolVersion: YJS_SYNC_PROTOCOL_VERSION,
          canvasId: record.canvasId, commandId: projectionId, baseRevision: canvas.revision,
          actorId: "task-projector", commands: latest.commands } } : { ok: false, code: latest.reason, message: latest.message };
      }
    });

    if (!result.ok) {
      // A newer begin may have committed between the initial read and our authority turn.
      // Re-read once through the normal stale path to settle only this run's job/receipt.
      if (result.code === "stale-run" || result.code === "unknown-node") return this.project(record);
      // 暂时失败：不记 receipt，允许后续补偿重试同一 projectionId。
      return { status: "failed", code: result.code, message: result.message };
    }

    // 5) 记 receipt。
    await this.receipts.record({
      canvasId: record.canvasId,
      projectionId,
      taskKey: record.taskKey,
      status: record.status,
      outcome: "projected",
      revision: result.revision,
      recordedAt: this.now()
    });

    return {
      status: result.status === "duplicate" ? "duplicate" : "projected",
      revision: result.revision,
      noop: result.noop
    };
  }

  /**
   * 补偿投影（任务 7.6）：对一批终态逐个投影。
   *
   * 只恢复画布投影；**不**重新执行 provider —— 终态来自 worker 的持久化 status/history。
   * 返回汇总便于运维观测。
   */
  async reconcile(records: readonly PptaskExecutionRecord[]): Promise<{
    projected: number;
    duplicate: number;
    skipped: number;
    failed: number;
  }> {
    const summary = { projected: 0, duplicate: 0, skipped: 0, failed: 0 };
    for (const record of records) {
      const outcome = await this.project(record);
      switch (outcome.status) {
        case "projected":
          summary.projected += 1;
          break;
        case "duplicate":
          summary.duplicate += 1;
          break;
        case "skipped":
          summary.skipped += 1;
          break;
        case "failed":
          summary.failed += 1;
          break;
      }
    }
    return summary;
  }
}

/** 内存 receipt 存储（测试与单实例部署）。 */
export class InMemoryProjectionReceiptStore implements ProjectionReceiptStore {
  private readonly receipts = new Map<string, { revision: number | null }>();

  async has(canvasId: string, projectionId: string): Promise<boolean> {
    return this.receipts.has(`${canvasId}:${projectionId}`);
  }

  async record(input: {
    canvasId: string;
    projectionId: string;
    taskKey: string;
    status: PptaskExecutionRecord["status"];
    outcome: string;
    revision: number | null;
    recordedAt: string;
  }): Promise<void> {
    this.receipts.set(`${input.canvasId}:${input.projectionId}`, { revision: input.revision });
  }

  get size(): number {
    return this.receipts.size;
  }
}

/**
 * 从 worker 的终态记录派生投影所需信息。
 *
 * worker 记录形态与画布业务字段（canvasId/nodeId/runId/jobId）需要显式关联：这些由
 * run request handler 在提交任务时写入 worker 记录的 metadata。缺少任一字段时视为
 * 无法投影（返回 null），而不是猜测。
 */
export function readExecutionRecord(workerTaskKey: string, payload: unknown): PptaskExecutionRecord | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  const status = record.status;
  if (status !== "succeeded" && status !== "failed" && status !== "cancelled") return null;
  const canvasId = typeof record.canvasId === "string" ? record.canvasId : null;
  const nodeId = typeof record.nodeId === "string" ? record.nodeId : null;
  const runId = typeof record.runId === "string" ? record.runId : null;
  const jobId = typeof record.jobId === "string" ? record.jobId : null;
  if (!canvasId || !nodeId || !runId || !jobId) return null;
  return {
    taskKey: workerTaskKey,
    status,
    canvasId,
    nodeId,
    runId,
    jobId,
    ...(typeof record.modelKey === "string" && record.modelKey !== "" ? { modelKey: record.modelKey } : {}),
    error: typeof record.error === "string" ? record.error : undefined,
    output: isOutput(record.output) ? record.output : undefined,
    terminalAt: typeof record.terminalAt === "string"
      ? record.terminalAt
      : typeof record.updatedAt === "string"
        ? record.updatedAt
        : new Date(0).toISOString()
  };
}

function isOutput(value: unknown): value is PptaskExecutionRecord["output"] {
  if (typeof value !== "object" || value === null) return false;
  const output = value as Record<string, unknown>;
  return (
    output.mediaKind === "text" ||
    output.mediaKind === "image" ||
    output.mediaKind === "video" ||
    output.mediaKind === "audio"
  );
}
