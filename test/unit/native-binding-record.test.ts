// Covers the check that release archives run on each native binding they pack: it packs a binding only when the record
// its build wrote beside it shows this checkout's sources and the repository's own Rust flags built it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "vitest";
import { bunExecutable, spawnSyncCollect } from "../helpers/runtime.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const recordScript = join(root, "packages/natives/scripts/binding-record.ts");
const FIX = "npm run build --workspace=@bastani/atomic-natives";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** Runs the check build-binaries.sh runs on `file`. */
function check(file: string): { code: number | null; stderr: string } {
	const result = spawnSyncCollect([bunExecutable(), recordScript, file], { stdout: "pipe", stderr: "pipe" });
	return { code: result.exitCode, stderr: result.stderr.toString() };
}

/** A binding `name`, with the record a build of this checkout for `target` with `rustflags` writes beside it. */
function built(name: string, target: string, rustflags: string[]): string {
	const directory = mkdtempSync(join(tmpdir(), "atomic-binding-record-"));
	directories.push(directory);
	const file = join(directory, name);
	writeFileSync(file, "binding-fixture");
	const write = spawnSyncCollect(
		[
			bunExecutable(),
			"-e",
			`import { writeBindingRecord } from ${JSON.stringify(recordScript)};\nwriteBindingRecord(${JSON.stringify(file)}, ${JSON.stringify(target)}, ${JSON.stringify(rustflags)});`,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	assert.equal(write.exitCode, 0, write.stderr.toString());
	return file;
}

test("a binding built from this checkout with the repository's Rust flags for its target is packed", () => {
	assert.equal(check(built("atomic_natives.linux-x64-gnu.node", "x86_64-unknown-linux-gnu", [])).code, 0);
	const windows = built("atomic_natives.win32-x64-msvc.node", "x86_64-pc-windows-msvc", [
		"-C",
		"target-feature=+crt-static",
	]);
	assert.equal(check(windows).code, 0);
});

test("a binding built with a builder's own Rust flags, such as target-cpu=native, is refused with the fix", () => {
	const file = built("atomic_natives.linux-x64-gnu.node", "x86_64-unknown-linux-gnu", ["-C", "target-cpu=native"]);
	const { code, stderr } = check(file);
	assert.equal(code, 1);
	assert.match(
		stderr,
		/atomic_natives\.linux-x64-gnu\.node was built with the Rust flags \["-C","target-cpu=native"\], and this repository builds x86_64-unknown-linux-gnu with \[\]/u,
	);
	assert.ok(stderr.includes(FIX), stderr);
	// The Windows targets build with a static C runtime: a binding built without it is refused too.
	const dynamic = built("atomic_natives.win32-x64-msvc.node", "x86_64-pc-windows-msvc", []);
	assert.match(
		check(dynamic).stderr,
		/this repository builds x86_64-pc-windows-msvc with \["-C","target-feature=\+crt-static"\]/u,
	);
});

test("a binding without a record, with other bytes than its record describes, or from other sources is refused", () => {
	const unrecorded = built("atomic_natives.linux-x64-gnu.node", "x86_64-unknown-linux-gnu", []);
	rmSync(`${unrecorded}.build.json`);
	assert.match(check(unrecorded).stderr, /atomic_natives\.linux-x64-gnu\.node has no build record/u);

	const rebuilt = built("atomic_natives.linux-x64-gnu.node", "x86_64-unknown-linux-gnu", []);
	writeFileSync(rebuilt, "a binding from another build");
	assert.match(check(rebuilt).stderr, /has other bytes than the build its record describes/u);

	const older = built("atomic_natives.linux-x64-gnu.node", "x86_64-unknown-linux-gnu", []);
	const record = JSON.parse(readFileSync(`${older}.build.json`, "utf8"));
	writeFileSync(`${older}.build.json`, JSON.stringify({ ...record, sources: "0".repeat(64) }));
	assert.match(check(older).stderr, /was built from other sources than these/u);

	const misnamed = built("atomic_natives.linux-x64-gnu.node", "aarch64-unknown-linux-gnu", []);
	assert.match(check(misnamed).stderr, /the record beside atomic_natives\.linux-x64-gnu\.node is for/u);
});

test("a record a stopped build left half written, or not a record at all, is refused with the fix", () => {
	for (const content of ['{"binding": "atomic_natives.linux-x64-gnu.node", "sha2', "{}", "null"]) {
		const file = built("atomic_natives.linux-x64-gnu.node", "x86_64-unknown-linux-gnu", []);
		writeFileSync(`${file}.build.json`, content);
		const { code, stderr } = check(file);
		assert.equal(code, 1, content);
		assert.match(stderr, /the build record beside atomic_natives\.linux-x64-gnu\.node .* cannot be read/u);
		assert.ok(stderr.includes(FIX), stderr);
	}
	const unknown = built("atomic_natives.linux-x64-gnu.node", "x86_64-unknown-linux-gnu", []);
	const record = JSON.parse(readFileSync(`${unknown}.build.json`, "utf8"));
	writeFileSync(`${unknown}.build.json`, JSON.stringify({ ...record, target: "riscv64gc-unknown-linux-gnu" }));
	assert.match(
		check(unknown).stderr,
		/is for atomic_natives\.linux-x64-gnu\.node, built for riscv64gc-unknown-linux-gnu/u,
	);
});

test("a checkout with CRLF line ends, as Git writes on Windows, gives the sources the digest of the same LF sources", () => {
	const directory = mkdtempSync(join(tmpdir(), "atomic-native-sources-"));
	directories.push(directory);
	const digest = () => {
		const result = spawnSyncCollect(
			[
				bunExecutable(),
				"-e",
				`import { nativeSourcesDigest } from ${JSON.stringify(recordScript)};\nconsole.log(nativeSourcesDigest(${JSON.stringify(directory)}));`,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		return result.stdout.toString().trim();
	};
	writeFileSync(join(directory, "Cargo.toml"), '[workspace]\nmembers = ["crates/*"]\n');
	const lf = digest();
	writeFileSync(join(directory, "Cargo.toml"), '[workspace]\r\nmembers = ["crates/*"]\r\n');
	assert.equal(digest(), lf);
	writeFileSync(join(directory, "Cargo.toml"), '[workspace]\nmembers = ["crates/a"]\n');
	assert.notEqual(digest(), lf);
});

test("the release's own rewrite of the natives manifest, as napi prepublish makes, keeps the sources digest; a Rust or build script edit changes it", () => {
	const directory = mkdtempSync(join(tmpdir(), "atomic-native-sources-"));
	directories.push(directory);
	const digest = () => {
		const result = spawnSyncCollect(
			[
				bunExecutable(),
				"-e",
				`import { nativeSourcesDigest } from ${JSON.stringify(recordScript)};\nconsole.log(nativeSourcesDigest(${JSON.stringify(directory)}));`,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
		return result.stdout.toString().trim();
	};
	mkdirSync(join(directory, "crates", "atomic-natives", "src"), { recursive: true });
	mkdirSync(join(directory, "packages", "natives", "scripts"), { recursive: true });
	writeFileSync(join(directory, "crates", "atomic-natives", "src", "lib.rs"), "pub fn answer() -> u32 { 42 }\n");
	writeFileSync(join(directory, "packages", "natives", "scripts", "build-native.ts"), 'const args = ["build"];\n');
	writeFileSync(join(directory, "packages", "natives", "package.json"), '{"name": "@bastani/atomic-natives"}\n');
	const built = digest();
	// The publish job's "Prepare native packages" step adds the platform packages before the archives are packed.
	writeFileSync(
		join(directory, "packages", "natives", "package.json"),
		'{"name": "@bastani/atomic-natives", "optionalDependencies": {"@bastani/atomic-natives-linux-x64-gnu": "0.11.0"}}\n',
	);
	assert.equal(digest(), built);
	writeFileSync(
		join(directory, "packages", "natives", "scripts", "build-native.ts"),
		'const args = ["build", "--strip"];\n',
	);
	const rebuiltScript = digest();
	assert.notEqual(rebuiltScript, built);
	writeFileSync(join(directory, "crates", "atomic-natives", "src", "lib.rs"), "pub fn answer() -> u32 { 43 }\n");
	assert.notEqual(digest(), rebuiltScript);
});

test.skipIf(process.platform === "win32")(
	"writeBindingRecord replaces a symlink atomically without modifying its target, and nativeSourcesDigest rejects a FIFO without blocking",
	() => {
		const directory = mkdtempSync(join(tmpdir(), "atomic-binding-record-race-"));
		directories.push(directory);
		const binding = join(directory, "atomic_natives.linux-x64-gnu.node");
		writeFileSync(binding, "binding-fixture");
		const victim = join(directory, "victim.json");
		writeFileSync(victim, "untouched");
		const recordPath = `${binding}.build.json`;
		symlinkSync(victim, recordPath);

		const write = spawnSyncCollect(
			[
				bunExecutable(),
				"-e",
				`import { writeBindingRecord } from ${JSON.stringify(recordScript)};\nwriteBindingRecord(${JSON.stringify(binding)}, "x86_64-unknown-linux-gnu", []);`,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		assert.equal(write.exitCode, 0, write.stderr.toString());
		assert.equal(readFileSync(victim, "utf8"), "untouched");
		const st = lstatSync(recordPath);
		assert.equal(st.isSymbolicLink(), false);
		assert.equal(st.isFile(), true);
		assert.equal(
			readdirSync(directory).some((entry) => entry.endsWith(".tmp")),
			false,
		);

		const fifoRoot = mkdtempSync(join(tmpdir(), "atomic-native-sources-fifo-"));
		directories.push(fifoRoot);
		mkdirSync(join(fifoRoot, "crates"), { recursive: true });
		execFileSync("mkfifo", [join(fifoRoot, "crates", "trap.pipe")]);
		const fifoRun = spawnSyncCollect(
			[
				bunExecutable(),
				"-e",
				`import { nativeSourcesDigest } from ${JSON.stringify(recordScript)};\nnativeSourcesDigest(${JSON.stringify(fifoRoot)});`,
			],
			{ stdout: "pipe", stderr: "pipe", timeout: 5_000 },
		);
		assert.notEqual(fifoRun.exitCode, 0);
		assert.match(fifoRun.stderr.toString(), /Refusing to hash non-regular file/u);
	},
);
