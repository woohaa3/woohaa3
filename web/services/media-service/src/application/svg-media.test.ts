import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { MediaObjectNotFoundError, type MediaStorage } from "@woohaa3/contracts";
import { createMediaRequestHandler } from "../api/public-handler.js";
import { ingestMediaObject, MediaIngestError } from "./ingest.js";
import { createMediaApplicationService, MediaApplicationError } from "./internal-service.js";

const VALID_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480"><text x="16" y="48">Hello SVG</text></svg>';
const UNSAFE_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
const EXTERNAL_REF_SVG = '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/a.png"/></svg>';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    )
  );
});

function createMemoryStorage(): { storage: MediaStorage; store: Map<string, { bytes: Uint8Array; contentType: string }> } {
  const store = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const storage: MediaStorage = {
    async put(key, bytes, contentType) {
      store.set(key, { bytes: new Uint8Array(bytes), contentType });
    },
    async exists(key) {
      return store.has(key);
    },
    async get(key) {
      const hit = store.get(key);
      if (!hit) throw new MediaObjectNotFoundError(key);
      return hit;
    },
    async stat(key) {
      const hit = store.get(key);
      if (!hit) throw new MediaObjectNotFoundError(key);
      return { size: hit.bytes.byteLength, contentType: hit.contentType };
    }
  };
  return { storage, store };
}

describe("SVG media ingest, internal import and same-origin sandbox headers", () => {
  it("ingests valid SVG and rejects unsafe SVG before writing storage", async () => {
    const { storage, store } = createMemoryStorage();
    const ok = await ingestMediaObject({
      storage,
      bytes: new TextEncoder().encode(VALID_SVG),
      contentType: "image/svg+xml"
    });
    expect(ok.contentType).toBe("image/svg+xml");
    expect(store.has(ok.storageKey)).toBe(true);

    const beforeSize = store.size;
    await expect(
      ingestMediaObject({
        storage,
        bytes: new TextEncoder().encode(UNSAFE_SVG),
        contentType: "image/svg+xml"
      })
    ).rejects.toBeInstanceOf(MediaIngestError);
    await expect(
      ingestMediaObject({
        storage,
        bytes: new TextEncoder().encode(EXTERNAL_REF_SVG),
        contentType: "image/svg+xml"
      })
    ).rejects.toBeInstanceOf(MediaIngestError);
    expect(store.size).toBe(beforeSize);
  });

  it("imports generated SVG bytes with .svg extension and rejects dangerous SVG", async () => {
    const { storage, store } = createMemoryStorage();
    const app = createMediaApplicationService({
      storage,
      resolveHost: async () => ["93.184.216.34"]
    });

    const meta = await app.importBytes({
      bytesBase64: Buffer.from(VALID_SVG, "utf-8").toString("base64"),
      contentType: "image/svg+xml"
    });
    expect(meta.storageKey).toMatch(/^generation-outputs\/[0-9a-f]{64}\.svg$/);
    expect(meta.contentType).toBe("image/svg+xml");
    expect(meta.mediaKind).toBe("image");

    const before = store.size;
    await expect(
      app.importBytes({
        bytesBase64: Buffer.from(UNSAFE_SVG, "utf-8").toString("base64"),
        contentType: "image/svg+xml"
      })
    ).rejects.toBeInstanceOf(MediaApplicationError);
    expect(store.size).toBe(before);
  });

  it("serves same-origin SVG with attachment disposition and sandbox CSP on GET and HEAD", async () => {
    const { storage } = createMemoryStorage();
    const uploaded = await ingestMediaObject({
      storage,
      bytes: new TextEncoder().encode(VALID_SVG),
      contentType: "image/svg+xml"
    });
    const handler = createMediaRequestHandler({ storage });
    const server = createServer((req, res) => {
      void handler(req, res);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/api/media/${uploaded.storageKey}`;

    for (const method of ["GET", "HEAD"] as const) {
      const res = await fetch(url, { method });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/svg+xml");
      expect(res.headers.get("content-disposition")).toBe("attachment");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toContain("sandbox");
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
      if (method === "GET") {
        expect(await res.text()).toBe(VALID_SVG);
      }
    }
  });
});
