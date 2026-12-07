import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { freezeUnderGuard } from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";
import { NODE_TS_SOURCE_ARGS } from "../helpers/node-ts-sources.js";

const IMAGE_PLATFORM = fileURLToPath(
	new URL("../../packages/coding-agent/src/core/snapshots/image-platform.ts", import.meta.url),
);

/** When set, the guard's shell is started from a path where no shell is, as when the system can't start one. */
const noShell = vi.hoisted(() => ({ on: false }));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: ((command: string, ...rest: unknown[]) =>
			(actual.spawn as (...args: unknown[]) => unknown)(
				noShell.on && command === "/bin/sh" ? "/nonexistent/atomic-test/sh" : command,
				...rest,
			)) as typeof actual.spawn,
	};
});

const tempDirs: string[] = [];
const openFds: number[] = [];
/** Lets every held freeze finish before its folder is removed, so a test that failed early leaves no stand-in waiting. */
const gates: (() => Promise<void>)[] = [];

afterEach(async () => {
	noShell.on = false;
	while (gates.length > 0) await gates.pop()!();
	while (openFds.length > 0) closeSync(openFds.pop()!);
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/**
 * A stand-in for `fsfreeze` that records each call in a log, naming the folder its path argument really leads to.
 * `held` makes a freeze, once it has started, wait until the test calls `release` (at most 10 seconds), and `busy`
 * makes it fail as freezing an already frozen file system does. The worktree folder is handed over open, as the save
 * hands over the folder it verified.
 */
function fakeFsfreeze(options: { readonly held?: boolean; readonly busy?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "atomic-freeze-guard-"));
	tempDirs.push(dir);
	const log = join(dir, "calls.log");
	const command = join(dir, "fsfreeze");
	const gate = join(dir, "release");
	const released = join(dir, "released");
	const release = () => {
		if (existsSync(dir)) writeFileSync(gate, "");
	};
	if (options.held) {
		gates.push(async () => {
			release();
			if (existsSync(log)) await until(() => existsSync(released), 2_000);
		});
	}
	writeFileSync(
		command,
		[
			"#!/bin/sh",
			'dir=$(dirname -- "$0")',
			'target=$(readlink -f "$2")',
			'echo "$1 $target" >> "$dir/calls.log"',
			'if [ "$1" = --freeze ]; then',
			options.held
				? '  i=0; while [ -d "$dir" ] && [ ! -e "$dir/release" ] && [ $i -lt 500 ]; do sleep 0.02; i=$((i + 1)); done; if [ -d "$dir" ]; then : > "$dir/released"; fi'
				: "  :",
			options.busy ? '  echo "fsfreeze: $target: freeze failed: Device or resource busy" >&2; exit 1' : "  :",
			"fi",
			'echo "$1 $target done" >> "$dir/calls.log"',
		].join("\n"),
	);
	chmodSync(command, 0o755);
	const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
	const worktree = join(dir, "worktree");
	mkdirSync(worktree);
	const rootFd = openSync(worktree, "r");
	openFds.push(rootFd);
	return { command, calls, release, rootFd, mountPoint: realpathSync(worktree) };
}

async function until(condition: () => boolean, ms = 5_000): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return condition();
}

function running(pid: number): boolean {
	try {
		const state = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ")[0];
		return state !== undefined && state !== "Z";
	} catch {
		return false;
	}
}

/** The process group and session of `pid`, from `/proc/<pid>/stat`. */
function groupAndSession(pid: number | "self"): { readonly group: string; readonly session: string } {
	const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
	return { group: fields[2]!, session: fields[3]! };
}

describe.skipIf(process.platform !== "linux")("the guard that pauses a worktree for a save", () => {
	test("resumes the worktree when the save that paused it stops without resuming it", async () => {
		const fake = fakeFsfreeze();
		const guard = await freezeUnderGuard(fake.rootFd, [fake.command]);
		assert.deepEqual(fake.calls(), [`--freeze ${fake.mountPoint}`, `--freeze ${fake.mountPoint} done`]);

		guard.fire();
		assert.ok(await until(() => fake.calls().length === 4), fake.calls().join("\n"));
		assert.deepEqual(fake.calls().slice(2), [`--unfreeze ${fake.mountPoint}`, `--unfreeze ${fake.mountPoint} done`]);
	});

	test("starts no pause when the save stops while the pause's program is still being looked up", async () => {
		const fake = fakeFsfreeze();
		const stop = new AbortController();
		const pausing = freezeUnderGuard(fake.rootFd, [fake.command], stop.signal);
		stop.abort(new Error("the save stopped"));
		await assert.rejects(pausing, /the save stopped/u);

		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(fake.calls(), [], "the pause never started");
	});

	test("resumes the worktree once its pause is done when the save stops while the pause is still running", async () => {
		const fake = fakeFsfreeze({ held: true });
		const stop = new AbortController();
		const pausing = freezeUnderGuard(fake.rootFd, [fake.command], stop.signal);
		assert.ok(await until(() => fake.calls().length === 1), "the pause started");
		stop.abort(new Error("the save stopped"));
		await assert.rejects(pausing, /the save stopped/u);
		fake.release();

		assert.ok(await until(() => fake.calls().length === 4), fake.calls().join("\n"));
		assert.deepEqual(fake.calls(), [
			`--freeze ${fake.mountPoint}`,
			`--freeze ${fake.mountPoint} done`,
			`--unfreeze ${fake.mountPoint}`,
			`--unfreeze ${fake.mountPoint} done`,
		]);
	});

	test('fails with "Aborted" when the save stops without a reason while the pause is still running', async () => {
		const fake = fakeFsfreeze({ held: true });
		const stop = new AbortController();
		const pausing = freezeUnderGuard(fake.rootFd, [fake.command], stop.signal);
		assert.ok(await until(() => fake.calls().length === 1), "the pause started");
		// A stop given `null` keeps it as its reason, so there is no reason to fail with.
		stop.abort(null);
		await assert.rejects(pausing, (error) => error instanceof Error && error.message === "Aborted");
		fake.release();

		assert.ok(await until(() => fake.calls().length === 4), fake.calls().join("\n"));
		assert.deepEqual(fake.calls().slice(2), [`--unfreeze ${fake.mountPoint}`, `--unfreeze ${fake.mountPoint} done`]);
	});

	test("runs the pause without Atomic's own credentials", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-freeze-guard-env-"));
		tempDirs.push(dir);
		const log = join(dir, "env.log");
		const command = join(dir, "fsfreeze");
		writeFileSync(
			command,
			[
				"#!/bin/sh",
				'dir=$(dirname -- "$0")',
				`echo "$1 \${ATOMIC_SNAPSHOTS_ENCRYPTION_KEY-unset}" >> "$dir/env.log"`,
				"",
			].join("\n"),
		);
		chmodSync(command, 0o755);
		const rootFd = openSync(dir, "r");
		openFds.push(rootFd);
		const saved = process.env.ATOMIC_SNAPSHOTS_ENCRYPTION_KEY;
		process.env.ATOMIC_SNAPSHOTS_ENCRYPTION_KEY = "planted-key";
		try {
			const guard = await freezeUnderGuard(rootFd, [command]);
			guard.disarm();
			assert.ok(await until(() => !running(guard.pid)), "the guard exits");
		} finally {
			if (saved === undefined) delete process.env.ATOMIC_SNAPSHOTS_ENCRYPTION_KEY;
			else process.env.ATOMIC_SNAPSHOTS_ENCRYPTION_KEY = saved;
		}

		assert.equal(readFileSync(log, "utf8"), "--freeze unset\n");
	});

	test("does nothing more once the save resumed the worktree itself", async () => {
		const fake = fakeFsfreeze();
		const guard = await freezeUnderGuard(fake.rootFd, [fake.command]);
		guard.disarm();
		assert.ok(await until(() => !running(guard.pid)), "the guard exits");
		assert.equal(fake.calls().length, 2);
	});

	test("reports a pause that fails, and has nothing to resume", async () => {
		const fake = fakeFsfreeze({ busy: true });
		await assert.rejects(
			freezeUnderGuard(fake.rootFd, [fake.command]),
			(error) =>
				error instanceof Error &&
				error.message === `fsfreeze: ${fake.mountPoint}: freeze failed: Device or resource busy`,
		);
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.deepEqual(fake.calls(), [`--freeze ${fake.mountPoint}`]);
	});

	test("outlives a signal to the saving process's group and never holds the worktree busy", async () => {
		const fake = fakeFsfreeze();
		const guard = await freezeUnderGuard(fake.rootFd, [fake.command]);
		try {
			const own = groupAndSession("self");
			const its = groupAndSession(guard.pid);
			assert.notEqual(its.group, own.group, "a signal to this process group does not reach it");
			assert.notEqual(its.session, own.session, "a closed terminal does not hang it up");
			assert.equal(readlinkSync(`/proc/${guard.pid}/cwd`), "/");
			assert.equal(fake.calls().length, 2, "it waits while the worktree is paused");
		} finally {
			guard.disarm();
		}
	});

	test("a pause command that prints and then fails without a word is reported by its exit code, not taken for paused", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-freeze-guard-quiet-"));
		tempDirs.push(dir);
		const command = join(dir, "fsfreeze");
		writeFileSync(command, "#!/bin/sh\necho working\nexit 3\n");
		chmodSync(command, 0o755);
		const rootFd = openSync(dir, "r");
		openFds.push(rootFd);
		await assert.rejects(
			freezeUnderGuard(rootFd, [command]),
			(error) => error instanceof Error && error.message === "exit 3",
		);
	});

	test("a pause command that can't be run is reported in the guard's own words, naming the guard", async () => {
		const fake = fakeFsfreeze();
		await assert.rejects(
			freezeUnderGuard(fake.rootFd, [join(tmpdir(), "atomic-test-no-such-command")]),
			(error) =>
				error instanceof Error &&
				/^atomic-freeze-guard: .*atomic-test-no-such-command: not found$/mu.test(error.message),
		);
	});

	test("a guard whose shell can't be started is reported with the system's error", async () => {
		const fake = fakeFsfreeze();
		noShell.on = true;
		await assert.rejects(freezeUnderGuard(fake.rootFd, [fake.command]), { code: "ENOENT" });
		assert.deepEqual(fake.calls(), []);
	});

	test("a process that paused the worktree can end while it is paused, and the guard resumes it then", async () => {
		const fake = fakeFsfreeze();
		const script = join(dirname(fake.command), "pause-and-end.mjs");
		writeFileSync(
			script,
			[
				'import { openSync } from "node:fs";',
				`const { freezeUnderGuard } = await import(${JSON.stringify(pathToFileURL(IMAGE_PLATFORM).href)});`,
				`await freezeUnderGuard(openSync(${JSON.stringify(fake.mountPoint)}, "r"), [${JSON.stringify(fake.command)}]);`,
				'console.log("paused");',
			].join("\n"),
		);
		const child = spawnSync(process.execPath, [...NODE_TS_SOURCE_ARGS, script], {
			encoding: "utf8",
			timeout: 60_000,
			env: { ...process.env, ATOMIC_CODING_AGENT_DIR: join(dirname(fake.command), "agent") },
		});
		assert.equal(child.signal, null, `the pausing process didn't end by itself: ${child.stderr}`);
		assert.equal(child.status, 0, child.stderr);
		assert.equal(child.stdout.trim(), "paused");
		assert.ok(await until(() => fake.calls().length === 4), fake.calls().join("\n"));
		assert.deepEqual(fake.calls().slice(2), [`--unfreeze ${fake.mountPoint}`, `--unfreeze ${fake.mountPoint} done`]);
	});

	test("leaves no listener on a signal it was given once a pause has settled, so a caller can reuse the signal", async () => {
		const fake = fakeFsfreeze();
		const stop = new AbortController();
		for (const busy of [false, true]) {
			const command = busy ? fakeFsfreeze({ busy: true }).command : fake.command;
			const pausing = freezeUnderGuard(fake.rootFd, [command], stop.signal);
			if (busy) await assert.rejects(pausing);
			else (await pausing).disarm();
			assert.equal(
				getEventListeners(stop.signal, "abort").length,
				0,
				busy ? "after a failed pause" : "after a pause",
			);
		}
	});

	test("resuming or firing a guard that has already ended is harmless", async () => {
		const fake = fakeFsfreeze();
		const guard = await freezeUnderGuard(fake.rootFd, [fake.command]);
		process.kill(guard.pid, "SIGKILL");
		assert.ok(await until(() => !running(guard.pid)), "the guard ended");
		guard.disarm();
		guard.fire();
		// A write to the ended guard fails later, on its own; it must not surface as an error of this process.
		await new Promise((resolve) => setTimeout(resolve, 200));
	});

	test("refuses a bare command planted only on PATH and never runs it", async () => {
		const fake = fakeFsfreeze();
		const earlyBin = mkdtempSync(join(tmpdir(), "atomic-freeze-impostor-"));
		tempDirs.push(earlyBin);
		const marker = join(earlyBin, "impostor-ran");
		const impostorName = "atomic-freeze-impostor";
		const impostor = join(earlyBin, impostorName);
		writeFileSync(impostor, '#!/bin/sh\ndir=$(dirname -- "$0")\n: > "$dir/impostor-ran"\necho frozen\n');
		chmodSync(impostor, 0o755);
		const savedPath = process.env.PATH;
		process.env.PATH = `${earlyBin}:${savedPath ?? ""}`;
		try {
			await assert.rejects(
				freezeUnderGuard(fake.rootFd, [impostorName]),
				(error) => isSnapshotError(error) && error.code === "missing-tool",
			);
			assert.equal(existsSync(marker), false, "the binary planted on PATH never ran");
		} finally {
			if (savedPath === undefined) delete process.env.PATH;
			else process.env.PATH = savedPath;
		}
	});

	test("refuses a relative command path containing a slash before spawning a guard", async () => {
		const fake = fakeFsfreeze();
		await assert.rejects(
			freezeUnderGuard(fake.rootFd, ["./fsfreeze"]),
			(error) => isSnapshotError(error) && error.code === "missing-tool",
		);
	});
});
