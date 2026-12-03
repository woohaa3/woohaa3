/**
 * 画布任务投影器测试（任务 7.3–7.7）。
 *
 * 覆盖：成功/失败/取消各自产生正确 revision、latest-run-wins 丢弃旧 run 且记 receipt、
 * 重复通知与补偿扫描只投影一次、暂时失败可重试（不重跑 provider）。
 */
import { describe, expect, it } from "vitest";
import { createEmptyWoohaa3ServerCanvas, type StoredAsset, type WorldCaptureGenerationBinding } from "@woohaa3/contracts";
import { YJS_SYNC_PROTOCOL_VERSION } from "@woohaa3/contracts/canvas-yjs";
import { CanvasRoom } from "./room.js";
import { InMemoryYjsDocumentRepository } from "./in-memory-yjs-repository.js";
import { CanvasTaskProjector,
  InMemoryProjectionReceiptStore,
  buildProjectionCommands,
  projectionCommandId,
  readExecutionRecord,
  type PptaskExecutionRecord } from "./task-projector.js";

const NOW = "2026-09-23T00:00:00.000Z";
const CANVAS = "canvas-task";
const CHECKSUM = "a".repeat(64);
const STORAGE_KEY = `sha256-${CHECKSUM}`;

/** 建一个含 image 节点、activeRunId=run-1 的 room。 */
async function setupRoom(): Promise<{
  room: CanvasRoom;
  repository: InMemoryYjsDocumentRepository;
  projector: CanvasTaskProjector;
  receipts: InMemoryProjectionReceiptStore;
}> {
  const repository = new InMemoryYjsDocumentRepository();
  const room = new CanvasRoom({ canvasId: CANVAS, repository, now: () => NOW });
  await room.initialize({
    canvas: createEmptyWoohaa3ServerCanvas(CANVAS, NOW),
    roomEpoch: "epoch-1",
    createdAt: NOW
  });
  await room.submit({
    protocolVersion: YJS_SYNC_PROTOCOL_VERSION,
    canvasId: CANVAS,
    commandId: "seed",
    baseRevision: 0,
    actorId: "web",
    commands: [
      { type: "node.add", node: { id: "n1", type: "image", position: { x: 0, y: 0 } } },
      { type: "nodeData.patch", nodeId: "n1", value: { activeRunId: "run-1", taskStatus: "processing" } }
    ]
  });
  const receipts = new InMemoryProjectionReceiptStore();
  const projector = new CanvasTaskProjector({
    resolveRoom: async (canvasId) => (canvasId === CANVAS ? room : null),
    receipts,
    now: () => NOW
  });
  return { room, repository, projector, receipts };
}

function imageAsset(): StoredAsset {
  return {
    id: "asset-1",
    nodeId: "n1",
    title: "生成图",
    mediaKind: "image",
    source: "generated",
    status: "ready",
    url: `/api/media/${STORAGE_KEY}`,
    createdAt: NOW,
    metadata: { storageKey: STORAGE_KEY, checksum: CHECKSUM, contentType: "image/png", size: 4 }
  };
}

/** 图层拆分里的一张产物：id 与媒体键按序号区分。 */
function layerAsset(index: number): StoredAsset {
  const checksum = `${index}`.repeat(64);
  return {
    id: `layer-${index}`,
    nodeId: "n1",
    title: `图层 ${index + 1}`,
    mediaKind: "image",
    source: "generated",
    status: "ready",
    url: `/api/media/generation-outputs/${checksum}.png`,
    createdAt: NOW,
    provenance: { taskNodeId: "n1", taskKind: "image-generation", runId: "run-1", outputIndex: index },
    metadata: { storageKey: `generation-outputs/${checksum}.png`, checksum, contentType: "image/png", size: 10 + index }
  };
}

function record(overrides: Partial<PptaskExecutionRecord> = {}): PptaskExecutionRecord {
  return {
    taskKey: "run-1",
    status: "succeeded",
    canvasId: CANVAS,
    nodeId: "n1",
    runId: "run-1",
    jobId: "job-1",
    output: { mediaKind: "image", asset: imageAsset() },
    terminalAt: NOW,
    ...overrides
  };
}

describe("终态投影（任务 7.3 / 7.4）", () => {
  it("成功：assets + nodeData + job 在同一次提交", async () => {
    const { room, projector } = await setupRoom();
    const outcome = await projector.project(record());
    expect(outcome.status).toBe("projected");

    const exported = room.exportCanvas();
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.canvas.assets.map((asset) => asset.id)).toEqual(["asset-1"]);
    expect(exported.canvas.nodeData["n1"].outputAssetId).toBe("asset-1");
    expect(exported.canvas.jobs[0].status).toBe("success");
    // seed(1) + projection(1) = 2。
    expect(exported.canvas.revision).toBe(2);
  });

  it("多产物（图层拆分）：每张落一张卡片，并自动打成一个 2D 组", async () => {
    const { room, projector } = await setupRoom();
    const layers = [0, 1, 2].map((index) => layerAsset(index));
    const outcome = await projector.project(record({
      output: { mediaKind: "image", asset: layers[0], assets: layers }
    }));
    expect(outcome.status).toBe("projected");

    const exported = room.exportCanvas();
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    // 3 份资产全部落库（底图也算一份，不再只剩第一张）。
    expect(exported.canvas.assets.map((asset) => asset.id)).toEqual(["layer-0", "layer-1", "layer-2"]);
    // 每张都有独立卡片，原任务节点仍是主产物宿主。
    const memberIds = ["image-run-1-layer-0", "image-run-1-layer-1", "image-run-1-layer-2"];
    for (const [index, memberId] of memberIds.entries()) {
      expect(exported.canvas.document.nodes.some((node) => node.id === memberId)).toBe(true);
      expect(exported.canvas.nodeData[memberId].outputAssetId).toBe(`layer-${index}`);
    }
    expect(exported.canvas.nodeData["n1"].outputAssetId).toBe("layer-0");
    // 自动创建的 2D 组框住全部成员。
    const groupId = "group-run-1-layers";
    expect(exported.canvas.document.nodes.some((node) => node.id === groupId)).toBe(true);
    const groupData = exported.canvas.nodeData[groupId] as { workflowGroup2d?: { memberNodeIds: string[] } };
    expect(groupData.workflowGroup2d?.memberNodeIds).toEqual(memberIds);
    // 组必须连回源任务节点：没有这条连线时画布上只剩一个孤立框，用户看不出它是谁生成的
    // （2026-11-17 现场：图层拆分结果成组但完全没有连线）。
    const groupEdge = exported.canvas.document.edges.find((edge) => edge.target === groupId);
    expect(groupEdge).toBeDefined();
    expect(groupEdge?.source).toBe("n1");
    // 只有一个组入口连线：成员卡片各自独立，不与源节点重复连线。
    expect(exported.canvas.document.edges.filter((edge) => edge.target === groupId)).toHaveLength(1);
  });

  it("多产物重投：已存在的节点与组不再 node.add，只补缺失的连线（幂等）", async () => {
    const { room, projector } = await setupRoom();
    const layers = [0, 1].map((index) => layerAsset(index));
    const rec = record({ output: { mediaKind: "image", asset: layers[0], assets: layers } });
    expect((await projector.project(rec)).status).toBe("projected");
    const before = room.exportCanvas();
    expect(before.ok).toBe(true);
    if (!before.ok) return;

    // 模拟旧版本投影留下的画布：组在、成员在，但链接缺失。
    const groupId = "group-run-1-layers";
    const edgeId = `edge-n1-${groupId}`;
    const stripped = before.canvas.document.edges.filter((edge) => edge.id !== edgeId);
    expect(stripped).toHaveLength(before.canvas.document.edges.length - 1);
    await room.submit({
      protocolVersion: YJS_SYNC_PROTOCOL_VERSION,
      canvasId: CANVAS,
      commandId: "strip-edge",
      baseRevision: before.canvas.revision,
      actorId: "test",
      commands: [{ type: "edge.remove", edgeId }]
    });

    // 用新的 commandId 重投同一终态（补偿扫描的形态）：不得因 duplicate-node 整批失败。
    const replay = await projector.project({ ...rec, terminalAt: `${rec.terminalAt}+replay` });
    expect(replay.status).toBe("projected");
    const after = room.exportCanvas();
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    // 连线补回来了。
    expect(after.canvas.document.edges.some((edge) => edge.id === edgeId)).toBe(true);
    // 节点数量没有翻倍。
    expect(after.canvas.document.nodes.filter((node) => node.id === groupId)).toHaveLength(1);
    expect(after.canvas.document.nodes.filter((node) => node.id === "image-run-1-layer-0")).toHaveLength(1);
  });

  it("终态投影保留已受理任务的取景绑定（T10）", async () => {
    const { room, projector } = await setupRoom();
    const key = {
      canvasId: CANVAS,
      cameraId: "camera-1",
      worldContentVersion: "world-1",
      cameraSettingsVersion: "camera-1-v1",
      bindingVersion: "binding-1",
      outputVersion: "output-1"
    };
    const worldCapture: WorldCaptureGenerationBinding = {
      version: "world-capture-generation-binding-v2",
      requestId: "capture-1",
      key,
      contentFingerprint: "0123456789abcdef",
      input: { key, mediaId: "generation-outputs/capture.png", checksum: CHECKSUM }
    };
    const seeded = room.exportCanvas();
    if (!seeded.ok) return;
    await room.submit({
      protocolVersion: YJS_SYNC_PROTOCOL_VERSION,
      canvasId: CANVAS,
      commandId: "seed-job",
      baseRevision: seeded.canvas.revision,
      actorId: "web",
      commands: [
        {
          type: "job.upsert",
          job: {
            id: "job-1",
            nodeId: "n1",
            taskId: "run-1",
            runId: "run-1",
            modelKey: "m",
            worldCapture,
            status: "running",
            updatedAt: NOW
          }
        }
      ]
    });

    const outcome = await projector.project(record());
    expect(outcome.status).toBe("projected");
    const exported = room.exportCanvas();
    if (!exported.ok) return;
    expect(exported.canvas.jobs[0]).toMatchObject({ status: "success", worldCapture });
  });

  it("job 落盘模型身份：首次投影缺省、终态投影补上 modelKey（change: l0-generation-provenance）", async () => {
    const { room, projector } = await setupRoom();
    const before = room.exportCanvas();
    if (!before.ok) return;
    // begin 阶段还没有 job（由 run-service 写）；终态投影带上 Task 记录里的 modelKey。
    expect(before.canvas.jobs).toEqual([]);

    await projector.project(record({ modelKey: "litellm:gpt-image-2" }));
    const exported = room.exportCanvas();
    if (!exported.ok) return;
    expect(exported.canvas.jobs).toHaveLength(1);
    expect(exported.canvas.jobs[0]).toMatchObject({
      id: "job-1",
      nodeId: "n1",
      taskId: "run-1",
      runId: "run-1",
      modelKey: "litellm:gpt-image-2"
    });
  });

  it("Task 记录缺 modelKey（旧记录）时不写该字段", async () => {
    const { room, projector } = await setupRoom();
    await projector.project(record());
    const exported = room.exportCanvas();
    if (!exported.ok) return;
    expect(exported.canvas.jobs[0]?.modelKey).toBeUndefined();
  });

  it("文本结果直接写 nodeData，不创建媒体资产", async () => {
    const { room, projector } = await setupRoom();
    await projector.project(record({ output: { mediaKind: "text", text: "结果文本" } }));
    const exported = room.exportCanvas();
    if (!exported.ok) return;
    expect(exported.canvas.assets).toEqual([]);
    expect(exported.canvas.nodeData["n1"].result).toEqual({ kind: "text", text: "结果文本" });
  });

  // 回归（2026-11-10 现场）：远端托管生成的成功终态只剩「无 output」，投影器的文本兜底
  // 把它写成「成功 + 空文本结果」。节点因此停在成功态却没有资产：卡片是一块永远空白的
  // 占位块，状态是成功所以也没有失败提示可看，只能从任务库里发现产物其实已经生成。
  it("成功但缺产物时写成可见失败（不写假成功）", async () => {
    const { room, projector, receipts } = await setupRoom();
    const outcome = await projector.project(record({ output: undefined }));
    expect(outcome.status).toBe("projected");

    const exported = room.exportCanvas();
    if (!exported.ok) return;
    const node = exported.canvas.nodeData["n1"];
    // 不能是「成功 + 空文本」：那样卡片空白且无任何提示。
    expect(node.taskStatus).toBe("failed");
    expect(node.result).toBeNull();
    expect(node.outputAssetId).toBeUndefined();
    // 失败原因必须可读，且说明是「产物未落地」而不是「生成失败」。
    expect(node.error).toContain("产物未落地");
    expect(node.errorMessage).toContain("产物未落地");
    expect(exported.canvas.assets).toEqual([]);
    // 同一终态不会重复投影。
    expect(receipts.size).toBe(1);
    expect((await projector.project(record({ output: undefined }))).status).toBe("duplicate");
  });

  it("二进制结果缺资产时同样写成可见失败", async () => {
    const { room, projector } = await setupRoom();
    expect((await projector.project(record({ output: { mediaKind: "image" } }))).status).toBe("projected");
    const exported = room.exportCanvas();
    if (!exported.ok) return;
    expect(exported.canvas.nodeData["n1"].taskStatus).toBe("failed");
    expect(exported.canvas.nodeData["n1"].error).toContain("产物未落地");
    expect(exported.canvas.assets).toEqual([]);
  });

  it("视频结果：主视频 + 海报资产 + posterAssetId + duration", async () => {
    const { room, projector } = await setupRoom();
    const videoAsset: StoredAsset = {
      id: "asset-video",
      nodeId: "n1",
      title: "视频",
      mediaKind: "video",
      source: "generated",
      status: "ready",
      url: `/api/media/generation-outputs/${"c".repeat(64)}.mp4`,
      createdAt: NOW,
      metadata: { storageKey: `generation-outputs/${"c".repeat(64)}.mp4`, checksum: "c".repeat(64), contentType: "video/mp4", size: 100 }
    };
    const posterAsset: StoredAsset = {
      id: "asset-video-poster",
      nodeId: "n1",
      title: "海报",
      mediaKind: "image",
      source: "generated",
      status: "ready",
      url: `/api/media/generation-outputs/${"d".repeat(64)}.png`,
      createdAt: NOW,
      metadata: { storageKey: `generation-outputs/${"d".repeat(64)}.png`, checksum: "d".repeat(64), contentType: "image/png", size: 10 }
    };
    const outcome = await projector.project(
      record({ output: { mediaKind: "video", asset: videoAsset, posterAsset, durationSeconds: 8 } })
    );
    expect(outcome.status).toBe("projected");
    const exported = room.exportCanvas();
    if (!exported.ok) return;
    expect(exported.canvas.assets.map((asset) => asset.id).sort()).toEqual(["asset-video", "asset-video-poster"]);
    expect(exported.canvas.nodeData["n1"]).toMatchObject({
      outputAssetId: "asset-video",
      posterAssetId: "asset-video-poster",
      resourceKind: "video",
      durationSeconds: 8,
      taskStatus: "successed"
    });
  });

  it("音频结果：写入 audio 资产并记录 resourceKind", async () => {
    const { room, projector } = await setupRoom();
    const audioAsset: StoredAsset = {
      id: "asset-audio",
      nodeId: "n1",
      title: "音频",
      mediaKind: "audio",
      source: "generated",
      status: "ready",
      url: `/api/media/generation-outputs/${"e".repeat(64)}.mp3`,
      createdAt: NOW,
      metadata: { storageKey: `generation-outputs/${"e".repeat(64)}.mp3`, checksum: "e".repeat(64), contentType: "audio/mpeg", size: 20 }
    };
    const outcome = await projector.project(
      record({ output: { mediaKind: "audio", asset: audioAsset, durationSeconds: 12 } })
    );
    expect(outcome.status).toBe("projected");
    const exported = room.exportCanvas();
    if (!exported.ok) return;
    expect(exported.canvas.nodeData["n1"]).toMatchObject({
      outputAssetId: "asset-audio",
      resourceKind: "audio",
      durationSeconds: 12,
      taskStatus: "successed"
    });
  });

  it("失败：保留原 outputAssetId、写安全错误", async () => {
    const { room, projector } = await setupRoom();
    // 先成功一次产生 asset。
    await projector.project(record());
    // 再让它进入新的 active run 并失败。
    await room.submit({
      protocolVersion: YJS_SYNC_PROTOCOL_VERSION,
      canvasId: CANVAS,
      commandId: "begin-2",
      baseRevision: room.currentRevision,
      actorId: "web",
      commands: [{ type: "nodeData.patch", nodeId: "n1", value: { activeRunId: "run-2", taskStatus: "processing" } }]
    });
    await projector.project(record({
      taskKey: "run-2",
      runId: "run-2",
      jobId: "job-2",
      status: "failed",
      error: "provider 失败",
      output: undefined,
      terminalAt: "2026-09-23T00:00:01.000Z"
    }));

    const exported = room.exportCanvas();
    if (!exported.ok) return;
    expect(exported.canvas.nodeData["n1"].outputAssetId).toBe("asset-1");
    expect(exported.canvas.nodeData["n1"].taskStatus).toBe("failed");
    expect(exported.canvas.jobs.at(-1)?.status).toBe("failed");
  });

  it("取消同样写终态且不产生资产", async () => {
    const { room, projector } = await setupRoom();
    await projector.project(record({ status: "cancelled", output: undefined, error: "用户取消" }));
    const exported = room.exportCanvas();
    if (!exported.ok) return;
    expect(exported.canvas.nodeData["n1"].taskStatus).toBe("cancelled");
    expect(exported.canvas.assets).toEqual([]);
  });
});

describe("latest-run-wins（任务 7.7）", () => {
  it("旧 run 晚到被丢弃但记 receipt（不永久重试）", async () => {
    const { room, projector, receipts } = await setupRoom();
    // 节点 active run 推进到 run-2。
    await room.submit({
      protocolVersion: YJS_SYNC_PROTOCOL_VERSION,
      canvasId: CANVAS,
      commandId: "begin-2",
      baseRevision: room.currentRevision,
      actorId: "web",
      commands: [{ type: "nodeData.patch", nodeId: "n1", value: { activeRunId: "run-2" } }]
    });

    // run-1（旧）终态晚到。
    const outcome = await projector.project(record());
    expect(outcome.status).toBe("skipped");
    if (outcome.status !== "skipped") return;
    expect(outcome.reason).toBe("stale-run");

    // 画布未被旧结果污染。
    const exported = room.exportCanvas();
    if (!exported.ok) return;
    expect(exported.canvas.assets).toEqual([]);
    expect(exported.canvas.nodeData["n1"].outputAssetId).toBeUndefined();

    // receipt 已记录 → 再次投影直接 duplicate，不会重试。
    expect(receipts.size).toBe(1);
    const retry = await projector.project(record());
    expect(retry.status).toBe("duplicate");
  });

  it("终态投影期间删除节点，队列内复核阻止旧快照恢复节点", async () => {
    const { room, receipts } = await setupRoom();
    let removed = false;
    const projector = new CanvasTaskProjector({
      resolveRoom: async () => room, receipts, now: () => NOW,
      registerHistory: async () => {
        if (removed) return;
        removed = true;
        const result = await room.submit({
          protocolVersion: YJS_SYNC_PROTOCOL_VERSION, canvasId: CANVAS,
          commandId: "remove-during-projection", baseRevision: room.currentRevision,
          actorId: "web", commands: [{ type: "node.remove", nodeIds: ["n1"] }]
        });
        expect(result.ok).toBe(true);
      }
    });
    expect(await projector.project(record())).toEqual({ status: "skipped", reason: "unknown-node" });
    const exported = room.exportCanvas();
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.canvas.document.nodes).toEqual([]);
    expect(exported.canvas.nodeData.n1).toBeUndefined();
    expect(exported.canvas.assets).toEqual([]);
    expect(receipts.size).toBe(1);
  });

  it.each(["succeeded", "failed", "cancelled"] as const)("生成中删除节点后 %s 只归档并结算任务，不恢复节点", async (status) => {
    const { room, receipts } = await setupRoom();
    const archived: string[] = [];
    const projector = new CanvasTaskProjector({
      resolveRoom: async () => room, receipts, now: () => NOW,
      registerHistory: async entry => { archived.push(entry.runId); },
      registerFailure: async entry => { archived.push(entry.runId); }
    });
    const removed = await room.submit({
      protocolVersion: YJS_SYNC_PROTOCOL_VERSION,
      canvasId: CANVAS,
      commandId: "remove",
      baseRevision: room.currentRevision,
      actorId: "web",
      commands: [
        { type: "job.upsert", job: { id: "job-1", nodeId: "n1", taskId: "run-1", runId: "run-1", status: "running", updatedAt: NOW } },
        { type: "node.remove", nodeIds: ["n1"] }
      ]
    });
    expect(removed.ok).toBe(true);
    const terminal = record({ status, ...(status === "succeeded" ? {} : { output: undefined, error: "任务终止" }) });
    const outcome = await projector.project(terminal);
    expect(outcome).toEqual({ status: "skipped", reason: "unknown-node" });
    const exported = room.exportCanvas();
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    expect(exported.canvas.document.nodes).toEqual([]);
    expect(exported.canvas.nodeData.n1).toBeUndefined();
    expect(exported.canvas.assets).toEqual([]);
    expect(exported.canvas.jobs[0].status).toBe(status === "succeeded" ? "success" : "failed");
    expect(archived).toEqual(["run-1"]);
    expect(receipts.size).toBe(1);
    expect((await projector.project(terminal)).status).toBe("duplicate");
    expect(archived).toEqual(["run-1"]);
  });
});

describe("历史登记与 latest-run-wins 解耦（任务 2.1）", () => {
  it("旧 run 成功终态先登记历史，再被 latest-run-wins 跳过当前节点", async () => {
    const repository = new InMemoryYjsDocumentRepository();
    const room = new CanvasRoom({ canvasId: CANVAS, repository, now: () => NOW });
    await room.initialize({
      canvas: createEmptyWoohaa3ServerCanvas(CANVAS, NOW),
      roomEpoch: "epoch-1",
      createdAt: NOW
    });
    await room.submit({
      protocolVersion: YJS_SYNC_PROTOCOL_VERSION, canvasId: CANVAS, commandId: "seed", baseRevision: 0, actorId: "web",
      commands: [
        { type: "node.add", node: { id: "n1", type: "image", position: { x: 0, y: 0 } } },
        { type: "nodeData.patch", nodeId: "n1", value: { activeRunId: "run-2", taskStatus: "processing" } }
      ]
    });
    const registered: string[] = [];
    const projector = new CanvasTaskProjector({
      resolveRoom: async (canvasId) => (canvasId === CANVAS ? room : null),
      receipts: new InMemoryProjectionReceiptStore(),
      registerHistory: async (record) => { registered.push(`${record.runId}:${record.output?.mediaKind}`); },
      now: () => NOW
    });
    const outcome = await projector.project(record());
    expect(outcome.status).toBe("skipped");
    // 历史登记在 latest-run-wins 判定之前发生。
    expect(registered).toEqual(["run-1:image"]);
  });

  it("失败终态同样登记归档且与 latest-run-wins 解耦（change: 2026-10-12）", async () => {
    const { room } = await setupRoom();
    const failed: string[] = [];
    const projector = new CanvasTaskProjector({
      resolveRoom: async (canvasId) => (canvasId === CANVAS ? room : null),
      receipts: new InMemoryProjectionReceiptStore(),
      registerFailure: async (record) => { failed.push(`${record.runId}:${record.status}`); },
      now: () => NOW
    });
    const outcome = await projector.project(record({
      status: "cancelled",
      output: undefined,
      error: "用户取消"
    }));
    expect(outcome.status).toBe("projected");
    // 失败/取消归档在投影前登记。
    expect(failed).toEqual(["run-1:cancelled"]);
  });

  it("失败归档登记失败时不写 receipt，允许补偿重试", async () => {
    const { room } = await setupRoom();
    const receipts = new InMemoryProjectionReceiptStore();
    let calls = 0;
    const projector = new CanvasTaskProjector({
      resolveRoom: async (canvasId) => (canvasId === CANVAS ? room : null),
      receipts,
      registerFailure: async () => { calls += 1; throw new Error("store down"); },
      now: () => NOW
    });
    const outcome = await projector.project(record({ status: "failed", output: undefined, error: "x" }));
    expect(outcome.status).toBe("failed");
    expect(receipts.size).toBe(0);
    expect(calls).toBe(1);
  });
});

describe("幂等与补偿（任务 7.5 / 7.6）", () => {
  it("重复通知只投影一次（同一 commandId）", async () => {
    const { room, projector, receipts } = await setupRoom();
    const first = await projector.project(record());
    const second = await projector.project(record());
    expect(first.status).toBe("projected");
    expect(second.status).toBe("duplicate");

    const exported = room.exportCanvas();
    if (!exported.ok) return;
    // revision 只增加一次（seed=1 → 2）。
    expect(exported.canvas.revision).toBe(2);
    expect(receipts.size).toBe(1);
  });

  it("projectionCommandId 由 taskKey + status + terminalAt 确定性生成", () => {
    const a = projectionCommandId({ taskKey: "run-1", status: "succeeded", terminalAt: NOW });
    const b = projectionCommandId({ taskKey: "run-1", status: "succeeded", terminalAt: NOW });
    const c = projectionCommandId({ taskKey: "run-1", status: "failed", terminalAt: NOW });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("补偿扫描 reconcile 汇总 projection/duplicate/skipped/failed", async () => {
    const { projector } = await setupRoom();
    const summary = await projector.reconcile([
      record(),
      record(),
      record({ taskKey: "run-x", runId: "run-x", status: "failed", output: undefined, terminalAt: "t2" })
    ]);
    expect(summary.projected).toBe(1);
    expect(summary.duplicate).toBe(1);
    expect(summary.skipped).toBe(1);
    expect(summary.failed).toBe(0);
  });

  it("暂时失败不记 receipt，允许补偿重试", async () => {
    const { room, projector, repository, receipts } = await setupRoom();
    // 注入一次提交失败。
    repository.failNextCommit(new Error("数据库暂时不可用"));
    const failed = await projector.project(record());
    expect(failed.status).toBe("failed");
    expect(receipts.size).toBe(0);

    // 补偿重试成功（同一 projectionId）。
    const retry = await projector.project(record());
    expect(retry.status).toBe("projected");
    void room;
  });

  it("room 不存在时返回 failed（不吞掉）", async () => {
    const { projector } = await setupRoom();
    const outcome = await projector.project(record({ canvasId: "missing-canvas" }));
    expect(outcome.status).toBe("failed");
    if (outcome.status !== "failed") return;
    expect(outcome.code).toBe("room-not-found");
  });
});

describe("worker 记录解析（任务 7.2 / 7.3）", () => {
  it("完整 metadata 时解析成功", () => {
    const parsed = readExecutionRecord("run-1", {
      status: "succeeded",
      canvasId: CANVAS,
      nodeId: "n1",
      runId: "run-1",
      jobId: "job-1",
      output: { mediaKind: "text", text: "x" },
      updatedAt: NOW
    });
    expect(parsed?.taskKey).toBe("run-1");
    expect(parsed?.terminalAt).toBe(NOW);
    // worker 记录没带 modelKey：保持缺省，不猜测。
    expect(parsed?.modelKey).toBeUndefined();
  });

  it("worker 记录带 modelKey 时解析为溯源身份", () => {
    const parsed = readExecutionRecord("run-1", {
      status: "succeeded",
      canvasId: CANVAS,
      nodeId: "n1",
      runId: "run-1",
      jobId: "job-1",
      modelKey: "litellm:gpt-image-2",
      output: { mediaKind: "text", text: "x" },
      updatedAt: NOW
    });
    expect(parsed?.modelKey).toBe("litellm:gpt-image-2");
  });

  it("缺少业务关联字段时返回 null（不猜测）", () => {
    expect(readExecutionRecord("run-1", { status: "succeeded", canvasId: CANVAS })).toBeNull();
    expect(readExecutionRecord("run-1", { status: "unknown", canvasId: CANVAS, nodeId: "n", runId: "r", jobId: "j" })).toBeNull();
  });
});

describe("buildProjectionCommands 校验（任务 7.4）", () => {
  it("activeRunId 缺失时保守视为非当前 run", () => {
    const canvas = createEmptyWoohaa3ServerCanvas(CANVAS, NOW);
    const built = buildProjectionCommands({
      record: record(),
      currentCanvas: {
        ...canvas,
        document: { ...canvas.document, nodes: [{ id: "n1", type: "image", position: { x: 0, y: 0 } }] },
        nodeData: { n1: { taskStatus: "processing" } }
      }
    });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.reason).toBe("stale-run");
  });
});


describe("terminal archival when the authority room is unavailable", () => {
  it.each(["succeeded", "failed", "cancelled"] as const)("archives and settles %s before reporting a missing room", async status => {
    const calls: string[] = [];
    const projector = new CanvasTaskProjector({
      resolveRoom: async () => null,
      receipts: new InMemoryProjectionReceiptStore(),
      registerHistory: async item => { calls.push(`history:${item.jobId}`); },
      registerFailure: async item => { calls.push(`failure:${item.jobId}`); },
      onSettled: item => { calls.push(`settled:${item.jobId}`); }
    });
    expect(await projector.project(record({ status }))).toMatchObject({ status: "failed", code: "room-not-found" });
    expect(calls).toEqual([`${status === "succeeded" ? "history" : "failure"}:job-1`, "settled:job-1"]);
  });

  it.each([
    { exportCode: "not-found", expectedCode: "canvas-not-found", permanent: true },
    { exportCode: "temporarily-unavailable", expectedCode: "canvas-unavailable", permanent: undefined }
  ])("archives and settles before reporting $expectedCode", async ({ exportCode, expectedCode, permanent }) => {
    const calls: string[] = [];
    const room = { exportCanvas: () => ({ ok: false, code: exportCode, message: "unreadable" }) } as unknown as CanvasRoom;
    const projector = new CanvasTaskProjector({
      resolveRoom: async () => room,
      receipts: new InMemoryProjectionReceiptStore(),
      registerHistory: async () => { calls.push("history"); },
      onSettled: () => { calls.push("settled"); }
    });
    const outcome = await projector.project(record());
    expect(outcome).toMatchObject({ status: "failed", code: expectedCode });
    expect(outcome.status === "failed" ? outcome.permanent : undefined).toBe(permanent);
    expect(calls).toEqual(["history", "settled"]);
  });

  it.each(["resolve", "export"] as const)("archives and settles before rethrowing a %s error", async stage => {
    const calls: string[] = [];
    const error = new Error("authority temporarily unavailable");
    const room = { exportCanvas: () => { throw error; } } as unknown as CanvasRoom;
    const projector = new CanvasTaskProjector({
      resolveRoom: async () => { if (stage === "resolve") throw error; return room; },
      receipts: new InMemoryProjectionReceiptStore(),
      registerHistory: async () => { calls.push("history"); },
      onSettled: () => { calls.push("settled"); }
    });
    await expect(projector.project(record())).rejects.toBe(error);
    expect(calls).toEqual(["history", "settled"]);
  });

  it("keeps a failed archive retryable before the missing-room result and does not settle it", async () => {
    let settled = false;
    const receipts = new InMemoryProjectionReceiptStore();
    const projector = new CanvasTaskProjector({
      resolveRoom: async () => null,
      receipts,
      registerHistory: async () => { throw new Error("history store unavailable"); },
      onSettled: () => { settled = true; }
    });
    expect(await projector.project(record())).toMatchObject({ status: "failed", code: "history-register-failed" });
    expect(settled).toBe(false);
    expect(receipts.size).toBe(0);
  });

  it("音频分轨多产物投影为独立音频节点并自动成组连回源节点", async () => {
    const { room, projector } = await setupRoom();
    const track0: StoredAsset = {
      id: "asset-track-0",
      nodeId: "n1",
      title: "人声",
      mediaKind: "audio",
      source: "generated",
      status: "ready",
      url: `/api/media/generation-outputs/${"a".repeat(64)}.wav`,
      createdAt: NOW,
      metadata: { storageKey: `generation-outputs/${"a".repeat(64)}.wav`, checksum: "a".repeat(64), contentType: "audio/wav", size: 100 }
    };
    const track1: StoredAsset = {
      id: "asset-track-1",
      nodeId: "n1",
      title: "背景音乐",
      mediaKind: "audio",
      source: "generated",
      status: "ready",
      url: `/api/media/generation-outputs/${"b".repeat(64)}.wav`,
      createdAt: NOW,
      metadata: { storageKey: `generation-outputs/${"b".repeat(64)}.wav`, checksum: "b".repeat(64), contentType: "audio/wav", size: 120 }
    };
    const outcome = await projector.project(record({
      output: {
        mediaKind: "audio",
        asset: track0,
        assets: [track0, track1]
      }
    }));
    expect(outcome.status).toBe("projected");
    const exported = room.exportCanvas();
    if (!exported.ok) return;
    const audioNodes = exported.canvas.document.nodes.filter((n) => n.type === "audio");
    expect(audioNodes.map((n) => n.id)).toEqual(["audio-run-1-track-0", "audio-run-1-track-1"]);
    const group = exported.canvas.document.nodes.find((n) => n.id === "group-run-1-tracks");
    expect(group?.type).toBe("workflow-group-2d");
    expect(exported.canvas.nodeData["group-run-1-tracks"]?.title).toBe("音频分轨");
    expect(exported.canvas.document.edges.some((e) => e.source === "n1" && e.target === "group-run-1-tracks")).toBe(true);
    expect(exported.canvas.nodeData["n1"]?.outputAssetId).toBe("asset-track-0");
  });
});
