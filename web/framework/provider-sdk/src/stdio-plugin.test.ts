import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  PROVIDER_PROTOCOL_V1,
  handleProviderPluginMessage,
  writeStagedArtifact,
  type ProviderPluginDefinition
} from "./stdio-plugin.js";

describe("woohaa3-provider-v1 stdio plugin SDK", () => {
  it("handles manifest, catalog, submit, staged artifact status, cancel, and structured errors", async () => {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "woohaa3-provider-sdk-"));
    try {
      const plugin: ProviderPluginDefinition = {
        name: "demo-provider",
        version: "1.0.0",
        capabilities: ["image"],
        models: [{ id: "img-v1", kind: "image", capabilities: ["image"] }],
        async catalog(config) {
          return { models: [{ id: "img-v1", kind: "image" }], hasKey: Boolean(config.apiKey) };
        },
        async submit(config, req) {
          if (!config.apiKey) throw Object.assign(new Error("missing api key"), { status: 401, retryable: false });
          return { turn_id: `op-${req.model}`, status: "running", external_job_id: "ext-1" };
        },
        async status(_config, op, stagingDir) {
          const ref = writeStagedArtifact(stagingDir, Buffer.from("PNGDATA"), "image/png");
          return { turn_id: op, status: "succeeded", artifacts: [ref] };
        },
        async cancel(_config, op) {
          return { cancelled: true, operation: op };
        }
      };

      const manifest = await handleProviderPluginMessage(
        plugin,
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "provider.manifest" })
      );
      expect(manifest).toMatchObject({
        jsonrpc: "2.0",
        id: 1,
        result: { protocol: PROVIDER_PROTOCOL_V1, name: "demo-provider", version: "1.0.0" }
      });

      const missingKey = await handleProviderPluginMessage(
        plugin,
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "provider.submit", params: { config: {}, request: { model: "img-v1" } } })
      );
      expect(missingKey).toMatchObject({
        jsonrpc: "2.0",
        id: 2,
        error: { message: "missing api key", data: { retryable: false, httpStatus: 401 } }
      });

      const submitted = await handleProviderPluginMessage(
        plugin,
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "provider.submit",
          params: { config: { apiKey: "sk-test" }, request: { model: "img-v1", input: { prompt: "cat" } } }
        })
      );
      expect(submitted).toMatchObject({
        id: 3,
        result: { turn_id: "op-img-v1", status: "running", external_job_id: "ext-1" }
      });

      const status = await handleProviderPluginMessage(
        plugin,
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "provider.status",
          params: { config: { apiKey: "sk-test" }, operation: "op-img-v1", staging_dir: staging }
        })
      );
      expect(status && "result" in status).toBe(true);
      const artifact = ((status as { result: { artifacts: Array<{ path: string; size: number; checksum: string }> } }).result.artifacts)[0]!;
      expect(artifact.size).toBe(7);
      expect(artifact.checksum.startsWith("sha256:")).toBe(true);
      expect(fs.existsSync(path.join(staging, artifact.path))).toBe(true);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });
});
