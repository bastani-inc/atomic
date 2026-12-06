import { TaskSupervisor } from "@bastani/atomic-natives";
import { test } from "vitest";

// These contracts drive the build script through bash-shebang stub executables
// (fake cargo/bunx on PATH), which Windows cannot execute; the same arg
// contracts run on the Linux and macOS jobs.
const unixTest = process.platform === "win32" ? test.skip : test;

import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bunExecutable, spawnSyncCollect } from "../helpers/runtime.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
function stageBuildScript(stage: string) {
	const packageRoot = join(stage, "packages/natives");
	// The real script writes its binding and generated files relative to its own location.
	// Never run the stub build against artifacts already mapped by other unit workers.
	for (const file of [
		"scripts/build-native.ts",
		"scripts/spawn-error.ts",
		"scripts/generated-binding-fixes.ts",
		"scripts/binding-record.ts",
		"scripts/native-sources.mjs",
		"native/index.js",
		"native/index.d.ts",
		"package.json",
	]) {
		const destination = join(packageRoot, file);
		mkdirSync(dirname(destination), { recursive: true });
		copyFileSync(join(root, "packages/natives", file), destination);
	}
	// The repository files the build reads beside the package: the cargo configuration and the stamp hashing.
	for (const file of [".cargo/config.toml", "scripts/build-stamps.mjs"]) {
		mkdirSync(dirname(join(stage, file)), { recursive: true });
		copyFileSync(join(root, file), join(stage, file));
	}
	return {
		script: join(packageRoot, "scripts/build-native.ts"),
		output: join(packageRoot, "native/atomic_natives.linux-x64-gnu.node"),
		native: join(packageRoot, "native"),
	};
}

/** A `bunx` that records its arguments and writes the binding `napi build` would, at `$BINDING_FILE`. */
function stubBunx(bin: string): void {
	mkdirSync(bin, { recursive: true });
	const bunx = join(bin, "bunx");
	writeFileSync(
		bunx,
		`#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "$BUNX_ARGS_FILE"\nprintf 'RUSTFLAGS=%s\\nCARGO_ENCODED_RUSTFLAGS=%s\\n' "\${RUSTFLAGS-unset}" "\${CARGO_ENCODED_RUSTFLAGS-unset}" > "$BUNX_ARGS_FILE.env"\nprintf 'binding-fixture' > "$BINDING_FILE"\n`,
	);
	chmodSync(bunx, 0o755);
}

unixTest("glibc-suffixed Linux targets use cargo-zigbuild and copy from the bare target directory", () => {
	const stage = mkdtempSync(join(tmpdir(), "atomic-zigbuild-contract-"));
	const bin = join(stage, "bin");
	const target = join(stage, "target");
	const args = join(stage, "cargo-args.txt");
	const supervisor = new TaskSupervisor();

	try {
		const { script, output } = stageBuildScript(stage);
		mkdirSync(bin);
		const cargo = join(bin, "cargo");
		writeFileSync(
			cargo,
			`#!/usr/bin/env bash\nset -euo pipefail\nprintf '%s\\n' "$*" > "$CARGO_ARGS_FILE"\nmkdir -p "$CARGO_TARGET_DIR/x86_64-unknown-linux-gnu/release"\nprintf 'portable-fixture' > "$CARGO_TARGET_DIR/x86_64-unknown-linux-gnu/release/libatomic_natives.so"\n`,
		);
		chmodSync(cargo, 0o755);

		const result = spawnSyncCollect([bunExecutable(), script], {
			cwd: stage,
			env: {
				...process.env,
				PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
				CROSS_TARGET: "x86_64-unknown-linux-gnu.2.17",
				CARGO_TARGET_DIR: target,
				CARGO_ARGS_FILE: args,
			},
			stdout: "pipe",
			stderr: "pipe",
		});

		assert.equal(result.exitCode, 0, result.stderr.toString());
		assert.match(readFileSync(args, "utf8"), /^zigbuild .*--target x86_64-unknown-linux-gnu\.2\.17 --release/u);
		assert.equal(readFileSync(output, "utf8"), "portable-fixture");
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
	// Other unit workers can already have this binding mapped while the build contract runs.
	assert.ok(supervisor.bindHostSession({ kind: "session", sessionId: "build-native-contract" }));
});

unixTest("musl targets use NAPI-RS cross compilation without a glibc floor suffix", () => {
	const stage = mkdtempSync(join(tmpdir(), "atomic-musl-cross-contract-"));
	const bin = join(stage, "bin");
	const args = join(stage, "bunx-args.txt");

	try {
		const { script, native } = stageBuildScript(stage);
		stubBunx(bin);
		const result = spawnSyncCollect([bunExecutable(), script], {
			cwd: stage,
			env: {
				...process.env,
				PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
				CROSS_TARGET: "x86_64-unknown-linux-musl",
				BUNX_ARGS_FILE: args,
				BINDING_FILE: join(native, "atomic_natives.linux-x64-musl.node"),
			},
			stdout: "pipe",
			stderr: "pipe",
		});

		assert.equal(result.exitCode, 0, result.stderr.toString());
		const invoked = readFileSync(args, "utf8");
		assert.match(invoked, /napi build .*--target x86_64-unknown-linux-musl --cross-compile/u);
		assert.doesNotMatch(invoked, /x86_64-unknown-linux-musl\.2\.17/u);
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
});

unixTest("explicit Darwin targets stay native and do not request cross compilation", () => {
	const stage = mkdtempSync(join(tmpdir(), "atomic-darwin-native-contract-"));
	const bin = join(stage, "bin");
	const args = join(stage, "bunx-args.txt");

	try {
		const { script, native } = stageBuildScript(stage);
		stubBunx(bin);
		const result = spawnSyncCollect([bunExecutable(), script], {
			cwd: stage,
			env: {
				...process.env,
				PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
				CROSS_TARGET: "",
				NATIVE_TARGET: "aarch64-apple-darwin",
				BUNX_ARGS_FILE: args,
				BINDING_FILE: join(native, "atomic_natives.darwin-arm64.node"),
			},
			stdout: "pipe",
			stderr: "pipe",
		});

		assert.equal(result.exitCode, 0, result.stderr.toString());
		const invoked = readFileSync(args, "utf8");
		assert.match(invoked, /napi build .*--target aarch64-apple-darwin/u);
		assert.doesNotMatch(invoked, /--cross-compile/u);
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
});

unixTest("a build gives cargo only the repository's Rust flags and records them beside the binding", () => {
	const stage = mkdtempSync(join(tmpdir(), "atomic-pinned-flags-contract-"));
	const bin = join(stage, "bin");
	const args = join(stage, "bunx-args.txt");

	try {
		const { script, native } = stageBuildScript(stage);
		stubBunx(bin);
		const binding = join(native, "atomic_natives.win32-x64-msvc.node");
		const result = spawnSyncCollect([bunExecutable(), script], {
			cwd: stage,
			env: {
				...process.env,
				PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
				CROSS_TARGET: "x86_64-pc-windows-msvc",
				// A builder's own flags, which would tune the binding to this machine's CPU.
				RUSTFLAGS: "-C target-cpu=native",
				CARGO_ENCODED_RUSTFLAGS: "-Ctarget-cpu=native",
				BUNX_ARGS_FILE: args,
				BINDING_FILE: binding,
			},
			stdout: "pipe",
			stderr: "pipe",
		});

		assert.equal(result.exitCode, 0, result.stderr.toString());
		// .cargo/config.toml builds the Windows targets with a static C runtime, and with nothing else.
		assert.equal(
			readFileSync(`${args}.env`, "utf8"),
			"RUSTFLAGS=-C target-feature=+crt-static\nCARGO_ENCODED_RUSTFLAGS=unset\n",
		);
		const record = JSON.parse(readFileSync(`${binding}.build.json`, "utf8"));
		assert.equal(record.binding, "atomic_natives.win32-x64-msvc.node");
		assert.equal(record.target, "x86_64-pc-windows-msvc");
		assert.deepEqual(record.rustflags, ["-C", "target-feature=+crt-static"]);
		assert.equal(record.sha256, "c737b643a83acaf89f0742843d2d05207a52440436fb54857d6e38427eb19eef");
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
});
