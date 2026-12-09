import { describe, expect, it } from "vitest";
import type { CanvasTaskInputBinding, ServerCanvas } from "@woohaa3/contracts";
import { resolveNodeReferenceInputs } from "./input-resolution.js";
import { resolveMentionsAndCompile } from "./mention-resolution.js";

const IMAGE_BINDINGS: CanvasTaskInputBinding[] = [
  {
    field: "urls",
    semantic: "reference-image",
    valueFormat: "reference",
    roles: ["reference_image"],
    mediaKinds: ["image"],
    mediaTypes: ["image/png", "image/jpeg", "image/webp"],
    maxItems: 4
  }
];

function canvasWithReference(contentType: string, storageKey: string): ServerCanvas {
  return {
    id: "canvas-1",
    title: "SVG Test",
    revision: 1,
    updatedAt: "2026-12-09T00:00:00.000Z",
    document: {
      nodes: [
        { id: "src-1", type: "image", position: { x: 0, y: 0 }, width: 320, height: 320 },
        { id: "dst-1", type: "image", position: { x: 400, y: 0 }, width: 320, height: 320 }
      ],
      edges: [{ id: "e-1", source: "src-1", target: "dst-1" }]
    },
    nodeData: {
      "src-1": { outputAssetId: "asset-src", resourceKind: "image", taskStatus: "successed" },
      "dst-1": {
        inputMapping: [{ slotId: "slot-1", sourceNodeId: "src-1", role: "reference_image", sortKey: "0" }]
      }
    },
    assets: [
      {
        id: "asset-src",
        title: contentType === "image/svg+xml" ? "矢量原件 (SVG)" : "栅格预览 (PNG)",
        mediaKind: "image",
        source: "generated",
        status: "ready",
        createdAt: "2026-12-09T00:00:00.000Z",
        url: `/api/media/${storageKey}`,
        metadata: {
          storageKey,
          checksum: "a".repeat(64),
          contentType,
          size: 128
        }
      }
    ],
    jobs: []
  } as unknown as ServerCanvas;
}

describe("SVG reference input rejection", () => {
  it("explicitly rejects image/svg+xml as reference input", () => {
    const canvas = canvasWithReference("image/svg+xml", `generation-outputs/${"a".repeat(64)}.svg`);
    const resolved = resolveNodeReferenceInputs({ canvas, nodeId: "dst-1", bindings: IMAGE_BINDINGS });
    expect(resolved.inputs).toEqual([]);
    expect(resolved.blockingReasons.some((reason) => reason.includes("SVG"))).toBe(true);

    const mention = resolveMentionsAndCompile({
      canvas,
      nodeId: "dst-1",
      authored: "重绘 {{input_image:slot-1:图片 1}}",
      bindings: IMAGE_BINDINGS,
      directInputs: [
        {
          assetId: "asset-src",
          role: "reference_image",
          storageKey: `generation-outputs/${"a".repeat(64)}.svg`,
          mediaType: "image/svg+xml",
          mediaKind: "image"
        }
      ]
    });
    expect(mention.kind).toBe("invalid-mention");
    if (mention.kind !== "ok") {
      expect(mention.message).toContain("SVG");
    }
  });

  it("allows companion PNG preview as reference input", () => {
    const canvas = canvasWithReference("image/png", `generation-outputs/${"b".repeat(64)}.png`);
    const resolved = resolveNodeReferenceInputs({ canvas, nodeId: "dst-1", bindings: IMAGE_BINDINGS });
    expect(resolved.blockingReasons).toEqual([]);
    expect(resolved.inputs).toHaveLength(1);
    expect(resolved.inputs[0]?.mediaType).toBe("image/png");
  });
});
