import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { PreparedAgentRoleTurn } from "@woohaa3/contracts";
import { createCliExecutorClient } from "./cli-executor-client.js";
import { createExtensionExecutorRuntime } from "./executor-runtime.js";
import { startMockCliDaemon, type MockTurnHandler } from "./test-cli-daemon.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const prepared = {
  schemaVersion: 1,
  roleRef: { namespacedId: "test/reply", roleId: "reply", extensionId: "test", revision: "1", descriptorDigest: "d", artifactId: "a" },
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  nativeCapabilities: [],
  output: { kind: "reply" },
  inputDigest: "i",
  contextDigest: "c",
  attachmentDigests: [],
  target: {},
  preparedHash: "hash"
} as PreparedAgentRoleTurn;

async function fixture(handler: MockTurnHandler, id = "custom") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "executor-extension-"));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const daemon = await startMockCliDaemon({
    socketPath: path.join(dir, "daemon.sock"),
    token: "daemon",
    workspaceKey: "test",
    handlers: { [id]: handler }
  });
  cleanup.push(() => daemon.close());
  const callbacks = new Map<string, (method: string, params: unknown) => Promise<unknown>>();
  const leases: Array<{ turnId: string; requestId: string; owner: string; methods: readonly string[] }> = [];
  const server = net.createServer(socket => {
    let buffer = "";
    socket.on("data", chunk => {
      buffer += String(chunk);
      const lines = buffer.split("\n"); buffer = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const request = JSON.parse(line);
        const cb = callbacks.get(request.params.leaseId);
        void Promise.resolve().then(() => {
          if (!cb || request.token !== "host" || request.method !== "extension.call") throw new Error("revoked");
          return cb(request.params.method, request.params.params);
        }).then(
          result => socket.write(JSON.stringify({ id: request.id, ok: true, result }) + "\n"),
          error => socket.write(JSON.stringify({ id: request.id, ok: false, error: String(error) }) + "\n")
        );
      }
    });
  });
  const hostSocket = path.join(dir, "host.sock");
  await new Promise<void>(resolve => server.listen(hostSocket, resolve));
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  let next = 0;
  const runtime = createExtensionExecutorRuntime({
    socketPath: daemon.socketPath,
    token: "daemon",
    workspaceKey: "test",
    executor: "",
    bridge: { socketPath: hostSocket, token: "host", workspaceKey: "test" },
    hostCalls: {
      registerCall(cb, claims) {
        const leaseId = String(++next); callbacks.set(leaseId, cb);
        if (claims) leases.push({ turnId: claims.turnId, requestId: claims.requestId, owner: claims.owner, methods: claims.methods });
        return { leaseId, release: () => { callbacks.delete(leaseId); } };
      }
    }
  });
  const definition = { extensionId: "external-extension", activate: () => undefined };
  const client = createCliExecutorClient({ socketPath: daemon.socketPath, token: "daemon", workspaceKey: "test" });
  return { dir, daemon, runtime, definition, callbacks, leases, client };
}

it("provides standardized facade without dynamic registration, scopes host calls, replays results, and never leaks credentials", async () => {
  const f = await fixture(async (_input, ctx) => {
    const value = await ctx.hostCall("credential");
    ctx.emit("stage", { stage: "running" });
    return { status: "succeeded", result: { authorized: value === "credential-never-journal" } };
  });
  const binding = await f.runtime.activate(f.definition, 1);
  cleanup.push(() => binding!.dispose());
  expect(f.daemon.requests.map(r => r.method)).toEqual([]);
  const input = { executor: "custom", owner: "alice", requestId: "one", prepared, hostCall: async () => "credential-never-journal" };
  expect(await binding!.service.run(input)).toMatchObject({ status: "succeeded", result: { authorized: true } });
  expect(await binding!.service.query(input)).toMatchObject({ status: "succeeded", result: { authorized: true } });
  expect(await binding!.service.query({ ...input, owner: "bob" })).toBeNull();
  expect(f.callbacks.size).toBe(0);
  expect(JSON.stringify(f.daemon.requests)).not.toContain("credential-never-journal");
  await expect(binding!.service.run({ ...input, executor: "" })).rejects.toThrow("Executor id is required");
  await binding!.dispose();
  await expect(binding!.service.run({ ...input, requestId: "after-disable" })).rejects.toThrow();
  const methods = f.daemon.requests.map(r => r.method);
  expect(methods).not.toContain("executor.register");
  expect(methods).not.toContain("executor.unregister");
  expect(methods).not.toContain("executor.detach");
});

it("unload cancels and drains an active turn before removing its host lease", async () => {
  const f = await fixture(async (_input, ctx) => {
    await new Promise(resolve => ctx.signal.addEventListener("abort", () => setTimeout(resolve, 30), { once: true }));
    return { status: "cancelled", result: { cleaned: true } };
  });
  const binding = await f.runtime.activate(f.definition, 1);
  const operation = binding!.service.run({ executor: "custom", owner: "alice", requestId: "slow", prepared });
  while ((await f.client.listTurns()).turns.length === 0) await new Promise(resolve => setTimeout(resolve, 5));
  await binding!.dispose();
  expect(await operation).toMatchObject({ status: "cancelled", result: { cleaned: true } });
  expect(f.callbacks.size).toBe(0);
  expect(f.daemon.requests.map(r => r.method)).not.toContain("executor.unregister");
});

/**
 * 宿主没配独立执行器时，扩展必须照常激活。
 *
 * 拥有 `agent-connection-provider` 的扩展还提供连接发现与目录投影，不依赖执行器能力：
 * 未配置执行器时返回 undefined，不让整个扩展激活失败。
 */
it("宿主未配置执行器时返回 undefined 而不是让整个扩展激活失败", () => {
  const runtime = createExtensionExecutorRuntime(undefined);
  const definition = { extensionId: "sdk-agent", activate: () => undefined };
  return expect(runtime.activate(definition, 1)).resolves.toBeUndefined();
});

it("explicit cancellation revokes host calls immediately and waits for cleanup", async () => {
  const f = await fixture(async (_input, ctx) => {
    await new Promise(resolve => ctx.signal.addEventListener("abort", resolve, { once: true }));
    let revoked = false;
    try { await ctx.hostCall("credential"); } catch { revoked = true; }
    return { status: "cancelled", result: { revoked } };
  });
  const binding = await f.runtime.activate(f.definition, 1);
  cleanup.push(() => binding!.dispose());
  const input = { executor: "custom", owner: "alice", requestId: "cancel", prepared, hostCall: async () => "secret" };
  const operation = binding!.service.run(input);
  while ((await f.client.listTurns()).turns.length === 0) await new Promise(resolve => setTimeout(resolve, 5));
  await binding!.service.cancel(input);
  expect(await operation).toMatchObject({ status: "cancelled", result: { revoked: true } });
  expect(f.callbacks.size).toBe(0);
});

it("does not forward a credential resolved after cancellation", async () => {
  const f = await fixture(async (_input, ctx) => {
    try { await ctx.hostCall("credential"); return { status: "succeeded" }; }
    catch { return { status: "cancelled", result: { revoked: true } }; }
  });
  const binding = await f.runtime.activate(f.definition, 1);
  cleanup.push(() => binding!.dispose());
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let release!: (value: string) => void;
  const credential = new Promise<string>(resolve => { release = resolve; });
  const input = {
    executor: "custom", owner: "alice", requestId: "credential-race", prepared,
    hostCall: async () => { started(); return credential; }
  };
  const operation = binding!.service.run(input);
  await ready;
  const cancellation = binding!.service.cancel(input);
  release("credential-never-forwarded");
  await cancellation;
  expect(await operation).toMatchObject({ status: "cancelled", result: { revoked: true } });
});

it("detaches on host shutdown/reload without cancelling in-flight turns", async () => {
  const f = await fixture(async () => {
    await new Promise(resolve => setTimeout(resolve, 120));
    return { status: "succeeded", result: "kept-running" };
  });
  const first = await f.runtime.activate(f.definition, 1);
  const operation = first!.service.run({ executor: "custom", owner: "alice", requestId: "shutdown", prepared });
  while ((await f.client.listTurns()).turns.length === 0) await new Promise(resolve => setTimeout(resolve, 5));
  await first!.dispose("shutdown");
  expect(await operation).toMatchObject({ status: "succeeded", result: "kept-running" });
  const replacement = await f.runtime.activate(f.definition, 2);
  expect(await replacement!.service.run({ executor: "custom", owner: "alice", requestId: "after-shutdown", prepared }))
    .toMatchObject({ status: "succeeded", result: "kept-running" });
  await replacement!.dispose("disable");
  expect(f.daemon.requests.map(r => r.method)).not.toContain("executor.detach");
});

it("disable and upgrade still cancel and drain only the affected extension turns", async () => {
  const f = await fixture(async (_input, ctx) => {
    await new Promise(resolve => ctx.signal.addEventListener("abort", resolve, { once: true }));
    return { status: "cancelled", result: "drained" };
  });
  const binding = await f.runtime.activate(f.definition, 1);
  const first = binding!.service.run({ executor: "custom", owner: "alice", requestId: "disable", prepared });
  const second = binding!.service.run({ executor: "custom", owner: "bob", requestId: "sibling", prepared });
  while ((await f.client.listTurns()).turns.filter(turn => turn.status === "running").length < 2) await new Promise(resolve => setTimeout(resolve, 5));
  await binding!.dispose("disable");
  expect(await first).toMatchObject({ status: "cancelled", result: "drained" });
  expect(await second).toMatchObject({ status: "cancelled", result: "drained" });
  const afterUpgrade = await f.runtime.activate(f.definition, 2);
  const third = afterUpgrade!.service.run({ executor: "custom", owner: "alice", requestId: "upgrade", prepared });
  while ((await f.client.listTurns()).turns.filter(turn => turn.status === "running").length < 1) await new Promise(resolve => setTimeout(resolve, 5));
  await afterUpgrade!.dispose("upgrade");
  expect(await third).toMatchObject({ status: "cancelled" });
});

it("binds each lease to the channel-declared host methods only (tasks 2.4/3.2)", async () => {
  const f = await fixture(async (_input, ctx) => {
    const value = await ctx.hostCall("connection.get");
    return { status: "succeeded", result: value };
  });
  const binding = await f.runtime.activate(f.definition, 1);
  const input = { executor: "custom", owner: "alice", requestId: "methods", prepared, hostMethods: ["connection.get", "connection.credential"] as const, hostCall: async () => "ok" };
  expect(await binding!.service.run(input)).toMatchObject({ status: "succeeded" });
  expect(f.leases).toEqual([{ turnId: expect.any(String), requestId: "methods", owner: "alice", methods: ["connection.get", "connection.credential"] }]);
  const runCallsBeforeResume = f.daemon.requests.filter(r => r.method === "turn.run").length;
  // 接管复跑同一回合时，lease 仍只声明同一组方法，不扩大范围，也不重复提交 turn.run。
  await binding!.service.run({ ...input, since: 0 });
  expect(f.leases).toHaveLength(2);
  expect(f.leases[1]).toEqual(f.leases[0]);
  expect(f.daemon.requests.filter(r => r.method === "turn.run")).toHaveLength(runCallsBeforeResume);
  expect(f.daemon.requests.some(r => r.method === "turn.adopt")).toBe(true);
  await binding!.dispose();
});

it("resolves mcpEndpoint dynamically after activation when host binds a random loopback port later", async () => {
  const f = await fixture(async () => ({ status: "succeeded" }));
  let currentUrl = "http://127.0.0.1:5180/mcp/model-canvas";
  const runtime = createExtensionExecutorRuntime({
    socketPath: f.daemon.socketPath,
    token: "daemon",
    workspaceKey: "test",
    executor: "",
    bridge: { socketPath: path.join(f.dir, "host.sock"), token: "host", workspaceKey: "test" },
    get mcpEndpoint() { return currentUrl; },
    hostCalls: { registerCall() { return { leaseId: "1", release() {} }; } }
  });
  const binding = await runtime.activate(f.definition, 1);
  cleanup.push(() => binding!.dispose());
  expect(runtime.optionsFor("external-extension", 1, "custom")?.mcpEndpoint).toBe("http://127.0.0.1:5180/mcp/model-canvas");
  currentUrl = "http://127.0.0.1:54356/mcp/model-canvas";
  const resolved = runtime.optionsFor("external-extension", 1, "custom");
  expect(resolved?.mcpEndpoint).toBe("http://127.0.0.1:54356/mcp/model-canvas");
  currentUrl = "http://127.0.0.1:59388/mcp/model-canvas";
  expect(resolved?.mcpEndpoint).toBe("http://127.0.0.1:59388/mcp/model-canvas");
});
