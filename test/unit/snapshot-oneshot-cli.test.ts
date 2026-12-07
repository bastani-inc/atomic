import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	statfsSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	initSnapshotWorktree,
	prepareSnapshotBaseInternal,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { createGitEnvironment } from "../../packages/coding-agent/src/utils/git-env.js";
import { NODE_TS_SOURCE_HOOK } from "../helpers/node-ts-sources.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	removeSnapshotSandboxes,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";
import { startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

const CLI_MODULE = new URL("../../packages/coding-agent/src/cli/snapshots-command.ts", import.meta.url).href;
const SNAPSHOTS_MODULE = new URL("../../packages/coding-agent/src/core/snapshots/index.ts", import.meta.url).href;
const FIXTURES_MODULE = new URL("../helpers/snapshot-image-fixtures.ts", import.meta.url).href;

interface TrackedChild {
	readonly child: ReturnType<typeof spawn>;
	closed: boolean;
	readonly closePromise: Promise<void>;
}

interface XfsFixtureState {
	readonly dir: string;
	readonly activeChildren: Set<TrackedChild>;
	readonly unsafeReasons: string[];
}

const cleanups: (() => Promise<void> | void)[] = [];
const liveChildren = new Set<TrackedChild>();
const xfsRoots: XfsFixtureState[] = [];

const AMBIENT_CREDENTIAL_PREFIXES = ["ATOMIC_SNAPSHOTS_", "AZURE_STORAGE_", "AWS_", "S3_", "GCS_"] as const;
const AMBIENT_CREDENTIAL_KEYS = new Set([
	"ATOMIC_SNAPSHOTS",
	"ATOMIC_CODING_AGENT_DIR",
	"GOOGLE_APPLICATION_CREDENTIALS",
]);

/**
 * Builds a child process environment stripped of ambient snapshot routing, agent-dir, and storage credential variables
 * (matched case-insensitively for Windows) before applying explicit fixture values.
 */
function sanitizedChildEnv(
	overrides: NodeJS.ProcessEnv = {},
	baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	for (const key of Object.keys(env)) {
		const upper = key.toUpperCase();
		if (
			AMBIENT_CREDENTIAL_KEYS.has(upper) ||
			AMBIENT_CREDENTIAL_PREFIXES.some((prefix) => upper.startsWith(prefix))
		) {
			delete env[key];
		}
	}
	return Object.assign(env, overrides);
}

const EXTRA_AMBIENT_GIT_PREFIXES = ["GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_", "GIT_AUTHOR_", "GIT_COMMITTER_"] as const;
const EXTRA_AMBIENT_GIT_KEYS = new Set([
	"GIT_CONFIG_SYSTEM",
	"GIT_CONFIG_GLOBAL",
	"GIT_TEMPLATE_DIR",
	"GIT_SSH",
	"GIT_SSH_COMMAND",
	"GIT_ASKPASS",
	"GIT_TERMINAL_PROMPT",
]);

/**
 * Builds an isolated Git environment: clears every repository-local Git override via `createGitEnvironment` (mirroring
 * `git rev-parse --local-env-vars`, including `GIT_COMMON_DIR` and `GIT_OBJECT_DIRECTORY`), drops ambient Git
 * config/signing/hook overrides, and applies only the fixture's private home, global config, and empty template dir.
 */
function isolatedFixtureGitEnv(
	options: { readonly home: string; readonly globalConfig: string; readonly templateDir: string },
	baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const cleaned = sanitizedChildEnv({}, baseEnv);
	for (const key of Object.keys(cleaned)) {
		const upper = key.toUpperCase();
		if (EXTRA_AMBIENT_GIT_KEYS.has(upper) || EXTRA_AMBIENT_GIT_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
			delete cleaned[key];
		}
	}
	return createGitEnvironment(
		{
			HOME: options.home,
			XDG_CONFIG_HOME: options.home,
			GIT_CONFIG_GLOBAL: options.globalConfig,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TEMPLATE_DIR: options.templateDir,
		},
		cleaned,
	);
}

/** Runs `args` as root: directly when this process is root, else through `sudo -n`. */
function asRoot(args: readonly string[]): ReturnType<typeof spawnSync> {
	if (typeof process.getuid === "function" && process.getuid() === 0) {
		return spawnSync(args[0]!, args.slice(1), { encoding: "utf8" });
	}
	return spawnSync("sudo", ["-n", ...args], { encoding: "utf8" });
}

/** The mount points at or under canonical `root`, deepest first, read from `/proc/self/mountinfo`. */
function mountsUnder(root: string): string[] {
	return readFileSync("/proc/self/mountinfo", "utf8")
		.split("\n")
		.flatMap((line) => {
			const field = line.split(" ")[4];
			return field === undefined
				? []
				: [field.replace(/\\([0-7]{3})/gu, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)))];
		})
		.filter((path) => path === root || path.startsWith(`${root}/`))
		.sort((a, b) => b.length - a.length);
}

/**
 * Unmounts every live mount at or under canonical `root` deepest first without hiding unmount failures behind lazy
 * detach, and returns any mount points (with errors) that could not be detached.
 */
function releaseMountsUnder(root: string): string[] {
	if (process.platform !== "linux") return [];
	let resolved: string;
	try {
		resolved = realpathSync(root);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : [`${root} (${String(error)})`];
	}
	const failed: string[] = [];
	for (const mountPoint of mountsUnder(resolved)) {
		const res = asRoot(["umount", mountPoint]);
		if (res.status !== 0) {
			const detail = String(res.stderr ?? "").trim() || `exit ${res.status ?? "null"}`;
			failed.push(`${mountPoint} (${detail})`);
		}
	}
	for (const leftover of mountsUnder(resolved)) {
		if (!failed.some((entry) => entry.startsWith(`${leftover} (`))) {
			failed.push(`${leftover} (still mounted after umount)`);
		}
	}
	return failed;
}

async function waitForChildrenToClose(children: readonly TrackedChild[], timeoutMs: number): Promise<void> {
	if (children.length === 0) return;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			Promise.allSettled(children.map((entry) => entry.closePromise)),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

afterEach(async () => {
	const errors: string[] = [];

	// If Vitest timed out the test before an in-flight child finished, mark any XFS fixture unsafe, stop live children,
	// and wait for their exit before tearing down helpers or removing sandboxes.
	for (const fixture of xfsRoots) {
		if (fixture.activeChildren.size > 0) {
			fixture.unsafeReasons.push("teardown entered while one-shot child was still running");
		}
	}
	const inFlight = [...liveChildren];
	for (const entry of inFlight) {
		try {
			entry.child.kill("SIGKILL");
		} catch {}
	}
	await waitForChildrenToClose(inFlight, 5_000);
	const unclosed = inFlight.filter((entry) => !entry.closed);
	if (unclosed.length > 0) {
		errors.push(
			`Preserved test sandbox because ${unclosed.length} child process(es) did not confirm exit within 5000ms during teardown`,
		);
		for (const fixture of xfsRoots) {
			if (fixture.activeChildren.size > 0) {
				fixture.unsafeReasons.push("child did not confirm exit within 5000ms during teardown");
			}
		}
	}

	while (cleanups.length > 0) {
		try {
			await cleanups.pop()!();
		} catch (error) {
			errors.push(error instanceof Error ? error.message : String(error));
		}
	}
	if (unclosed.length === 0 && liveChildren.size === 0) {
		removeSnapshotSandboxes();
	}
	while (xfsRoots.length > 0) {
		const fixture = xfsRoots.pop()!;
		if (fixture.activeChildren.size > 0 || fixture.unsafeReasons.length > 0) {
			// Do not unmount or recursively remove when subprocess/descendant shutdown was not cleanly established.
			errors.push(
				`Preserved XFS fixture root ${fixture.dir} without deleting because subprocess shutdown was not confirmed (${fixture.unsafeReasons.join("; ")})`,
			);
			continue;
		}
		const left = releaseMountsUnder(fixture.dir);
		if (left.length === 0) {
			rmSync(fixture.dir, { recursive: true, force: true });
		} else {
			// Never recursively delete through a still-live mount; leave the fixture root and fail loudly.
			errors.push(
				`Left XFS fixture root ${fixture.dir} intact because mounts could not be detached: ${left.join(", ")}`,
			);
		}
	}
	if (errors.length > 0) {
		throw new Error(errors.join("\n"));
	}
});

interface OneShotResult {
	readonly status: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly stdout: string;
	readonly stderr: string;
}

/**
 * Runs a script in a fresh child process with nothing else alive in its event loop. Async `spawn` keeps the test
 * runner's event loop free to serve the stand-in Windows named-pipe mount helper while the child executes. Tracks the
 * live child so `afterEach` waits for exit on Vitest timeout and preserves XFS fixtures whenever shutdown or descendant
 * exit cannot be confirmed.
 */
function runProcess(
	executable: string,
	args: readonly string[],
	options: {
		readonly cwd: string;
		readonly env: NodeJS.ProcessEnv;
		readonly timeoutMs?: number;
		readonly xfsFixture?: XfsFixtureState;
	},
): Promise<OneShotResult> {
	return new Promise((resolveResult, rejectResult) => {
		const child = spawn(executable, args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let resolveClose!: () => void;
		const closePromise = new Promise<void>((resolve) => {
			resolveClose = resolve;
		});
		const tracked: TrackedChild = { child, closed: false, closePromise };
		const markClosed = () => {
			if (tracked.closed) return;
			tracked.closed = true;
			liveChildren.delete(tracked);
			options.xfsFixture?.activeChildren.delete(tracked);
			resolveClose();
		};
		liveChildren.add(tracked);
		options.xfsFixture?.activeChildren.add(tracked);

		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		const timeoutMs = options.timeoutMs ?? 120_000;
		let settled = false;
		let timedOut = false;
		let reapTimer: ReturnType<typeof setTimeout> | undefined;
		const finish = (err?: Error, result?: OneShotResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (reapTimer !== undefined) clearTimeout(reapTimer);
			if (err) rejectResult(err);
			else resolveResult(result!);
		};
		const timeoutError = () =>
			new Error(`one-shot process timed out after ${timeoutMs}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`);
		const timer = setTimeout(() => {
			timedOut = true;
			// SIGKILL on Node does not confirm that privileged mount/sudo descendants have exited.
			options.xfsFixture?.unsafeReasons.push("one-shot child timed out (SIGKILL does not confirm descendant exit)");
			try {
				child.kill("SIGKILL");
			} catch {}
			// Wait for the killed child to settle before rejecting; if it still hasn't closed, mark unconfirmed.
			reapTimer = setTimeout(() => {
				options.xfsFixture?.unsafeReasons.push("timed-out child did not emit close within 5000ms after SIGKILL");
				finish(timeoutError());
			}, 5_000);
		}, timeoutMs);
		child.once("error", (error) => {
			if (child.pid === undefined) {
				markClosed();
			} else {
				options.xfsFixture?.unsafeReasons.push(`child emitted error before close: ${error.message}`);
			}
			finish(timedOut ? timeoutError() : error);
		});
		child.once("close", (status, signal) => {
			if (signal !== null) {
				// Any signaled exit (including external SIGKILL / OOM kill) does not confirm privileged descendants exited.
				options.xfsFixture?.unsafeReasons.push(
					`one-shot child exited by signal ${signal} (does not confirm descendant exit)`,
				);
			}
			markClosed();
			if (timedOut) finish(timeoutError());
			else finish(undefined, { status, signal, stdout, stderr });
		});
	});
}

function writeOneShotCliRunner(dir: string, runtime: "node" | "bun"): string {
	const script = join(dir, `oneshot-cli-${runtime}.mjs`);
	const lines = [
		...(runtime === "node" ? [NODE_TS_SOURCE_HOOK] : []),
		`const { runSnapshotsCommand } = await import(${JSON.stringify(CLI_MODULE)});`,
		"const cliArgs = JSON.parse(process.env.ATOMIC_ONESHOT_ARGS ?? '[]');",
		"const cwd = process.env.ATOMIC_ONESHOT_CWD ?? process.cwd();",
		"const agentDir = process.env.ATOMIC_ONESHOT_AGENT_DIR;",
		// Never call process.exit(): let the runtime drain its event loop naturally so any unref'd wait exits early
		// before printing and any leaked ref'd handle hangs until the test timeout fires.
		"process.exitCode = await runSnapshotsCommand(cliArgs, { cwd, agentDir });",
	];
	writeFileSync(script, `${lines.join("\n")}\n`);
	return script;
}

function assertTextOutput(result: OneShotResult, label: string, expectedCode = 0): string {
	assert.equal(result.signal, null, `${label} killed by signal ${result.signal}: stderr=${result.stderr}`);
	assert.equal(
		result.status,
		expectedCode,
		`${label} exited ${result.status}, expected ${expectedCode}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
	);
	assert.ok(
		result.stdout.trim().length > 0,
		`${label} printed nothing (possible premature event-loop exit)\nstderr: ${result.stderr}`,
	);
	return result.stdout;
}

function parseJsonOutput<T>(result: OneShotResult, label: string, expectedCode = 0): T {
	return JSON.parse(assertTextOutput(result, label, expectedCode)) as T;
}

function writeRawMockImage(imagePath: string, fillByte = 0x11): void {
	const fd = openSync(imagePath, "w");
	try {
		const header = Buffer.alloc(BLOCK, fillByte);
		header.write("MOCKIMG1", 0, "utf8");
		writeSync(fd, header, 0, header.length, 0);
		const tail = Buffer.from("END!");
		writeSync(fd, tail, 0, tail.length, IMAGE_BYTES - tail.length);
	} finally {
		closeSync(fd);
	}
}

function fetchPlacesUnder(dir: string): boolean {
	if (process.platform !== "linux") return false;
	const placeable = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994]);
	for (let folder = realpathSync(dir); ; folder = dirname(folder)) {
		if (!placeable.has(statfsSync(folder).type)) return false;
		if (dirname(folder) === folder) return true;
	}
}

function hasBun(): boolean {
	const probe = spawnSync("bun", ["--version"], { encoding: "utf8", timeout: 5_000 });
	return probe.status === 0;
}

const canRunBun = hasBun();

const XFS_ROOT = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
const canMountXfs =
	process.platform === "linux" &&
	Boolean(XFS_ROOT && existsSync(XFS_ROOT)) &&
	(typeof process.getuid === "function" && process.getuid() === 0
		? true
		: spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0);

describe("one-shot snapshot CLI and SDK processes (stand-in controllers, all OSes)", () => {
	test("every snapshot CLI command and host verb completes and prints its result in a one-shot Node process", async () => {
		const sandbox = createSnapshotSandbox("atomic-oneshot-cli-");
		const root = process.platform === "win32" ? realpathSync.native(sandbox.root) : realpathSync(sandbox.root);
		const storeDir = join(root, "store");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const cacheDir = join(root, "cache");
		const helperRoot = join(root, "helper");
		const helperImages = join(helperRoot, "images");
		const helperSlots = join(helperRoot, "slots");
		const agentDir = join(root, "agent");
		const settingsAgentDir = join(root, "settings-agent");
		for (const dir of [
			storeDir,
			baseCacheDir,
			imageDir,
			cacheDir,
			helperImages,
			helperSlots,
			agentDir,
			settingsAgentDir,
		]) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		}
		const storeUrl = pathToFileURL(storeDir).toString();
		const helper = await startStandInMountHelper({
			root: helperRoot,
			images: helperImages,
			slots: helperSlots,
			onCleanup: (fn) => cleanups.push(fn),
		});
		const helperFlags = ["--mount-helper", helper.path];
		const baseEnv = sanitizedChildEnv({
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags",
			ATOMIC_SNAPSHOTS_STORAGE: storeUrl,
			ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir,
			ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir,
			ATOMIC_SNAPSHOTS_CACHE_DIR: cacheDir,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR: helperImages,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR: helperSlots,
			ATOMIC_CODING_AGENT_DIR: agentDir,
		});
		const nodeRunner = writeOneShotCliRunner(root, "node");
		const runCli = (args: readonly string[], cwd = root, envOverride?: NodeJS.ProcessEnv, runAgentDir = agentDir) =>
			runProcess(process.execPath, [nodeRunner], {
				cwd,
				env: {
					...(envOverride ?? baseEnv),
					ATOMIC_ONESHOT_ARGS: JSON.stringify(args),
					ATOMIC_ONESHOT_CWD: cwd,
					ATOMIC_ONESHOT_AGENT_DIR: runAgentDir,
				},
			});

		// 1. help and host help
		assert.match(assertTextOutput(await runCli(["--help"]), "help"), /atomic snapshots/u);
		assert.match(assertTextOutput(await runCli(["host", "--help"]), "host help"), /atomic snapshots host/u);

		// 2. Settings commands (non-JSON plain-text outputs): storage, on, off
		const settingsEnv = sanitizedChildEnv({
			ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "user,env,flags",
			ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir,
			ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir,
			ATOMIC_SNAPSHOTS_CACHE_DIR: cacheDir,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR: helperImages,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR: helperSlots,
			ATOMIC_CODING_AGENT_DIR: settingsAgentDir,
		});

		const storageOut = assertTextOutput(
			await runCli(["storage", storeUrl], root, settingsEnv, settingsAgentDir),
			"storage",
		);
		assert.match(storageOut, /Saved snapshot storage /u);

		const onOut = assertTextOutput(await runCli(["on"], root, settingsEnv, settingsAgentDir), "on");
		assert.match(onOut, /Snapshots turned on in global settings/u);

		const offOut = assertTextOutput(await runCli(["off"], root, settingsEnv, settingsAgentDir), "off");
		assert.match(offOut, /Snapshots turned off in global settings/u);

		// 3. base create (from a source image)
		const sourceImg = join(root, "source-base.img");
		writeRawMockImage(sourceImg);
		const createdBase = parseJsonOutput<{ base: { baseId: string; rawSha256: string } }>(
			await runCli(["base", "create", "--source-image", sourceImg, "--json"]),
			"base create",
		);
		const { baseId, rawSha256 } = createdBase.base;
		assert.match(baseId, /^base-/u);

		// 4. init
		const slotA = join(helperSlots, "s1.root");
		const imgA = join(helperImages, "s1.img");
		const initRes = parseJsonOutput<{ chain: string; imagePath: string }>(
			await runCli([
				"init",
				"--base",
				baseId,
				"--worktree",
				slotA,
				"--chain",
				"cli-chain",
				...helperFlags,
				"--json",
			]),
			"init",
		);
		assert.equal(initRes.chain, "cli-chain");
		assert.ok(existsSync(imgA));

		// 5. status (--check exercises storage probe + mount check in a one-shot process)
		const statusRes = parseJsonOutput<{
			on: boolean;
			active: boolean;
			chain: string;
			check: { ok: boolean } | null;
		}>(
			await runCli(["status", "--check", "--worktree", slotA, "--chain", "cli-chain", ...helperFlags, "--json"]),
			"status --check",
		);
		assert.equal(statusRes.on, true);
		assert.equal(statusRes.active, true);
		assert.equal(statusRes.chain, "cli-chain");
		assert.equal(statusRes.check?.ok, true);

		// 6. save (gen 1, then edit image and save gen 2)
		writeImageBlock(imgA, 20 * BLOCK, 0x31);
		const gen1Bytes = readFileSync(imgA);
		const save1 = parseJsonOutput<{ saved: boolean; generation: number; snapshotId: string }>(
			await runCli(["save", "--worktree", slotA, "--chain", "cli-chain", ...helperFlags, "--json"]),
			"save gen 1",
		);
		assert.equal(save1.saved, true);
		assert.equal(save1.generation, 1);

		writeImageBlock(imgA, 24 * BLOCK, 0x42);
		const gen2Bytes = readFileSync(imgA);
		const save2 = parseJsonOutput<{ saved: boolean; generation: number; snapshotId: string }>(
			await runCli(["save", "--worktree", slotA, "--chain", "cli-chain", ...helperFlags, "--json"]),
			"save gen 2",
		);
		assert.equal(save2.saved, true);
		assert.equal(save2.generation, 2);

		// 7. head (helper slot exits 1 with unverified omission + stored head gen 2)
		const headRes = parseJsonOutput<{ saved: boolean; head?: { generation: number }; omitted: { reason: string }[] }>(
			await runCli(["head", "--worktree", slotA, "--chain", "cli-chain", "--json"]),
			"head",
			1,
		);
		assert.equal(headRes.saved, false);
		assert.equal(headRes.head?.generation, 2);
		assert.equal(headRes.omitted[0]?.reason, "unverified");

		// 8. list
		const listRes = parseJsonOutput<{ chain: string; generations: { generation: number }[] }>(
			await runCli(["list", "--worktree", slotA, "--chain", "cli-chain", "--json"]),
			"list",
		);
		assert.equal(listRes.chain, "cli-chain");
		assert.deepEqual(
			listRes.generations.map((g) => g.generation),
			[1, 2],
		);

		// 9. restore into a fresh slot
		const slotB = join(helperSlots, "s2.root");
		const imgB = join(helperImages, "s2.img");
		const restoreRes = parseJsonOutput<{ status: string; generation: number }>(
			await runCli(["restore", "--chain", "cli-chain", "--into", slotB, ...helperFlags, "--json"]),
			"restore",
		);
		assert.equal(restoreRes.status, "restored");
		assert.equal(restoreRes.generation, 2);
		assert.ok(readFileSync(imgB).equals(gen2Bytes), "restore reproduced generation 2 byte-for-byte");

		// 10. rollback to generation 1 (publishes generation 3)
		const rollbackRes = parseJsonOutput<{ status: string; generation: number }>(
			await runCli([
				"rollback",
				"--generation",
				"1",
				"--worktree",
				slotB,
				"--chain",
				"cli-chain",
				"--force",
				...helperFlags,
				"--json",
			]),
			"rollback",
		);
		assert.equal(rollbackRes.status, "restored");
		assert.equal(rollbackRes.generation, 3);
		assert.ok(readFileSync(imgB).equals(gen1Bytes), "rollback reproduced generation 1 byte-for-byte");

		// 11. fork (--from-chain)
		const slotC = join(helperSlots, "s3.root");
		const imgC = join(helperImages, "s3.img");
		const forkRes = parseJsonOutput<{ chain: string; generation: number }>(
			await runCli([
				"fork",
				"--from-chain",
				"cli-chain",
				"--generation",
				"2",
				"--chain",
				"fork-chain",
				"--into",
				slotC,
				...helperFlags,
				"--json",
			]),
			"fork",
		);
		assert.equal(forkRes.chain, "fork-chain");
		assert.equal(forkRes.generation, 1);
		assert.ok(readFileSync(imgC).equals(gen2Bytes), "fork reproduced generation 2 byte-for-byte");

		// 12. remove (the forked chain)
		const removeRes = parseJsonOutput<{ chain: string; removed: boolean }>(
			await runCli(["remove", "--chain", "fork-chain", "--yes", "--json"]),
			"remove",
		);
		assert.equal(removeRes.chain, "fork-chain");
		assert.equal(removeRes.removed, true);

		// 13. cleanup (--dry-run and real run with --grace 0 --no-active-writers)
		const cleanupDry = parseJsonOutput<{ dryRun: boolean }>(
			await runCli(["cleanup", "--dry-run", "--json"]),
			"cleanup --dry-run",
		);
		assert.equal(cleanupDry.dryRun, true);
		const cleanupReal = parseJsonOutput<{ dryRun: boolean }>(
			await runCli(["cleanup", "--grace", "0", "--no-active-writers", "--json"]),
			"cleanup",
		);
		assert.equal(cleanupReal.dryRun, false);

		// 14. All 13 host verbs: seed, ensure, verify, init, save, restore, rollback, fork, checkpoint, publish, release,
		//     detach, and fetch.
		const seedImg = join(root, "host-seed-base.img");
		writeRawMockImage(seedImg, 0x22);
		const hostSeed = parseJsonOutput<{ base: { baseId: string }; localBasePath: string }>(
			await runCli(["host", "seed", seedImg, "--json"]),
			"host seed",
		);
		assert.match(hostSeed.base.baseId, /^base-/u);

		const hostEnsure = parseJsonOutput<{ base: { baseId: string }; cacheHit: boolean }>(
			await runCli(["host", "ensure", baseId, "--verify-base", "--json"]),
			"host ensure",
		);
		assert.equal(hostEnsure.base.baseId, baseId);

		const hostVerify = parseJsonOutput<{ cached: number; checked: number; valid: number; evicted: number }>(
			await runCli(["host", "verify", "--all", "--json"]),
			"host verify",
		);
		assert.ok(hostVerify.cached >= 2 && hostVerify.valid >= 2 && hostVerify.evicted === 0);

		const expectFile = join(root, "expect.json");
		writeFileSync(expectFile, JSON.stringify({ record: "ok" }));
		const slotH1 = join(helperSlots, "h1.root");
		const imgH1 = join(helperImages, "h1.img");
		const hostInit = parseJsonOutput<{ chain: string }>(
			await runCli([
				"host",
				"init",
				"--base",
				baseId,
				"--worktree",
				slotH1,
				"--chain",
				"host-chain",
				"--expect",
				expectFile,
				"--expect-generation",
				"0",
				"--head-must-be",
				"0",
				...helperFlags,
				"--json",
			]),
			"host init",
		);
		assert.equal(hostInit.chain, "host-chain");

		writeImageBlock(imgH1, 30 * BLOCK, 0x55);
		const hostGen1Bytes = readFileSync(imgH1);
		const hostSave1 = parseJsonOutput<{ saved: boolean; generation: number }>(
			await runCli([
				"host",
				"save",
				"--worktree",
				slotH1,
				"--chain",
				"host-chain",
				"--turn",
				"t-1",
				"--head-must-be",
				"0",
				...helperFlags,
				"--json",
			]),
			"host save gen 1",
		);
		assert.equal(hostSave1.saved, true);
		assert.equal(hostSave1.generation, 1);

		writeImageBlock(imgH1, 32 * BLOCK, 0x66);
		const hostGen2Bytes = readFileSync(imgH1);
		const hostSave2 = parseJsonOutput<{ saved: boolean; generation: number }>(
			await runCli([
				"host",
				"save",
				"--worktree",
				slotH1,
				"--chain",
				"host-chain",
				"--turn",
				"t-2",
				"--head-must-be",
				"1",
				...helperFlags,
				"--json",
			]),
			"host save gen 2",
		);
		assert.equal(hostSave2.saved, true);
		assert.equal(hostSave2.generation, 2);

		const slotH2 = join(helperSlots, "h2.root");
		const imgH2 = join(helperImages, "h2.img");
		const hostRestore = parseJsonOutput<{ status: string; generation: number }>(
			await runCli([
				"host",
				"restore",
				"--chain",
				"host-chain",
				"--generation",
				"2",
				"--into",
				slotH2,
				"--expect",
				expectFile,
				"--expect-generation",
				"2",
				"--head-must-be",
				"2",
				...helperFlags,
				"--json",
			]),
			"host restore",
		);
		assert.equal(hostRestore.status, "restored");
		assert.equal(hostRestore.generation, 2);
		assert.ok(readFileSync(imgH2).equals(hostGen2Bytes), "host restore reproduced host generation 2 byte-for-byte");

		const hostRollback = parseJsonOutput<{ status: string; generation: number }>(
			await runCli([
				"host",
				"rollback",
				"--generation",
				"1",
				"--worktree",
				slotH2,
				"--chain",
				"host-chain",
				"--force",
				"--expect",
				expectFile,
				"--expect-generation",
				"1",
				"--head-must-be",
				"2",
				...helperFlags,
				"--json",
			]),
			"host rollback",
		);
		assert.equal(hostRollback.status, "restored");
		assert.equal(hostRollback.generation, 3);
		assert.ok(readFileSync(imgH2).equals(hostGen1Bytes), "host rollback reproduced host generation 1 byte-for-byte");

		const slotH3 = join(helperSlots, "h3.root");
		const imgH3 = join(helperImages, "h3.img");
		const hostFork = parseJsonOutput<{ generation: number; forkedFrom: { chain: string; generation: number } }>(
			await runCli([
				"host",
				"fork",
				"--from-chain",
				"host-chain",
				"--generation",
				"1",
				"--from-storage",
				storeUrl,
				"--into",
				slotH3,
				"--chain",
				"host-forked",
				"--expect",
				expectFile,
				"--expect-generation",
				"0",
				...helperFlags,
				"--json",
			]),
			"host fork",
		);
		assert.equal(hostFork.generation, 0);
		assert.equal(hostFork.forkedFrom.chain, "host-chain");
		assert.equal(hostFork.forkedFrom.generation, 1);
		assert.ok(readFileSync(imgH3).equals(hostGen1Bytes), "host fork reproduced generation 1 byte-for-byte");

		const hostCheckpoint = parseJsonOutput<{ handle: unknown }>(
			await runCli([
				"host",
				"checkpoint",
				"--image",
				imgH1,
				"--mount-helper-image-dir",
				helperImages,
				...helperFlags,
				"--json",
			]),
			"host checkpoint",
		);
		assert.ok(hostCheckpoint.handle !== undefined);

		const handleArg =
			typeof hostCheckpoint.handle === "string" ? hostCheckpoint.handle : JSON.stringify(hostCheckpoint.handle);
		if (process.platform !== "win32") {
			// Full base publish requires Unix SCM_RIGHTS descriptor passing from the mount helper.
			const hostPublish = parseJsonOutput<{ base: { baseId: string }; reused: boolean }>(
				await runCli(["host", "publish", "--handle", handleArg, ...helperFlags, "--json"]),
				"host publish",
			);
			assert.match(hostPublish.base.baseId, /^base-/u);
		} else {
			// On Windows, named pipes cannot pass file descriptors; host publish still settles cleanly with JSON error.
			const publishRefused = parseJsonOutput<{ error: { code: string } }>(
				await runCli(["host", "publish", "--handle", handleArg, ...helperFlags, "--json"]),
				"host publish (Windows refusal)",
				1,
			);
			assert.ok(publishRefused.error.code.length > 0);
		}

		const hostRelease = parseJsonOutput<{ alreadyReleased: boolean }>(
			await runCli(["host", "release", "--handle", handleArg, ...helperFlags, "--json"]),
			"host release",
		);
		assert.equal(hostRelease.alreadyReleased, false);

		const hostDetach = parseJsonOutput<{ detached: boolean; alreadyDetached: boolean }>(
			await runCli([
				"host",
				"detach",
				"--image",
				imgH3,
				"--mount-helper-image-dir",
				helperImages,
				...helperFlags,
				"--json",
			]),
			"host detach",
		);
		assert.equal(hostDetach.detached, true);
		assert.equal(hostDetach.alreadyDetached, false);

		const fetchedOut = join(root, "fetched", "base.img");
		if (fetchPlacesUnder(root)) {
			const hostFetch = parseJsonOutput<{ path: string; alreadyPresent: boolean }>(
				await runCli(["host", "fetch", baseId, "--expect-raw-sha256", rawSha256, "--output", fetchedOut, "--json"]),
				"host fetch",
			);
			assert.equal(hostFetch.alreadyPresent, false);
			assert.equal(hostFetch.path, fetchedOut);
			assert.equal(statSync(fetchedOut).mode & 0o222, 0, "fetched base is read-only");
		} else {
			// On non-Linux or non-mode-only filesystems, host fetch still settles cleanly with a documented exit-1 error.
			const fetchRefused = parseJsonOutput<{ error: { code: string } }>(
				await runCli(["host", "fetch", baseId, "--expect-raw-sha256", rawSha256, "--output", fetchedOut, "--json"]),
				"host fetch (platform refusal)",
				1,
			);
			assert.ok(fetchRefused.error.code.length > 0);
		}

		// 15. Documented non-zero exit codes in one-shot processes: usage (2) and low-grace cleanup refusal (1)
		const usageRes = parseJsonOutput<{ error: { code: string } }>(
			await runCli(["save", "--not-a-real-flag", "--json"]),
			"usage error",
			2,
		);
		assert.equal(usageRes.error.code, "usage");

		const lowGraceRes = parseJsonOutput<{ error: { code: string } }>(
			await runCli(["cleanup", "--grace", "0", "--json"]),
			"cleanup --grace 0 refusal",
			1,
		);
		assert.ok(lowGraceRes.error.code.length > 0);

		// 16. Bun one-shot run (save + list + restore) when bun is installed on PATH
		if (canRunBun) {
			const bunRunner = writeOneShotCliRunner(root, "bun");
			const runBunCli = (args: readonly string[]) =>
				runProcess("bun", [bunRunner], {
					cwd: root,
					env: {
						...baseEnv,
						ATOMIC_ONESHOT_ARGS: JSON.stringify(args),
						ATOMIC_ONESHOT_CWD: root,
						ATOMIC_ONESHOT_AGENT_DIR: agentDir,
					},
				});
			writeImageBlock(imgB, 36 * BLOCK, 0x77);
			const bunBytes = readFileSync(imgB);
			const bunSave = parseJsonOutput<{ saved: boolean; generation: number }>(
				await runBunCli(["save", "--worktree", slotB, "--chain", "cli-chain", ...helperFlags, "--json"]),
				"bun save",
			);
			assert.equal(bunSave.saved, true);
			assert.equal(bunSave.generation, 4);

			const bunList = parseJsonOutput<{ generations: { generation: number }[] }>(
				await runBunCli(["list", "--worktree", slotB, "--chain", "cli-chain", "--json"]),
				"bun list",
			);
			assert.equal(bunList.generations.at(-1)?.generation, 4);

			const slotBun = join(helperSlots, "sbun.root");
			const imgBun = join(helperImages, "sbun.img");
			const bunRestore = parseJsonOutput<{ status: string; generation: number }>(
				await runBunCli(["restore", "--chain", "cli-chain", "--into", slotBun, ...helperFlags, "--json"]),
				"bun restore",
			);
			assert.equal(bunRestore.status, "restored");
			assert.equal(bunRestore.generation, 4);
			assert.ok(readFileSync(imgBun).equals(bunBytes), "bun restore reproduced generation 4 byte-for-byte");
		}
	}, 240_000);

	test("plain SDK restoreSnapshot and rollbackSnapshot each complete in their own standalone Node process", async () => {
		const sandbox = createSnapshotSandbox("atomic-oneshot-sdk-");
		const root = process.platform === "win32" ? realpathSync.native(sandbox.root) : realpathSync(sandbox.root);
		const storeDir = join(root, "store");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const cacheDir = join(root, "cache");
		const agentDir = join(root, "agent");
		for (const dir of [storeDir, baseCacheDir, imageDir, cacheDir, agentDir]) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		}
		const storeUrl = pathToFileURL(storeDir).toString();
		const sourceImg = join(root, "sdk-base.img");
		writeRawMockImage(sourceImg);

		// Seed generations 1 and 2 in the fixture so each SDK entry point runs alone in its own child process.
		const seedMock = createMockMount();
		const seedCommon = {
			snapshots: {
				on: true,
				storage: storeUrl,
				baseCacheDir,
				imageDir,
				cacheDir,
				mountController: seedMock.controller,
			},
			agentDir,
			env: {},
		};
		const prepared = await prepareSnapshotBaseInternal({ ...seedCommon, sourceImagePath: sourceImg });
		const srcCwd = join(root, "src-wt");
		const init = await initSnapshotWorktree({
			cwd: srcCwd,
			baseId: prepared.base.baseId,
			chain: "sdk-chain",
			...seedCommon,
		});
		writeImageBlock(init.imagePath, 10 * BLOCK, 0x21);
		const gen1Bytes = readFileSync(init.imagePath);
		const s1 = await saveSnapshot({ cwd: srcCwd, chain: "sdk-chain", ...seedCommon });
		assert.equal(s1.saved, true, s1.saved ? "" : s1.error.message);

		writeImageBlock(init.imagePath, 14 * BLOCK, 0x32);
		const gen2Bytes = readFileSync(init.imagePath);
		const s2 = await saveSnapshot({ cwd: srcCwd, chain: "sdk-chain", ...seedCommon });
		assert.equal(s2.saved, true, s2.saved ? "" : s2.error.message);

		const wakeDir = join(root, "wake-fresh");
		const configLiteral = JSON.stringify({ on: true, storage: storeUrl, baseCacheDir, imageDir, cacheDir });
		const sdkChildEnv = sanitizedChildEnv({ ATOMIC_CODING_AGENT_DIR: agentDir });

		// Child 1: standalone restoreSnapshot into a fresh folder.
		const restoreScript = join(root, "sdk-restore-only.mjs");
		writeFileSync(
			restoreScript,
			[
				NODE_TS_SOURCE_HOOK,
				`const { restoreSnapshot } = await import(${JSON.stringify(SNAPSHOTS_MODULE)});`,
				`const { createMockMount } = await import(${JSON.stringify(FIXTURES_MODULE)});`,
				"const mock = createMockMount();",
				`const restored = await restoreSnapshot({ cwd: ${JSON.stringify(wakeDir)}, chain: "sdk-chain", snapshots: { ...${configLiteral}, mountController: mock.controller }, agentDir: ${JSON.stringify(agentDir)}, env: {} });`,
				"console.log(JSON.stringify({ status: restored.status, generation: restored.status === 'restored' ? restored.generation : null, imagePath: restored.status === 'restored' ? restored.imagePath : null }));",
			].join("\n"),
		);
		const restoreRes = await runProcess(process.execPath, [restoreScript], { cwd: root, env: sdkChildEnv });
		const restoreReport = parseJsonOutput<{ status: string; generation: number; imagePath: string }>(
			restoreRes,
			"standalone SDK restoreSnapshot",
		);
		assert.equal(restoreReport.status, "restored");
		assert.equal(restoreReport.generation, 2);
		assert.ok(readFileSync(restoreReport.imagePath).equals(gen2Bytes), "SDK restore reproduced generation 2");

		// Child 2: standalone rollbackSnapshot in a completely fresh process with no prior SDK calls.
		const rollbackScript = join(root, "sdk-rollback-only.mjs");
		writeFileSync(
			rollbackScript,
			[
				NODE_TS_SOURCE_HOOK,
				`const { rollbackSnapshot } = await import(${JSON.stringify(SNAPSHOTS_MODULE)});`,
				`const { createMockMount } = await import(${JSON.stringify(FIXTURES_MODULE)});`,
				"const mock = createMockMount();",
				`const rolled = await rollbackSnapshot({ cwd: ${JSON.stringify(wakeDir)}, chain: "sdk-chain", generation: 1, force: true, snapshots: { ...${configLiteral}, mountController: mock.controller }, agentDir: ${JSON.stringify(agentDir)}, env: {} });`,
				"console.log(JSON.stringify({ status: rolled.status, generation: rolled.status === 'restored' ? rolled.generation : null, imagePath: rolled.status === 'restored' ? rolled.imagePath : null }));",
			].join("\n"),
		);
		const rollbackRes = await runProcess(process.execPath, [rollbackScript], { cwd: root, env: sdkChildEnv });
		const rollbackReport = parseJsonOutput<{ status: string; generation: number; imagePath: string }>(
			rollbackRes,
			"standalone SDK rollbackSnapshot",
		);
		assert.equal(rollbackReport.status, "restored");
		assert.equal(rollbackReport.generation, 3);
		assert.ok(readFileSync(rollbackReport.imagePath).equals(gen1Bytes), "SDK rollback reproduced generation 1");
	}, 180_000);
});

describe.skipIf(!canMountXfs)("one-shot snapshot CLI and SDK processes on real loopback XFS", () => {
	test("user CLI commands, host fetch, and standalone SDK restore/rollback run in one-shot Node processes on real XFS", async () => {
		const root = realpathSync(mkdtempSync(join(XFS_ROOT!, "atomic-oneshot-xfs-")));
		const xfsFixture: XfsFixtureState = { dir: root, activeChildren: new Set(), unsafeReasons: [] };
		xfsRoots.push(xfsFixture);
		chmodSync(root, 0o700);

		const storeDir = join(root, "store");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const cacheDir = join(root, "cache");
		const agentDir = join(root, "agent");
		const settingsAgentDir = join(root, "settings-agent");
		const repoDir = join(root, "repo");
		const gitHome = join(root, "git-home");
		const gitTemplateDir = join(root, "git-template");
		for (const dir of [
			storeDir,
			baseCacheDir,
			imageDir,
			cacheDir,
			agentDir,
			settingsAgentDir,
			repoDir,
			gitHome,
			gitTemplateDir,
		]) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		}

		// Isolate Git completely from machine/developer config, repository-local redirects, signing policy, hooks, and
		// init templates via createGitEnvironment (mirroring `git rev-parse --local-env-vars`).
		const gitGlobalConfig = join(root, "gitconfig");
		writeFileSync(
			gitGlobalConfig,
			[
				"[user]",
				"\tname = Test",
				"\temail = test@example.com",
				"[init]",
				"\tdefaultBranch = main",
				"[commit]",
				"\tgpgSign = false",
				'[protocol "file"]',
				"\tallow = always",
				"",
			].join("\n"),
		);
		const gitIsolatedEnv = isolatedFixtureGitEnv({
			home: gitHome,
			globalConfig: gitGlobalConfig,
			templateDir: gitTemplateDir,
		});

		// Seed a tiny local git repository for `base create --repo`.
		const git = (args: readonly string[]) => {
			const r = spawnSync("git", ["-C", repoDir, ...args], { env: gitIsolatedEnv, encoding: "utf8" });
			assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
		};
		git(["init", "-q", "-b", "main"]);
		writeFileSync(join(repoDir, "README.md"), "oneshot-xfs\n");
		git(["add", "README.md"]);
		git(["commit", "-q", "--no-gpg-sign", "-m", "init"]);

		const storeUrl = pathToFileURL(storeDir).toString();
		const baseEnv: NodeJS.ProcessEnv = {
			...gitIsolatedEnv,
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags",
			ATOMIC_SNAPSHOTS_STORAGE: storeUrl,
			ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir,
			ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir,
			ATOMIC_SNAPSHOTS_CACHE_DIR: cacheDir,
			ATOMIC_CODING_AGENT_DIR: agentDir,
		};

		const nodeRunner = writeOneShotCliRunner(root, "node");
		const runCli = (args: readonly string[], cwd = root, envOverride?: NodeJS.ProcessEnv, runAgentDir = agentDir) =>
			runProcess(process.execPath, [nodeRunner], {
				cwd,
				env: {
					...(envOverride ?? baseEnv),
					ATOMIC_ONESHOT_ARGS: JSON.stringify(args),
					ATOMIC_ONESHOT_CWD: cwd,
					ATOMIC_ONESHOT_AGENT_DIR: runAgentDir,
				},
				xfsFixture,
			});

		// 1. Settings commands on real XFS (`on` exercises real XFS mount-check in its own one-shot process)
		const settingsEnv: NodeJS.ProcessEnv = {
			...gitIsolatedEnv,
			ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "user,env,flags",
			ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir,
			ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir,
			ATOMIC_SNAPSHOTS_CACHE_DIR: cacheDir,
			ATOMIC_CODING_AGENT_DIR: settingsAgentDir,
		};

		assert.match(
			assertTextOutput(await runCli(["storage", storeUrl], root, settingsEnv, settingsAgentDir), "xfs storage"),
			/Saved snapshot storage /u,
		);
		assert.match(
			assertTextOutput(await runCli(["on"], root, settingsEnv, settingsAgentDir), "xfs on"),
			/Snapshots turned on in global settings/u,
		);
		assert.match(
			assertTextOutput(await runCli(["off"], root, settingsEnv, settingsAgentDir), "xfs off"),
			/Snapshots turned off in global settings/u,
		);

		// 2. base create --repo
		const baseCreated = parseJsonOutput<{ base: { baseId: string; rawSha256: string } }>(
			await runCli(["base", "create", "--repo", repoDir, "--ref", "main", "--size", "536870912", "--json"]),
			"xfs base create",
		);
		const { baseId, rawSha256 } = baseCreated.base;

		// 3. init
		const wt1 = join(root, "wt1");
		const initRes = parseJsonOutput<{ chain: string }>(
			await runCli(["init", "--base", baseId, "--worktree", wt1, "--chain", "xfs-chain", "--json"]),
			"xfs init",
		);
		assert.equal(initRes.chain, "xfs-chain");

		// 4. status --check
		const statusRes = parseJsonOutput<{
			on: boolean;
			active: boolean;
			turnEndSupported: boolean;
			check: { ok: boolean } | null;
			mountCheck: { ok: boolean | null } | null;
		}>(
			await runCli(["status", "--check", "--worktree", wt1, "--chain", "xfs-chain", "--json"]),
			"xfs status --check",
		);
		assert.equal(statusRes.active, true);
		assert.equal(statusRes.turnEndSupported, true);
		assert.equal(statusRes.check?.ok, true);
		assert.equal(statusRes.mountCheck?.ok, true);

		// 5. save (gen 1, then gen 2) — directly exercises freezeUnderGuard + thawLinuxMount on real XFS!
		writeFileSync(join(wt1, "one.txt"), "gen-1\n");
		const save1 = parseJsonOutput<{ saved: boolean; generation: number }>(
			await runCli(["save", "--worktree", wt1, "--chain", "xfs-chain", "--json"]),
			"xfs save gen 1",
		);
		assert.equal(save1.saved, true);
		assert.equal(save1.generation, 1);

		// 6. head (clean -> exit 0; dirty -> exit 1)
		const headClean = parseJsonOutput<{ saved: boolean }>(
			await runCli(["head", "--worktree", wt1, "--chain", "xfs-chain", "--json"]),
			"xfs head clean",
			0,
		);
		assert.equal(headClean.saved, true);

		writeFileSync(join(wt1, "two.txt"), "gen-2\n");
		const headDirty = parseJsonOutput<{ saved: boolean }>(
			await runCli(["head", "--worktree", wt1, "--chain", "xfs-chain", "--json"]),
			"xfs head dirty",
			1,
		);
		assert.equal(headDirty.saved, false);

		const save2 = parseJsonOutput<{ saved: boolean; generation: number }>(
			await runCli(["save", "--worktree", wt1, "--chain", "xfs-chain", "--json"]),
			"xfs save gen 2",
		);
		assert.equal(save2.saved, true);
		assert.equal(save2.generation, 2);

		// 7. list
		const listRes = parseJsonOutput<{ generations: { generation: number }[] }>(
			await runCli(["list", "--worktree", wt1, "--chain", "xfs-chain", "--json"]),
			"xfs list",
		);
		assert.deepEqual(
			listRes.generations.map((g) => g.generation),
			[1, 2],
		);

		// 8. restore into fresh folder
		const wt2 = join(root, "wt2");
		const restoreRes = parseJsonOutput<{ status: string; generation: number }>(
			await runCli(["restore", "--chain", "xfs-chain", "--into", wt2, "--json"]),
			"xfs restore",
		);
		assert.equal(restoreRes.status, "restored");
		assert.equal(restoreRes.generation, 2);
		assert.equal(readFileSync(join(wt2, "two.txt"), "utf8"), "gen-2\n");

		// 9. rollback to generation 1: an unforced rollback over a dirty worktree refuses with chain-conflict and
		// leaves the local edit untouched before an explicit --force rollback replaces it.
		writeFileSync(join(wt2, "unsaved.txt"), "local-edit\n");
		const unforcedRollback = parseJsonOutput<{ error: { code: string; message: string; retryable: boolean } }>(
			await runCli(["rollback", "--generation", "1", "--worktree", wt2, "--chain", "xfs-chain", "--json"]),
			"xfs unforced rollback refusal",
			1,
		);
		assert.equal(unforcedRollback.error.code, "chain-conflict");
		assert.equal(readFileSync(join(wt2, "unsaved.txt"), "utf8"), "local-edit\n");
		assert.equal(readFileSync(join(wt2, "one.txt"), "utf8"), "gen-1\n");
		assert.equal(readFileSync(join(wt2, "two.txt"), "utf8"), "gen-2\n");

		const rollbackRes = parseJsonOutput<{ status: string; generation: number }>(
			await runCli([
				"rollback",
				"--generation",
				"1",
				"--worktree",
				wt2,
				"--chain",
				"xfs-chain",
				"--force",
				"--json",
			]),
			"xfs rollback",
		);
		assert.equal(rollbackRes.status, "restored");
		assert.equal(rollbackRes.generation, 3);
		assert.equal(readFileSync(join(wt2, "one.txt"), "utf8"), "gen-1\n");
		assert.equal(existsSync(join(wt2, "two.txt")), false);
		assert.equal(existsSync(join(wt2, "unsaved.txt")), false);

		// 10. fork (--from-chain)
		const wt3 = join(root, "wt3");
		const forkRes = parseJsonOutput<{ chain: string; generation: number }>(
			await runCli([
				"fork",
				"--from-chain",
				"xfs-chain",
				"--generation",
				"2",
				"--chain",
				"xfs-fork",
				"--into",
				wt3,
				"--json",
			]),
			"xfs fork",
		);
		assert.equal(forkRes.chain, "xfs-fork");
		assert.equal(forkRes.generation, 1);
		assert.equal(readFileSync(join(wt3, "two.txt"), "utf8"), "gen-2\n");

		// 11. remove + cleanup
		const removeRes = parseJsonOutput<{ removed: boolean }>(
			await runCli(["remove", "--chain", "xfs-fork", "--yes", "--json"]),
			"xfs remove",
		);
		assert.equal(removeRes.removed, true);
		const cleanupRes = parseJsonOutput<{ dryRun: boolean }>(
			await runCli(["cleanup", "--grace", "0", "--no-active-writers", "--json"]),
			"xfs cleanup",
		);
		assert.equal(cleanupRes.dryRun, false);

		// 12. host fetch on real XFS
		const fetchedOut = join(root, "fetched-xfs", "base.img");
		const fetchRes = parseJsonOutput<{ path: string; alreadyPresent: boolean }>(
			await runCli(["host", "fetch", baseId, "--expect-raw-sha256", rawSha256, "--output", fetchedOut, "--json"]),
			"xfs host fetch",
		);
		assert.equal(fetchRes.alreadyPresent, false);
		assert.equal(fetchRes.path, fetchedOut);

		// 13. Plain SDK one-shot processes on real XFS: each SDK entry point runs alone in its own Node child.
		const wtSdk = join(root, "wt-sdk");
		const sdkCommonLiteral = JSON.stringify({
			snapshots: { on: true, storage: storeUrl, baseCacheDir, imageDir, cacheDir },
			agentDir,
			env: {},
		});

		const sdkRestoreScript = join(root, "xfs-sdk-restore-only.mjs");
		writeFileSync(
			sdkRestoreScript,
			[
				NODE_TS_SOURCE_HOOK,
				'import { readFileSync } from "node:fs";',
				'import { join } from "node:path";',
				`const { restoreSnapshot } = await import(${JSON.stringify(SNAPSHOTS_MODULE)});`,
				`const cwd = ${JSON.stringify(wtSdk)};`,
				`const woke = await restoreSnapshot({ cwd, chain: "xfs-chain", ...${sdkCommonLiteral} });`,
				"console.log(JSON.stringify({ status: woke.status, generation: woke.status === 'restored' ? woke.generation : null, wokeOne: woke.status === 'restored' ? readFileSync(join(cwd, 'one.txt'), 'utf8') : null }));",
			].join("\n"),
		);
		const sdkRestoreRes = await runProcess(process.execPath, [sdkRestoreScript], {
			cwd: root,
			env: baseEnv,
			xfsFixture,
		});
		const sdkRestoreReport = parseJsonOutput<{ status: string; generation: number; wokeOne: string }>(
			sdkRestoreRes,
			"xfs standalone SDK restoreSnapshot",
		);
		assert.deepEqual(sdkRestoreReport, { status: "restored", generation: 3, wokeOne: "gen-1\n" });

		writeFileSync(join(wtSdk, "unsaved-sdk.txt"), "local-sdk-edit\n");
		const sdkUnforcedRollbackScript = join(root, "xfs-sdk-rollback-unforced-only.mjs");
		writeFileSync(
			sdkUnforcedRollbackScript,
			[
				NODE_TS_SOURCE_HOOK,
				'import { existsSync, readFileSync } from "node:fs";',
				'import { join } from "node:path";',
				`const { rollbackSnapshot } = await import(${JSON.stringify(SNAPSHOTS_MODULE)});`,
				`const cwd = ${JSON.stringify(wtSdk)};`,
				"try {",
				`  await rollbackSnapshot({ cwd, chain: "xfs-chain", generation: 2, ...${sdkCommonLiteral} });`,
				"  console.log(JSON.stringify({ refused: false }));",
				"} catch (error) {",
				"  const err = error && typeof error === 'object' ? error : {};",
				"  console.log(JSON.stringify({ refused: true, code: err.code ?? null, keptUnsaved: readFileSync(join(cwd, 'unsaved-sdk.txt'), 'utf8'), keptOne: readFileSync(join(cwd, 'one.txt'), 'utf8'), hasTwo: existsSync(join(cwd, 'two.txt')) }));",
				"}",
			].join("\n"),
		);
		const sdkUnforcedRollbackRes = await runProcess(process.execPath, [sdkUnforcedRollbackScript], {
			cwd: root,
			env: baseEnv,
			xfsFixture,
		});
		const sdkUnforcedReport = parseJsonOutput<{
			refused: boolean;
			code: string | null;
			keptUnsaved: string;
			keptOne: string;
			hasTwo: boolean;
		}>(sdkUnforcedRollbackRes, "xfs standalone SDK unforced rollback refusal");
		assert.equal(sdkUnforcedReport.refused, true);
		assert.equal(sdkUnforcedReport.code, "chain-conflict");
		assert.equal(sdkUnforcedReport.keptUnsaved, "local-sdk-edit\n");
		assert.equal(sdkUnforcedReport.keptOne, "gen-1\n");
		assert.equal(sdkUnforcedReport.hasTwo, false);

		const sdkRollbackScript = join(root, "xfs-sdk-rollback-only.mjs");
		writeFileSync(
			sdkRollbackScript,
			[
				NODE_TS_SOURCE_HOOK,
				'import { existsSync, readFileSync } from "node:fs";',
				'import { join } from "node:path";',
				`const { rollbackSnapshot } = await import(${JSON.stringify(SNAPSHOTS_MODULE)});`,
				`const cwd = ${JSON.stringify(wtSdk)};`,
				`const rolled = await rollbackSnapshot({ cwd, chain: "xfs-chain", generation: 2, force: true, ...${sdkCommonLiteral} });`,
				"console.log(JSON.stringify({ status: rolled.status, generation: rolled.status === 'restored' ? rolled.generation : null, rolledTwo: rolled.status === 'restored' ? readFileSync(join(cwd, 'two.txt'), 'utf8') : null, hasTwo: existsSync(join(cwd, 'two.txt')), hasUnsaved: existsSync(join(cwd, 'unsaved-sdk.txt')) }));",
			].join("\n"),
		);
		const sdkRollbackRes = await runProcess(process.execPath, [sdkRollbackScript], {
			cwd: root,
			env: baseEnv,
			xfsFixture,
		});
		const sdkRollbackReport = parseJsonOutput<{
			status: string;
			generation: number;
			rolledTwo: string;
			hasTwo: boolean;
			hasUnsaved: boolean;
		}>(sdkRollbackRes, "xfs standalone SDK rollbackSnapshot");
		assert.deepEqual(sdkRollbackReport, {
			status: "restored",
			generation: 4,
			rolledTwo: "gen-2\n",
			hasTwo: true,
			hasUnsaved: false,
		});
	}, 300_000);
});
