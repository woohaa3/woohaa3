import { describe, expect, it, vi } from "vitest";
import { discoverAiStudioModels, isAiStudioImageModelId, parseAiStudioModelsPage } from "../src/discovery.js";

describe("Google AI Studio 模型发现与对账", () => {
  it("只筛出生图模型，排除文本模型与已下线的 Imagen", () => {
    const known = new Set(["gemini-nano-banana-3", "gemini-3.1-flash-image"]);
    expect(isAiStudioImageModelId("gemini-nano-banana-3", known)).toBe(true);
    expect(isAiStudioImageModelId("gemini-nano-banana-4", known)).toBe(true);
    expect(isAiStudioImageModelId("gemini-3.1-flash-image", known)).toBe(true);
    expect(isAiStudioImageModelId("gemini-3.8-flash", known)).toBe(false);
    expect(isAiStudioImageModelId("imagen-3.0-generate-002", known)).toBe(false);

    const parsed = parseAiStudioModelsPage(
      {
        models: [
          { name: "models/gemini-nano-banana-3", displayName: "Nano Banana 3" },
          { name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash" },
          { name: "models/imagen-3.0-generate-002", displayName: "Imagen 3" }
        ],
        nextPageToken: "page-2"
      },
      known
    );
    expect(parsed.models).toEqual([{ id: "gemini-nano-banana-3", displayName: "Nano Banana 3" }]);
    expect(parsed.nextPageToken).toBe("page-2");
  });

  it("自动翻页并通过 x-goog-api-key 鉴权（Key 不进 URL），准确算出 missing 与 uncovered", async () => {
    const urls: string[] = [];
    const keys: Array<string | null> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      keys.push(new Headers(init?.headers).get("x-goog-api-key"));
      if (!url.includes("pageToken=")) {
        return Response.json({
          models: [{ name: "models/gemini-nano-banana-3", displayName: "Nano Banana 3" }],
          nextPageToken: "tok-2"
        });
      }
      return Response.json({
        models: [{ name: "models/gemini-nano-banana-4-preview", displayName: "Nano Banana 4 Preview" }]
      });
    });

    const result = await discoverAiStudioModels({
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "AIza-secret",
      known: ["gemini-nano-banana-3", "gemini-2.5-flash-image"],
      fetchImpl: fetchImpl as unknown as typeof fetch
    });

    expect(urls).toHaveLength(2);
    expect(urls.join(" ")).not.toContain("AIza-secret");
    expect(keys).toEqual(["AIza-secret", "AIza-secret"]);
    expect(result).toEqual({
      ok: true,
      complete: true,
      models: [
        { id: "gemini-nano-banana-3", displayName: "Nano Banana 3" },
        { id: "gemini-nano-banana-4-preview", displayName: "Nano Banana 4 Preview" }
      ],
      missing: ["gemini-2.5-flash-image"],
      uncovered: ["gemini-nano-banana-4-preview"]
    });
  });

  it("缺 Key 或 HTTP 失败时返回明确错误", async () => {
    expect(await discoverAiStudioModels({ baseUrl: "https://generativelanguage.googleapis.com", apiKey: "" }))
      .toEqual({ ok: false, message: "先配置 API Key" });

    const failFetch = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    const res = await discoverAiStudioModels({
      baseUrl: "https://generativelanguage.googleapis.com",
      apiKey: "AIza-bad",
      fetchImpl: failFetch as unknown as typeof fetch
    });
    expect(res).toEqual({ ok: false, message: "读取 Google AI Studio 模型列表失败（HTTP 401）" });
  });
});
