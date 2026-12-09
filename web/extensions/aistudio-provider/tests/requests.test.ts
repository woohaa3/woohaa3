import { describe, expect, it, vi } from "vitest";
import { createAiStudioRegistration } from "../src/backend.js";
import { createAiStudioProvider } from "../src/provider.js";
import { AISTUDIO_API_REVISION } from "../src/shared.js";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString("base64");
const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";

type Captured = {
  url: string;
  method: string;
  apiKey: string | null;
  apiRevision: string | null;
  body?: Record<string, unknown>;
};

const INTERACTION_OK = {
  id: "v1_test_interaction",
  model: "gemini-nano-banana-3",
  status: "completed",
  steps: [
    {
      type: "model_output",
      content: [
        { type: "image", mime_type: "image/png", data: PNG_B64 }
      ]
    }
  ]
};

function harness(payload: unknown = INTERACTION_OK, status = 200) {
  const requests: Captured[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://cdn.example/ref.jpg") {
      return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
        status: 200,
        headers: { "content-type": "image/jpeg" }
      });
    }
    const headers = new Headers(init?.headers);
    let body: Record<string, unknown> | undefined;
    if (typeof init?.body === "string") body = JSON.parse(init.body) as Record<string, unknown>;
    requests.push({
      url,
      method: init?.method ?? "GET",
      apiKey: headers.get("x-goog-api-key"),
      apiRevision: headers.get("api-revision"),
      ...(body === undefined ? {} : { body })
    });
    return Response.json(payload, { status });
  });
  const provider = createAiStudioProvider({
    apiKey: "AIza-test-secret",
    baseURL: "https://generativelanguage.googleapis.com/",
    fetch: fetchImpl as unknown as typeof fetch
  });
  return { provider, requests };
}

describe("Google AI Studio 请求执行", () => {
  it("Nano Banana 3 文生图走 Interactions API 并解码返回 PNG 字节", async () => {
    const { provider, requests } = harness();
    const result = await provider.imageModel("gemini-nano-banana-3").doGenerate?.({
      prompt: "A futuristic studio desk",
      aspectRatio: "16:9",
      resolution: "4K",
      background: "transparent",
      outputFormat: "jpeg",
      thinkingLevel: "high"
    } as never);

    expect(requests[0]).toMatchObject({
      url: ENDPOINT,
      method: "POST",
      apiKey: "AIza-test-secret",
      apiRevision: AISTUDIO_API_REVISION
    });
    expect(requests[0]?.body).toEqual({
      model: "gemini-nano-banana-3",
      store: false,
      input: [{ type: "text", text: "A futuristic studio desk" }],
      response_format: {
        type: "image",
        aspect_ratio: "16:9",
        image_size: "4K",
        background: "transparent",
        mime_type: "image/png"
      },
      generation_config: {
        thinking_level: "high"
      }
    });
    expect(result && "images" in result ? result.images[0] : undefined).toEqual(PNG_BYTES);
  });

  it("同时支持 data URI、Files API URI 与外部 HTTPS 参考图（自动拉取内联）", async () => {
    const { provider, requests } = harness();
    await provider.imageModel("gemini-nano-banana-3").doGenerate?.({
      prompt: "Combine all references",
      urls: [
        `data:image/png;base64,${PNG_B64}`,
        "https://generativelanguage.googleapis.com/v1beta/files/file-123",
        "https://cdn.example/ref.jpg"
      ],
      aspectRatio: "1:1",
      resolution: "2K"
    } as never);

    expect(requests[0]?.body?.input).toEqual([
      { type: "text", text: "Combine all references" },
      { type: "image", mime_type: "image/png", data: PNG_B64 },
      { type: "image", uri: "https://generativelanguage.googleapis.com/v1beta/files/file-123" },
      { type: "image", mime_type: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff]).toString("base64") }
    ]);
  });

  it("uploadReference 经 Gemini Files API 断点上传，并在执行时带上已记录的 mime_type", async () => {
    const calls: Array<{ url: string; headers: Headers; body?: unknown }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, headers, body: init?.body });

      if (url === "https://generativelanguage.googleapis.com/upload/v1beta/files") {
        return new Response("", {
          status: 200,
          headers: {
            "x-goog-upload-url": "https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=u1"
          }
        });
      }
      if (url.includes("upload_id=u1")) {
        return Response.json({
          file: {
            name: "files/abc123",
            uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123",
            mimeType: "image/webp"
          }
        });
      }
      return Response.json(INTERACTION_OK);
    });

    const registration = createAiStudioRegistration({
      apiKey: "AIza-upload-secret",
      baseUrl: "https://generativelanguage.googleapis.com",
      fetchImpl: fetchImpl as unknown as typeof fetch
    });

    const uploaded = await registration.uploadReference?.({
      reference: { role: "reference_image", mediaKind: "image", mediaType: "image/webp" },
      bytes: new Uint8Array([1, 2, 3, 4]),
      contentType: "image/webp"
    });
    expect(uploaded).toEqual({ url: "https://generativelanguage.googleapis.com/v1beta/files/abc123" });
    expect(calls[0]?.headers.get("x-goog-api-key")).toBe("AIza-upload-secret");
    expect(calls[0]?.headers.get("x-goog-upload-command")).toBe("start");
    expect(calls[1]?.headers.get("x-goog-upload-command")).toBe("upload, finalize");

    await (registration.provider as ReturnType<typeof createAiStudioProvider>)
      .imageModel("gemini-nano-banana-3")
      .doGenerate?.({
        prompt: "Edit this image",
        urls: [uploaded!.url!],
        resolution: "1K"
      } as never);

    const interactionBody = JSON.parse(String(calls[2]?.body)) as Record<string, unknown>;
    expect(interactionBody.input).toEqual([
      { type: "text", text: "Edit this image" },
      {
        type: "image",
        uri: "https://generativelanguage.googleapis.com/v1beta/files/abc123",
        mime_type: "image/webp"
      }
    ]);
  });

  it("把上游 400 / 429 错误翻译成可读原因", async () => {
    const bad = harness(
      { error: { code: 400, status: "INVALID_ARGUMENT", message: "transparent requires image/png" } },
      400
    );
    await expect(
      bad.provider.imageModel("gemini-nano-banana-3").doGenerate?.({ prompt: "test" } as never)
    ).rejects.toThrow(/transparent requires image\/png.*HTTP 400/);

    const quota = harness(
      { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Resource exhausted" } },
      429
    );
    await expect(
      quota.provider.imageModel("gemini-nano-banana-3").doGenerate?.({ prompt: "test" } as never)
    ).rejects.toThrow(/配额或限流/);
  });

  it("拒绝非生图模型类型与未登记模型", () => {
    const { provider } = harness();
    expect(() => provider.languageModel("gemini-nano-banana-3")).toThrow();
    expect(() => provider.imageModel("imagen-3.0-generate-002")).toThrow(/未登记/);
  });
});
