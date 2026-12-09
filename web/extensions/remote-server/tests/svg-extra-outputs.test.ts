import { describe, expect, it } from "vitest";
import { decodeTask } from "../src/backend/generation/protocol.js";

describe("remote-server extra_outputs decoding", () => {
  it("decodes SVG primary media and companion PNG extra_outputs", () => {
    const svgHash = "a".repeat(64);
    const pngHash = "b".repeat(64);
    const decoded = decodeTask({
      taskId: "task-1",
      state: "TASK_STATE_SUCCEEDED",
      media: {
        mediaKind: "image",
        storageKey: `generation-outputs/${svgHash}.svg`,
        mediaLocator: `media://server/canvas-1/media/generation-outputs/${svgHash}.svg`,
        contentType: "image/svg+xml",
        size: 512,
        checksum: svgHash,
        extraOutputs: [
          {
            mediaKind: "image",
            storageKey: `generation-outputs/${pngHash}.png`,
            mediaLocator: `media://server/canvas-1/media/generation-outputs/${pngHash}.png`,
            contentType: "image/png",
            size: 2048,
            checksum: pngHash
          }
        ]
      }
    });

    expect(decoded.state).toBe("succeeded");
    expect(decoded.media?.media.contentType).toBe("image/svg+xml");
    expect(decoded.media?.media.extraOutputs).toEqual([
      {
        storageKey: `generation-outputs/${pngHash}.png`,
        locator: `media://server/canvas-1/media/generation-outputs/${pngHash}.png`,
        contentType: "image/png",
        size: 2048,
        checksum: pngHash
      }
    ]);
  });
});
