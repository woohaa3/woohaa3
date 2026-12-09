import { describe, expect, it } from "vitest";
import { AISTUDIO_IMAGE_MODELS, findAiStudioModel } from "../src/catalog.js";
import {
  aiStudioErrorMessage,
  buildAiStudioInteractionBody,
  describeAiStudioModel,
  readAiStudioImages
} from "../src/schema.js";

describe("Google AI Studio 目录与参数面板", () => {
  it("包含 Nano Banana 3 及官方生图系列，且 Nano Banana 3 排在首位", () => {
    expect(AISTUDIO_IMAGE_MODELS.map((model) => model.providerModelId)).toEqual([
      "gemini-nano-banana-3",
      "gemini-nano-banana-2.1",
      "gemini-3.1-flash-image",
      "gemini-3.1-flash-lite-image",
      "gemini-3-pro-image",
      "gemini-2.5-flash-image"
    ]);
  });

  it("Nano Banana 3 暴露 14 画幅、1K–8K、透明背景联动 PNG、输出格式、14 图参考与思考深度", () => {
    const model = findAiStudioModel("gemini-nano-banana-3")!;
    const description = describeAiStudioModel(model);
    const properties = description.inputSchema!.properties as Record<string, Record<string, unknown>>;

    expect(Object.keys(properties).sort()).toEqual([
      "aspectRatio",
      "background",
      "outputFormat",
      "prompt",
      "resolution",
      "thinkingLevel",
      "urls"
    ]);
    expect((properties.urls as { maxItems: number }).maxItems).toBe(14);
    expect((properties.resolution as { enum: Array<{ value: string }> }).enum.map((e) => e.value))
      .toEqual(["1K", "2K", "4K", "8K"]);
    const ratios = (properties.aspectRatio as { enum: Array<{ value: string }> }).enum.map((e) => e.value);
    expect(ratios).toContain("auto");
    expect(ratios).toContain("1:8");
    expect(ratios).toContain("8:1");
    expect(ratios).toHaveLength(15); // auto + 14 ratios

    const background = properties.background as {
      enum: Array<{ value: string; "x-pptask-requires"?: Record<string, unknown> }>;
    };
    expect(background.enum.map((e) => e.value)).toEqual(["auto", "transparent", "opaque"]);
    expect(background.enum.find((e) => e.value === "transparent")?.["x-pptask-requires"]).toEqual({
      outputFormat: "png"
    });
    expect((properties.outputFormat as { enum: Array<{ value: string }> }).enum.map((e) => e.value))
      .toEqual(["png", "jpeg", "svg"]);
    expect((properties.thinkingLevel as { enum: Array<{ value: string }> }).enum.map((e) => e.value))
      .toEqual(["minimal", "medium", "high"]);
    expect(description.defaultInput).toMatchObject({
      prompt: "",
      urls: [],
      aspectRatio: "auto",
      resolution: "1K",
      background: "auto",
      outputFormat: "png",
      thinkingLevel: "medium"
    });
  });

  it("旧代模型不暴露透明背景或不支持的思考档位", () => {
    const nb21 = describeAiStudioModel(findAiStudioModel("gemini-nano-banana-2.1")!).inputSchema!
      .properties as Record<string, unknown>;
    expect(nb21).not.toHaveProperty("background");
    expect(nb21).not.toHaveProperty("outputFormat");
    expect(nb21).toHaveProperty("thinkingLevel");

    const pro = describeAiStudioModel(findAiStudioModel("gemini-3-pro-image")!).inputSchema!
      .properties as Record<string, unknown>;
    expect(pro).not.toHaveProperty("background");
    expect(pro).not.toHaveProperty("thinkingLevel");

    const legacy = describeAiStudioModel(findAiStudioModel("gemini-2.5-flash-image")!).inputSchema!
      .properties as Record<string, Record<string, unknown>>;
    expect((legacy.urls as { maxItems: number }).maxItems).toBe(3);
    expect((legacy.resolution as { enum: Array<{ value: string }> }).enum.map((e) => e.value)).toEqual(["1K"]);
  });

  it("buildAiStudioInteractionBody：透明背景强制 image/png，自适应省略 aspect_ratio", () => {
    const nb3 = findAiStudioModel("gemini-nano-banana-3")!;
    const body = buildAiStudioInteractionBody(
      nb3,
      {
        prompt: "A brass compass icon",
        aspectRatio: "auto",
        resolution: "8K",
        background: "transparent",
        outputFormat: "jpeg",
        thinkingLevel: "high"
      },
      [{ type: "image", uri: "https://generativelanguage.googleapis.com/v1beta/files/abc", mime_type: "image/png" }]
    );
    expect(body).toEqual({
      model: "gemini-nano-banana-3",
      store: false,
      input: [
        { type: "text", text: "A brass compass icon" },
        { type: "image", uri: "https://generativelanguage.googleapis.com/v1beta/files/abc", mime_type: "image/png" }
      ],
      response_format: {
        type: "image",
        image_size: "8K",
        background: "transparent",
        mime_type: "image/png"
      },
      generation_config: {
        thinking_level: "high"
      }
    });
  });

  it("buildAiStudioInteractionBody：选择 svg 时走 generation_config.image_config.task = svg_layering", () => {
    const nb3 = findAiStudioModel("gemini-nano-banana-3")!;
    const body = buildAiStudioInteractionBody(nb3, {
      prompt: "Minimalist jazz festival poster",
      aspectRatio: "3:4",
      resolution: "2K",
      background: "auto",
      outputFormat: "svg",
      thinkingLevel: "medium"
    });
    expect(body).toEqual({
      model: "gemini-nano-banana-3",
      store: false,
      input: [{ type: "text", text: "Minimalist jazz festival poster" }],
      response_format: {
        type: "image",
        aspect_ratio: "3:4",
        image_size: "2K"
      },
      generation_config: {
        image_config: { task: "svg_layering" },
        thinking_level: "medium"
      }
    });
  });

  it("readAiStudioImages：同时返回伴生 PNG 与 SVG 时两者均保留，且 SVG 排在主序 index 0", () => {
    const svgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"/>').toString("base64");
    const pngB64 = Buffer.from("png-preview").toString("base64");
    const results = readAiStudioImages({
      steps: [
        {
          type: "model_output",
          content: [
            { type: "image", mime_type: "image/png", data: pngB64 },
            { type: "image", mime_type: "image/svg+xml", data: svgB64 }
          ]
        }
      ]
    });
    expect(results).toEqual([
      { b64_json: svgB64, mimeType: "image/svg+xml" },
      { b64_json: pngB64, mimeType: "image/png" }
    ]);
  });

  it("readAiStudioImages 支持 Interactions steps、outputs 与 generateContent 兼容结构", () => {
    expect(
      readAiStudioImages({
        status: "completed",
        steps: [
          { type: "thought", content: [{ type: "text", text: "thinking" }] },
          {
            type: "model_output",
            content: [
              { type: "text", text: "Here is your image" },
              { type: "image", mime_type: "image/png", data: "AQID" }
            ]
          }
        ]
      })
    ).toEqual([{ b64_json: "AQID", mimeType: "image/png" }]);

    expect(
      readAiStudioImages({
        outputs: [{ type: "image", mime_type: "image/jpeg", data: "BAUG" }]
      })
    ).toEqual([{ b64_json: "BAUG", mimeType: "image/jpeg" }]);

    expect(
      readAiStudioImages({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "BwgJ" } }] } }]
      })
    ).toEqual([{ b64_json: "BwgJ", mimeType: "image/png" }]);
  });

  it("aiStudioErrorMessage 提取可读错误与配额/鉴权提示", () => {
    expect(
      aiStudioErrorMessage({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } })
    ).toMatch(/Quota exceeded.*配额或限流/);
    expect(
      aiStudioErrorMessage({ error: { code: 403, status: "PERMISSION_DENIED", message: "API key not valid" } })
    ).toMatch(/API key not valid.*API Key/);
    expect(aiStudioErrorMessage({ status: "failed" })).toContain("失败");
  });
});
