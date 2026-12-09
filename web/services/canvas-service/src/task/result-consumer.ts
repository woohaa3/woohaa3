/**
 * Canvas task result consumer（change: split-web-runtime-services，任务 5.4 / design D4）。
 *
 * Canvas 主动从 Task Service 消费持久化 history/cursor，把终态投影进权威 Y.Doc：
 * - 实时事件只用于降低延迟；**恢复以 history 为唯一依据**（design D4）；
 * - 用 `CanvasTaskProjector` 的稳定 commandId（workerTaskKey + terminal identity）幂等；
 * - 消费投影前通过 Media Service 再校验稳定 metadata（design D5）。
 *
 * 失败重试：投影失败（典型是启动时 canvas room 还没装载）**不推进水位**，下一轮从最早失败
 * 记录之前重读，退避 5s→60s 后重试，直到 room/媒体就绪；`command-id-reused`（回执是内存态，
 * 重启后同一终态重投）按已投影处理。修复的真实缺陷：重启后补写的终态在 room 尚未就绪时投影
 * 一次就丢，画布节点永远停在 processing。
 *
 * 终态失败：画布文档已不存在（`not-found`，画布被删而任务还在库里）重试永远不会成功，
 * 由 projector 标成 `permanent`，这里直接推进水位并计入 `dropped`，只在汇总行里留样本——
 * 否则每一轮退避都会把同一批任务重新打一遍 `task-projection-failed`。
 *
 * 本模块不重新执行 provider，也不构造第二套 scheduler。
 */
import {
  CanvasTaskProjector,
  projectionCommandId,
  type ProjectionOutcome,
  type ProjectionReceiptStore,
  type PptaskExecutionRecord
} from "../sync/index.js";
import { hasStableMediaMetadata } from "@woohaa3/contracts";
import type { StoredAsset, TaskExecutionDetail } from "@woohaa3/contracts";
import type { CanvasTaskClient } from "../clients/task-client.js";
import type { CanvasMediaClient } from "../clients/media-client.js";

export type TaskResultConsumerOptions = {
  projector: CanvasTaskProjector;
  taskClient: CanvasTaskClient;
  mediaClient?: CanvasMediaClient;
  receipts: ProjectionReceiptStore;
  /** 轮询间隔；事件流可用时事件只用于降低延迟，轮询仍保留为恢复事实源。 */
  intervalMs?: number;
  logger?: (event: Record<string, unknown>) => void;
};

export type TaskResultConsumer = {
  /** 拉取一次 history 并投影未处理的终态。 */
  reconcileOnce: () => Promise<{ projected: number; duplicate: number; skipped: number; failed: number; dropped: number }>;
  start: () => void;
  stop: () => void;
};

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

/** 投影失败后的重试退避：5s 起翻倍，最长 60s（room 装载、媒体校验就绪后自动收敛）。 */
export const PROJECTION_RETRY_BASE_MS = 5_000;
export const PROJECTION_RETRY_MAX_MS = 60_000;

export function createTaskResultConsumer(options: TaskResultConsumerOptions): TaskResultConsumer {
  let timer: ReturnType<typeof setInterval> | undefined;
  let cursor = 0;
  let running = false;
  /** projectionId → 待重试状态（失败次数、下次可试时刻、记录水位；成功后立即清除）。 */
  const retries = new Map<string, { attempts: number; dueAt: number; revision: number }>();
  /** 已判定为终态失败的投影（画布已删除）：本进程内直接跳过，避免每轮重新投影、重复计数与刷日志。 */
  const dropped = new Set<string>();
  /**
   * 画布级隔离（change: 2026-11-16-repair-generation-callback-stalls，缺陷 2）。
   *
   * 画布文档损坏（悬空引用等）时，同一份 Y.Doc 重试多少次都一样。若继续按「失败不推进水位」
   * 处理，一条坏记录就会把全局 cursor 钉死，**所有画布**的任务回调一起停摆（2026-11-16 现场：
   * 1 个画布 2 条孤儿 nodeData 让 200 条记录全失败，两个健康画布的终态再也投不进去）。
   *
   * 因此永久性失败按**画布**隔离：该画布的记录先记下并放行水位，其余画布照常推进；隔离只
   * 影响本轮进程，画布修好（或进程重启）后自然重投——不会把任务彻底丢掉。
   */
  const quarantined = new Map<string, { code: string; message: string; firstSeenAt: number; taskCount: number }>();

  const reconcileOnce = async () => {
    if (running) return { projected: 0, duplicate: 0, skipped: 0, failed: 0, dropped: 0 };
    running = true;
    try {
      // 从 cursor 起读取 history：这是重启补偿的事实源。
      const page = await options.taskClient.history({ after: cursor, limit: 200 });
      const nextCursor = Math.max(cursor, page.cursor);
      const pending = page.items
        .filter((item) => TERMINAL.has(item.state))
        .map((item) => ({ item, record: toExecutionRecord(item) }))
        .filter((entry): entry is { item: TaskExecutionDetail; record: PptaskExecutionRecord } => entry.record !== null);

      const summary = { projected: 0, duplicate: 0, skipped: 0, failed: 0, dropped: 0 };
      // 逐条失败不再单独打一行：一轮 44 条会把日志刷没。汇总进 task-reconcile，带最多 3 条样本。
      const failedSamples: Array<{ taskKey: string; canvasId: string; code: string; message: string }> = [];
      const droppedSamples: Array<{ taskKey: string; canvasId: string; code: string }> = [];
      const now = Date.now();
      for (const { item, record } of pending) {
        const projectionId = projectionCommandId(record);
        if (dropped.has(projectionId)) continue;
        const retry = retries.get(projectionId);
        // 退避未到期：本轮不试（水位仍停在它之前，到期后会再次读到）。
        if (retry && retry.dueAt > now) {
          summary.skipped += 1;
          continue;
        }
        let outcome: ProjectionOutcome;
        try {
          outcome = await options.projector.project(record);
        } catch {
          outcome = { status: "failed", code: "projection-threw", message: "投影异常" };
        }
        switch (outcome.status) {
          case "projected":
            summary.projected += 1;
            retries.delete(projectionId);
            break;
          case "duplicate":
            summary.duplicate += 1;
            retries.delete(projectionId);
            break;
          case "skipped":
            summary.skipped += 1;
            retries.delete(projectionId);
            break;
          case "failed": {
            // commandId 已被 room 用过但 payload 不同：说明该终态在本进程之外**已经投影过**
            // （项目回执是内存态，重启即失），重试不可能成功，按 duplicate 处理并推进水位。
            if (outcome.code === "command-id-reused") {
              summary.duplicate += 1;
              retries.delete(projectionId);
              break;
            }
            // 永久性失败分两种：
            // - 画布已删除（canvas-not-found）：这条记录永远不可能投影，直接丢弃并放行水位；
            // - 画布文档损坏（corrupt-document 等）：画布还在，修好后需要重投，因此按**画布**隔离
            //   并放行水位，只影响本轮进程。绝不能让它把全局 cursor 钉死（2026-11-16 现场）。
            if (outcome.permanent) {
              summary.dropped += 1;
              retries.delete(projectionId);
              dropped.add(projectionId);
              if (outcome.code !== "canvas-not-found") {
                const existing = quarantined.get(record.canvasId);
                quarantined.set(record.canvasId, {
                  code: outcome.code,
                  message: outcome.message,
                  firstSeenAt: existing?.firstSeenAt ?? now,
                  taskCount: (existing?.taskCount ?? 0) + 1
                });
              }
              if (droppedSamples.length < 3) {
                droppedSamples.push({ taskKey: record.taskKey, canvasId: record.canvasId, code: outcome.code });
              }
              break;
            }
            summary.failed += 1;
            const attempts = (retry?.attempts ?? 0) + 1;
            retries.set(projectionId, {
              attempts,
              dueAt: now + Math.min(PROJECTION_RETRY_MAX_MS, PROJECTION_RETRY_BASE_MS * 2 ** (attempts - 1)),
              revision: item.recordRevision
            });
            // 逐条失败不单独打日志：一轮几十条会把日志刷没，汇总进 task-reconcile 的样本里。
            if (failedSamples.length < 3) {
              failedSamples.push({ taskKey: record.taskKey, canvasId: record.canvasId, code: outcome.code, message: outcome.message });
            }
            break;
          }
        }
      }

      // 水位停在最早待重试记录之前：否则未到期的失败记录会被跳过、本进程内再也读不到。
      const retryFloor = [...retries.values()].reduce(
        (min, entry) => Math.min(min, entry.revision),
        Number.POSITIVE_INFINITY
      );
      cursor = Number.isFinite(retryFloor) ? Math.min(nextCursor, Math.max(0, retryFloor - 1)) : nextCursor;
      if (summary.projected > 0 || summary.failed > 0 || summary.dropped > 0) {
        options.logger?.({
          event: "task-reconcile",
          count: pending.length,
          ...summary,
          ...(failedSamples.length > 0 ? { failedSamples } : {}),
          ...(droppedSamples.length > 0 ? { droppedSamples } : {}),
          // 被隔离的画布必须显式暴露：它们是「任务看起来没回调」的真实原因，藏在
          // dropped 计数里会让排障重新回到「只能看数据库」。
          ...(quarantined.size > 0 ? { quarantinedCanvases: [...quarantined.entries()].map(([canvasId, entry]) => ({ canvasId, ...entry })) } : {})
        });
      }
      return summary;
    } catch (error) {
      options.logger?.({ event: "task-reconcile-failed" });
      void error;
      return { projected: 0, duplicate: 0, skipped: 0, failed: 0, dropped: 0 };
    } finally {
      running = false;
    }
  };

  return {
    reconcileOnce,
    start: () => {
      if (timer) return;
      timer = setInterval(() => void reconcileOnce(), options.intervalMs ?? 5_000);
      // 启动即补偿一次（覆盖 projector 离线期间完成的终态）。
      void reconcileOnce();
    },
    stop: () => {
      if (timer) clearInterval(timer);
      timer = undefined;
    }
  };
}

/**
 * 把 history 记录转成投影所需形态。
 *
 * 图片结果在投影前**再经 Media verify**：这是权威写入前的独立校验，不是重复保存 bytes
 * （design D5）。metadata 缺失或不一致时返回 null（跳过该终态，避免写入不可信资产）。
 *
 * 成功的**二进制**结果还要求完整稳定媒体身份（`storageKey` + `checksum`）：只剩
 * `{ mediaKind }` 占位的「成功」不是可投影产物（典型来源是没装配 Media 的宿主把占位
 * 结果按原样落库）。返回 null 而不是造一条无产物的成功记录——投影后节点会停在成功态却
 * 永远没有资产，卡片是一块空白占位且没有任何失败提示。返回 null 不写 receipt，水位按
 * recordRevision 推进；真实媒体落库后该记录 revision 变大，会被后续轮次重新读到。
 */
export function toExecutionRecord(item: TaskExecutionDetail): PptaskExecutionRecord | null {
  if (!item.canvasId || !item.nodeId || !item.runId) return null;
  const status = item.state;
  if (status !== "succeeded" && status !== "failed" && status !== "cancelled") return null;
  const jobId = readJobId(item);
  const base: PptaskExecutionRecord = {
    taskKey: item.taskKey,
    status,
    canvasId: item.canvasId,
    nodeId: item.nodeId,
    runId: item.runId,
    jobId,
    // 模型身份只信 Task 记录（per-run 权威）；旧记录缺 modelKey 时保持缺省，不拿画布当前
    // nodeData.modelKey 反填（那可能属于更新的 run）（change: l0-generation-provenance）。
    ...(item.modelKey ? { modelKey: item.modelKey } : {}),
    ...(item.error?.message ? { error: item.error.message } : {}),
    terminalAt: item.finishedAt ?? item.updatedAt
  };
  if (isEmptyBinarySuccess(item)) return null;
  if (status === "succeeded" && item.result) {
    if (item.result.mediaKind === "text") {
      return { ...base, output: { mediaKind: "text", text: item.result.text ?? "" } };
    }
    if (
      (item.result.mediaKind === "image" ||
        item.result.mediaKind === "video" ||
        item.result.mediaKind === "audio" || item.result.mediaKind === "motion") &&
      item.result.storageKey &&
      item.result.checksum
    ) {
      const mediaKind = item.result.mediaKind;
      const taskKind = `${mediaKind}-generation`;
      const extraEntries = (item.result.outputs ?? [])
        .filter((entry) => entry.index > 0 && entry.storageKey && entry.checksum);
      const isSvgWithPreview =
        mediaKind === "image" &&
        extraEntries.length > 0 &&
        (item.result.contentType === "image/svg+xml" ||
          extraEntries.some((entry) => entry.contentType === "image/svg+xml"));
      /** 一份产物 → 一个稳定资产。多产物时序号决定画布卡片顺序与 provenance。 */
      const assetOf = (
        entry: { storageKey: string; checksum?: string; contentType?: string; size?: number },
        outputIndex: number,
        id: string
      ): StoredAsset => {
        const contentType = entry.contentType ?? defaultContentType(mediaKind);
        const title = isSvgWithPreview
          ? contentType === "image/svg+xml"
            ? "矢量原件 (SVG)"
            : contentType === "image/png"
              ? "栅格预览 (PNG)"
              : "栅格预览"
          : outputIndex === 0
            ? "生成资产"
            : `生成资产 ${outputIndex}`;
        return {
          id,
          title,
          mediaKind,
          source: "generated",
          status: "ready",
          createdAt: item.createdAt,
          url: `/api/media/${entry.storageKey}`,
          ...(outputIndex === 0 && item.result!.durationSeconds !== undefined
            ? { durationSeconds: item.result!.durationSeconds }
            : {}),
          provenance: {
            taskNodeId: item.nodeId,
            taskKind,
            runId: item.runId,
            outputIndex
          },
          metadata: {
            storageKey: entry.storageKey,
            checksum: entry.checksum ?? "",
            contentType,
            ...(outputIndex === 0 && item.result!.motion
              ? { motion: item.result!.motion, fps: item.result!.motion.fps }
              : {}),
            size: entry.size ?? 0
          }
        };
      };
      const mainAsset = assetOf(
        {
          storageKey: item.result.storageKey,
          ...(item.result.checksum !== undefined ? { checksum: item.result.checksum } : {}),
          ...(item.result.contentType !== undefined ? { contentType: item.result.contentType } : {}),
          ...(item.result.size !== undefined ? { size: item.result.size } : {})
        },
        0,
        `asset-${item.runId}`
      );
      // 多产物：每张都落成独立资产（缺 checksum 的条目不可用，跳过而不是伪造）。
      const extras = extraEntries.map((entry) => assetOf(entry, entry.index, `asset-${item.runId}-${entry.index}`));
      const assets = [mainAsset, ...extras];
      const poster = item.result.poster;
      const posterAsset: StoredAsset | undefined =
        mediaKind === "video" && poster?.storageKey && poster.checksum
          ? {
              id: `asset-${item.runId}-poster`,
              title: "视频海报",
              mediaKind: "image",
              source: "generated",
              status: "ready",
              createdAt: item.createdAt,
              url: `/api/media/${poster.storageKey}`,
              provenance: {
                taskNodeId: item.nodeId,
                taskKind,
                runId: item.runId,
                outputIndex: 1
              },
              metadata: {
                storageKey: poster.storageKey,
                checksum: poster.checksum,
                contentType: poster.contentType ?? "image/png",
                size: poster.size ?? 0
              }
            }
          : undefined;
      return {
        ...base,
        output: {
          mediaKind,
          asset: mainAsset,
          ...(assets.length > 1 ? { assets } : {}),
          ...(posterAsset ? { posterAsset } : {}),
          ...(item.result.durationSeconds !== undefined
            ? { durationSeconds: item.result.durationSeconds }
            : {})
        }
      };
    }
  }
  return base;
}

function defaultContentType(mediaKind: "image" | "video" | "audio" | "motion"): string {
  if (mediaKind === "motion") return "application/x-npz";
  if (mediaKind === "video") return "video/mp4";
  if (mediaKind === "audio") return "audio/mpeg";
  return "image/png";
}

/**
 * 「成功但没有可投影产物」：二进制媒体结果缺稳定媒体身份。
 *
 * 只剩 `{ mediaKind }` 占位时不能投影（见 {@link toExecutionRecord} 的说明）；`mediaKind`
 * 为 text 的结果不受影响，结果整块缺失时交给投影器的 `empty-success` 分支兜底。
 */
function isEmptyBinarySuccess(item: TaskExecutionDetail): boolean {
  if (item.state !== "succeeded") return false;
  const result = item.result;
  if (!result || result.mediaKind === "text") return false;
  return !hasStableMediaMetadata(result);
}

function readJobId(item: TaskExecutionDetail): string {
  // 安全 history 不含 jobId；仅作为无 durable job 的旧记录恢复身份。
  // projector 会先用权威画布的 node/run/task 关联解析实际受理 job。
  return `job-${item.runId}`;
}
