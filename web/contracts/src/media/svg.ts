/**
 * SVG（`image/svg+xml`）识别、安全校验与固有尺寸解析纯函数。
 *
 * 无 DOM/Node 依赖，供 contracts、Media Service、Task Service、Canvas Service 与前端共用。
 * 安全策略为 fail-closed：拒绝脚本、事件属性、危险协议、实体扩展与外部网络资源，
 * 允许文档内锚点引用与安全的内嵌 Base64 位图图层（兼容 Nano Banana 3 分层 SVG）。
 */

export const SVG_MEDIA_TYPE = "image/svg+xml" as const;
export const DEFAULT_SVG_DIMENSION = 1024;
export const MAX_SVG_DIMENSION = 32768;
export const MAX_SVG_BYTES = 32 * 1024 * 1024;

export type SvgValidationErrorCode =
  | "empty-svg"
  | "svg-too-large"
  | "invalid-utf8"
  | "invalid-svg-structure"
  | "unsafe-svg-entity"
  | "unsafe-svg-element"
  | "unsafe-svg-attribute"
  | "unsafe-svg-protocol"
  | "unsafe-svg-external-reference";

export type SvgDimensions = {
  width: number;
  height: number;
  source: "viewBox" | "attributes" | "default";
};

export type SvgValidationResult =
  | ({ ok: true } & SvgDimensions)
  | { ok: false; code: SvgValidationErrorCode; message: string };

const PROLOGUE_SCAN_LIMIT = 4096;

const FORBIDDEN_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "applet",
  "handler",
  "base",
  "meta",
  "link"
]);

const RESOURCE_ATTR_NAMES = new Set(["href", "xlink:href", "src", "action", "formaction", "from", "to", "values"]);

const SAFE_DATA_IMAGE_PATTERN = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[a-z0-9+/=\s]+$/i;
const SAFE_FONT_CSS_URL_PATTERN = /^https:\/\/fonts\.(?:googleapis|gstatic)\.com\/[^\s"'()<>]+$/i;
const DANGEROUS_PROTOCOL_PATTERN = /^(?:javascript|vbscript):|^data:(?:text\/html|image\/svg\+xml|application\/)/i;
const EXTERNAL_URL_PATTERN = /^(?:https?:|file:|ftp:|\/\/)/i;

/**
 * 按字节前缀判断是否为 SVG 文档（跳过 UTF-8 BOM、空白、XML 声明、注释与 DOCTYPE）。
 * 仅用于快速嗅探，不替代 {@link validateSvgBytes} 的完整安全校验。
 */
export function isSvgBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const limit = Math.min(bytes.length, PROLOGUE_SCAN_LIMIT);
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return false;
  }
  let head: string;
  try {
    head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, limit));
  } catch {
    return false;
  }
  const offset = skipXmlPrologue(head);
  if (offset < 0) return false;
  return /^<svg(?=[\s>/])/i.test(head.slice(offset));
}

/**
 * 严格校验 SVG 字节的合法性与安全性，并返回固有尺寸。
 */
export function validateSvgBytes(
  bytes: Uint8Array,
  options?: { maxBytes?: number }
): SvgValidationResult {
  if (bytes.byteLength === 0) {
    return { ok: false, code: "empty-svg", message: "SVG 内容为空" };
  }
  const maxBytes = options?.maxBytes ?? MAX_SVG_BYTES;
  if (bytes.byteLength > maxBytes) {
    return { ok: false, code: "svg-too-large", message: `SVG 内容超过上限（${bytes.byteLength} > ${maxBytes}）` };
  }
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] === 0) {
      return { ok: false, code: "invalid-utf8", message: "SVG 包含非法空字节" };
    }
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, code: "invalid-utf8", message: "SVG 不是合法的 UTF-8 文本" };
  }

  // 拒绝 XML 实体定义（防 Billion Laughs / XXE）。
  if (/<!\s*ENTITY\b/i.test(text)) {
    return { ok: false, code: "unsafe-svg-entity", message: "SVG 不允许包含 XML 实体定义（<!ENTITY）" };
  }

  // 确认根元素为 <svg ...> 且正确闭合（或自闭合），不允许根外混入其他元素。
  const rootStart = skipXmlPrologue(text);
  if (rootStart < 0 || !/^<svg(?=[\s>/])/i.test(text.slice(rootStart))) {
    return { ok: false, code: "invalid-svg-structure", message: "SVG 必须以合法的 <svg> 根元素开始" };
  }

  const rootTagEnd = findTagEnd(text, rootStart);
  if (rootTagEnd < 0) {
    return { ok: false, code: "invalid-svg-structure", message: "SVG 根标签未闭合" };
  }
  const rootOpenTag = text.slice(rootStart, rootTagEnd + 1);
  const selfClosingRoot = rootOpenTag.endsWith("/>");
  if (!selfClosingRoot) {
    const closingMatch = /<\/\s*svg\s*>/gi;
    let lastCloseEnd = -1;
    let match: RegExpExecArray | null;
    while ((match = closingMatch.exec(text)) !== null) {
      lastCloseEnd = match.index + match[0].length;
    }
    if (lastCloseEnd < 0) {
      return { ok: false, code: "invalid-svg-structure", message: "SVG 缺少 </svg> 结束标签" };
    }
    const trailing = stripCommentsAndWhitespace(text.slice(lastCloseEnd));
    if (trailing !== "") {
      return { ok: false, code: "invalid-svg-structure", message: "SVG 根元素外部存在非法内容" };
    }
  } else {
    const trailing = stripCommentsAndWhitespace(text.slice(rootTagEnd + 1));
    if (trailing !== "") {
      return { ok: false, code: "invalid-svg-structure", message: "SVG 根元素外部存在非法内容" };
    }
  }

  // 逐标签扫描（跳过注释与 CDATA 外部文本，避免 <text> 正文误报）。
  const scanError = scanSvgMarkup(text);
  if (scanError) return scanError;

  const dimensions = parseSvgDimensionsFromOpenTag(rootOpenTag);
  return { ok: true, ...dimensions };
}

/**
 * 从 SVG 文本中解析固有尺寸（优先 viewBox，其次 width/height 属性，最后回退 1024×1024）。
 */
export function parseSvgDimensions(svgText: string): SvgDimensions {
  const rootStart = skipXmlPrologue(svgText);
  if (rootStart < 0 || !/^<svg(?=[\s>/])/i.test(svgText.slice(rootStart))) {
    return { width: DEFAULT_SVG_DIMENSION, height: DEFAULT_SVG_DIMENSION, source: "default" };
  }
  const rootTagEnd = findTagEnd(svgText, rootStart);
  if (rootTagEnd < 0) {
    return { width: DEFAULT_SVG_DIMENSION, height: DEFAULT_SVG_DIMENSION, source: "default" };
  }
  return parseSvgDimensionsFromOpenTag(svgText.slice(rootStart, rootTagEnd + 1));
}

function parseSvgDimensionsFromOpenTag(openTag: string): SvgDimensions {
  const attrs = parseTagAttributes(openTag);
  const viewBox = attrs.get("viewbox");
  if (viewBox) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map((part) => Number(part));
    if (parts.length === 4) {
      const width = parts[2];
      const height = parts[3];
      if (isPositiveFinite(width) && isPositiveFinite(height)) {
        return {
          width: clampDimension(width),
          height: clampDimension(height),
          source: "viewBox"
        };
      }
    }
  }

  const attrWidth = parseCssLength(attrs.get("width"));
  const attrHeight = parseCssLength(attrs.get("height"));
  if (attrWidth !== null && attrHeight !== null) {
    return {
      width: clampDimension(attrWidth),
      height: clampDimension(attrHeight),
      source: "attributes"
    };
  }

  return { width: DEFAULT_SVG_DIMENSION, height: DEFAULT_SVG_DIMENSION, source: "default" };
}

function scanSvgMarkup(text: string): { ok: false; code: SvgValidationErrorCode; message: string } | null {
  let cursor = 0;
  let inStyle = false;
  let styleStart = -1;

  while (cursor < text.length) {
    const lt = text.indexOf("<", cursor);
    if (lt < 0) break;

    if (inStyle) {
      const styleClose = text.slice(lt).match(/^<\/\s*(?:[a-z0-9_-]+:)?style\s*>/i);
      if (styleClose) {
        const cssError = validateCssContent(text.slice(styleStart, lt));
        if (cssError) return cssError;
        inStyle = false;
        cursor = lt + styleClose[0].length;
        continue;
      }
      cursor = lt + 1;
      continue;
    }

    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      if (end < 0) {
        return { ok: false, code: "invalid-svg-structure", message: "SVG 注释未闭合" };
      }
      cursor = end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt + 9);
      if (end < 0) {
        return { ok: false, code: "invalid-svg-structure", message: "SVG CDATA 段未闭合" };
      }
      const cdata = text.slice(lt + 9, end);
      if (/<script\b/i.test(cdata)) {
        return { ok: false, code: "unsafe-svg-element", message: "SVG 不允许包含脚本内容" };
      }
      cursor = end + 3;
      continue;
    }
    if (text.startsWith("<?", lt)) {
      const end = text.indexOf("?>", lt + 2);
      if (end < 0) {
        return { ok: false, code: "invalid-svg-structure", message: "SVG XML 处理指令未闭合" };
      }
      const pi = text.slice(lt + 2, end);
      if (/^xml-stylesheet\b/i.test(pi.trim())) {
        return { ok: false, code: "unsafe-svg-external-reference", message: "SVG 不允许引用外部样式表指令" };
      }
      cursor = end + 2;
      continue;
    }
    if (text.startsWith("<!", lt)) {
      const end = findTagEnd(text, lt);
      if (end < 0) {
        return { ok: false, code: "invalid-svg-structure", message: "SVG 声明未闭合" };
      }
      cursor = end + 1;
      continue;
    }

    const tagEnd = findTagEnd(text, lt);
    if (tagEnd < 0) {
      return { ok: false, code: "invalid-svg-structure", message: "SVG 标签未闭合" };
    }
    const rawTag = text.slice(lt, tagEnd + 1);
    const nameMatch = /^<\s*\/?\s*(?:[a-z0-9_-]+:)?([a-z0-9_-]+)/i.exec(rawTag);
    if (nameMatch) {
      const tagName = nameMatch[1]!.toLowerCase();
      if (FORBIDDEN_ELEMENTS.has(tagName)) {
        return {
          ok: false,
          code: "unsafe-svg-element",
          message: `SVG 包含不允许的元素：<${tagName}>`
        };
      }
      const isClosing = /^<\s*\//.test(rawTag);
      const isSelfClosing = rawTag.endsWith("/>");
      if (!isClosing) {
        const attrError = validateTagAttributes(rawTag, tagName);
        if (attrError) return attrError;
        if (tagName === "style" && !isSelfClosing) {
          inStyle = true;
          styleStart = tagEnd + 1;
        }
      }
    }
    cursor = tagEnd + 1;
  }

  if (inStyle) {
    return { ok: false, code: "invalid-svg-structure", message: "SVG <style> 标签未闭合" };
  }
  return null;
}

function validateTagAttributes(
  rawTag: string,
  tagName: string
): { ok: false; code: SvgValidationErrorCode; message: string } | null {
  const attrs = parseTagAttributes(rawTag);
  const animatedAttr = attrs.get("attributename")?.trim().toLowerCase();
  const isAnimationTag = tagName === "set" || tagName === "animate" || tagName === "animatemotion" || tagName === "animatetransform";

  for (const [name, rawValue] of attrs.entries()) {
    if (/^on[a-z]+$/i.test(name)) {
      return {
        ok: false,
        code: "unsafe-svg-attribute",
        message: `SVG 不允许包含事件属性：${name}`
      };
    }

    // XML 命名空间声明（如 xmlns="http://www.w3.org/2000/svg"）属于标准声明，不是外部资源请求。
    if (name === "xmlns" || name.startsWith("xmlns:")) continue;

    const decoded = decodeBasicXmlEntities(rawValue).trim();
    const compact = decoded.replace(/[\u0000-\u0020]+/g, "");

    if (DANGEROUS_PROTOCOL_PATTERN.test(compact)) {
      return {
        ok: false,
        code: "unsafe-svg-protocol",
        message: `SVG 属性 ${name} 包含不允许的协议`
      };
    }

    if (name === "style") {
      const cssError = validateCssContent(decoded);
      if (cssError) return cssError;
      continue;
    }

    const isHrefAnimation = isAnimationTag && (animatedAttr === "href" || animatedAttr === "xlink:href");
    if (RESOURCE_ATTR_NAMES.has(name) && (name !== "from" && name !== "to" && name !== "values" || isHrefAnimation)) {
      const refError = validateResourceReference(decoded, name);
      if (refError) return refError;
    }

    // 常规属性里的 url(...)（例如 fill="url(#grad)" / filter="url(#shadow)"）：只允许文档内锚点。
    if (/url\s*\(/i.test(decoded)) {
      const cssError = validateCssUrls(decoded);
      if (cssError) return cssError;
    }
  }
  return null;
}

function validateResourceReference(
  value: string,
  attrName: string
): { ok: false; code: SvgValidationErrorCode; message: string } | null {
  if (value === "" || value.startsWith("#")) return null;
  const compact = value.replace(/[\u0000-\u0020]+/g, "");
  if (DANGEROUS_PROTOCOL_PATTERN.test(compact)) {
    return {
      ok: false,
      code: "unsafe-svg-protocol",
      message: `SVG 属性 ${attrName} 包含不允许的协议`
    };
  }
  if (/^data:/i.test(compact)) {
    if (SAFE_DATA_IMAGE_PATTERN.test(value.trim())) return null;
    return {
      ok: false,
      code: "unsafe-svg-protocol",
      message: `SVG 属性 ${attrName} 仅允许安全位图 data:image/* 内嵌数据`
    };
  }
  if (EXTERNAL_URL_PATTERN.test(compact) || value.includes("://") || value.startsWith("//")) {
    return {
      ok: false,
      code: "unsafe-svg-external-reference",
      message: `SVG 属性 ${attrName} 不允许引用外部网络资源`
    };
  }
  // 相对路径外部文件同样不允许，避免解析为同源任意路径或污染 Canvas。
  return {
    ok: false,
    code: "unsafe-svg-external-reference",
    message: `SVG 属性 ${attrName} 仅允许文档内锚点或内嵌位图`
  };
}

function validateCssContent(css: string): { ok: false; code: SvgValidationErrorCode; message: string } | null {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  // 允许受控的 Google Fonts @import（Nano Banana 3 分层 SVG 用于保留活文字字体声明）；
  // 其余任意外部 @import 仍严格拒绝。
  const importPattern = /@import\s+(?:url\(\s*(['"]?)([^)'"]*)\1\s*\)|(['"])([^'"]*)\3)[^;]*;?/gi;
  let match: RegExpExecArray | null;
  let remaining = withoutComments;
  while ((match = importPattern.exec(withoutComments)) !== null) {
    const target = decodeBasicXmlEntities((match[2] ?? match[4] ?? "")).trim();
    if (!SAFE_FONT_CSS_URL_PATTERN.test(target)) {
      return {
        ok: false,
        code: "unsafe-svg-external-reference",
        message: "SVG 样式不允许使用 @import 引用外部资源"
      };
    }
  }
  remaining = withoutComments.replace(importPattern, "");
  if (/@import\b/i.test(remaining)) {
    return {
      ok: false,
      code: "unsafe-svg-external-reference",
      message: "SVG 样式不允许使用 @import 引用外部资源"
    };
  }
  if (/expression\s*\(|behavior\s*:|-moz-binding\s*:/i.test(withoutComments)) {
    return {
      ok: false,
      code: "unsafe-svg-attribute",
      message: "SVG 样式包含不允许的脚本表达式"
    };
  }
  return validateCssUrls(withoutComments, true);
}

function validateCssUrls(
  css: string,
  allowSafeFontUrls = false
): { ok: false; code: SvgValidationErrorCode; message: string } | null {
  const urlPattern = /url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi;
  let match: RegExpExecArray | null;
  while ((match = urlPattern.exec(css)) !== null) {
    const target = decodeBasicXmlEntities(match[2] ?? "").trim();
    if (target === "" || target.startsWith("#")) continue;
    const compact = target.replace(/[\u0000-\u0020]+/g, "");
    if (DANGEROUS_PROTOCOL_PATTERN.test(compact)) {
      return {
        ok: false,
        code: "unsafe-svg-protocol",
        message: "SVG 样式 url() 包含不允许的协议"
      };
    }
    if (/^data:/i.test(compact) && SAFE_DATA_IMAGE_PATTERN.test(target)) continue;
    if (allowSafeFontUrls && SAFE_FONT_CSS_URL_PATTERN.test(target)) continue;
    return {
      ok: false,
      code: "unsafe-svg-external-reference",
      message: "SVG 样式 url() 不允许引用外部资源"
    };
  }
  return null;
}

function parseTagAttributes(rawTag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const startMatch = /^<\s*(?:[a-z0-9_-]+:)?[a-z0-9_-]+/i.exec(rawTag);
  if (!startMatch) return attrs;
  let i = startMatch[0].length;
  const end = rawTag.endsWith("/>") ? rawTag.length - 2 : rawTag.length - 1;

  while (i < end) {
    while (i < end && /\s/.test(rawTag[i]!)) i += 1;
    if (i >= end) break;
    const nameStart = i;
    while (i < end && !/[\s=/>]/.test(rawTag[i]!)) i += 1;
    const name = rawTag.slice(nameStart, i).toLowerCase();
    if (!name) break;
    while (i < end && /\s/.test(rawTag[i]!)) i += 1;
    if (rawTag[i] !== "=") {
      attrs.set(name, "");
      continue;
    }
    i += 1;
    while (i < end && /\s/.test(rawTag[i]!)) i += 1;
    if (i >= end) {
      attrs.set(name, "");
      break;
    }
    const quote = rawTag[i];
    if (quote === '"' || quote === "'") {
      i += 1;
      const valStart = i;
      while (i < end && rawTag[i] !== quote) i += 1;
      attrs.set(name, rawTag.slice(valStart, i));
      if (i < end) i += 1;
    } else {
      const valStart = i;
      while (i < end && !/[\s>]/.test(rawTag[i]!)) i += 1;
      attrs.set(name, rawTag.slice(valStart, i));
    }
  }
  return attrs;
}

function skipXmlPrologue(text: string): number {
  let i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i += 1;
    if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      if (end < 0) return -1;
      i = end + 2;
      continue;
    }
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end < 0) return -1;
      i = end + 3;
      continue;
    }
    if (/^<!\s*DOCTYPE\b/i.test(text.slice(i))) {
      const end = findDoctypeEnd(text, i);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    return i;
  }
  return -1;
}

function findDoctypeEnd(text: string, start: number): number {
  let inBrackets = false;
  let quote: string | null = null;
  for (let i = start + 2; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      inBrackets = true;
    } else if (ch === "]") {
      inBrackets = false;
    } else if (ch === ">" && !inBrackets) {
      return i;
    }
  }
  return -1;
}

function findTagEnd(text: string, start: number): number {
  let quote: string | null = null;
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function stripCommentsAndWhitespace(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, "").trim();
}

function decodeBasicXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeFromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec: string) => safeFromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function safeFromCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

function parseCssLength(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*(px|pt|pc|in|cm|mm)?$/i.exec(trimmed);
  if (!match) return null;
  const value = Number(match[1]);
  if (!isPositiveFinite(value)) return null;
  const unit = (match[2] ?? "px").toLowerCase();
  switch (unit) {
    case "px":
      return value;
    case "pt":
      return value * (96 / 72);
    case "pc":
      return value * 16;
    case "in":
      return value * 96;
    case "cm":
      return value * (96 / 2.54);
    case "mm":
      return value * (96 / 25.4);
    default:
      return null;
  }
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function clampDimension(value: number): number {
  return Math.max(1, Math.min(MAX_SVG_DIMENSION, Math.round(value)));
}
