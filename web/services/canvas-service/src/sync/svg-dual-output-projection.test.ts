import { describe, expect, it } from "vitest";
import type { ServerCanvas, StoredAsset } from "@woohaa3/contracts";
import { buildProjectionCommands, type PptaskExecutionRecord } from "./task-projector.js";

function baseCanvas(): ServerCanvas {
  return {
    id: "canvas-svg",
    title: "SVG Dual Output",
    revision: 1,
    updatedAt: "2026-12-09T00:00:00.000Z",
    document: {
      nodes: [{ id: "node-1", type: "image", position: { x: 100, y: 120 }, width: 320, height: 320, zIndex: 2 }],
      edges: []
    },
    nodeData: {
      "node-1": { activeRunId: "run-svg-1", taskStatus: "processing" }
    },
    assets: [],
    jobs: []
  } as unknown as ServerCanvas;
}

describe("SVG + companion PNG dual-output projection", () => {
  it("projects primary SVG + companion PNG into a '矢量与预览' group while keeping source node on SVG", () => {
    const svgAsset: StoredAsset = {
      id: "asset-run-svg-1",
      title: "矢量原件 (SVG)",
      mediaKind: "image",
      source: "generated",
      status: "ready",
      createdAt: "2026-12-09T00:00:00.000Z",
      url: `/api/media/generation-outputs/${"a".repeat(64)}.svg`,
      metadata: {
        storageKey: `generation-outputs/${"a".repeat(64)}.svg`,
        checksum: "a".repeat(64),
        contentType: "image/svg+xml",
        size: 512
      }
    };
    const pngAsset: StoredAsset = {
      id: "asset-run-svg-1-1",
      title: "栅格预览 (PNG)",
      mediaKind: "image",
      source: "generated",
      status: "ready",
      createdAt: "2026-12-09T00:00:00.000Z",
      url: `/api/media/generation-outputs/${"b".repeat(64)}.png`,
      metadata: {
        storageKey: `generation-outputs/${"b".repeat(64)}.png`,
        checksum: "b".repeat(64),
        contentType: "image/png",
        size: 2048
      }
    };
    const record: PptaskExecutionRecord = {
      canvasId: "canvas-svg",
      nodeId: "node-1",
      runId: "run-svg-1",
      jobId: "job-run-svg-1",
      taskKey: "task-svg-1",
      status: "succeeded",
      terminalAt: "2026-12-09T00:00:01.000Z",
      output: {
        mediaKind: "image",
        asset: svgAsset,
        assets: [svgAsset, pngAsset]
      }
    };

    const result = buildProjectionCommands({ record, currentCanvas: baseCanvas() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const groupAdd = result.commands.find(
      (cmd) => cmd.type === "node.add" && cmd.node.type === "workflow-group-2d"
    );
    expect(groupAdd).toBeDefined();
    if (groupAdd?.type === "node.add") {
      expect((groupAdd.nodeData as { title?: string }).title).toBe("矢量与预览");
    }

    const memberAdds = result.commands.filter(
      (cmd) => cmd.type === "node.add" && cmd.node.type === "image"
    );
    expect(memberAdds).toHaveLength(2);
    expect(memberAdds.map((cmd) => (cmd.type === "node.add" ? (cmd.nodeData as { title?: string }).title : ""))).toEqual([
      "矢量原件 (SVG)",
      "栅格预览 (PNG)"
    ]);

    const sourcePatch = result.commands.find(
      (cmd) => cmd.type === "nodeData.patch" && cmd.nodeId === "node-1"
    );
    expect(sourcePatch).toBeDefined();
    if (sourcePatch?.type === "nodeData.patch") {
      expect((sourcePatch.value as { outputAssetId?: string }).outputAssetId).toBe("asset-run-svg-1");
    }
  });
});
