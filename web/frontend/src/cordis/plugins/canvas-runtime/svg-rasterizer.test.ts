import { describe, expect, it } from "vitest";
import { computeSvgRasterSize, prepareSvgForRasterization, rasterizeSvgBytes } from "./svg-rasterizer.js";

describe("svg-rasterizer", () => {
  it("computes scaled raster dimensions including vector upscaling up to maxEdge", () => {
    expect(computeSvgRasterSize(512, 256, 2048)).toEqual({ width: 2048, height: 1024 });
    expect(computeSvgRasterSize(1024, 1536, 512)).toEqual({ width: 341, height: 512 });
    expect(computeSvgRasterSize(100, 100, 9999)).toEqual({ width: 2048, height: 2048 });
  });

  it("injects explicit pixel width/height and preserves or synthesizes viewBox in memory copy", () => {
    const withViewBox = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 256" width="100%" height="100%"><rect/></svg>';
    const prepared = prepareSvgForRasterization(withViewBox, 1024, 512, 512, 256);
    expect(prepared).toContain('viewBox="0 0 512 256"');
    expect(prepared).toContain('width="1024"');
    expect(prepared).toContain('height="512"');
    expect(prepared).not.toContain('width="100%"');

    const withoutViewBox = '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="50" cy="50" r="40"/></svg>';
    const preparedNoVb = prepareSvgForRasterization(withoutViewBox, 512, 512, 1024, 1024);
    expect(preparedNoVb).toContain('viewBox="0 0 1024 1024"');
    expect(preparedNoVb).toContain('width="512"');
    expect(preparedNoVb).toContain('height="512"');
  });

  it("rejects unsafe SVG bytes before attempting DOM rendering", async () => {
    const unsafe = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    await expect(rasterizeSvgBytes(unsafe, 512)).rejects.toThrow("decode-failed: unsafe-svg-element");
  });
});
