import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { prepareBundledMacosSqlite } from "../helpers/macos-sqlite.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) removeTempDirectory(dir);
});

function tempDir(): string {
	const dir = makeTempDirectory("atomic-macos-sqlite-helper-");
	dirs.push(dir);
	return dir;
}

describe("prepareBundledMacosSqlite", () => {
	test("is a no-op off macOS", () => {
		const dir = tempDir();
		const dest = join(dir, "lib", "libsqlite3.dylib");
		let buildCalled = false;
		const staged = prepareBundledMacosSqlite(dest, {
			platform: "linux",
			arch: "x64",
			env: {},
			runBuild: () => {
				buildCalled = true;
				return { exitCode: 0, stderr: "" };
			},
		});
		assert.equal(staged, false);
		assert.equal(buildCalled, false);
		assert.equal(existsSync(dest), false);
	});

	test("copies the prebuilt library from ATOMIC_MACOS_SQLITE_DIR without invoking build-macos-sqlite.sh", () => {
		const dir = tempDir();
		const prebuiltDir = join(dir, "prebuilt");
		mkdirSync(prebuiltDir, { recursive: true });
		writeFileSync(join(prebuiltDir, "libsqlite3.darwin-arm64.dylib"), "prebuilt-arm64-dylib");
		const dest = join(dir, "out", "lib", "libsqlite3.dylib");
		let buildCalled = false;
		const staged = prepareBundledMacosSqlite(dest, {
			platform: "darwin",
			arch: "arm64",
			env: { ATOMIC_MACOS_SQLITE_DIR: prebuiltDir },
			runBuild: () => {
				buildCalled = true;
				return { exitCode: 0, stderr: "" };
			},
		});
		assert.equal(staged, true);
		assert.equal(buildCalled, false);
		assert.equal(readFileSync(dest, "utf8"), "prebuilt-arm64-dylib");
	});

	test("fails closed when ATOMIC_MACOS_SQLITE_DIR is set but the expected dylib is missing or a directory", () => {
		const dir = tempDir();
		const prebuiltDir = join(dir, "empty-prebuilt");
		mkdirSync(prebuiltDir, { recursive: true });
		const dest = join(dir, "out", "lib", "libsqlite3.dylib");
		let buildCalled = false;
		assert.throws(
			() =>
				prepareBundledMacosSqlite(dest, {
					platform: "darwin",
					arch: "arm64",
					env: { ATOMIC_MACOS_SQLITE_DIR: prebuiltDir },
					runBuild: () => {
						buildCalled = true;
						return { exitCode: 0, stderr: "" };
					},
				}),
			/libsqlite3\.darwin-arm64\.dylib/,
		);
		assert.equal(buildCalled, false);

		mkdirSync(join(prebuiltDir, "libsqlite3.darwin-x64.dylib"));
		assert.throws(
			() =>
				prepareBundledMacosSqlite(dest, {
					platform: "darwin",
					arch: "x64",
					env: { ATOMIC_MACOS_SQLITE_DIR: prebuiltDir },
					runBuild: () => {
						buildCalled = true;
						return { exitCode: 0, stderr: "" };
					},
				}),
			/not a regular file/,
		);
		assert.equal(buildCalled, false);
	});

	test("invokes build-macos-sqlite.sh with the host arch when ATOMIC_MACOS_SQLITE_DIR is unset", () => {
		const dir = tempDir();
		const dest = join(dir, "out", "lib", "libsqlite3.dylib");
		let seenArgs: readonly string[] | undefined;
		let seenEnv: NodeJS.ProcessEnv | undefined;
		const staged = prepareBundledMacosSqlite(dest, {
			platform: "darwin",
			arch: "x64",
			env: { ATOMIC_SQLITE_CACHE_DIR: join(dir, "shared-cache") },
			repoRoot: dir,
			runBuild: (args, opts) => {
				seenArgs = args;
				seenEnv = opts.env;
				writeFileSync(dest, "built-x64-dylib");
				return { exitCode: 0, stderr: "" };
			},
		});
		assert.equal(staged, true);
		assert.deepEqual(seenArgs, ["bash", join(dir, "scripts/build-macos-sqlite.sh"), "x64", dest]);
		assert.equal(seenEnv?.ATOMIC_SQLITE_CACHE_DIR, join(dir, "shared-cache"));
		assert.equal(readFileSync(dest, "utf8"), "built-x64-dylib");
	});

	test("surfaces build-macos-sqlite.sh failure stderr when ATOMIC_MACOS_SQLITE_DIR is unset or blank", () => {
		const dir = tempDir();
		const dest = join(dir, "out", "lib", "libsqlite3.dylib");
		assert.throws(
			() =>
				prepareBundledMacosSqlite(dest, {
					platform: "darwin",
					arch: "arm64",
					env: { ATOMIC_MACOS_SQLITE_DIR: "   " },
					repoRoot: dir,
					runBuild: () => ({ exitCode: 7, stderr: Buffer.from("curl: (7) Failed to connect") }),
				}),
			/curl: \(7\) Failed to connect/,
		);
	});
});
