import { describe, expect, it } from "vitest";
import {
  DEFAULT_SVG_DIMENSION,
  extensionForMediaType,
  isAllowedMediaType,
  isSvgBytes,
  parseSvgDimensions,
  SVG_MEDIA_TYPE,
  validateSvgBytes
} from "../index.js";

const encode = (text: string) => new TextEncoder().encode(text);

describe("SVG validation, sniffing and dimension parsing", () => {
  it("accepts layered SVG with live text, internal defs, style and embedded base64 PNG", () => {
    const svg = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Nano Banana 3 layered poster -->
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1024 1536" width="100%" height="100%">
  <defs>
    <linearGradient id="bg"><stop offset="0%" stop-color="#111"/></linearGradient>
    <style>@import url('https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@700');@import url('https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@700');.title { fill: url(#bg); font-family: sans-serif; }</style>
  </defs>
  <g id="backdrop">
    <image href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b0AAAAASUVORK5CYII=" width="1024" height="1536"/>
  </g>
  <g id="typography">
    <text x="80" y="200" class="title">Click on something = 2026</text>
  </g>
</svg>`;
    const bytes = encode(svg);
    expect(isSvgBytes(bytes)).toBe(true);
    expect(validateSvgBytes(bytes)).toEqual({
      ok: true,
      width: 1024,
      height: 1536,
      source: "viewBox"
    });
  });

  it("parses dimensions from width/height attributes when viewBox is absent and falls back to default", () => {
    expect(parseSvgDimensions('<svg xmlns="http://www.w3.org/2000/svg" width="640px" height="360px"></svg>')).toEqual({
      width: 640,
      height: 360,
      source: "attributes"
    });
    expect(parseSvgDimensions('<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%"/>')).toEqual({
      width: DEFAULT_SVG_DIMENSION,
      height: DEFAULT_SVG_DIMENSION,
      source: "default"
    });
  });

  it("rejects scripts, event handlers, entities, dangerous protocols and external URLs", () => {
    const cases: Array<{ svg: string; code: string }> = [
      { svg: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', code: "unsafe-svg-element" },
      { svg: '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>x</div></foreignObject></svg>', code: "unsafe-svg-element" },
      { svg: '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>', code: "unsafe-svg-attribute" },
      { svg: '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>', code: "unsafe-svg-entity" },
      { svg: '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect width="10" height="10"/></a></svg>', code: "unsafe-svg-protocol" },
      { svg: '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="/></svg>', code: "unsafe-svg-protocol" },
      { svg: '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/a.png"/></svg>', code: "unsafe-svg-external-reference" },
      { svg: '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://example.com/a.css");</style></svg>', code: "unsafe-svg-external-reference" },
      { svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill: url(https://example.com/x.png)"/></svg>', code: "unsafe-svg-external-reference" },
      { svg: '<svg xmlns="http://www.w3.org/2000/svg"><set attributeName="href" to="javascript:alert(1)"/></svg>', code: "unsafe-svg-protocol" },
      { svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect/>', code: "invalid-svg-structure" },
      { svg: '<html><body>not svg</body></html>', code: "invalid-svg-structure" }
    ];

    for (const item of cases) {
      const result = validateSvgBytes(encode(item.svg));
      expect(result.ok, item.svg).toBe(false);
      if (!result.ok) {
        expect(result.code, item.svg).toBe(item.code);
      }
    }
  });

  it("allows image/svg+xml in media whitelist and maps extension to svg", () => {
    expect(isAllowedMediaType(SVG_MEDIA_TYPE)).toBe(true);
    expect(extensionForMediaType(SVG_MEDIA_TYPE)).toBe("svg");
  });
});
