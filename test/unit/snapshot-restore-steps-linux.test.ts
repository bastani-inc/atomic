import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initSnapshotWorktree, prepareSnapshotBase, restoreSnapshot, saveSnapshot } from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import { resolveWorktreeStateDir, tempOwnerName } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { signalProcessGroup } from "../../packages/coding-agent/src/utils/process-group-signal.js";

/** A loopback XFS folder with `sudo -n`, `mkfs.xfs` and `bun`, as the Linux snapshot job sets up; otherwise these skip. */
const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
const has = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
const canMount =
	process.platform === "linux" &&
	xfsRoot !== undefined &&
	spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0 &&
	has("mkfs.xfs") !== "" &&
	has("bun") !== "";

const snapshotsSource = fileURLToPath(
	new URL("../../packages/coding-agent/src/core/snapshots/index.ts", import.meta.url),
);
const hostToolsSource = fileURLToPath(
	new URL("../../packages/coding-agent/src/core/snapshots/host-tools.ts", import.meta.url),
);

const cleanups: (() => void)[] = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

/** Every mount under `root`, deepest first. */
const mountsUnder = (root: string) =>
	spawnSync("findmnt", ["-rn", "-o", "TARGET"], { encoding: "utf8" })
		.stdout.split("\n")
		.filter((target) => target.startsWith(root))
		.sort((a, b) => b.length - a.length);

/** The options of the mount at `folder`, or `undefined` when nothing is mounted there. */
const mountOptions = (folder: string) => {
	const res = spawnSync("findmnt", ["-n", "-o", "OPTIONS", "--mountpoint", folder], { encoding: "utf8" });
	return res.status === 0 ? res.stdout.trim().split(",") : undefined;
};

/**
 * Worktree A holds generation 1, mounted, with nothing unsaved; worktree B saved generation 2 since, so restoring A
 * swaps its image. With `atHead`, A is first restored to generation 2, so restoring generation 1 rolls the chain back.
 */
async function chainWithTwoWorktrees(options: { readonly atHead?: boolean } = {}) {
	const root = mkdtempSync(join(xfsRoot!, "atomic-restore-steps-"));
	cleanups.push(() => {
		for (const target of mountsUnder(root)) spawnSync("sudo", ["-n", "umount", target], { stdio: "ignore" });
		rmSync(root, { recursive: true, force: true });
	});
	const agentDir = join(root, "agent");
	const storeDir = join(root, "store");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(storeDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).toString(),
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: 512 * 1024 * 1024,
		compression: "none" as const,
	};
	const common = { chain: "doc", snapshots, agentDir, env: {} };
	const a = join(root, "a");
	const b = join(root, "b");
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: snapshots.imageSizeBytes,
		envHash: "sha256:steps",
		snapshots,
		agentDir,
		env: {},
	});
	await initSnapshotWorktree({ cwd: a, baseId: prepared.base.baseId, ...common });
	writeFileSync(join(a, "a.txt"), "first");
	const first = await saveSnapshot({ cwd: a, ...common });
	assert.equal(first.saved && first.generation, 1, first.saved ? "" : first.error.message);
	await restoreSnapshot({ cwd: b, ...common });
	writeFileSync(join(b, "b.txt"), "second");
	const second = await saveSnapshot({ cwd: b, ...common });
	assert.equal(second.saved && second.generation, 2, second.saved ? "" : second.error.message);
	if (options.atHead) assert.equal((await restoreSnapshot({ cwd: a, ...common })).status, "restored");
	return { root, a, b, snapshots, agentDir };
}

/**
 * Restores worktree A in another process whose privileged commands go through a stand-in `sudo`. At the
 * `occurrence`-th command whose arguments match the shell pattern `match`, the stand-in writes `write` into a file and
 * goes on, fails that command (`fail`), or stops there until this test kills the whole process group. It logs every
 * command it is given. `advanceFrom` saves that worktree once the restore
 * has staged its image, so a restore that publishes a generation finds the chain moved on.
 */
async function restoreInAnotherProcess(
	w: Awaited<ReturnType<typeof chainWithTwoWorktrees>>,
	step: { readonly match: string; readonly occurrence: number; readonly write?: string; readonly fail?: boolean },
	restore: { readonly generation?: number; readonly advanceFrom?: string; readonly force?: boolean } = {},
): Promise<{
	readonly killed: boolean;
	readonly result?: { ok: boolean; code?: string; message?: string; status?: string };
	readonly writeError: string;
	readonly log: readonly string[];
}> {
	const steps = mkdtempSync(join(w.root, "step-"));
	const bin = join(steps, "bin");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "sudo"),
		[
			"#!/bin/sh",
			`echo "$*" >> "${steps}/log"`,
			'case "$*" in',
			// A space would end the pattern: `?` stands for it.
			`  ${step.match.replaceAll(" ", "?")})`,
			`    n=$(( $(cat "${steps}/count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${steps}/count"`,
			`    if [ "$n" = ${step.occurrence} ]; then`,
			step.write !== undefined
				? `      echo late > ${JSON.stringify(step.write)} 2> "${steps}/write-error"`
				: step.fail === true
					? `      echo "FAILED" >> "${steps}/log"; exit 1`
					: `      touch "${steps}/reached"; exec sleep 600`,
			"    fi ;;",
			"esac",
			`exec ${JSON.stringify(has("sudo"))} "$@"`,
			"",
		].join("\n"),
	);
	chmodSync(join(bin, "sudo"), 0o755);
	const script = join(steps, "restore.ts");
	writeFileSync(
		script,
		[
			// Atomic takes its programs to run as root from the system's folders: here they are looked up on PATH, so the
			// stand-in `sudo` above is the one it runs.
			'import { mock } from "bun:test";',
			`const hostTools = await import(${JSON.stringify(hostToolsSource)});`,
			`mock.module(${JSON.stringify(hostToolsSource)}, () => ({ ...hostTools, findPrivilegedProgram: (command: string) => hostTools.findProgram(command) }));`,
			`const { restoreSnapshotInternal, saveSnapshot } = await import(${JSON.stringify(snapshotsSource)});`,
			'import { writeFileSync } from "node:fs";',
			'import { join } from "node:path";',
			"const c = JSON.parse(process.env.ATOMIC_TEST_RESTORE!);",
			'const common = { chain: "doc", snapshots: c.snapshots, agentDir: c.agentDir, env: {} };',
			"const advance = async () => {",
			'\twriteFileSync(join(c.advanceFrom, "advance.txt"), "moved on");',
			"\tconst saved = await saveSnapshot({ cwd: c.advanceFrom, ...common });",
			"\tif (!saved.saved) throw saved.error;",
			"};",
			"try {",
			"\tconst r = await restoreSnapshotInternal({ cwd: c.cwd, ...common, ...(c.generation !== undefined ? { generation: c.generation } : {}), ...(c.force === true ? { force: true } : {}), ...(c.advanceFrom !== undefined ? { onAfterMarkerWritten: advance } : {}) });",
			"\tconsole.log(JSON.stringify({ ok: true, status: r.status }));",
			"} catch (error) {",
			"\tconsole.log(JSON.stringify({ ok: false, code: error.code, message: error.message }));",
			"}",
			"",
		].join("\n"),
	);
	const child: ChildProcess = spawn("bun", [script], {
		detached: true,
		stdio: ["ignore", "pipe", "inherit"],
		env: {
			...process.env,
			PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
			ATOMIC_TEST_RESTORE: JSON.stringify({
				cwd: w.a,
				snapshots: w.snapshots,
				agentDir: w.agentDir,
				...restore,
			}),
		},
	});
	let out = "";
	child.stdout?.on("data", (chunk) => {
		out += String(chunk);
	});
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	let killed = false;
	const deadline = Date.now() + 90_000;
	while (Date.now() < deadline) {
		if (existsSync(join(steps, "reached"))) {
			assert.equal(signalProcessGroup(child.pid, "SIGKILL"), "signalled");
			killed = true;
			break;
		}
		if (child.exitCode !== null || child.signalCode !== null) break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	await exited;
	const line = out.trim().split("\n").at(-1);
	return {
		killed,
		...(line ? { result: JSON.parse(line) } : {}),
		writeError: existsSync(join(steps, "write-error")) ? readFileSync(join(steps, "write-error"), "utf8") : "",
		log: existsSync(join(steps, "log")) ? readFileSync(join(steps, "log"), "utf8").trim().split("\n") : [],
	};
}

/** The privileged steps of a restore that swaps a mounted worktree's image, as shell patterns of their arguments. */
const swapSteps = (a: string) => [
	// No longer a step: the restore never makes the worktree read-only. Only an older restore stops here.
	{ name: "the read-only remount of the worktree", match: "*remount,ro*", reached: false, putBackReached: false },
	{ name: "the unmount of the worktree", match: `*umount ${a}`, reached: true, putBackReached: true },
	// No longer a step on Linux: built-in Linux verifies detached content via xfs_logprint + FIEMAP (no read-only mount).
	{ name: "the read-only check's mount", match: "*losetup --find*", reached: false, putBackReached: false },
	{ name: "the read-only check's binding", match: "*losetup --list*", reached: true, putBackReached: true },
	{
		name: "the read-only check's unmount",
		match: "*umount *.atomic-image-check-*",
		reached: false,
		putBackReached: false,
	},
	// On Linux rollback CAS failure, rollbackLocalSwap unmounts the restored image and keeps both images unmounted.
	{ name: "the mount of the restored image", match: `*noatime*${a}`, reached: true, putBackReached: false },
];

describe.runIf(canMount)("a Linux restore killed at any step", () => {
	for (const index of swapSteps("").keys()) {
		test(`leaves no read-only worktree behind when it swaps a mounted worktree's image: ${swapSteps("")[index]!.name}`, async () => {
			const w = await chainWithTwoWorktrees();
			const step = swapSteps(w.a)[index]!;

			const run = await restoreInAnotherProcess(w, { match: step.match, occurrence: 1 });

			assert.equal(run.killed, step.reached, `${step.name}: ${JSON.stringify(run.result)}`);
			const options = mountOptions(w.a);
			assert.ok(options === undefined || options[0] === "rw", `${step.name}: ${JSON.stringify({ run, options })}`);
		}, 150_000);
	}

	for (const index of swapSteps("").keys()) {
		test(`leaves no read-only worktree behind when it puts the previous image back: ${swapSteps("")[index]!.name}`, async () => {
			const w = await chainWithTwoWorktrees({ atHead: true });
			const step = swapSteps(w.a)[index]!;

			// Rolling back to generation 1 publishes a generation, which fails once B moved the chain on: on Linux,
			// rollbackLocalSwap unmounts the newly mounted image (second unmount) and keeps both images on disk.
			const run = await restoreInAnotherProcess(
				w,
				{ match: step.match, occurrence: 2 },
				{ generation: 1, advanceFrom: w.b, force: true },
			);

			assert.equal(run.killed, step.putBackReached, `${step.name}: ${JSON.stringify(run.result)}`);
			const options = mountOptions(w.a);
			assert.ok(options === undefined || options[0] === "rw", `${step.name}: ${JSON.stringify({ run, options })}`);
		}, 150_000);
	}
});

describe.runIf(canMount)("a Linux restore that swaps a mounted worktree's image", () => {
	test("when a leftover read-only check can't be detached, keeps everything and doesn't mount the worktree again", async () => {
		const w = await chainWithTwoWorktrees();
		// Unmount A and plant an active leftover `.atomic-image-check-*` read-only mount of A's image from an exited PID.
		spawnSync("sudo", ["-n", "umount", w.a], { stdio: "ignore" });
		const { stateDir: stateA } = await resolveWorktreeStateDir(w.snapshots.imageDir, w.a);
		const imgPath = join(stateA, "worktree.img");
		const exitedPid = spawnSync(process.execPath, ["-e", "0"]).pid;
		const ownerTag = (await tempOwnerName()).replace(/^\d+/u, String(exitedPid));
		const checkDir = join(stateA, `.atomic-image-check-${ownerTag}-leftover`);
		const checkMnt = join(checkDir, "mnt");
		mkdirSync(checkMnt, { recursive: true });
		const loopSetup = spawnSync("sudo", ["-n", "losetup", "--find", "--show", "--read-only", imgPath], {
			encoding: "utf8",
		});
		assert.equal(loopSetup.status, 0, loopSetup.stderr);
		const loopDev = loopSetup.stdout.trim();
		cleanups.push(() => {
			spawnSync("sudo", ["-n", "umount", checkMnt], { stdio: "ignore" });
			spawnSync("sudo", ["-n", "losetup", "--detach", loopDev], { stdio: "ignore" });
		});
		const mountCheck = spawnSync("sudo", ["-n", "mount", "-o", "ro,nouuid,norecovery", loopDev, checkMnt], {
			encoding: "utf8",
		});
		assert.equal(mountCheck.status, 0, mountCheck.stderr);
		// Detach the loop device while mounted so the kernel sets LO_FLAGS_AUTOCLEAR and frees it on umount.
		assert.equal(spawnSync("sudo", ["-n", "losetup", "--detach", loopDev], { encoding: "utf8" }).status, 0);

		// A retry while the leftover check can't be detached, even a forced one, changes nothing: no swap, no mount.
		for (const force of [false, true]) {
			const retry = await restoreInAnotherProcess(
				w,
				{ match: "*umount *.atomic-image-check-*", occurrence: 1, fail: true },
				{ force },
			);
			assert.equal(retry.result?.code, "busy", JSON.stringify(retry));
			assert.match(retry.result?.message ?? "", /may still be mounted there/u);
			assert.deepEqual(
				retry.log.filter((line) => /[ /]mount /u.test(` ${line} `) && line.includes(w.a)),
				[],
				"no mount of the worktree while the check may still be attached",
			);
			assert.equal(mountOptions(w.a), undefined);
		}

		// Once the leftover check can be detached, the next restore detaches it first and mounts the worktree writable.
		const settled = await restoreInAnotherProcess(w, { match: "*no such step*", occurrence: 1 }, { force: true });
		const reclaimedAt = settled.log.findIndex((line) => / umount .*\.atomic-image-check-/u.test(` ${line}`));
		const mountedAt = settled.log.findIndex((line) => /[ /]mount /u.test(` ${line} `) && line.includes(w.a));
		assert.ok(reclaimedAt >= 0 && mountedAt > reclaimedAt, JSON.stringify(settled.log));
		assert.equal(mountOptions(w.a)?.[0], "rw", JSON.stringify(settled.result));
		assert.deepEqual(
			readFileSync("/proc/self/mountinfo", "utf8")
				.split("\n")
				.filter((line) => line.includes(w.root) && line.includes("atomic-image-check-")),
			[],
		);
	}, 300_000);

	test("keeps a write that lands just before it unmounts the worktree, and doesn't swap", async () => {
		const w = await chainWithTwoWorktrees();

		const run = await restoreInAnotherProcess(w, {
			match: `*umount ${w.a}`,
			occurrence: 1,
			write: join(w.a, "late.txt"),
		});

		assert.equal(run.writeError, "", "the write landed");
		assert.equal(run.result?.ok, false, JSON.stringify(run));
		assert.equal(run.result?.code, "chain-conflict", JSON.stringify(run));
		assert.equal(mountOptions(w.a)?.[0], "rw", "the worktree is mounted again, writable");
		assert.equal(readFileSync(join(w.a, "late.txt"), "utf8"), "late\n");
		assert.equal(existsSync(join(w.a, "b.txt")), false, "generation 2 wasn't put in its place");
	}, 150_000);
});
