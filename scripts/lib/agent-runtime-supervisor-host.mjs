/**
 * 执行器运行时的宿主侧接入：连接既有 `woohaa3-cli` daemon，缺失时才按需拉起。
 *
 * change: 2026-11-10-split-agent-runtime-lifecycle（任务 1.3 / design D5）
 * change: 2026-11-20-replace-legacy-executor-with-woohaa3-cli（原生 woohaa3-cli 单轨）
 *
 * 运行时是 **workspace 级独立实例**：宿主与开发启动器只负责探活与连接，不拥有它的生命周期。
 * - 先读 `identity.json`（schemaVersion = 2）身份快照并 `runtime.ping`，workspace/schema/build 匹配就复用；
 * - 端点缺失或进程已退出才 detached 拉起原生 `woohaa3-cli daemon start`；
 * - `stopWatch()` / `stop()` 只停止探活，不终止 daemon。
 *
 * 端点命名与 Windows 差异见 ./agent-runtime-endpoints.mjs。
 */

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { hashKey, supervisorEndpoint } from "./agent-runtime-endpoints.mjs";
import { computeBinaryBuildDigest, resolveWoohaa3CliBinary } from "./woohaa3-cli-binary.mjs";

/** 默认探活间隔：足够快地把故障窗口缩到 2 秒级，又不至于频繁写日志。 */
export const SUPERVISOR_WATCH_INTERVAL_MS = 2000;

/** 单次 RPC 的上限；Supervisor 卡死时不能让探活永远挂着。 */
const RPC_TIMEOUT_MS = 3000;
/** 探活使用更短的超时：卡死的进程也要在下一轮之前被判定为不可用。 */
const PING_TIMEOUT_MS = 2000;
const STARTUP_TIMEOUT_MS = 5000;

/** 与 `woohaa3-protocol` identity schema 对齐。 */
export const EXECUTOR_IDENTITY_SCHEMA_VERSION = 2;

function delay(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function describeError(error) {
	return `${error?.code ?? ""} ${error?.message ?? error}`.trim();
}

/** 与 `woohaa3-cli` JSON-RPC 2.0 JSONL 协议一致的 RPC 客户端（启动器与测试共用）。 */
export function supervisorRpc(config, method, params = {}, timeoutMs = RPC_TIMEOUT_MS) {
	return new Promise((resolve, reject) => {
		const socket = net.createConnection(config.socketPath);
		let buffer = "";
		const id = Date.now();
		const timer = setTimeout(() => { socket.destroy(); reject(new Error("Agent Supervisor 连接超时")); }, timeoutMs);
		const finish = (error, value) => { clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve(value); };
		socket.setEncoding("utf8");
		socket.on("data", chunk => {
			buffer += String(chunk);
			const lines = buffer.split(/\r?\n/);
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line) continue;
				try {
					const response = JSON.parse(line);
					if (response.id !== id) continue;
					if (response.error) finish(new Error(response.error.message || response.error.data?.code || "Agent Supervisor 请求失败"));
					else finish(null, response.result);
				} catch { /* 等待完整 JSON 行 */ }
			}
		});
		socket.once("error", error => finish(error));
		socket.once("connect", () => socket.write(JSON.stringify({ jsonrpc: "2.0", id, token: config.token, workspaceKey: config.workspaceKey, method, params }) + "\n"));
	});
}

/**
 * 读取 `woohaa3-cli` 身份快照；不在这里创建目录（创建语义归 daemon）。
 *
 * 定位 `<runtimeDir>/identity.json`（次选 `<runtimeDir>/runtime/identity.json`），
 * 校验目录 0700、文件 0600 与 schemaVersion === 2。
 *
 * 返回 `{ status: "missing" | "legacy" | "malformed" | "insecure" | "incompatible" | "ok", identity? }`。
 */
export function readRuntimeIdentity(runtimeDir) {
	let identityPath = path.join(runtimeDir, "identity.json");
	if (!fs.existsSync(identityPath) && fs.existsSync(path.join(runtimeDir, "runtime", "identity.json"))) {
		identityPath = path.join(runtimeDir, "runtime", "identity.json");
	}
	const dirToValidate = path.dirname(identityPath);

	let dirStat;
	try {
		dirStat = fs.lstatSync(dirToValidate);
	} catch (error) {
		if (error?.code === "ENOENT") return { status: "missing" };
		return { status: "malformed", message: describeError(error) };
	}
	if (process.platform !== "win32") {
		if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return { status: "insecure", message: "运行时目录必须是真实目录" };
		if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) return { status: "insecure", message: "运行时目录必须属于当前用户" };
		if ((dirStat.mode & 0o077) !== 0) return { status: "insecure", message: "运行时目录必须为私有目录（0700）" };
	}

	let text;
	try {
		text = fs.readFileSync(identityPath, "utf8");
	} catch (error) {
		if (error?.code === "ENOENT") return { status: "missing" };
		return { status: "malformed", message: describeError(error) };
	}
	if (process.platform !== "win32") {
		try {
			const fileStat = fs.lstatSync(identityPath);
			if (!fileStat.isFile() || fileStat.isSymbolicLink()) return { status: "insecure", message: "身份快照必须是真实文件" };
			if (typeof process.getuid === "function" && fileStat.uid !== process.getuid()) return { status: "insecure", message: "身份快照必须属于当前用户" };
			if ((fileStat.mode & 0o077) !== 0) return { status: "insecure", message: "身份快照必须为私有文件（0600）" };
		} catch (error) {
			return { status: "malformed", message: describeError(error) };
		}
	}

	let value;
	try {
		value = JSON.parse(text);
	} catch {
		return { status: "malformed", message: "identity.json 不是合法 JSON" };
	}
	if (!value || typeof value !== "object" || typeof value.schemaVersion !== "number") {
		return { status: "legacy", message: "identity.json 缺少 schemaVersion" };
	}
	if (value.schemaVersion !== EXECUTOR_IDENTITY_SCHEMA_VERSION) {
		return { status: "incompatible", message: `运行时 schema ${value.schemaVersion} 与当前 ${EXECUTOR_IDENTITY_SCHEMA_VERSION} 不兼容`, identity: value };
	}
	const strings = ["workspaceKey", "token", "runtimeVersion"];
	if (strings.some(key => typeof value[key] !== "string" || value[key].trim() === "")
		|| typeof value.socketPath !== "string"
		|| !Number.isInteger(value.pid) || value.pid <= 0
		|| !Number.isFinite(value.startedAt) || value.startedAt <= 0) {
		return { status: "malformed", message: "identity.json 字段不完整" };
	}
	return {
		status: "ok",
		identity: {
			schemaVersion: value.schemaVersion,
			workspaceKey: value.workspaceKey,
			pid: value.pid,
			socketPath: value.socketPath,
			token: value.token,
			startedAt: value.startedAt,
			runtimeVersion: value.runtimeVersion,
			runtimeBuild: value.runtimeBuild ?? value.runtime_build ?? "",
			bootId: value.bootId ?? value.boot_id ?? "",
			stateDir: value.stateDir ?? value.state_dir ?? ""
		}
	};
}

/**
 * @param {{
 *   root: string,
 *   runtimeDir: string,
 *   stateDir?: string,
 *   workspaceKey?: string,
 *   cliBin?: string,
 *   expectedRuntimeBuild?: string,
 *   canvasWorkspaceRoot?: string,
 *   canvasWorkspaceProtectedPaths?: string[],
 *   extensionDirs?: string[],
 *   rpc?: typeof supervisorRpc,
 *   spawnProcess?: typeof spawn,
 *   stopRuntime?: () => Promise<void>,
 *   readIdentity?: typeof readRuntimeIdentity,
 *   log?: (message: string) => void,
 *   watchIntervalMs?: number,
 *   startupTimeoutMs?: number
 * }} options
 */
export function createAgentSupervisorHost({
	root,
	runtimeDir,
	stateDir = null,
	workspaceKey = hashKey(path.resolve(root)),
	cliBin = null,
	expectedRuntimeBuild = null,
	canvasWorkspaceRoot = null,
	canvasWorkspaceProtectedPaths = [],
	extensionDirs = null,
	rpc = supervisorRpc,
	spawnProcess = spawn,
	stopRuntime = null,
	readIdentity = readRuntimeIdentity,
	log = () => undefined,
	watchIntervalMs = SUPERVISOR_WATCH_INTERVAL_MS,
	startupTimeoutMs = STARTUP_TIMEOUT_MS
} = {}) {
	const socketPath = supervisorEndpoint({ workspaceKey, runtimeDir });
	const resolvedStateDir = stateDir ?? (path.basename(runtimeDir) === "runtime" ? path.dirname(runtimeDir) : runtimeDir);
	const activeCliBin = cliBin || resolveWoohaa3CliBinary({ root, env: process.env });

	const resolvedExpectedBuild = (() => {
		if (expectedRuntimeBuild) return expectedRuntimeBuild;
		if (activeCliBin && fs.existsSync(activeCliBin)) {
			try { return computeBinaryBuildDigest(activeCliBin); } catch {}
		}
		return null;
	})();

	/** 制品升级：停掉同 workspace 的旧 daemon 后再起随包版本。 */
	const stopExistingRuntime = async () => {
		const bin = activeCliBin || resolveWoohaa3CliBinary({ root, env: process.env });
		if (!bin) throw new Error("未找到原生 woohaa3-cli 可执行文件，无法停止旧执行器");
		try {
			execFileSync(bin, ["daemon", "stop", "--state", resolvedStateDir, "--workspace-key", workspaceKey], {
				cwd: root,
				stdio: ["ignore", "pipe", "pipe"],
				encoding: "utf8",
				windowsHide: true,
				timeout: 15_000
			});
		} catch (error) {
			const detail = [error?.stdout, error?.stderr].filter(Boolean).join(" ").trim();
			throw new Error(`旧执行器运行时停止失败：${describeError(error)}${detail ? `（${detail}）` : ""}`);
		}
	};
	const stopRuntimeImpl = stopRuntime ?? stopExistingRuntime;

	let config = null;
	let pending = null;
	let timer = null;
	let checking = false;
	let stopped = false;

	const pingIdentity = async (identity) => {
		const state = await rpc({ socketPath: identity.socketPath, token: identity.token, workspaceKey: identity.workspaceKey }, "runtime.ping", {}, PING_TIMEOUT_MS);
		return state?.workspaceKey === workspaceKey;
	};

	const launch = async () => {
		if (stopped) throw new Error("Agent Supervisor 已停止");
		const stored = readIdentity(runtimeDir);
		if (stored.status === "ok") {
			const identity = stored.identity;
			if (identity.workspaceKey !== workspaceKey) {
				throw new Error(`运行时属于其它 workspace（${identity.workspaceKey}），拒绝复用也不结束该实例`);
			}
			let healthy = false;
			try {
				healthy = await pingIdentity(identity);
			} catch (error) {
				log(`执行器运行时探活失败（${describeError(error)}），按缺失处理`);
			}
			if (healthy) {
				const currentBuild = identity.runtimeBuild;
				const workspaceReady = !canvasWorkspaceRoot || await rpc({ socketPath: identity.socketPath, token: identity.token, workspaceKey }, "workspace.settings").then(value => value?.available === true, () => false);
				if ((!resolvedExpectedBuild || currentBuild === resolvedExpectedBuild) && workspaceReady) {
					log(`复用执行器运行时（pid ${identity.pid}，${identity.runtimeVersion}）`);
					return { socketPath: identity.socketPath, token: identity.token, workspaceKey, runtimeDir, pid: identity.pid, reused: true };
				}
				log(`执行器运行时制品已更新（${currentBuild || "未记录"} → ${resolvedExpectedBuild}），重启运行时`);
				await stopRuntimeImpl();
			} else {
				log(`执行器运行时端点无响应（pid ${identity.pid}），按缺失处理`);
			}
		} else if (stored.status === "legacy" || stored.status === "incompatible") {
			// 旧运行时不是「缺失」：不接管，也不结束；端点可能仍被它占用。
			throw new Error(`执行器运行时${stored.status === "legacy" ? "缺少身份版本" : "版本不兼容"}：${stored.message}；请显式 daemon stop 后重启`);
		} else if (stored.status === "insecure") {
			throw new Error(`执行器运行时目录不满足私有权限：${stored.message}`);
		}

		const bin = activeCliBin || resolveWoohaa3CliBinary({ root, env: process.env });
		if (!bin) throw new Error("未找到原生 woohaa3-cli 可执行文件（设置 WOOHAA3_CLI_BIN 或传入 cliBin）");

		const cliArgs = ["daemon", "start", "--state", resolvedStateDir, "--workspace-key", workspaceKey];
		if (canvasWorkspaceRoot) {
			cliArgs.push("--canvas-workspace-root", canvasWorkspaceRoot);
			for (const p of canvasWorkspaceProtectedPaths) {
				cliArgs.push("--protected-path", p);
			}
		}
		const resolvedExtDirs = (() => {
			const list = [];
			const seen = new Set();
			const addDir = (raw) => {
				if (typeof raw !== "string" || !raw.trim()) return;
				const abs = path.isAbsolute(raw.trim()) ? path.resolve(raw.trim()) : path.resolve(root, raw.trim());
				if (seen.has(abs)) return;
				if (!fs.existsSync(abs)) return;
				seen.add(abs);
				list.push(abs);
			};
			if (Array.isArray(extensionDirs) && extensionDirs.length > 0) {
				for (const d of extensionDirs) addDir(d);
			} else {
				const rawEnv = process.env.WOOHAA3_EXTENSION_DIRS;
				if (typeof rawEnv === "string" && rawEnv.trim()) {
					for (const part of rawEnv.split(",")) addDir(part);
				}
				addDir(path.join(root, "web", "extensions"));
			}
			return list;
		})();
		for (const dir of resolvedExtDirs) {
			cliArgs.push("--ext-dir", dir);
		}

		const child = spawnProcess(bin, cliArgs, {
			cwd: root, detached: true, stdio: "ignore", windowsHide: true
		});
		child.unref();

		const deadline = Date.now() + startupTimeoutMs;
		let lastError;
		while (Date.now() < deadline) {
			if (stopped) throw new Error("Agent Supervisor 已停止");
			try {
				const cur = readIdentity(runtimeDir);
				if (cur.status === "ok") {
					const state = await rpc({ socketPath: cur.identity.socketPath, token: cur.identity.token, workspaceKey }, "runtime.ping", {}, PING_TIMEOUT_MS);
					if (state?.workspaceKey === workspaceKey) {
						return { socketPath: cur.identity.socketPath, token: cur.identity.token, workspaceKey, runtimeDir, pid: cur.identity.pid, reused: false };
					}
				}
			} catch (error) {
				lastError = error;
			}
			await delay(100);
		}
		throw new Error(`Agent Supervisor 启动超时${lastError ? `（${describeError(lastError)}）` : ""}`);
	};

	/** 幂等：启动期与探活可能并发调用，只允许一次 spawn。 */
	const ensure = () => {
		if (pending) return pending;
		pending = (async () => {
			const next = await launch();
			config = next;
			return next;
		})().finally(() => { pending = null; });
		return pending;
	};

	const ping = async () => {
		if (!config) throw new Error("Agent Supervisor 尚未启动");
		return rpc(config, "runtime.ping", {}, PING_TIMEOUT_MS);
	};

	const check = async () => {
		if (stopped || checking || pending) return;
		checking = true;
		try {
			if (config) {
				try {
					const state = await rpc(config, "runtime.ping", {}, PING_TIMEOUT_MS);
					if (state?.workspaceKey === workspaceKey) return;
				} catch (error) {
					log(`Agent Supervisor 无响应（${describeError(error)}），自动重启中`);
				}
			}
			config = null;
			await ensure();
			log(`Agent Supervisor 已恢复（pid ${config?.pid ?? "unknown"}）`);
		} catch (error) {
			log(`Agent Supervisor 自动恢复失败：${error.message}，下一轮继续重试`);
		} finally {
			checking = false;
		}
	};

	/** 只停止探活；运行时继续存活（spec: 启动器退出不停止运行时）。 */
	const stopWatch = () => {
		if (timer) clearInterval(timer);
		timer = null;
	};

	const startWatch = () => {
		if (timer || stopped) return;
		timer = setInterval(() => void check(), watchIntervalMs);
		timer.unref?.();
	};

	const stop = async () => {
		stopped = true;
		stopWatch();
		if (pending) await pending.catch(() => undefined);
		config = null;
	};

	return { socketPath, ensure, ping, check, startWatch, stopWatch, stop };
}
