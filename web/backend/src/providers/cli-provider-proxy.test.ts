import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PPTASK_RESULT_MEDIA_TYPE,
  STAGED_FILE_MARKER,
  writeStagedArtifact
} from "@woohaa3/provider-sdk";
import { createCliProxyPptaskProvider } from "./cli-provider-proxy.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("createCliProxyPptaskProvider", () => {
  it("submits via woohaa3-cli without plaintext apiKey and rehydrates staged image bytes", async () => {
    const stagingDir = await mkdtemp(path.join(os.tmpdir(), "woohaa3-cli-proxy-"));
    tmpDirs.push(stagingDir);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9]);
    const imgRef = writeStagedArtifact(stagingDir, png, "image/png", "png");
    const envRef = writeStagedArtifact(
      stagingDir,
      new Uint8Array(
        Buffer.from(
          JSON.stringify({
            modelType: "image",
            result: {
              images: [{ [STAGED_FILE_MARKER]: imgRef.path, mediaType: "image/png" }],
              warnings: [],
              response: { timestamp: "2026-11-22T00:00:00.000Z", modelId: "seedream-4" }
            }
          }),
          "utf8"
        )
      ),
      PPTASK_RESULT_MEDIA_TYPE,
      "json"
    );

    const providerSubmit = vi.fn(async () => ({ turn_id: "op:abc123", status: "running" }));
    const providerStatus = vi.fn(async () => ({
      turn_id: "op:abc123",
      status: "succeeded",
      stagingDir,
      artifacts: [imgRef, envRef]
    }));
    const providerCancel = vi.fn(async () => ({ cancelled: true }));

    const proxy = createCliProxyPptaskProvider({
      providerId: "tokenhub",
      extensionId: "tokenhub-provider",
      credentialId: "provider:tokenhub",
      nonSecretConfig: { baseUrl: "https://tokenhub.tencentmaas.com", apiKey: "MUST_BE_STRIPPED" },
      client: {
        providerSubmit,
        providerStatus,
        providerCancel
      }
    });

    const model = proxy.imageModel("seedream-4");
    const started = await model.doStart!(
      { prompt: "a cyber cat", n: 1, size: undefined, aspectRatio: undefined, seed: undefined, files: undefined, mask: undefined, providerOptions: {} },
      { jobId: "job-1" }
    );
    expect(providerSubmit).toHaveBeenCalledTimes(1);
    const submitArgs = (providerSubmit.mock.calls as unknown[][])[0]?.[0] as Record<string, unknown>;
    expect(submitArgs.provider).toBe("tokenhub-provider");
    expect(submitArgs.credentialId).toBe("provider:tokenhub");
    expect(submitArgs.config).toEqual({ baseUrl: "https://tokenhub.tencentmaas.com" });
    expect(JSON.stringify(submitArgs)).not.toContain("MUST_BE_STRIPPED");

    const status = await model.doStatus!({ operation: started.operation });
    expect(status.status).toBe("completed");
    if (status.status === "completed") {
      expect(status.images).toHaveLength(1);
      expect(status.images[0]).toEqual(png);
    }

    await model.doCancel!({ operation: started.operation });
    expect(providerCancel).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "tokenhub-provider", operation: "op:abc123" })
    );
  });
});
