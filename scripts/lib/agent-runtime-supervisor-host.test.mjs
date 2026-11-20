import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createAgentSupervisorHost, readRuntimeIdentity, supervisorRpc } from "./agent-runtime-supervisor-host.mjs";

const ROOT = path.resolve(new URL("../..", import.meta.url).pathname);
const CLI_BIN = process.env.WOOHAA3_CLI_BIN || "/tmp/woohaa3-replace-target/gate/debug/woohaa3-cli";

function fixture({ workspaceKey = "workspace-a", identity, cliBin = "/bin/echo", expectedRuntimeBuild = "digest-v1" } = {}) {
	const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "woohaa-runtime-host-"));
	fs.chmodSync(runtimeDir, 0o700);
	const calls = [];
	const spawns = [];
	const host = createAgentSupervisorHost({
		root: ROOT,
		runtimeDir,
		workspaceKey,
		cliBin,
		expectedRuntimeBuild,
		rpc: async (config, method) => {
			calls.push({ method, token: config.token, socketPath: config.socketPath });
			if (method === "runtime.ping") return { workspaceKey: config.workspaceKey, pid: 4242, ok: true };
			throw new Error(`unexpected method ${method}`);
		},
		spawnProcess: (command, args) => {
			spawns.push({ command, args });
			return { unref() {} };
		},
		startupTimeoutMs: 300
	});
	if (identity !== null) {
		fs.writeFileSync(path.join(runtimeDir, "identity.json"), JSON.stringify({
			schemaVersion: 2,
			workspaceKey,
			pid: 4242,
			socketPath: path.join(runtimeDir, "daemon.sock"),
			token: "persisted-token",
			startedAt: Date.now(),
			runtimeVersion: "0.1.0",
			runtimeBuild: "digest-v1",
			...identity
		}), { mode: 0o600 });
	}
	return { runtimeDir, calls, spawns, host };
}

test("reuses a matching healthy runtime and its persisted token", async (t) => {
	const { runtimeDir, calls, spawns, host } = fixture();
	t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
	const config = await host.ensure();
	assert.equal(config.reused, true);
	assert.equal(config.pid, 4242);
	assert.equal(config.token, "persisted-token");
	assert.equal(config.runtimeDir, runtimeDir);
	assert.equal(spawns.length, 0);
	assert.equal(calls[0].method, "runtime.ping");
});

test("a healthy instance is never restarted by the watch", async (t) => {
	const { runtimeDir, spawns, host } = fixture();
	t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
	await host.ensure();
	await host.check();
	await host.check();
	assert.equal(spawns.length, 0);
});

test("a foreign workspace is reported, not reused or killed", async (t) => {
	const { runtimeDir, calls, spawns, host } = fixture({ identity: { workspaceKey: "workspace-b" } });
	t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
	await assert.rejects(() => host.ensure(), /其它 workspace/);
	assert.equal(spawns.length, 0);
	// 不向对方端点发任何请求，也不改写快照。
	assert.equal(calls.length, 0);
	assert.ok(fs.existsSync(path.join(runtimeDir, "identity.json")));
});

test("a legacy snapshot missing schemaVersion is not adopted and is left untouched", async (t) => {
	const { runtimeDir, spawns, host } = fixture({ identity: null });
	t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
	fs.writeFileSync(path.join(runtimeDir, "identity.json"), JSON.stringify({ workspaceKey: "workspace-a", pid: 1, socketPath: "/tmp/x", token: "t", startedAt: 1 }), { mode: 0o600 });
	await assert.rejects(() => host.ensure(), /缺少身份版本/);
	assert.equal(spawns.length, 0);
	assert.equal(readRuntimeIdentity(runtimeDir).status, "legacy");
});

test("stopping the watch never shuts the runtime down", async (t) => {
	const { runtimeDir, calls, host } = fixture();
	t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
	await host.ensure();
	await host.stop();
	assert.equal(calls.some(call => call.method === "shutdown" || call.method === "runtime.stop"), false);
});

test("missing woohaa3-cli binary fails clearly without spawning", async (t) => {
	const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "woohaa-runtime-nobin-"));
	fs.chmodSync(runtimeDir, 0o700);
	t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
	const savedCliBin = process.env.WOOHAA3_CLI_BIN;
	const savedPath = process.env.PATH;
	delete process.env.WOOHAA3_CLI_BIN;
	process.env.PATH = "";
	t.after(() => {
		if (savedCliBin === undefined) delete process.env.WOOHAA3_CLI_BIN;
		else process.env.WOOHAA3_CLI_BIN = savedCliBin;
		process.env.PATH = savedPath;
	});
	const spawns = [];
	const host = createAgentSupervisorHost({
		root: runtimeDir,
		runtimeDir,
		workspaceKey: "workspace-nobin",
		rpc: async (config) => ({ workspaceKey: config.workspaceKey, pid: 1 }),
		spawnProcess: () => { spawns.push(true); return { unref() {} }; },
		startupTimeoutMs: 100
	});
	await assert.rejects(() => host.ensure(), /未找到原生 woohaa3-cli/);
	assert.equal(spawns.length, 0);
});

test("readRuntimeIdentity parses identity.json v2 and validates permissions", () => {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "woohaa-cli-ident-"));
	fs.chmodSync(tempDir, 0o700);
	try {
		// 1. Missing
		assert.equal(readRuntimeIdentity(tempDir).status, "missing");

		// 2. Malformed JSON
		const identFile = path.join(tempDir, "identity.json");
		fs.writeFileSync(identFile, "{ bad json", { mode: 0o600 });
		assert.equal(readRuntimeIdentity(tempDir).status, "malformed");

		// 3. Legacy snapshot missing schemaVersion
		fs.writeFileSync(identFile, JSON.stringify({ workspaceKey: "w1", pid: 123 }), { mode: 0o600 });
		assert.equal(readRuntimeIdentity(tempDir).status, "legacy");

		// 4. Incompatible schemaVersion
		fs.writeFileSync(identFile, JSON.stringify({ schemaVersion: 99, workspaceKey: "w1", pid: 123 }), { mode: 0o600 });
		assert.equal(readRuntimeIdentity(tempDir).status, "incompatible");

		// 5. Incomplete fields
		fs.writeFileSync(identFile, JSON.stringify({ schemaVersion: 2, workspaceKey: "w1" }), { mode: 0o600 });
		assert.equal(readRuntimeIdentity(tempDir).status, "malformed");

		// 6. Valid v2
		fs.writeFileSync(identFile, JSON.stringify({
			schemaVersion: 2,
			workspaceKey: "ws-valid",
			pid: 9999,
			socketPath: "/tmp/sock.sock",
			token: "token-abc",
			startedAt: Date.now(),
			runtimeVersion: "0.1.0",
			runtimeBuild: "sha256:build123",
			bootId: "boot-1",
			stateDir: tempDir
		}), { mode: 0o600 });
		const result = readRuntimeIdentity(tempDir);
		assert.equal(result.status, "ok");
		assert.equal(result.identity.workspaceKey, "ws-valid");
		assert.equal(result.identity.pid, 9999);
		assert.equal(result.identity.token, "token-abc");
		assert.equal(result.identity.runtimeBuild, "sha256:build123");
		assert.equal(result.identity.bootId, "boot-1");

		// 7. Reading from <stateDir>/runtime/identity.json
		const subRuntime = path.join(tempDir, "runtime");
		fs.mkdirSync(subRuntime, { mode: 0o700 });
		fs.unlinkSync(identFile);
		fs.writeFileSync(path.join(subRuntime, "identity.json"), JSON.stringify({
			schemaVersion: 2,
			workspaceKey: "ws-nested",
			pid: 8888,
			socketPath: "/tmp/nested.sock",
			token: "token-nested",
			startedAt: Date.now(),
			runtimeVersion: "0.1.0"
		}), { mode: 0o600 });
		const nestedResult = readRuntimeIdentity(tempDir);
		assert.equal(nestedResult.status, "ok");
		assert.equal(nestedResult.identity.workspaceKey, "ws-nested");
		assert.equal(nestedResult.identity.pid, 8888);
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});

test("supervisorRpc sends JSON-RPC 2.0 with top-level token and workspaceKey", async () => {
	const net = await import("node:net");
	const socketPath = path.join(os.tmpdir(), `test-rpc-${Date.now()}.sock`);
	const receivedRequests = [];
	const server = net.createServer((conn) => {
		conn.on("data", (chunk) => {
			const req = JSON.parse(String(chunk).trim());
			receivedRequests.push(req);
			if (req.method === "runtime.ping") {
				conn.write(JSON.stringify({
					jsonrpc: "2.0",
					id: req.id,
					result: { ok: true, workspaceKey: req.workspaceKey }
				}) + "\n");
			} else if (req.method === "fail.test") {
				conn.write(JSON.stringify({
					jsonrpc: "2.0",
					id: req.id,
					error: { code: -32001, message: "unauthorized", data: { code: "unauthorized" } }
				}) + "\n");
			}
		});
	});
	await new Promise((resolve) => server.listen(socketPath, resolve));
	try {
		const res = await supervisorRpc({ socketPath, token: "tok-1", workspaceKey: "ws-1" }, "runtime.ping");
		assert.equal(res.ok, true);
		assert.equal(res.workspaceKey, "ws-1");
		assert.equal(receivedRequests[0].jsonrpc, "2.0");
		assert.equal(receivedRequests[0].token, "tok-1");
		assert.equal(receivedRequests[0].workspaceKey, "ws-1");

		await assert.rejects(
			() => supervisorRpc({ socketPath, token: "tok-1", workspaceKey: "ws-1" }, "fail.test"),
			/unauthorized/
		);
	} finally {
		server.close();
		try { fs.unlinkSync(socketPath); } catch {}
	}
});

test("runtimeBuild upgrade drains and restarts daemon", async () => {
	const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "woohaa-cli-upgrade-"));
	fs.chmodSync(runtimeDir, 0o700);
	const workspaceKey = "workspace-upgrade";
	fs.writeFileSync(path.join(runtimeDir, "identity.json"), JSON.stringify({
		schemaVersion: 2,
		workspaceKey,
		pid: 5001,
		socketPath: "/tmp/prev.sock",
		token: "token-prev",
		startedAt: Date.now(),
		runtimeVersion: "0.1.0",
		runtimeBuild: "old-digest-sha256"
	}), { mode: 0o600 });

	const stops = [];
	const spawns = [];
	const host = createAgentSupervisorHost({
		root: ROOT,
		runtimeDir,
		workspaceKey,
		cliBin: "/bin/echo",
		expectedRuntimeBuild: "new-digest-sha256",
		rpc: async (config, method) => {
			if (method === "runtime.ping") return { workspaceKey: config.workspaceKey, pid: 5001 };
			throw new Error(`unexpected method ${method}`);
		},
		spawnProcess: (command, args) => {
			spawns.push({ command, args });
			fs.writeFileSync(path.join(runtimeDir, "identity.json"), JSON.stringify({
				schemaVersion: 2,
				workspaceKey,
				pid: 5002,
				socketPath: "/tmp/prev.sock",
				token: "token-new",
				startedAt: Date.now(),
				runtimeVersion: "0.1.0",
				runtimeBuild: "new-digest-sha256"
			}), { mode: 0o600 });
			return { unref() {} };
		},
		stopRuntime: async () => { stops.push(true); },
		startupTimeoutMs: 500
	});

	const config = await host.ensure();
	assert.equal(stops.length, 1);
	assert.equal(spawns.length, 1);
	assert.equal(config.pid, 5002);
	fs.rmSync(runtimeDir, { recursive: true, force: true });
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function stopCliDaemon(stateDir, workspaceKey, pid) {
	try {
		execFileSync(CLI_BIN, ["daemon", "stop", "--state", stateDir, "--workspace-key", workspaceKey], {
			encoding: "utf8",
			timeout: 10_000
		});
	} catch { /* already stopped */ }
	if (pid) {
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline) {
			try {
				process.kill(pid, 0);
				await wait(100);
			} catch {
				break;
			}
		}
	}
}

test("restarts a woohaa3-cli daemon that was killed externally", async () => {
	if (!fs.existsSync(CLI_BIN)) {
		console.warn(`跳过 real binary 重启验证（产物缺失：${CLI_BIN}）`);
		return;
	}
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "woohaa-supervisor-restart-"));
	fs.chmodSync(stateDir, 0o700);
	const runtimeDir = path.join(stateDir, "runtime");
	fs.mkdirSync(runtimeDir, { mode: 0o700 });
	const workspaceKey = "workspace-restart";
	const logs = [];
	const host = createAgentSupervisorHost({
		root: ROOT,
		runtimeDir,
		stateDir,
		workspaceKey,
		cliBin: CLI_BIN,
		watchIntervalMs: 50,
		startupTimeoutMs: 10_000,
		log: (message) => logs.push(message)
	});
	let activePid = null;
	try {
		const first = await host.ensure();
		activePid = first.pid;
		const firstState = await host.ping();
		assert.equal(firstState.workspaceKey, workspaceKey);
		assert.equal(readRuntimeIdentity(runtimeDir).identity.pid, first.pid);

		host.startWatch();
		// 模拟外部强杀：进程消失，socket 文件残留。
		if (process.platform === "win32") process.kill(first.pid);
		else process.kill(first.pid, "SIGKILL");
		await wait(100);

		const deadline = Date.now() + 10_000;
		let restartedPid = null;
		while (Date.now() < deadline) {
			try {
				const identity = readRuntimeIdentity(runtimeDir);
				if (identity.status === "ok" && identity.identity.pid !== first.pid) {
					const state = await host.ping();
					if (state.workspaceKey === workspaceKey) {
						restartedPid = identity.identity.pid;
						activePid = restartedPid;
						break;
					}
				}
			} catch { /* restart in progress */ }
			await wait(100);
		}
		assert.ok(restartedPid, `运行时未自动恢复；日志：${logs.join(" | ")}`);
		assert.notEqual(restartedPid, first.pid);
	} finally {
		await host.stop();
		await stopCliDaemon(stateDir, workspaceKey, activePid);
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("integration with real woohaa3-cli binary: launch, ping, detach, reuse, stop", async () => {
	if (!fs.existsSync(CLI_BIN)) {
		console.warn(`跳过 real binary 验证（产物缺失：${CLI_BIN}）`);
		return;
	}

	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "woohaa-cli-real-state-"));
	fs.chmodSync(stateDir, 0o700);
	const runtimeDir = path.join(stateDir, "runtime");
	fs.mkdirSync(runtimeDir, { mode: 0o700 });
	const workspaceKey = "ws-real-test";

	const host = createAgentSupervisorHost({
		root: ROOT,
		runtimeDir,
		stateDir,
		workspaceKey,
		cliBin: CLI_BIN,
		startupTimeoutMs: 10_000
	});

	let pid = null;
	try {
		const ensured = await host.ensure();
		assert.equal(ensured.reused, false);
		pid = ensured.pid;
		assert.ok(pid > 0);

		// 验证 identity.json 已生成且为 schemaVersion 2
		const identity = readRuntimeIdentity(runtimeDir);
		assert.equal(identity.status, "ok");
		assert.equal(identity.identity.schemaVersion, 2);
		assert.equal(identity.identity.workspaceKey, workspaceKey);
		assert.equal(identity.identity.pid, pid);

		// 验证 JSON-RPC 2.0 runtime.ping 正常
		const pingRes = await host.ping();
		assert.equal(pingRes.workspaceKey, workspaceKey);

		// 测试 stopWatch() / stop() 不杀常驻 daemon
		await host.stop();

		// 验证 daemon 进程仍然存活且能够继续响应 ping
		const postStopPing = await supervisorRpc(
			{ socketPath: identity.identity.socketPath, token: identity.identity.token, workspaceKey },
			"runtime.ping"
		);
		assert.equal(postStopPing.workspaceKey, workspaceKey);

		// 验证二次启动复用相同 pid
		const host2 = createAgentSupervisorHost({
			root: ROOT,
			runtimeDir,
			stateDir,
			workspaceKey,
			cliBin: CLI_BIN,
			startupTimeoutMs: 10_000
		});
		const reused = await host2.ensure();
		assert.equal(reused.reused, true);
		assert.equal(reused.pid, pid);
		await host2.stop();
	} finally {
		await stopCliDaemon(stateDir, workspaceKey, pid);
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});
