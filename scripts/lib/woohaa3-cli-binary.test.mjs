import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { computeBinaryBuildDigest, requireWoohaa3CliBinary, resolveWoohaa3CliBinary } from "./woohaa3-cli-binary.mjs";

test("computeBinaryBuildDigest computes 64-char lowercase hex sha256", () => {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "woohaa-bin-digest-"));
	try {
		const file = path.join(tempDir, "mock-bin");
		fs.writeFileSync(file, "hello woohaa3-cli binary");
		const digest = computeBinaryBuildDigest(file);
		assert.match(digest, /^[0-9a-f]{64}$/);
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});

test("resolveWoohaa3CliBinary prioritizes WOOHAA3_CLI_BIN over packaged and repo paths", () => {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "woohaa-bin-resolve-"));
	try {
		const customBin = path.join(tempDir, "custom-bin");
		const packagedBin = path.join(tempDir, "bin", process.platform === "win32" ? "woohaa3-cli.exe" : "woohaa3-cli");
		fs.mkdirSync(path.dirname(packagedBin), { recursive: true });
		fs.writeFileSync(customBin, "custom");
		fs.writeFileSync(packagedBin, "packaged");

		// 1. Env var priority
		const resolvedEnv = resolveWoohaa3CliBinary({
			root: tempDir,
			env: { WOOHAA3_CLI_BIN: customBin }
		});
		assert.equal(resolvedEnv, customBin);

		// 2. Packaged distribution priority when env var absent
		const resolvedPackaged = resolveWoohaa3CliBinary({
			root: tempDir,
			env: {}
		});
		assert.equal(resolvedPackaged, packagedBin);
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});

test("requireWoohaa3CliBinary throws when no binary is found", () => {
	assert.throws(
		() => requireWoohaa3CliBinary({ root: "/non/existent/path", env: { PATH: "" } }),
		/未找到原生 woohaa3-cli 可执行文件/
	);
});
