import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PPTASK_RESULT_MEDIA_TYPE,
  STAGED_FILE_MARKER,
  adaptPptaskProviderToPlugin,
  encodeBytesForRpc
} from "./pptask-plugin-adapter.js";
import { handleProviderPluginMessage } from "./stdio-plugin.js";

const tmpDirs: string[] = [];

async function rpc(plugin: ReturnType<typeof adaptPptaskProviderToPlugin>, frame: Record<string, unknown>) {
  const res = await handleProviderPluginMessage(plugin, JSON.stringify(frame));
  if (!res || "error" in res) throw new Error(`expected result, got ${JSON.stringify(res)}`);
  return res;
}

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("adaptPptaskProviderToPlugin", () => {
  it("stages sync image bytes and pptask-result envelope into stagingDir", async () => {
    const stagingDir = await mkdtemp(path.join(os.tmpdir(), "woohaa3-pptask-sync-"));
    tmpDirs.push(stagingDir);
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    let receivedInputBytes: Uint8Array | null = null;

    const plugin = adaptPptaskProviderToPlugin({
      name: "demo-provider",
      version: "1.0.0",
      createProvider: (config) => ({
        imageModel: (modelId) => ({
          async doGenerate(opts) {
            expect(config.apiKey).toBe("sk-from-vault");
            expect(modelId).toBe("img-v1");
            const files = opts.files as Array<{ data: Uint8Array }> | undefined;
            receivedInputBytes = files?.[0]?.data ?? null;
            return {
              images: [pngBytes],
              warnings: [],
              response: { timestamp: new Date("2026-11-22T00:00:00Z"), modelId }
            };
          }
        })
      })
    });

    const submitResp = await rpc(plugin, {
      jsonrpc: "2.0",
      id: "1",
      method: "provider.submit",
      params: {
        config: { apiKey: "sk-from-vault" },
        request: {
          model: "img-v1",
          kind: "generation",
          input: {
            modelType: "image",
            options: encodeBytesForRpc({
              prompt: "a red apple",
              files: [{ type: "file", data: new Uint8Array([9, 8, 7]), mediaType: "image/png" }]
            })
          }
        }
      }
    });
    const turnId = (submitResp.result as { turn_id: string }).turn_id;
    expect(turnId.startsWith("sync:")).toBe(true);

    // Poll until done
    let statusResult: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) {
      const st = await rpc(plugin, {
        jsonrpc: "2.0",
        id: `s-${i}`,
        method: "provider.status",
        params: { config: { apiKey: "sk-from-vault" }, operation: turnId, stagingDir }
      });
      statusResult = st.result as Record<string, unknown>;
      if (statusResult.status !== "running") break;
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(receivedInputBytes).toEqual(new Uint8Array([9, 8, 7]));
    expect(statusResult.status).toBe("succeeded");
    const artifacts = statusResult.artifacts as Array<{ path: string; media_type: string; size: number }>;
    const imgRef = artifacts.find((a) => a.media_type === "image/png");
    const envRef = artifacts.find((a) => a.media_type === PPTASK_RESULT_MEDIA_TYPE);
    expect(imgRef).toBeDefined();
    expect(envRef).toBeDefined();
    expect(new Uint8Array(await readFile(path.join(stagingDir, imgRef!.path)))).toEqual(pngBytes);
    const envelope = JSON.parse(await readFile(path.join(stagingDir, envRef!.path), "utf8")) as {
      modelType: string;
      result: { images: Array<{ [STAGED_FILE_MARKER]: string }> };
    };
    expect(envelope.modelType).toBe("image");
    expect(envelope.result.images[0]?.[STAGED_FILE_MARKER]).toBe(imgRef!.path);
  });

  it("encodes async operations into turn_id so status survives fresh plugin restarts", async () => {
    const stagingDir = await mkdtemp(path.join(os.tmpdir(), "woohaa3-pptask-async-"));
    tmpDirs.push(stagingDir);

    const makePlugin = () =>
      adaptPptaskProviderToPlugin({
        name: "video-provider",
        version: "1.0.0",
        createProvider: () => ({
          videoModel: () => ({
            async doStart() {
              return { operation: { upstreamTaskId: "vid-999" } };
            },
            async doStatus({ operation }) {
              expect(operation).toEqual({ upstreamTaskId: "vid-999" });
              return {
                status: "completed",
                videos: [{ type: "url", url: "https://cdn.example.com/v.mp4", mediaType: "video/mp4" }],
                warnings: []
              };
            }
          })
        })
      });

    const plugin1 = makePlugin();
    const submitted = await rpc(plugin1, {
      jsonrpc: "2.0",
      id: "1",
      method: "provider.submit",
      params: {
        config: { apiKey: "sk-v" },
        request: { model: "veo-3", kind: "generation", input: { modelType: "video", options: { prompt: "sunset" } } }
      }
    });
    const turnId = (submitted.result as { turn_id: string }).turn_id;
    expect(turnId.startsWith("op:")).toBe(true);

    // Simulate process restart with brand-new plugin instance!
    const plugin2 = makePlugin();
    const st = await rpc(plugin2, {
      jsonrpc: "2.0",
      id: "2",
      method: "provider.status",
      params: { config: { apiKey: "sk-v" }, operation: turnId, stagingDir }
    });
    const res = st.result as { status: string; artifacts: Array<{ path: string; media_type: string }> };
    expect(res.status).toBe("succeeded");
    const envRef = res.artifacts.find((a) => a.media_type === PPTASK_RESULT_MEDIA_TYPE);
    expect(envRef).toBeDefined();
    const parsed = JSON.parse(await readFile(path.join(stagingDir, envRef!.path), "utf8")) as {
      result: { videos: Array<{ url: string }> };
    };
    expect(parsed.result.videos[0]?.url).toBe("https://cdn.example.com/v.mp4");
  });
});
