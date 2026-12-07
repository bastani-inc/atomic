import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSyncCollect } from "./runtime.js";

/** Downloading SQLite on a cold cache and compiling it, under CI load. */
export const MACOS_SQLITE_BUILD_TIMEOUT_MS = 300_000;

const defaultRepoRoot = resolve(import.meta.dirname, "../..");

export interface PrepareBundledMacosSqliteOptions {
	readonly platform?: NodeJS.Platform;
	readonly arch?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly repoRoot?: string;
	readonly timeoutMs?: number;
	readonly runBuild?: (
		args: readonly string[],
		options: { cwd: string; timeout: number; env: NodeJS.ProcessEnv },
	) => {
		readonly exitCode: number;
		readonly stderr: Buffer | string;
	};
}

/**
 * Stages the pinned macOS bundled `libsqlite3.dylib` at `destinationPath`.
 *
 * When `ATOMIC_MACOS_SQLITE_DIR` is set (as in CI and release builds), copies
 * `<ATOMIC_MACOS_SQLITE_DIR>/libsqlite3.darwin-<arch>.dylib` directly without touching the network or compiler, and
 * fails loudly if that prebuilt file is missing. Otherwise builds it via `scripts/build-macos-sqlite.sh` using the
 * shared cache. No-op off macOS.
 */
export function prepareBundledMacosSqlite(
	destinationPath: string,
	options: PrepareBundledMacosSqliteOptions = {},
): boolean {
	const platform = options.platform ?? process.platform;
	if (platform !== "darwin") return false;
	const arch = (options.arch ?? process.arch) === "arm64" ? "arm64" : "x64";
	const env = options.env ?? process.env;
	const prebuiltDir = env.ATOMIC_MACOS_SQLITE_DIR?.trim();
	mkdirSync(dirname(destinationPath), { recursive: true });
	if (prebuiltDir) {
		const prebuilt = join(prebuiltDir, `libsqlite3.darwin-${arch}.dylib`);
		let stats: ReturnType<typeof statSync>;
		try {
			stats = statSync(prebuilt);
		} catch {
			assert.fail(`ATOMIC_MACOS_SQLITE_DIR is set, but the prebuilt SQLite library is missing: ${prebuilt}`);
		}
		assert.ok(stats.isFile(), `ATOMIC_MACOS_SQLITE_DIR entry is not a regular file: ${prebuilt}`);
		copyFileSync(prebuilt, destinationPath);
		return true;
	}
	const repoRoot = options.repoRoot ?? defaultRepoRoot;
	const timeout = options.timeoutMs ?? MACOS_SQLITE_BUILD_TIMEOUT_MS;
	const runBuild = options.runBuild ?? spawnSyncCollect;
	const built = runBuild(["bash", join(repoRoot, "scripts/build-macos-sqlite.sh"), arch, destinationPath], {
		cwd: repoRoot,
		timeout,
		env,
	});
	assert.equal(built.exitCode, 0, typeof built.stderr === "string" ? built.stderr : built.stderr.toString());
	return true;
}
