import fs from "node:fs";
import { createServer, type Server } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeComponentsHandler, type RuntimeComponentsHandlerOptions } from "./http.js";
import type { CliPkgClient } from "./cli-pkg-adapter.js";

const servers: Server[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch {}
  }
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function serve(
  manager?: object,
  allowedOrigins: readonly string[] = [],
  extraOptions: Partial<RuntimeComponentsHandlerOptions> = {}
) {
  const handler = createRuntimeComponentsHandler({
    getManager: () => manager as never,
    allowedOrigins,
    ...extraOptions
  });
  const server = createServer((req, res) => void handler(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/api/runtime-components`;
}

function createMockCliClient() {
  return {
    call: vi.fn(),
    list: vi.fn(async () => ({
      available: true,
      components: [
        { id: "codex", version: "0.163.0", source: "system", status: "ready", available: true, entry: "/usr/local/bin/codex" },
        { id: "claude", version: "0.1.0", source: "npm-registry", status: "uninstalled", available: false },
        { id: "dsh", version: "0.2.0", source: "npm-registry", status: "installing", stage: "downloading", percent: 45, progress: { received: 45, total: 100 } }
      ]
    })),
    status: vi.fn(async ({ id }: { id: string }) => ({ id, status: "ready" })),
    install: vi.fn(async ({ id }: { id: string; async?: boolean }) => ({ id, status: "installing", ok: true })),
    cancel: vi.fn(async ({ id }: { id: string }) => ({ id, cancelled: true, ok: true })),
    remove: vi.fn(async ({ id }: { id: string }) => ({ id, removed: true, ok: true })),
    probeLocal: vi.fn(async ({ id }: { id?: string }) => ({
      id: id ?? "codex",
      available: true,
      source: "system",
      executable_path: "/opt/codex",
      path: "/opt/codex",
      version: "0.163.0"
    }))
  } as unknown as CliPkgClient;
}

describe("desktop runtime component routes", () => {
  it("reports unavailable without starting any component outside desktop", async () => {
    const url = await serve();
    expect(await (await fetch(url)).json()).toMatchObject({ available: false, installEnabled: false, components: [], message: "管理员未启用运行时安装" });
    expect((await fetch(`${url}/codex/install`, { method: "POST" })).status).toBe(409);
  });

  it("rejects LAN requests even without Origin", async () => {
    const writeHead = vi.fn();
    const end = vi.fn();
    const handler = createRuntimeComponentsHandler();
    await handler({ url: "/api/runtime-components/codex/install", method: "POST", socket: { remoteAddress: "192.168.1.2" }, headers: {} } as never, { writeHead, end } as never);
    expect(writeHead.mock.calls[0]?.[0]).toBe(403);
  });

  it("rejects cross-origin installation and bounds configuration requests", async () => {
    const configure = vi.fn();
    const url = await serve({ inspect: vi.fn(), configure }, [], { cliPkgClient: createMockCliClient() });
    expect((await fetch(`${url}/codex/install`, { method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await fetch(`${url}/codex/configure`, { method: "POST", body: "x".repeat(9000) })).status).toBe(413);
    expect(configure).not.toHaveBeenCalled();
  });

  it("returns immediately for non-Agent installs, deduplicates requests and explicitly cancels", async () => {
    let signal: AbortSignal | undefined;
    const install = vi.fn((_id, options) => new Promise<void>((resolve) => { signal = options.signal; signal?.addEventListener("abort", () => resolve()); }));
    const url = await serve({ inspect: vi.fn(), install }, [], { cliPkgClient: createMockCliClient() });
    expect((await fetch(`${url}/model-renderer/install`, { method: "POST" })).status).toBe(202);
    await fetch(`${url}/model-renderer/install`, { method: "POST" });
    expect(install).toHaveBeenCalledTimes(1);
    await fetch(`${url}/model-renderer/cancel`, { method: "POST" });
    expect(signal?.aborted).toBe(true);
  });

  it.each(["COMPONENT_IN_USE", "COMPONENT_BUSY"])("reports %s as a recoverable conflict", async (code) => {
    const mockClient = createMockCliClient();
    (mockClient.remove as ReturnType<typeof vi.fn>).mockRejectedValueOnce(Object.assign(new Error("active operation"), { code }));
    const url = await serve({ inspect: vi.fn(), remove: async () => { throw Object.assign(new Error("active operation"), { code }); } }, [], { cliPkgClient: mockClient });
    const response = await fetch(`${url}/codex/remove`, { method: "POST" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code });

    const rendererRes = await fetch(`${url}/model-renderer/remove`, { method: "POST" });
    expect(rendererRes.status).toBe(409);
    expect(await rendererRes.json()).toMatchObject({ code });
  });

  it("honors the desktop development origin allowlist without allowing arbitrary sites", async () => {
    const configure = vi.fn();
    const url = await serve({ inspect: vi.fn(), configure }, ["http://127.0.0.1:5174"], { cliPkgClient: createMockCliClient() });
    const response = await fetch(`${url}/codex/configure`, { method: "POST", headers: { origin: "http://127.0.0.1:5174" }, body: JSON.stringify({ source: "managed" }) });
    expect(response.status).toBe(200);
    expect(configure).toHaveBeenCalledTimes(1);
  });

  it("explains an unusable selected path while still listing working candidates", async () => {
    const mockClient = createMockCliClient();
    const diagnose = vi.fn(async () => ({ error: "env: node: No such file or directory" }));
    const url = await serve({ inspect: vi.fn(), diagnose }, [], { cliPkgClient: mockClient });
    const response = await fetch(`${url}/codex/discover`, { method: "POST", body: JSON.stringify({ path: "/Users/me/bin/codex" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      candidates: [{ entry: "/opt/codex" }],
      selected: { path: "/Users/me/bin/codex", error: expect.stringContaining("node") }
    });
    expect(diagnose).toHaveBeenCalledWith("codex", "/Users/me/bin/codex");
    // An empty body must not be rejected as over-sized.
    expect(await (await fetch(`${url}/codex/discover`, { method: "POST" })).json()).toEqual({
      candidates: [{ entry: "/opt/codex", version: "0.163.0", source: "local", kind: "executable" }]
    });
  });

  it("exposes policy and validates configure source values", async () => {
    const configure = vi.fn(async () => ({ id: "dsh", version: "0.2.2-rc.1", source: "npm-registry", configured: true, status: "missing" }));
    const url = await serve({
      configPath: "/tmp/config.json",
      inspect: vi.fn(),
      configure,
      list: vi.fn(async () => []),
      policy: () => ({ installEnabled: true, sources: ["managed", "local"], registry: "https://registry.npmjs.org/" })
    }, [], { cliPkgClient: createMockCliClient() });
    const snapshot = await (await fetch(url)).json();
    expect(snapshot.available).toBe(true);
    expect(snapshot.policy).toMatchObject({ installEnabled: true, registry: "https://registry.npmjs.org/" });
    expect((await fetch(`${url}/dsh/configure`, { method: "POST", body: JSON.stringify({ source: "npm-registry" }) })).status).toBe(200);
    expect(configure).toHaveBeenCalledWith("dsh", { source: "npm-registry" });
    expect((await fetch(`${url}/dsh/configure`, { method: "POST", body: JSON.stringify({ source: "arbitrary" }) })).status).toBe(400);
  });
});

describe("default woohaa3-cli pkg.* proxy mode", () => {
  it("merges Agent CLI components from pkg.list with non-Agent components from manager.list()", async () => {
    const mockClient = createMockCliClient();
    const manager = {
      configPath: "/tmp/runtime-config.json",
      policy: () => ({ installEnabled: true, sources: ["managed", "local"], registry: null }),
      list: vi.fn(async () => [
        { id: "model-renderer", version: "1.0.0", source: "managed", status: "ready" },
        // Manager's own copy of codex must be superseded by pkg.list
        { id: "codex", version: "old-version", source: "managed", status: "missing" }
      ]),
      inspect: vi.fn()
    };

    const url = await serve(manager, [], { cliPkgClient: mockClient });
    const response = await fetch(url);
    expect(response.status).toBe(200);

    const snapshot = await response.json();
    expect(snapshot.available).toBe(true);
    expect(snapshot.components).toHaveLength(4);

    const codex = snapshot.components.find((c: { id: string }) => c.id === "codex");
    expect(codex).toMatchObject({ id: "codex", version: "0.163.0", source: "local", status: "ready", entry: "/usr/local/bin/codex" });

    const claude = snapshot.components.find((c: { id: string }) => c.id === "claude");
    // "uninstalled" from pkg_rpc is mapped to "missing" for frontend compatibility
    expect(claude).toMatchObject({ id: "claude", status: "missing" });

    const dsh = snapshot.components.find((c: { id: string }) => c.id === "dsh");
    expect(dsh).toMatchObject({ id: "dsh", status: "downloading", stage: "downloading", percent: 45 });

    const modelRenderer = snapshot.components.find((c: { id: string }) => c.id === "model-renderer");
    expect(modelRenderer).toMatchObject({ id: "model-renderer", version: "1.0.0", source: "managed", status: "ready" });
  });

  it("proxies codex / claude / dsh install, cancel, remove, discover to cliPkgClient", async () => {
    const mockClient = createMockCliClient();
    const managerInstall = vi.fn();
    const managerRemove = vi.fn();
    const managerConfigure = vi.fn();
    const manager = {
      inspect: vi.fn(),
      install: managerInstall,
      remove: managerRemove,
      configure: managerConfigure,
      policy: () => ({ installEnabled: true, sources: ["managed", "local"], registry: null })
    };

    const url = await serve(manager, [], { cliPkgClient: mockClient });

    // 1. install
    const installRes = await fetch(`${url}/codex/install`, { method: "POST" });
    expect(installRes.status).toBe(202);
    expect(await installRes.json()).toEqual({ ok: true });
    expect(mockClient.install).toHaveBeenCalledWith({ id: "codex", async: true });
    expect(managerInstall).not.toHaveBeenCalled();

    // 2. cancel
    const cancelRes = await fetch(`${url}/claude/cancel`, { method: "POST" });
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toEqual({ ok: true });
    expect(mockClient.cancel).toHaveBeenCalledWith({ id: "claude" });

    // 3. remove
    const removeRes = await fetch(`${url}/dsh/remove`, { method: "POST" });
    expect(removeRes.status).toBe(200);
    expect(await removeRes.json()).toEqual({ ok: true });
    expect(mockClient.remove).toHaveBeenCalledWith({ id: "dsh" });
    expect(managerRemove).not.toHaveBeenCalled();

    // 4. discover
    const discoverRes = await fetch(`${url}/codex/discover`, { method: "POST" });
    expect(discoverRes.status).toBe(200);
    expect(await discoverRes.json()).toEqual({
      candidates: [{ entry: "/opt/codex", version: "0.163.0", source: "local", kind: "executable" }]
    });
    expect(mockClient.probeLocal).toHaveBeenCalledWith({ id: "codex" });

    // 5. configure
    const configRes = await fetch(`${url}/dsh/configure`, {
      method: "POST",
      body: JSON.stringify({ source: "local", path: "/bin/dsh" })
    });
    expect(configRes.status).toBe(200);
    expect(await configRes.json()).toEqual({ ok: true });
    expect(managerConfigure).toHaveBeenCalledWith("dsh", { source: "local", path: "/bin/dsh" });
  });

  it("keeps model-renderer strictly bounded to manager (never routed to woohaa3-cli)", async () => {
    const mockClient = createMockCliClient();
    const managerInstall = vi.fn(async () => {});
    const managerRemove = vi.fn(async () => {});
    const managerDiscoverLocal = vi.fn(async () => [{ entry: "/dist/model-renderer", version: "1.0.0", source: "managed", kind: "executable" }]);
    const managerInspect = vi.fn(async () => {});

    const manager = {
      inspect: managerInspect,
      install: managerInstall,
      remove: managerRemove,
      discoverLocal: managerDiscoverLocal,
      policy: () => ({ installEnabled: true, sources: ["managed", "local"], registry: null })
    };

    const url = await serve(manager, [], { cliPkgClient: mockClient });

    // 1. install model-renderer
    const installRes = await fetch(`${url}/model-renderer/install`, { method: "POST" });
    expect(installRes.status).toBe(202);
    expect(managerInspect).toHaveBeenCalledWith("model-renderer");
    expect(managerInstall).toHaveBeenCalledTimes(1);
    expect(mockClient.install).not.toHaveBeenCalled();

    // 2. remove model-renderer
    const removeRes = await fetch(`${url}/model-renderer/remove`, { method: "POST" });
    expect(removeRes.status).toBe(200);
    expect(managerRemove).toHaveBeenCalledWith("model-renderer");
    expect(mockClient.remove).not.toHaveBeenCalled();

    // 3. discover model-renderer
    const discoverRes = await fetch(`${url}/model-renderer/discover`, { method: "POST" });
    expect(discoverRes.status).toBe(200);
    expect(await discoverRes.json()).toEqual({
      candidates: [{ entry: "/dist/model-renderer", version: "1.0.0", source: "managed", kind: "executable" }]
    });
    expect(managerDiscoverLocal).toHaveBeenCalledWith("model-renderer");
    expect(mockClient.probeLocal).not.toHaveBeenCalled();
  });

  it("rejects install with 409 and does NOT call pkg.install when administrator disables installation", async () => {
    const mockClient = createMockCliClient();
    const manager = {
      inspect: vi.fn(),
      list: vi.fn(async () => []),
      policy: () => ({ installEnabled: false, sources: ["managed", "local"], registry: null })
    };

    const url = await serve(manager, [], { cliPkgClient: mockClient });

    // GET reports available: false and installEnabled: false with message
    const getRes = await fetch(url);
    expect(getRes.status).toBe(200);
    const snapshot = await getRes.json();
    expect(snapshot.available).toBe(false);
    expect(snapshot.installEnabled).toBe(false);
    expect(snapshot.message).toBe("管理员未启用运行时安装");

    // POST /codex/install returns 409 and never calls pkg.install
    const installRes = await fetch(`${url}/codex/install`, { method: "POST" });
    expect(installRes.status).toBe(409);
    expect(await installRes.json()).toMatchObject({ message: "管理员未启用运行时安装" });
    expect(mockClient.install).not.toHaveBeenCalled();
  });
});

describe("end-to-end integration with real local UDS JSON-RPC server", () => {
  it("interacts with a real JSON-RPC 2.0 Unix Domain Socket daemon using identity.json v2 by default", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "woohaa-uds-test-"));
    const runtimeDir = path.join(tmpDir, "runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });

    const socketPath = path.join(tmpDir, "daemon.sock");
    const testToken = "test-token-32-bytes-secure-hex123";
    const testWorkspace = "test-workspace-key";

    // Write identity.json (schemaVersion: 2)
    const identityContent = {
      schemaVersion: 2,
      workspaceKey: testWorkspace,
      pid: process.pid,
      socketPath,
      token: testToken,
      startedAt: Date.now(),
      runtimeVersion: "0.1.0",
      runtimeBuild: "sha256:dummy"
    };
    fs.writeFileSync(path.join(runtimeDir, "identity.json"), JSON.stringify(identityContent));

    const rpcCalls: Array<{ method: string; params?: unknown }> = [];

    // Start mock JSON-RPC daemon on UDS
    const udsServer = net.createServer((socket) => {
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          expect(req.jsonrpc).toBe("2.0");
          expect(req.token).toBe(testToken);
          expect(req.workspaceKey).toBe(testWorkspace);
          rpcCalls.push({ method: req.method, params: req.params });

          let result: unknown = { ok: true };
          if (req.method === "pkg.list") {
            result = {
              available: true,
              components: [
                { id: "codex", version: "0.163.0", source: "system", status: "ready", available: true, entry: "/uds/bin/codex" }
              ]
            };
          } else if (req.method === "pkg.install") {
            result = { id: req.params.id, status: "installing", ok: true };
          } else if (req.method === "pkg.cancel") {
            result = { id: req.params.id, cancelled: true };
          } else if (req.method === "pkg.remove") {
            result = { id: req.params.id, removed: true };
          } else if (req.method === "pkg.probeLocal") {
            result = { id: req.params.id, available: true, executable_path: "/uds/bin/codex", version: "0.163.0", source: "system" };
          }

          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
        }
      });
    });

    await new Promise<void>((resolve) => udsServer.listen(socketPath, resolve));
    cleanups.push(() => {
      udsServer.close();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    });

    const manager = {
      inspect: vi.fn(),
      list: vi.fn(async () => [{ id: "model-renderer", version: "2.0.0", source: "managed", status: "ready" }]),
      policy: () => ({ installEnabled: true, sources: ["managed", "local"], registry: null })
    };

    const url = await serve(manager, [], { stateDir: tmpDir });

    // 1. GET /api/runtime-components merges UDS codex + manager model-renderer
    const getRes = await fetch(url);
    expect(getRes.status).toBe(200);
    const snapshot = await getRes.json();
    expect(snapshot.available).toBe(true);
    expect(snapshot.components).toContainEqual(expect.objectContaining({ id: "codex", entry: "/uds/bin/codex" }));
    expect(snapshot.components).toContainEqual(expect.objectContaining({ id: "model-renderer", version: "2.0.0" }));

    // 2. POST /api/runtime-components/codex/install sends pkg.install over UDS
    const installRes = await fetch(`${url}/codex/install`, { method: "POST" });
    expect(installRes.status).toBe(202);
    expect(rpcCalls).toContainEqual({ method: "pkg.install", params: { id: "codex", async: true } });

    // 3. POST /api/runtime-components/codex/cancel sends pkg.cancel over UDS
    const cancelRes = await fetch(`${url}/codex/cancel`, { method: "POST" });
    expect(cancelRes.status).toBe(200);
    expect(rpcCalls).toContainEqual({ method: "pkg.cancel", params: { id: "codex" } });

    // 4. POST /api/runtime-components/codex/remove sends pkg.remove over UDS
    const removeRes = await fetch(`${url}/codex/remove`, { method: "POST" });
    expect(removeRes.status).toBe(200);
    expect(rpcCalls).toContainEqual({ method: "pkg.remove", params: { id: "codex" } });

    // 5. POST /api/runtime-components/codex/discover sends pkg.probeLocal over UDS
    const discoverRes = await fetch(`${url}/codex/discover`, { method: "POST" });
    expect(discoverRes.status).toBe(200);
    expect(await discoverRes.json()).toEqual({
      candidates: [{ entry: "/uds/bin/codex", version: "0.163.0", source: "local", kind: "executable" }]
    });
    expect(rpcCalls).toContainEqual({ method: "pkg.probeLocal", params: { id: "codex" } });
  });

  it("normalizes woohaa3-cli boolean availability (without explicit status) to ready/preparing/missing", async () => {
    const cliPkgClient = {
      ...createMockCliClient(),
      list: vi.fn(async () => ({
        available: true,
        components: [
          { id: "codex", version: "codex-cli 0.170.0", source: "system", installed: false, available: true, installing: false, path: "/bin/codex" },
          { id: "claude", version: "2.1.0", source: "managed", installed: true, available: true, installing: false, path: "/pkg/claude" },
          { id: "dsh", version: "0.2.2", source: "npm-registry", installed: false, available: false, installing: true },
          { id: "opencode", version: "", source: "npm-registry", installed: false, available: false, installing: false }
        ]
      }))
    } as unknown as CliPkgClient;

    const manager = {
      inspect: vi.fn(),
      list: vi.fn(async () => []),
      policy: () => ({ installEnabled: true, sources: ["managed", "local"], registry: null })
    };
    const url = await serve(manager, [], { cliPkgClient });
    const snapshot = await (await fetch(url)).json();
    expect(snapshot.components).toEqual([
      expect.objectContaining({ id: "codex", status: "ready", source: "local", path: "/bin/codex" }),
      expect.objectContaining({ id: "claude", status: "ready", source: "managed", path: "/pkg/claude" }),
      expect.objectContaining({ id: "dsh", status: "preparing" }),
      expect.objectContaining({ id: "opencode", status: "missing" })
    ]);
  });
});
