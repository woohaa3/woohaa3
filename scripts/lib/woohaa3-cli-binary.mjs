import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * 计算原生二进制文件的 SHA-256 摘要（小写 64 位 hex），用于制品升级 drain 判定。
 *
 * 与 woohaa3-cli 的 compute_runtime_build() 对齐。
 *
 * @param {string} binPath
 * @returns {string}
 */
export function computeBinaryBuildDigest(binPath) {
	const bytes = fs.readFileSync(binPath);
	return crypto.createHash("sha256").update(bytes).digest("hex");
}

/**
 * 按优先级定位原生 woohaa3-cli 二进制可执行文件。
 *
 * 优先级：
 * 1. 显式环境变量 WOOHAA3_CLI_BIN；
 * 2. 随包分发路径（如 bin/woohaa3-cli[.exe]、runtime/woohaa3-cli[.exe]、resources/woohaa3-cli[.exe] 等）；
 * 3. 本地开发构建路径（woohaa3-cli/target/release/woohaa3-cli、woohaa3-cli/target/debug/woohaa3-cli、网关构建产物、或 PATH 中的 woohaa3-cli）。
 *
 * @param {{
 *   root?: string,
 *   resourceRoot?: string,
 *   env?: NodeJS.ProcessEnv,
 *   platform?: NodeJS.Platform
 * }} [options]
 * @returns {string | null}
 */
export function resolveWoohaa3CliBinary({
	root = null,
	resourceRoot = null,
	env = process.env,
	platform = process.platform
} = {}) {
	const binaryName = platform === "win32" ? "woohaa3-cli.exe" : "woohaa3-cli";

	// 1. 显式环境变量 WOOHAA3_CLI_BIN
	if (env.WOOHAA3_CLI_BIN && typeof env.WOOHAA3_CLI_BIN === "string" && env.WOOHAA3_CLI_BIN.trim()) {
		const candidate = path.resolve(env.WOOHAA3_CLI_BIN.trim());
		if (fs.existsSync(candidate)) return candidate;
	}

	// 2. 随包分发路径
	const bases = [resourceRoot, root].filter(Boolean);
	for (const base of bases) {
		const candidates = [
			path.join(base, "bin", binaryName),
			path.join(base, "runtime", binaryName),
			path.join(base, "resources", binaryName),
			path.join(base, "tools", binaryName),
			path.join(base, binaryName)
		];
		for (const candidate of candidates) {
			if (fs.existsSync(candidate)) return path.resolve(candidate);
		}
	}

	// 3. 本地开发构建路径
	if (root) {
		const repoCandidates = [
			path.join(root, "woohaa3-cli", "target", "release", binaryName),
			path.join(root, "woohaa3-cli", "target", "debug", binaryName),
			path.join(root, "..", "woohaa3-cli", "target", "release", binaryName),
			path.join(root, "..", "woohaa3-cli", "target", "debug", binaryName)
		];
		for (const candidate of repoCandidates) {
			if (fs.existsSync(candidate)) return path.resolve(candidate);
		}
	}

	// PATH 中的 woohaa3-cli
	const pathEnv = env.PATH || "";
	const dirs = pathEnv.split(path.delimiter);
	for (const dir of dirs) {
		if (!dir) continue;
		const candidate = path.join(dir, binaryName);
		if (fs.existsSync(candidate)) return path.resolve(candidate);
	}

	return null;
}

/**
 * 定位原生 woohaa3-cli 二进制；缺失时抛出明确异常。
 *
 * @param {Parameters<typeof resolveWoohaa3CliBinary>[0]} [options]
 * @returns {string}
 */
export function requireWoohaa3CliBinary(options = {}) {
	const bin = resolveWoohaa3CliBinary(options);
	if (!bin) {
		throw new Error("未找到原生 woohaa3-cli 可执行文件（请设置 WOOHAA3_CLI_BIN 或确保编译产物存在）");
	}
	return bin;
}
