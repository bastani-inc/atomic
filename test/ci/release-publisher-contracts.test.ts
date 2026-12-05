import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { bunExecutable, readJson, spawnSyncCollect } from "../helpers/runtime.js";

type NativeManifest = {
	name: string;
	version: string;
	optionalDependencies?: Record<string, string>;
};

const root = fileURLToPath(new URL("../..", import.meta.url));
const packageVersion = "1.2.3-alpha.1";
const nativePackageNames = [
	"@bastani/atomic-natives-darwin-arm64",
	"@bastani/atomic-natives-darwin-x64",
	"@bastani/atomic-natives-linux-arm64-gnu",
	"@bastani/atomic-natives-linux-arm64-musl",
	"@bastani/atomic-natives-linux-x64-gnu",
	"@bastani/atomic-natives-linux-x64-musl",
	"@bastani/atomic-natives-win32-arm64-msvc",
	"@bastani/atomic-natives-win32-x64-msvc",
] as const;

const nativeBinaryNames = [
	"atomic_natives.darwin-arm64.node",
	"atomic_natives.darwin-x64.node",
	"atomic_natives.linux-arm64-gnu.node",
	"atomic_natives.linux-arm64-musl.node",
	"atomic_natives.linux-x64-gnu.node",
	"atomic_natives.linux-x64-musl.node",
	"atomic_natives.win32-arm64-msvc.node",
	"atomic_natives.win32-x64-msvc.node",
] as const;

/**
 * This test stages a native package, then spawns four real CLI child processes
 * -- `napi create-npm-dirs`, `napi artifacts`, `napi prepublish`, and
 * `bun pm pack` -- plus a `tar` extraction, which is the publish pipeline's own
 * command sequence rather than a stub of it. Idle it lands near 22s, which is
 * 73% of the 30000 ms suite default: over the flaky-test gate's 70% fail line,
 * and over the budget outright on a loaded or Windows runner.
 *
 * Named and kept at the call site, per the per-test timeout policy in AGENTS.md
 * -- a bare literal here says nothing about why the cost is structural rather
 * than a slow test nobody fixed. The commands themselves are already sub-second
 * each; the cost is process startup, so making the test faster means not
 * exercising the real pipeline.
 */
const NATIVE_RELEASE_PACK_TIMEOUT_MS = 120_000;

test(
	"prepared native root tarball contains all eight exact-version optional dependencies",
	async () => {
		const stage = mkdtempSync(join(tmpdir(), "atomic-native-release-contract-"));
		const nativeDir = join(stage, "native");
		const outputDir = join(stage, "packed");
		const version = packageVersion;
		try {
			mkdirSync(nativeDir);
			mkdirSync(outputDir);
			mkdirSync(join(stage, "scripts"), { recursive: true });
			for (const file of ["README.md", "CHANGELOG.md", "LICENSE", "NOTICE"]) {
				copyFileSync(join(root, "packages/natives", file), join(stage, file));
			}
			copyFileSync(
				join(root, "packages/natives/scripts/stage-platform-notices.ts"),
				join(stage, "scripts/stage-platform-notices.ts"),
			);
			for (const file of ["index.js", "index.d.ts"]) {
				copyFileSync(join(root, "packages/natives/native", file), join(nativeDir, file));
			}
			const sourceManifest = (await readJson(join(root, "packages/natives/package.json"))) as NativeManifest;
			writeFileSync(join(stage, "package.json"), `${JSON.stringify({ ...sourceManifest, version }, null, 2)}\n`);
			for (const file of nativeBinaryNames) writeFileSync(join(nativeDir, file), "fixture");

			// The publish pipeline runs `bun run --cwd packages/natives <script>`, which
			// resolves bins from packages/natives/node_modules/.bin first. Since the
			// @napi-rs/cli 3.8.1 bump npm nests the CLI there instead of hoisting it to
			// the root .bin, so this staged copy needs the same lookup order.
			const toolPath = [
				join(root, "packages/natives/node_modules/.bin"),
				join(root, "node_modules/.bin"),
				process.env.PATH,
			]
				.filter(Boolean)
				.join(delimiter);
			const env = { ...process.env, PATH: toolPath };
			// Bun's `$` shell was the only import of the `bun` module in the suites. The
			// commands themselves are unchanged, including `bun pm pack`, which is what
			// the publish pipeline actually runs.
			const run = (command: string, args: string[]): void => {
				const result = spawnSyncCollect([command, ...args], { cwd: stage, env });
				assert.equal(result.exitCode, 0, `${command} ${args.join(" ")}\n${result.stderr.toString()}`);
			};
			const bun = bunExecutable();
			run(bun, ["run", "create-npm-dirs"]);
			run(bun, ["run", "artifacts"]);
			run(bun, ["run", "prepublish:native", "--", "--skip-optional-publish"]);
			run(bun, ["pm", "pack", "--destination", outputDir, "--quiet"]);

			const tarballs = readdirSync(outputDir).filter((file) => file.endsWith(".tgz"));
			assert.equal(tarballs.length, 1);
			// Keep the archive name relative so GNU tar does not parse a Windows drive as a remote host.
			const extracted = spawnSyncCollect(["tar", "-xOf", tarballs[0] as string, "package/package.json"], {
				cwd: outputDir,
			});
			assert.equal(extracted.exitCode, 0, extracted.stderr.toString());
			const packedJson = extracted.stdout.toString();
			const packed = JSON.parse(packedJson) as NativeManifest;
			assert.equal(packed.name, "@bastani/atomic-natives");
			assert.equal(packed.version, version);
			assert.deepEqual(Object.keys(packed.optionalDependencies ?? {}).sort(), [...nativePackageNames].sort());
			for (const dependency of nativePackageNames) {
				assert.equal(packed.optionalDependencies?.[dependency], version, dependency);
			}
			// Each install gets its binary from the matching platform package alone: the root carries none.
			const listed = spawnSyncCollect(["tar", "-tf", tarballs[0] as string], { cwd: outputDir });
			assert.equal(listed.exitCode, 0, listed.stderr.toString());
			assert.deepEqual(
				listed.stdout
					.toString()
					.split("\n")
					.filter((entry) => entry.endsWith(".node")),
				[],
			);
			assert.ok(
				listed.stdout.toString().split("\n").includes("package/NOTICE"),
				"root @bastani/atomic-natives tarball must ship NOTICE",
			);
			for (const [index, dependency] of nativePackageNames.entries()) {
				const platformDir = join(stage, "npm", dependency.slice("@bastani/atomic-natives-".length));
				assert.ok(existsSync(join(platformDir, nativeBinaryNames[index] as string)), dependency);
				assert.ok(existsSync(join(platformDir, "NOTICE")), `${dependency} must ship NOTICE`);
				const platformManifest = (await readJson(join(platformDir, "package.json"))) as { files?: string[] };
				assert.ok(platformManifest.files?.includes("NOTICE"), `${dependency} files must include NOTICE`);
			}
		} finally {
			rmSync(stage, { recursive: true, force: true });
		}
	},
	NATIVE_RELEASE_PACK_TIMEOUT_MS,
);
