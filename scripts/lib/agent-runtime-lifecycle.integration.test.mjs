import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { hashKey } from "./agent-runtime-endpoints.mjs";
import { createAgentSupervisorHost, readRuntimeIdentity, supervisorRpc } from "./agent-runtime-supervisor-host.mjs";

const ROOT = path.resolve(new URL("../..", import.meta.url).pathname);
const CLI_BIN = process.env.WOOHAA3_CLI_BIN || "/tmp/woohaa3-replace-target/gate/debug/woohaa3-cli";

function cli(stateDir, workspaceKey, command) {
	return JSON.parse(execFileSync(CLI_BIN, ["daemon", command, "--state", stateDir, "--workspace-key", workspaceKey], { encoding: "utf8", timeout: 10_000 }));
}

async function waitProcessExit(pid, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			process.kill(pid, 0);
			await new Promise((resolve) => setTimeout(resolve, 100));
		} catch {
			return true;
		}
	}
	return false;
}

test("devsvr restart reuses the same woohaa3-cli daemon and only explicit stop ends it", async () => {
	if (!fs.existsSync(CLI_BIN)) {
		console.warn(`跳过 woohaa3-cli 生命周期集成测试（产物缺失：${CLI_BIN}）`);
		return;
	}
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "woohaa-runtime-lifecycle-"));
	fs.chmodSync(stateDir, 0o700);
	const runtimeDir = path.join(stateDir, "runtime");
	fs.mkdirSync(runtimeDir, { mode: 0o700 });
	const workspaceKey = hashKey(path.join(stateDir, "workspace"));
	const first = createAgentSupervisorHost({ root: ROOT, runtimeDir, stateDir, workspaceKey, cliBin: CLI_BIN, startupTimeoutMs: 10_000 });
	let pid;
	try {
		const ensured = await first.ensure();
		assert.equal(ensured.reused, false);
		pid = ensured.pid;
		const id1 = readRuntimeIdentity(runtimeDir);
		assert.equal(id1.status, "ok");
		assert.equal(id1.identity.pid, pid);
		assert.equal(id1.identity.schemaVersion, 2);

		// 模拟 devsvr 正常退出：只停止探活，不停止 daemon。
		await first.stop();

		// 运行时仍健康；新 devsvr 直接复用同一 pid，不产生第二个 daemon。
		assert.equal((await supervisorRpc({ socketPath: ensured.socketPath, token: ensured.token, workspaceKey }, "runtime.ping")).workspaceKey, workspaceKey);
		const second = createAgentSupervisorHost({ root: ROOT, runtimeDir, stateDir, workspaceKey, cliBin: CLI_BIN, startupTimeoutMs: 10_000 });
		const reused = await second.ensure();
		assert.equal(reused.reused, true);
		assert.equal(reused.pid, pid);
		assert.equal(readRuntimeIdentity(runtimeDir).identity.pid, pid);

		const status = cli(stateDir, workspaceKey, "status");
		assert.equal(status.response?.result?.ok, true);
		assert.equal(status.identity?.pid, pid);

		// 只有显式 daemon stop 终止运行时。
		const stopped = cli(stateDir, workspaceKey, "stop");
		assert.equal(stopped.result?.ok, true);
		assert.equal(await waitProcessExit(pid), true, "daemon stop 后进程应在 5 秒内退出");
		await second.stop();
	} finally {
		if (pid) {
			try { cli(stateDir, workspaceKey, "stop"); } catch { /* already stopped */ }
			await waitProcessExit(pid, 2000);
		}
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
});

test("desktop supervisor starts woohaa3-cli with workspace and protected paths", async () => {
	if (!fs.existsSync(CLI_BIN)) {
		console.warn(`跳过 woohaa3-cli workspace 集成测试（产物缺失：${CLI_BIN}）`);
		return;
	}
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), "woohaa-desktop-workspace-"));
	fs.chmodSync(temp, 0o700);
	const stateDir = path.join(temp, "state");
	const runtimeDir = path.join(stateDir, "runtime");
	const workspaceRoot = path.join(temp, "workspaces");
	const protectedPaths = [path.join(temp, "secrets"), path.join(temp, "media")];
	fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
	for (const dir of protectedPaths) fs.mkdirSync(dir);
	const workspaceKey = hashKey(temp);
	const supervisor = createAgentSupervisorHost({
		root: ROOT,
		runtimeDir,
		stateDir,
		workspaceKey,
		cliBin: CLI_BIN,
		canvasWorkspaceRoot: workspaceRoot,
		canvasWorkspaceProtectedPaths: protectedPaths,
		startupTimeoutMs: 10_000
	});
	let pid = null;
	try {
		const runtime = await supervisor.ensure();
		pid = runtime.pid;
		const rpc = (method, params = {}) => supervisorRpc(runtime, method, params);
		const settings = await rpc("workspace.settings");
		assert.equal(settings.available, true);
		assert.equal(settings.rootPath, workspaceRoot);
		const handle = await rpc("workspace.acquire", { owner: "owner", canvasId: "canvas", requestId: "request" });
		assert.equal(handle.canvasId, "canvas");
		for (const [index, targetPath] of protectedPaths.entries()) {
			await assert.rejects(
				rpc("workspace.migrate", { operationId: `protected-${index}`, targetPath, expectedRootRevision: settings.rootRevision }),
				/重叠|protected|受保护|不允许/i
			);
		}
	} finally {
		await supervisor.stop();
		if (pid) {
			try { cli(stateDir, workspaceKey, "stop"); } catch { /* already stopped */ }
			await waitProcessExit(pid, 2000);
		}
		fs.rmSync(temp, { recursive: true, force: true });
	}
});
