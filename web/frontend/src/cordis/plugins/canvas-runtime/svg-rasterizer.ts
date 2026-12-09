/**
 * 浏览器/WebView 侧受控沙箱 SVG 栅格化器。
 *
 * 将已安全校验的 `image/svg+xml` 字节经无脚本离屏 `<img>` 与 Canvas 栅格化为有界 RGBA8 或 PNG，
 * 避免在无系统字体的 Rust `media-image` WASM 中丢失 `<text>` 排版，也不膨胀 WASM 体积。
 */
import { validateSvgBytes } from "@woohaa3/contracts";
import type { ImageJob, ImageResult } from "./image-worker/protocol.js";

const MAX_EDGE = 2048;
const MAX_PIXELS = 8192 * 8192;

export type RasterizeSvgOptions = {
  encoded?: boolean;
  region?: ImageJob["region"];
  signal?: AbortSignal;
};

/**
 * 在内存渲染副本中为 `<svg>` 根标签补齐/覆写显式像素 `width`/`height` 与 `viewBox`，
 * 防止浏览器对缺省宽高的 SVG 按 300×150 栅格化，也不修改落盘原件。
 */
export function prepareSvgForRasterization(
  svgText: string,
  targetWidth: number,
  targetHeight: number,
  sourceWidth: number,
  sourceHeight: number
): string {
  const rootMatch = /<svg(?=[\s>/])[^>]*>/i.exec(svgText);
  if (!rootMatch || rootMatch.index === undefined) return svgText;
  const openTag = rootMatch[0];
  const selfClosing = openTag.endsWith("/>");
  const inner = openTag.slice(4, selfClosing ? -2 : -1);
  const hasViewBox = /\bviewBox\s*=/i.test(inner);
  const stripped = inner
    .replace(/\s+\bwidth\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s+\bheight\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  const viewBoxAttr = hasViewBox ? "" : ` viewBox="0 0 ${sourceWidth} ${sourceHeight}"`;
  const nextOpenTag = `<svg${stripped}${viewBoxAttr} width="${targetWidth}" height="${targetHeight}"${selfClosing ? "/>" : ">"}`;
  const resized = svgText.slice(0, rootMatch.index) + nextOpenTag + svgText.slice(rootMatch.index + openTag.length);
  // 内存栅格化副本去掉外链 @import（浏览器 <img> 原本也会忽略外链，且落盘原件保持完整）。
  return resized.replace(/@import\s+(?:url\([^)]*\)|'[^']*'|"[^"]*")[^;]*;?/gi, "");
}

export function computeSvgRasterSize(
  sourceWidth: number,
  sourceHeight: number,
  maxEdge: number
): { width: number; height: number } {
  const clampedEdge = Math.max(1, Math.min(MAX_EDGE, Math.round(maxEdge)));
  const longest = Math.max(1, sourceWidth, sourceHeight);
  const scale = clampedEdge / longest;
  let width = Math.max(1, Math.round(sourceWidth * scale));
  let height = Math.max(1, Math.round(sourceHeight * scale));
  if (width * height > MAX_PIXELS) {
    const down = Math.sqrt(MAX_PIXELS / (width * height));
    width = Math.max(1, Math.floor(width * down));
    height = Math.max(1, Math.floor(height * down));
  }
  return { width, height };
}

export async function rasterizeSvgBytes(
  bytes: Uint8Array,
  maxEdge: number,
  options: RasterizeSvgOptions = {}
): Promise<ImageResult> {
  if (options.signal?.aborted) throw new Error("image-cancelled");
  const validated = validateSvgBytes(bytes);
  if (!validated.ok) {
    throw new Error(`decode-failed: ${validated.code}`);
  }
  const { width, height } = computeSvgRasterSize(validated.width, validated.height, maxEdge);
  const svgText = new TextDecoder("utf-8").decode(bytes);
  const renderSvg = prepareSvgForRasterization(svgText, width, height, validated.width, validated.height);

  const image = await loadSvgImage(renderSvg, options.signal);
  if (options.signal?.aborted) throw new Error("image-cancelled");

  const { canvas, ctx } = createCanvas2d(width, height);
  ctx.clearRect(0, 0, width, height);
  ctx.drawImage(image, 0, 0, width, height);

  if (options.encoded) {
    const png = await canvasToPngBytes(canvas);
    return {
      width,
      height,
      sourceWidth: validated.width,
      sourceHeight: validated.height,
      pixels: new Uint8Array(0),
      png,
      memoryBytes: 0,
      mode: "single",
      computeThreads: 0
    };
  }

  const region = options.region;
  if (region) {
    if (
      region.width <= 0 ||
      region.height <= 0 ||
      region.width > 512 ||
      region.height > 512 ||
      region.x < 0 ||
      region.y < 0 ||
      region.x + region.width > width ||
      region.y + region.height > height
    ) {
      throw new Error("pixel-region-limit");
    }
    const data = ctx.getImageData(region.x, region.y, region.width, region.height).data;
    return {
      width: region.width,
      height: region.height,
      sourceWidth: validated.width,
      sourceHeight: validated.height,
      pixels: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      memoryBytes: 0,
      mode: "single",
      computeThreads: 0
    };
  }

  const data = ctx.getImageData(0, 0, width, height).data;
  return {
    width,
    height,
    sourceWidth: validated.width,
    sourceHeight: validated.height,
    pixels: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    memoryBytes: 0,
    mode: "single",
    computeThreads: 0
  };
}

async function loadSvgImage(svgText: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  if (typeof Image === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new Error("decode-failed: svg-renderer-unavailable");
  }
  const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("image-cancelled"));
        return;
      }
      const img = new Image();
      img.decoding = "async";
      const cleanup = () => {
        img.onload = null;
        img.onerror = null;
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        img.src = "";
        reject(new Error("image-cancelled"));
      };
      img.onload = () => {
        cleanup();
        resolve(img);
      };
      img.onerror = () => {
        cleanup();
        reject(new Error("decode-failed: svg-load-error"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      img.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function createCanvas2d(width: number, height: number): {
  canvas: HTMLCanvasElement | OffscreenCanvas;
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
} {
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("decode-failed: canvas-2d-unavailable");
    return { canvas, ctx };
  }
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("decode-failed: canvas-2d-unavailable");
    return { canvas, ctx };
  }
  throw new Error("decode-failed: canvas-2d-unavailable");
}

async function canvasToPngBytes(canvas: HTMLCanvasElement | OffscreenCanvas): Promise<Uint8Array> {
  if ("convertToBlob" in canvas && typeof canvas.convertToBlob === "function") {
    const blob = await canvas.convertToBlob({ type: "image/png" });
    return new Uint8Array(await blob.arrayBuffer());
  }
  const htmlCanvas = canvas as HTMLCanvasElement;
  const blob = await new Promise<Blob | null>((resolve) => htmlCanvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("decode-failed: svg-png-encode-failed");
  return new Uint8Array(await blob.arrayBuffer());
}
