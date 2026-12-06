import assert from "node:assert/strict";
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
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { freezeUnderGuard } from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";

const tempDirs: string[] = [];
const openFds: number[] = [];

afterEach(() => {
	while (openFds.length > 0) closeSync(openFds.pop()!);
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/**
 * A stand-in for `fsfreeze` that records each call in a log, naming the folder its path argument really leads to.
 * `slow` makes a freeze take half a second, and `busy` makes it fail as freezing an already frozen file system does.
 * The worktree folder is handed over open, as the save hands over the folder it verified.
 */
function fakeFsfreeze(options: { readonly slow?: boolean; readonly busy?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "atomic-freeze-guard-"));
	tempDirs.push(dir);
	const log = join(dir, "calls.log");
	const command = join(dir, "fsfreeze");
	writeFileSync(
		command,
		[
			"#!/bin/sh",
			'target=$(readlink -f "$2")',
			`echo "$1 $target" >> "${log}"`,
			'if [ "$1" = --freeze ]; then',
			options.slow ? "  sleep 0.5" : "  :",
			options.busy ? '  echo "fsfreeze: $target: freeze failed: Device or resource busy" >&2; exit 1' : "  :",
			"fi",
			`echo "$1 $target done" >> "${log}"`,
		].join("\n"),
	);
	chmodSync(command, 0o755);
	const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
	const worktree = join(dir, "worktree");
	mkdirSync(worktree);
	const rootFd = openSync(worktree, "r");
	openFds.push(rootFd);
	return { command, calls, rootFd, mountPoint: realpathSync(worktree) };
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

	test("resumes the worktree once its pause is done when the save stops while the pause is still running", async () => {
		const fake = fakeFsfreeze({ slow: true });
		const stop = new AbortController();
		const pausing = freezeUnderGuard(fake.rootFd, [fake.command], stop.signal);
		assert.ok(await until(() => fake.calls().length === 1), "the pause started");
		stop.abort(new Error("the save stopped"));
		await assert.rejects(pausing, /the save stopped/u);

		assert.ok(await until(() => fake.calls().length === 4), fake.calls().join("\n"));
		assert.deepEqual(fake.calls(), [
			`--freeze ${fake.mountPoint}`,
			`--freeze ${fake.mountPoint} done`,
			`--unfreeze ${fake.mountPoint}`,
			`--unfreeze ${fake.mountPoint} done`,
		]);
	});

	test("runs the pause without Atomic's own credentials", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-freeze-guard-env-"));
		tempDirs.push(dir);
		const log = join(dir, "env.log");
		const command = join(dir, "fsfreeze");
		writeFileSync(command, `#!/bin/sh\necho "$1 \${ATOMIC_SNAPSHOTS_ENCRYPTION_KEY-unset}" >> "${log}"\n`);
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
});
