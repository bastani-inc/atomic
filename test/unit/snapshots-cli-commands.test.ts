import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { APP_NAME } from "../../packages/coding-agent/src/config.js";
import {
	dataObjectKey,
	gcLockObjectKey,
	openSnapshotObjectStore,
	registerSnapshotObjectStoreProvider,
	SNAPSHOT_CLOUD_STORAGE_DOCS_URL,
	type SnapshotObjectStore,
	SnapshotStoreError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { createSocketMountController } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	initSnapshotWorktree,
	platformImageFormat,
	prepareSnapshotBase,
	quoteShellWord,
	type SnapshotMountController,
	saveSnapshot,
	snapshotStatus,
	WORKTREE_NOT_SET_UP,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	resolveWorktreeStateDir,
	tempOwnerTag,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { createMockMount } from "../helpers/snapshot-image-fixtures.js";
import { type StandInMountHelper, startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

/**
 * What the mount check that `on` and `status --check` run reports. These tests don't mount anything, so it passes
 * unless a test sets `failure` (or `notRun`), and it records the options it was called with.
 */
const mountCheck = vi.hoisted(() => ({
	failure: undefined as { readonly code: string; readonly message: string } | undefined,
	notRun: undefined as string | undefined,
	calls: [] as { readonly imageDir: string; readonly mountHelper?: string }[],
}));
vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.ts", () => ({
	checkSnapshotMounting: async (options: { readonly imageDir: string; readonly mountHelper?: string }) => {
		mountCheck.calls.push(options);
		if (mountCheck.notRun !== undefined) return { ok: null, ms: 0, message: mountCheck.notRun };
		if (mountCheck.failure !== undefined) return { ok: false, ms: 3, ...mountCheck.failure };
		return { ok: true, ms: 2, message: `Made, mounted and detached a test disk image in "${options.imageDir}".` };
	},
}));

/** The line `on` and `status --check` print to stderr as the mount check in `imageDir` starts. */
const checking = (imageDir: string) =>
	`Checking that this machine can mount a worktree image in "${imageDir}"${process.platform === "win32" ? " (about 10 seconds on Windows)" : ""}...`;

/** The line `on` and `status --check` print when the mount check passes for `imageDir`. */
const mountOk = (imageDir: string) =>
	`Mount check: ok (2 ms) - Made, mounted and detached a test disk image in "${imageDir}".`;

const IMAGE_BYTES = 16 * 1024 * 1024;
const UNKNOWN_BASE = `base-${"0".repeat(32)}`;
const MS = "(?:\\d+ ms|\\d+\\.\\d s)";
const SIZE = "\\d+(?:\\.\\d)? (?:B|KiB|MiB|GiB)";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	mountCheck.failure = undefined;
	mountCheck.notRun = undefined;
	mountCheck.calls.length = 0;
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function exactly(pattern: string): RegExp {
	return new RegExp(`^${pattern}$`, "u");
}

interface CliResult {
	readonly code: number;
	readonly out: string[];
	readonly err: string[];
}

interface Workspace {
	readonly root: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly storeDir: string;
	readonly storageUrl: string;
	readonly imageDir: string;
	readonly baseCacheDir: string;
	/** The stand-in mount helper's images folder: an image is `<helperImageDir>/<id>.img`. */
	readonly helperImageDir: string;
	/** The stand-in mount helper's slots folder: a worktree is `<slotDir>/<slot>.root`. */
	readonly slotDir: string;
	/** Environment that points every command at this workspace's image and base folders only. */
	readonly env: NodeJS.ProcessEnv;
	/** The folder of worktree `name`: in a mount helper's slots folder for a workspace made for a helper. */
	worktree(name: string): string;
}

/**
 * A workspace whose worktrees are plain folders, or, with `forMountHelper`, the mount helper's slots
 * (`<root>/slots/<name>.root`, images `<root>/helper-images/<name>.img`), which is all a mount helper accepts.
 */
function newWorkspace(prefix: string, options: { readonly forMountHelper?: boolean } = {}): Workspace {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const slotDir = join(root, "slots");
	const worktree = (name: string) => (options.forMountHelper ? join(slotDir, `${name}.root`) : join(root, name));
	const cwd = worktree("wt-a");
	const storeDir = join(root, "store");
	const helperImageDir = join(root, "helper-images");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	mkdirSync(storeDir, { recursive: true });
	mkdirSync(helperImageDir, { recursive: true });
	const imageDir = join(root, "images");
	const baseCacheDir = join(root, "bases");
	return {
		root,
		agentDir,
		cwd,
		storeDir,
		storageUrl: pathToFileURL(storeDir).toString(),
		imageDir,
		baseCacheDir,
		helperImageDir,
		slotDir,
		env: {
			ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir,
			ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir,
			...(options.forMountHelper
				? {
						ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR: helperImageDir,
						ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR: slotDir,
					}
				: {}),
		},
		worktree,
	};
}

async function cli(
	ws: Workspace,
	args: readonly string[],
	options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
): Promise<CliResult> {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runSnapshotsCommand(args, {
		cwd: options.cwd ?? ws.cwd,
		agentDir: ws.agentDir,
		env: options.env ?? ws.env,
		stdout: (line) => out.push(line),
		stderr: (line) => err.push(line),
	});
	return { code, out, err };
}

function json<T = Record<string, unknown>>(result: CliResult): T {
	return JSON.parse(result.out.join("\n")) as T;
}

function readSettings(path: string): { snapshots?: Record<string, unknown> } {
	return JSON.parse(readFileSync(path, "utf8")) as { snapshots?: Record<string, unknown> };
}

/** A usage error: one line naming the problem and pointing at the help. */
function usageError(problem: string): string {
	return `Error: ${problem} Run "${APP_NAME} snapshots --help" for usage.`;
}

function hostUsageError(problem: string): string {
	return `Error: ${problem} Run "${APP_NAME} snapshots host --help" for usage.`;
}

function globalLabel(ws: Workspace): string {
	return `global settings: ${join(ws.agentDir, "settings.json")}`;
}

/** Mounts are plain directories and checkpoints are file copies, so no privileges are needed. */
function inProcessMountController(): SnapshotMountController {
	const mounted = new Set<string>();
	let clones = 0;
	return {
		async createImage({ imagePath, sizeBytes }) {
			const fd = openSync(imagePath, "w");
			try {
				writeSync(fd, Buffer.alloc(4096, 0x11), 0, 4096, 0);
				writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
			} finally {
				closeSync(fd);
			}
		},
		async mount({ mountPoint }) {
			mkdirSync(mountPoint, { recursive: true });
			mounted.add(mountPoint);
		},
		async unmount({ mountPoint }) {
			mounted.delete(mountPoint);
		},
		async checkpoint({ imagePath }) {
			clones += 1;
			const clonePath = `${imagePath}.checkpoint-${clones}`;
			copyFileSync(imagePath, clonePath);
			return { clonePath, handle: clonePath };
		},
		async release({ handle }) {
			rmSync(String(handle), { force: true });
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
}

/** The words of a read that file storage throttles after a head update, as `throttleReadsAfterHeadUpdate` makes it. */
const READS_THROTTLED =
	"The storage throttled the read. Atomic gave up after 3 tries, waiting between them; the last one was throttled too.";

/**
 * File storage that, from the next head update on, throttles every read until `on` is set to false, as a cloud store
 * that starts throttling right after a fork publishes its chain does.
 */
function throttleReadsAfterHeadUpdate(): { on: boolean } {
	const reads = { on: true, headUpdated: false };
	const unregister = registerSnapshotObjectStoreProvider("file", (parsed) => {
		const local = new LocalSnapshotObjectStore((parsed as { readonly rootDir: string }).rootDir, parsed.canonicalUrl);
		return new Proxy(local, {
			get(target, property) {
				if (property === "compareAndSwapHead") {
					return async (...args: Parameters<SnapshotObjectStore["compareAndSwapHead"]>) => {
						const swapped = await target.compareAndSwapHead(...args);
						reads.headUpdated = true;
						return swapped;
					};
				}
				if (reads.on && reads.headUpdated && ["getHead", "get", "head", "getToFile"].includes(String(property))) {
					return async () => {
						throw new SnapshotStoreError({
							code: "throttled",
							storageUrl: local.url,
							operation: String(property),
							summary: "The storage throttled the read",
							hint: "Atomic gave up after 3 tries, waiting between them; the last one was throttled too.",
							retryable: true,
						});
					};
				}
				const value = Reflect.get(target, property, target) as unknown;
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as SnapshotObjectStore;
	});
	cleanups.push(async () => unregister());
	return reads;
}

/** The stand-in mount helper for a workspace made for one: its images and slots are the workspace's helper folders. */
async function startMountHelper(ws: Workspace, name = "helper"): Promise<StandInMountHelper> {
	return startStandInMountHelper({
		root: ws.root,
		images: ws.helperImageDir,
		slots: ws.slotDir,
		name,
		onCleanup: (cleanup) => cleanups.push(async () => await cleanup()),
	});
}

function writeImageBlock(imagePath: string, offset: number, fillByte: number): void {
	const fd = openSync(imagePath, "r+");
	try {
		writeSync(fd, Buffer.alloc(4096, fillByte), 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
}

function writeSparseImage(path: string): void {
	const fd = openSync(path, "w");
	try {
		writeSync(fd, Buffer.alloc(4096, 0x5a), 0, 4096, 0);
		writeSync(fd, Buffer.from("TAIL"), 0, 4, IMAGE_BYTES - 4);
	} finally {
		closeSync(fd);
	}
}

/**
 * Prepares a base in the workspace store and initializes `cwd` on it, the way a host sets up a worktree. With
 * `helper`, the worktree is the one a mount helper keeps in `cwd`'s slot, with its image in the helper's folder.
 */
async function initWorktree(ws: Workspace, cwd: string, chain?: string, helper?: { readonly path: string }) {
	const snapshots = {
		on: true,
		storage: ws.storageUrl,
		imageDir: ws.imageDir,
		baseCacheDir: ws.baseCacheDir,
		imageSizeBytes: IMAGE_BYTES,
		mountController: inProcessMountController(),
		...(helper !== undefined
			? {
					mountHelper: helper.path,
					mountHelperImageDir: ws.env.ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR,
					mountHelperSlotDir: ws.env.ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR,
				}
			: {}),
	};
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		snapshots,
		agentDir: ws.agentDir,
		env: {},
	});
	// A worktree in the helper's slot is set up through the helper, as a host's is.
	const { mountController: _inProcess, ...throughHelper } = snapshots;
	const init = await initSnapshotWorktree({
		cwd,
		baseId: prepared.base.baseId,
		...(chain !== undefined ? { chain } : {}),
		...(helper !== undefined
			? { imagePath: join(ws.helperImageDir, `${basename(cwd).replace(/\.root$/u, "")}.img`) }
			: {}),
		snapshots: helper !== undefined ? throughHelper : snapshots,
		agentDir: ws.agentDir,
		env: {},
	});
	return { baseId: prepared.base.baseId, imagePath: init.imagePath, chain: init.chain };
}

const SUBCOMMANDS_WITH_HELP = [
	"status",
	"on",
	"off",
	"storage",
	"save",
	"head",
	"list",
	"rollback",
	"fork",
	"restore",
	"cleanup",
] as const;

describe("atomic snapshots usage and argument errors", () => {
	test("prints the usage for no arguments, help flags, and --help or -h after each subcommand", async () => {
		const ws = newWorkspace("atomic-cli-help-");
		const usage = await cli(ws, []);
		assert.equal(usage.code, 0);
		assert.deepEqual(usage.err, []);
		assert.equal(usage.out.length, 1);
		const text = usage.out[0]!;
		assert.ok(text.startsWith(`Usage:\n  ${APP_NAME} snapshots status [--check] [--json]`), text);
		assert.ok(text.includes(`  ${APP_NAME} snapshots cleanup [-n | --dry-run]`));
		assert.ok(text.includes("they are older than --grace seconds (default 3600, at least 1800)"));
		assert.ok(text.includes("--no-active-writers"));
		assert.ok(!text.endsWith("\n"));

		const invocations: string[][] = [
			["--help"],
			["-h"],
			["help"],
			["base"],
			["base", "--help"],
			["base", "-h"],
			...SUBCOMMANDS_WITH_HELP.flatMap((sub) => [
				[sub, "--help"],
				[sub, "-h"],
			]),
		];
		for (const args of invocations) {
			const result = await cli(ws, args);
			assert.deepEqual(result, { code: 0, out: [text], err: [] }, args.join(" "));
		}
		assert.equal(existsSync(join(ws.agentDir, "settings.json")), false);
	});

	test("rejects an unknown subcommand, base action, or option with exit 2 and names it", async () => {
		const ws = newWorkspace("atomic-cli-unknown-");
		assert.deepEqual(await cli(ws, ["frobnicate"]), {
			code: 2,
			out: [],
			err: [usageError('Unknown snapshots subcommand "frobnicate".')],
		});
		assert.deepEqual(await cli(ws, ["collect", "--grace", "0", "--no-active-writers"]), {
			code: 2,
			out: [],
			err: [usageError('Unknown snapshots subcommand "collect".')],
		});
		assert.deepEqual(await cli(ws, ["base", "frob"]), {
			code: 2,
			out: [],
			err: [usageError(`Unknown "${APP_NAME} snapshots base" action "frob"; expected create.`)],
		});
		for (const sub of [...SUBCOMMANDS_WITH_HELP, "init"]) {
			assert.deepEqual(
				await cli(ws, [sub, "--bogus"]),
				{ code: 2, out: [], err: [usageError(`Unknown option for "${APP_NAME} snapshots ${sub}": --bogus.`)] },
				sub,
			);
		}
		assert.deepEqual(await cli(ws, ["base", "create", "--bogus"]), {
			code: 2,
			out: [],
			err: [usageError(`Unknown option for "${APP_NAME} snapshots base create": --bogus.`)],
		});
		for (const args of [
			["host", "ensure", "b1", "--bogus"],
			["host", "seed", "b1", "--bogus"],
		]) {
			assert.deepEqual(
				await cli(ws, args),
				{
					code: 2,
					out: [],
					err: [hostUsageError(`Unknown option for "${APP_NAME} snapshots host ${args[1]}": --bogus.`)],
				},
				args.join(" "),
			);
		}
		assert.deepEqual(await cli(ws, ["storage", "file:///a", "file:///b"]), {
			code: 2,
			out: [],
			err: [usageError(`Unexpected argument for "${APP_NAME} snapshots storage": file:///b.`)],
		});
		assert.equal(existsSync(join(ws.agentDir, "settings.json")), false);
	});

	test("reports a missing required argument or a malformed number with the command's usage and exit 2", async () => {
		const ws = newWorkspace("atomic-cli-usage-");
		const name = (sub: string) => `"${APP_NAME} snapshots ${sub}"`;
		const badGeneration = (raw: string) => `Invalid --generation value "${raw}": expected a positive integer.`;
		const badGrace = (raw: string) =>
			`Invalid --grace value "${raw}": expected a non-negative integer number of seconds.`;
		const cases: [string[], string][] = [
			[["storage"], `${name("storage")} needs a storage URL.`],
			[["storage", "--project"], `${name("storage")} needs a storage URL.`],
			[["host", "ensure"], `${name("host ensure")} needs a base ID.`],
			[["host", "ensure", "--json"], `${name("host ensure")} needs a base ID.`],
			[["host", "seed"], `${name("host seed")} needs a base image file or base ID.`],
			[["init", "--json"], `${name("init")} needs --base <baseId>.`],
			[["rollback", "--chain", "c1"], `${name("rollback")} needs --generation <n> or --snapshot <id>.`],
			[["fork", "--chain", "c2"], `${name("fork")} needs --from-chain <chain-id> or --new-chain.`],
			[["fork", "--from-chain", "c1", "--generation", "x1"], badGeneration("x1")],
			[["fork", "--from-chain", "c1", "--generation", "1x"], badGeneration("1x")],
			[["restore", "--generation", "x1"], badGeneration("x1")],
			[["rollback", "--generation", "x1"], badGeneration("x1")],
			[["restore", "--generation", "1x"], badGeneration("1x")],
			[["restore", "--new-chain"], "--new-chain on restore needs --from-chain <chain-id>."],
			[["cleanup", "--grace", "x1"], badGrace("x1")],
			[["cleanup", "--grace", "1x"], badGrace("1x")],
			[["cleanup", "--grace", "1.5"], badGrace("1.5")],
		];
		for (const [args, message] of cases) {
			const refusal = (args[0] === "host" ? hostUsageError : usageError)(message);
			const expected = args.includes("--json")
				? {
						code: 2,
						out: [
							JSON.stringify(
								{ error: { code: "usage", message: refusal.slice("Error: ".length), retryable: false } },
								null,
								2,
							),
						],
						err: [],
					}
				: { code: 2, out: [], err: [refusal] };
			assert.deepEqual(await cli(ws, args), expected, args.join(" "));
		}
	});
});

describe("atomic snapshots on, off and storage", () => {
	test("storage validates the URL and saves its canonical form in global or project settings", async () => {
		const ws = newWorkspace("atomic-cli-storage-");
		const saved = await cli(ws, ["storage", ws.storageUrl]);
		assert.deepEqual(saved, {
			code: 0,
			out: [`Saved snapshot storage ${ws.storageUrl} (local) in global settings.`],
			err: [],
		});
		assert.deepEqual(readSettings(join(ws.agentDir, "settings.json")).snapshots, { storage: ws.storageUrl });

		const project = await cli(ws, ["storage", "--project", "az://acct/container/prefix"]);
		assert.deepEqual(project, {
			code: 0,
			out: ["Saved snapshot storage az://acct/container/prefix (azure) in project settings."],
			err: [],
		});
		assert.deepEqual(readSettings(join(ws.cwd, ".atomic", "settings.json")).snapshots, {
			storage: "az://acct/container/prefix",
		});

		const refused = await cli(ws, ["storage", "postgres://db.example/snapshots"]);
		assert.equal(refused.code, 1);
		assert.deepEqual(refused.out, []);
		assert.equal(refused.err.length, 1);
		assert.match(refused.err[0]!, /bad-storage-url/);
		assert.deepEqual(readSettings(join(ws.agentDir, "settings.json")).snapshots, { storage: ws.storageUrl });
	});

	test("a refusal names its code once, in front of the message", async () => {
		const ws = newWorkspace("atomic-cli-code-once-");
		const refused = await cli(ws, ["storage", "postgres://db.example/snapshots"]);
		assert.equal(refused.code, 1);
		assert.equal(refused.err.length, 1);
		const line = refused.err[0]!;
		assert.ok(line.startsWith("Error (bad-storage-url): "), line);
		assert.equal(line.split("bad-storage-url").length - 1, 1, line);
		// The message keeps its own sentences: the summary still ends where the hint starts.
		assert.doesNotMatch(line, / \. /, line);
	});

	test("on turns snapshots on with the storage it is given or the storage already saved", async () => {
		const ws = newWorkspace("atomic-cli-on-");
		const withStorage = await cli(ws, ["on", "--storage", ws.storageUrl]);
		assert.deepEqual(withStorage, {
			code: 0,
			out: [`Snapshots turned on in global settings (storage: ${ws.storageUrl}).`, mountOk(ws.imageDir)],
			err: [checking(ws.imageDir)],
		});
		assert.deepEqual(mountCheck.calls, [{ imageDir: ws.imageDir }]);
		assert.deepEqual(readSettings(join(ws.agentDir, "settings.json")).snapshots, {
			on: true,
			storage: ws.storageUrl,
		});

		const second = newWorkspace("atomic-cli-on-saved-");
		await cli(second, ["storage", second.storageUrl]);
		const fromSaved = await cli(second, ["on"]);
		assert.deepEqual(fromSaved, {
			code: 0,
			out: [`Snapshots turned on in global settings (storage: ${second.storageUrl}).`, mountOk(second.imageDir)],
			err: [checking(second.imageDir)],
		});
		assert.deepEqual(readSettings(join(second.agentDir, "settings.json")).snapshots, {
			storage: second.storageUrl,
			on: true,
		});

		const project = newWorkspace("atomic-cli-on-project-");
		const inProject = await cli(project, ["on", "--project", "--storage", project.storageUrl]);
		assert.deepEqual(inProject, {
			code: 0,
			out: [`Snapshots turned on in project settings (storage: ${project.storageUrl}).`, mountOk(project.imageDir)],
			err: [checking(project.imageDir)],
		});
		assert.deepEqual(readSettings(join(project.cwd, ".atomic", "settings.json")).snapshots, {
			on: true,
			storage: project.storageUrl,
		});
		assert.equal(existsSync(join(project.agentDir, "settings.json")), false);
	});

	test("on warns when this machine can't mount worktree images, and still turns snapshots on", async () => {
		const ws = newWorkspace("atomic-cli-on-no-mount-");
		mountCheck.failure = {
			code: "privileges",
			message:
				"Linux disk-image snapshots mount the worktree from a disk image, which needs a loop device (/dev/loop-control); this container can't mount disk images. Run the container with --privileged.",
		};
		const turnedOn = await cli(ws, ["on", "--storage", ws.storageUrl]);
		assert.deepEqual(turnedOn, {
			code: 0,
			out: [`Snapshots turned on in global settings (storage: ${ws.storageUrl}).`],
			err: [
				checking(ws.imageDir),
				`Warning: Linux disk-image snapshots mount the worktree from a disk image, which needs a loop device (/dev/loop-control); this container can't mount disk images. Run the container with --privileged. Until then, Atomic can't make, restore or save worktrees. Check again with \`${APP_NAME} snapshots status --check\`.`,
			],
		});
		assert.deepEqual(readSettings(join(ws.agentDir, "settings.json")).snapshots, {
			on: true,
			storage: ws.storageUrl,
		});
	});

	test("on refuses without storage or with an unusable URL and leaves settings untouched", async () => {
		const ws = newWorkspace("atomic-cli-on-refused-");
		const missing = await cli(ws, ["on"]);
		assert.equal(missing.code, 1);
		assert.deepEqual(missing.out, []);
		assert.equal(missing.err.length, 1);
		assert.match(missing.err[0]!, /^Snapshots weren't turned on/);
		assert.match(missing.err[0]!, /no-storage/);
		assert.ok(missing.err[0]!.includes(`${APP_NAME} snapshots on --storage <url>`), missing.err[0]);
		assert.ok(missing.err[0]!.includes(SNAPSHOT_CLOUD_STORAGE_DOCS_URL), missing.err[0]);

		const badUrl = await cli(ws, ["on", "--storage", "postgres://db.example/snapshots"]);
		assert.equal(badUrl.code, 1);
		assert.deepEqual(badUrl.out, []);
		assert.match(badUrl.err.join("\n"), /bad-storage-url/);
		assert.equal(existsSync(join(ws.agentDir, "settings.json")), false);
	});

	test("off turns snapshots off in global or project settings", async () => {
		const ws = newWorkspace("atomic-cli-off-");
		await cli(ws, ["on", "--storage", ws.storageUrl]);
		assert.deepEqual(await cli(ws, ["off"]), { code: 0, out: ["Snapshots turned off in global settings."], err: [] });
		assert.deepEqual(readSettings(join(ws.agentDir, "settings.json")).snapshots, {
			on: false,
			storage: ws.storageUrl,
		});

		assert.deepEqual(await cli(ws, ["off", "--project"]), {
			code: 0,
			out: ["Snapshots turned off in project settings."],
			err: [],
		});
		assert.deepEqual(readSettings(join(ws.cwd, ".atomic", "settings.json")).snapshots, { on: false });
	});
});

describe("atomic snapshots status", () => {
	test("in a worktree, a read-only copy a killed restore left that can't be detached is named with how to see what is there", async () => {
		const ws = newWorkspace("atomic-cli-status-leftover-");
		const env = { ...ws.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl };
		const { stateDir } = await resolveWorktreeStateDir(ws.imageDir, ws.cwd);
		await writeChainMarker(stateDir, {
			version: 2,
			chain: "c1",
			generation: 1,
			snapshotId: "s1",
			baseId: "b",
			baseRawSha256: "a".repeat(64),
			manifestSha256: "",
			imagePath: join(ws.imageDir, "worktree.img"),
		} as Parameters<typeof writeChainMarker>[1]);
		const tag = await tempOwnerTag();
		// A dead restore's copy whose folder isn't a plain folder any more: Atomic won't detach it.
		const copyDir = join(stateDir, `.atomic-restore-files-2147483640-${tag}-AbCdEf`, "target");
		mkdirSync(copyDir, { recursive: true });
		writeFileSync(join(copyDir, "files"), "not a folder");
		// Another dead restore's, whose record names no image: the record is ignored, and nothing is attached there.
		const unrecorded = join(stateDir, `.atomic-restore-files-2147483641-${tag}-AbCdEf`);
		mkdirSync(join(unrecorded, "target"), { recursive: true });
		writeFileSync(
			join(unrecorded, "target", "copy.json"),
			JSON.stringify({ version: 1, format: "xfs-raw", imagePath: 5, folder: join(unrecorded, "target", "files") }),
		);

		const status = await cli(ws, ["status"], { env });
		const statusJson = json<{ leftoverCopies: { folder: string; detached: boolean; problem?: string }[] }>(
			await cli(ws, ["status", "--json"], { env }),
		);

		const line = status.out.find((text) => text.startsWith("A stopped restore of files left a read-only copy"));
		assert.ok(line, status.out.join("\n"));
		assert.ok(
			line.startsWith(`A stopped restore of files left a read-only copy attached at "${join(copyDir, "files")}": `),
		);
		// A folder that isn't a plain folder isn't the restore's copy: the line says how to look, not how to detach.
		assert.match(line, /To see what is attached there, run `/u);
		assert.doesNotMatch(line, /To detach it/u);
		assert.deepEqual(
			statusJson.leftoverCopies.map((copy) => ({ folder: copy.folder, detached: copy.detached })),
			[{ folder: join(copyDir, "files"), detached: false }],
		);
		assert.match(statusJson.leftoverCopies[0]?.problem ?? "", /To see what is attached there, run `/u);
		assert.equal(existsSync(copyDir), true, "the copy's folder stays");
		assert.equal(existsSync(unrecorded), false, "a folder with nothing attached goes");
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"in a worktree, status still answers when what a killed restore left can't be removed",
		async () => {
			const ws = newWorkspace("atomic-cli-status-leftover-locked-");
			const env = { ...ws.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl };
			const { stateDir } = await resolveWorktreeStateDir(ws.imageDir, ws.cwd);
			await writeChainMarker(stateDir, {
				version: 2,
				chain: "c1",
				generation: 1,
				snapshotId: "s1",
				baseId: "b",
				baseRawSha256: "a".repeat(64),
				manifestSha256: "",
				imagePath: join(ws.imageDir, "worktree.img"),
			} as Parameters<typeof writeChainMarker>[1]);
			const locked = join(stateDir, `.atomic-restore-files-2147483640-${await tempOwnerTag()}-AbCdEf`, "locked");
			mkdirSync(locked, { recursive: true });
			writeFileSync(join(locked, "file"), "stays");
			chmodSync(locked, 0o555);

			try {
				const status = await cli(ws, ["status"], { env });
				const statusJson = await cli(ws, ["status", "--json"], { env });

				assert.equal(status.code, 0, status.err.join("\n"));
				assert.equal(statusJson.code, 0, statusJson.err.join("\n"));
				assert.deepEqual(json<{ leftoverCopies: unknown[] }>(statusJson).leftoverCopies, []);
			} finally {
				chmodSync(locked, 0o755);
			}
		},
	);

	test("with nothing configured reports snapshots off with every default and exits 0", async () => {
		const ws = newWorkspace("atomic-cli-status-default-");
		const env = {};
		const probe = await snapshotStatus({ cwd: ws.cwd, agentDir: ws.agentDir, env: {} });
		const text = await cli(ws, ["status"], { env });
		assert.equal(text.code, 0);
		assert.deepEqual(text.err, []);
		assert.equal(text.out[0], "Snapshots: off (default)");
		assert.equal(text.out[1], "Snapshot storage: not configured");
		assert.match(
			text.out[2]!,
			exactly(
				`Image format: ${escapeRegExp(platformImageFormat())}( \\| Engine: \\S+ \\(on [^)]+\\))? \\| Compression: zstd`,
			),
		);
		assert.equal(text.out[3], "Limits: imageSizeBytes 20 GiB (default), maxDiffBytes 4 GiB (default)");
		assert.equal(
			text.out[4],
			"This folder: not a snapshot worktree, so nothing here is saved. To make one, prepare a base with `atomic snapshots base create --repo <url>`, then run `atomic snapshots init --base <baseId> --worktree <empty-folder>` and `cd` into that folder.",
		);
		assert.equal(text.out.length, 5, text.out.join("\n"));
		assert.ok(!text.out.some((line) => line.startsWith("Turn-end snapshots")), text.out.join("\n"));

		const asJson = await cli(ws, ["status", "--json"], { env });
		assert.equal(asJson.code, 0);
		assert.deepEqual(asJson.err, []);
		assert.deepEqual(json(asJson), {
			on: false,
			active: false,
			source: "default",
			configError: null,
			storage: null,
			storageType: null,
			storageSource: "default",
			baseStorage: null,
			baseStorageType: null,
			baseStorageSource: "default",
			chain: null,
			chainSource: "default",
			availableEngine: probe.availableEngine ?? null,
			fsType: probe.fsType ?? null,
			imageFormat: platformImageFormat(),
			imageSizeBytes: 20 * 1024 * 1024 * 1024,
			imageSizeBytesSource: "default",
			maxDiffBytes: 4 * 1024 * 1024 * 1024,
			maxDiffBytesSource: "default",
			chunkSizeBytes: 8 * 1024 * 1024,
			chunkSizeBytesSource: "default",
			compression: "zstd",
			compressionSource: "default",
			keepGenerations: null,
			keepGenerationsSource: "default",
			baseCacheDir: join(ws.agentDir, "snapshot-bases"),
			imageDir: join(ws.agentDir, "snapshot-images"),
			mountHelper: null,
			turnEndSupported: probe.turnEndSupported,
			turnEndNote: probe.turnEndNote ?? null,
			quickCopy: probe.quickCopy ?? null,
			quickCopyNote: probe.quickCopyNote ?? null,
			behind: null,
			removedSettings: null,
			credential: null,
			last: null,
			imageInOtherFolder: null,
			notMounted: null,
			worktree: false,
			cache: null,
			check: null,
			checkError: null,
			mountCheck: null,
			leftoverCopies: [],
		});
	});

	test("reports every setting given as flags and names the flag as its source", async () => {
		const ws = newWorkspace("atomic-cli-status-flags-");
		const credentialFile = join(ws.root, "cred.json");
		const helper = join(ws.root, "helper.sock");
		const shortFlags = [
			"--snapshots",
			"--storage",
			ws.storageUrl,
			"--chain",
			"c1",
			"--credential-file",
			credentialFile,
			"--mount-helper",
			helper,
		];
		for (const second of [
			"--snapshots-storage",
			"--snapshots-chain",
			"--snapshots-credential-file",
			"--snapshots-mount-helper",
		]) {
			const refused = await cli(ws, ["status", second, "value"], { env: {} });
			assert.equal(refused.code, 2, second);
		}
		for (const flags of [shortFlags]) {
			const result = await cli(ws, ["status", "--json", ...flags], { env: {} });
			assert.equal(result.code, 0, result.err.join("\n"));
			const payload = json(result);
			assert.equal(payload.on, true);
			assert.equal(payload.active, true);
			assert.equal(payload.source, "cli");
			assert.equal(payload.storage, ws.storageUrl);
			assert.equal(payload.storageType, "local");
			assert.equal(payload.storageSource, "cli");
			assert.equal(payload.chain, "c1");
			assert.equal(payload.chainSource, "cli");
			assert.equal(payload.mountHelper, helper);
			assert.deepEqual(payload.credential, { type: "file", source: "file" });
			assert.equal(payload.cache, null);
			assert.equal(payload.configError, null);
		}

		const text = await cli(ws, ["status", ...shortFlags], { env: {} });
		assert.equal(text.code, 0);
		assert.deepEqual(text.err, []);
		assert.equal(text.out[0], "Snapshots: on (CLI flag)");
		assert.equal(text.out[1], `Snapshot storage: ${ws.storageUrl} (local, from CLI flag)`);
		assert.ok(text.out.includes(`Mount helper: ${helper}`), text.out.join("\n"));
		assert.ok(text.out.includes("Chain: c1 (CLI flag)"), text.out.join("\n"));
		assert.ok(text.out.includes("Credential: file (from file)"), text.out.join("\n"));
		assert.ok(!text.out.some((line) => line.startsWith("Read-through cache:")), text.out.join("\n"));

		const off = await cli(ws, ["status", "--json", "--no-snapshots"], { env: { ATOMIC_SNAPSHOTS: "1" } });
		assert.equal(off.code, 0);
		assert.equal(json(off).on, false);
		assert.equal(json(off).active, false);
		assert.equal(json(off).source, "cli");
	});

	test("cloud storage reports its read-through cache", async () => {
		const ws = newWorkspace("atomic-cli-status-cache-");
		const result = await cli(ws, ["status", "--json", "--storage", "az://acct/container/prefix"], { env: {} });
		assert.equal(result.code, 0);
		assert.deepEqual(json(result).cache, {
			dir: join(ws.agentDir, "snapshot-cache"),
			maxBytes: 512 * 1024 * 1024,
		});
		assert.equal(json(result).storageType, "azure");

		const text = await cli(ws, ["status", "--storage", "az://acct/container/prefix"], { env: {} });
		assert.equal(text.out[1], "Snapshot storage: az://acct/container/prefix (azure, from CLI flag)");
		assert.ok(
			text.out.includes(`Read-through cache: ${join(ws.agentDir, "snapshot-cache")} (limit 512 MiB)`),
			text.out.join("\n"),
		);
	});

	test("reads global and trusted project settings, and ignores them when the allowed setting sources leave them out", async () => {
		const ws = newWorkspace("atomic-cli-status-settings-");
		writeFileSync(
			join(ws.agentDir, "settings.json"),
			JSON.stringify({
				snapshots: {
					on: true,
					storage: ws.storageUrl,
					chain: "g1",
					imageSizeBytes: 32 * 1024 * 1024,
					maxDiffBytes: 8 * 1024 * 1024,
					compression: "none",
				},
			}),
		);
		const label = globalLabel(ws);
		const text = await cli(ws, ["status"], { env: {} });
		assert.equal(text.code, 0, text.err.join("\n"));
		assert.equal(text.out[0], `Snapshots: on (${label})`);
		assert.equal(text.out[1], `Snapshot storage: ${ws.storageUrl} (local, from ${label})`);
		assert.match(
			text.out[2]!,
			exactly(`Image format: \\S+( \\| Engine: \\S+ \\(on [^)]+\\))? \\| Compression: none`),
		);
		assert.equal(text.out[3], `Limits: imageSizeBytes 32 MiB (${label}), maxDiffBytes 8 MiB (${label})`);
		assert.ok(text.out.includes(`Chain: g1 (${label})`), text.out.join("\n"));

		const ignored = await cli(ws, ["status", "--json"], { env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags" } });
		assert.equal(ignored.code, 0);
		assert.equal(json(ignored).on, false);
		assert.equal(json(ignored).source, "default");
		assert.equal(json(ignored).storage, null);

		const fromEnv = await cli(ws, ["status"], {
			env: {
				ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env",
				ATOMIC_SNAPSHOTS: "1",
				ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl,
			},
		});
		assert.equal(fromEnv.out[0], "Snapshots: on (environment variable)");
		assert.equal(fromEnv.out[1], `Snapshot storage: ${ws.storageUrl} (local, from environment variable)`);

		const project = newWorkspace("atomic-cli-status-project-");
		mkdirSync(join(project.cwd, ".atomic"), { recursive: true });
		writeFileSync(
			join(project.cwd, ".atomic", "settings.json"),
			JSON.stringify({ snapshots: { on: true, storage: project.storageUrl } }),
		);
		const untrusted = await cli(project, ["status", "--json"], { env: {} });
		assert.equal(json(untrusted).storage, null);
		assert.equal(json(untrusted).storageSource, "default");

		writeFileSync(join(project.agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
		const trusted = await cli(project, ["status"], { env: {} });
		const projectLabel = `project settings: ${join(project.cwd, ".atomic", "settings.json")}`;
		assert.equal(trusted.out[0], `Snapshots: on (${projectLabel})`);
		assert.equal(trusted.out[1], `Snapshot storage: ${project.storageUrl} (local, from ${projectLabel})`);
	});

	test("--check probes the storage and reports whether it can read and write", async () => {
		const ws = newWorkspace("atomic-cli-status-check-");
		const ok = await cli(ws, ["status", "--check", "--storage", ws.storageUrl], { env: {} });
		assert.equal(ok.code, 0, ok.err.join("\n"));
		assert.equal(ok.err.length, 1, ok.err.join("\n"));
		assert.match(
			ok.err[0]!,
			/^Checking that this machine can mount a worktree image in ".+"( \(about 10 seconds on Windows\))?\.\.\.$/u,
		);
		assert.match(
			ok.out.at(-3)!,
			exactly(
				`Storage check: ok \\(${MS}\\) - Storage ${escapeRegExp(ws.storageUrl)} is reachable \\(read and write verified\\)\\.`,
			),
		);
		assert.match(
			ok.out.at(-2)!,
			exactly('Mount check: ok \\(2 ms\\) - Made, mounted and detached a test disk image in ".+"\\.'),
		);
		assert.equal(ok.out.at(-1), "Check: ok");
		// Windows PowerShell 5.1 shows characters outside ASCII in captured output as other characters.
		for (const line of ok.out.slice(-3)) assert.match(line, /^[\x20-\x7e]*$/u, "the check lines are plain ASCII");
		const okJson = json(await cli(ws, ["status", "--check", "--json", "--storage", ws.storageUrl], { env: {} }));
		assert.equal((okJson.check as { ok: boolean }).ok, true);

		const blocker = join(ws.root, "not-a-folder");
		writeFileSync(blocker, "x");
		const brokenUrl = pathToFileURL(join(blocker, "store")).toString();
		const failed = await cli(ws, ["status", "--check", "--storage", brokenUrl], { env: {} });
		assert.equal(failed.code, 1);
		const failedJson = await cli(ws, ["status", "--check", "--json", "--storage", brokenUrl], { env: {} });
		assert.equal(failedJson.code, 1);
		const parsed = json(failedJson);
		if (parsed.check) {
			assert.equal((parsed.check as { ok: boolean }).ok, false);
			assert.match(failed.out.at(-3)!, exactly(`Storage check: failed \\(${MS}\\) - .+`));
			assert.equal(failed.out.at(-1), "Check: failed");
		} else {
			assert.equal(typeof (parsed.checkError as { message: string }).message, "string");
		}
	});

	test("--check says ok only when a test disk image also made it through a mount and a detach", async () => {
		const ws = newWorkspace("atomic-cli-status-mount-check-");
		const reason =
			"Linux disk-image snapshots mount the worktree from a disk image, which needs a loop device (/dev/loop-control); this process has no access to it.";
		mountCheck.failure = { code: "privileges", message: reason };
		const failed = await cli(ws, ["status", "--check", "--storage", ws.storageUrl]);
		assert.equal(failed.code, 1);
		assert.match(failed.out.at(-3)!, /^Storage check: ok /u);
		assert.equal(failed.out.at(-2), `Mount check: failed (3 ms) - ${reason}`);
		assert.equal(failed.out.at(-1), "Check: failed");
		assert.ok(!failed.out.some((line) => line.startsWith("Check: ok")), failed.out.join("\n"));
		assert.deepEqual(failed.err, [checking(ws.imageDir)]);
		const failedJson = await cli(ws, ["status", "--check", "--json", "--storage", ws.storageUrl]);
		assert.equal(failedJson.code, 1);
		assert.deepEqual(failedJson.err, [], "--json prints no progress line");
		assert.deepEqual(json(failedJson).mountCheck, { ok: false, ms: 3, code: "privileges", message: reason });
		assert.equal((json(failedJson).check as { ok: boolean }).ok, true);
		assert.deepEqual(mountCheck.calls.at(-1), { imageDir: ws.imageDir });

		mountCheck.failure = undefined;
		const helper = join(ws.root, "mount-helper.sock");
		const notRun = "Not run: the mount helper mounts worktree images on the host.";
		mountCheck.notRun = notRun;
		const withHelper = await cli(ws, ["status", "--check", "--storage", ws.storageUrl, "--mount-helper", helper]);
		assert.equal(withHelper.code, 0);
		assert.deepEqual(withHelper.err, [], "nothing to wait for when the mount helper mounts the images");
		assert.equal(withHelper.out.at(-2), `Mount check: ${notRun}`);
		assert.equal(withHelper.out.at(-1), "Check: storage ok; mounting not checked");
		assert.deepEqual(mountCheck.calls.at(-1), { imageDir: ws.imageDir, mountHelper: helper });
		const helperJson = json(
			await cli(ws, ["status", "--check", "--json", "--storage", ws.storageUrl, "--mount-helper", helper]),
		);
		assert.deepEqual(helperJson.mountCheck, { ok: null, ms: 0, message: notRun });

		const unchecked = json(await cli(ws, ["status", "--json", "--storage", ws.storageUrl]));
		assert.equal(unchecked.mountCheck, null, "only --check mounts a test image");
	});

	test.skipIf(process.platform !== "linux" || !existsSync("/dev/shm"))(
		"on an image folder that can't make quick copies, status says what that costs and how to fix it",
		async () => {
			const ws = newWorkspace("atomic-cli-status-no-reflink-");
			// tmpfs can't make reflink copies.
			const imageDir = mkdtempSync(join("/dev/shm", "atomic-status-no-reflink-"));
			tempDirs.push(imageDir);
			const env = { ...ws.env, ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir };
			const note = `Image folder: ${imageDir} (tmpfs) can't make quick copies, so there are no turn-end saves and a restore copies the whole image: about 51.5 s instead of 2.5 s for a 1 GB worktree with its base cached. Use XFS (reflink=1) or btrfs for snapshots.imageDir: see https://docs.bastani.ai/worktree-snapshots#reflink-folders`;
			const shown = await cli(ws, ["status", "--snapshots", "--storage", ws.storageUrl], { env });
			assert.equal(shown.code, 0, shown.err.join("\n"));
			assert.equal(shown.out.filter((line) => line === note).length, 1, shown.out.join("\n"));
			const asJson = json(await cli(ws, ["status", "--json", "--snapshots", "--storage", ws.storageUrl], { env }));
			assert.equal(asJson.quickCopy, false);
			assert.equal(asJson.quickCopyNote, note);

			const off = await cli(ws, ["status", "--no-snapshots", "--storage", ws.storageUrl], { env });
			assert.ok(!off.out.includes(note), "only when snapshots are on");
		},
	);

	test("--check without storage exits 1 with the reason, and an unusable storage URL is reported with exit 0", async () => {
		const ws = newWorkspace("atomic-cli-status-check-none-");
		const noStorage = `No snapshot storage is set (no-storage). Set an az://, s3://, gs://, or file:// URL with \`${APP_NAME} snapshots on --storage <url>\``;
		const text = await cli(ws, ["status", "--check"], { env: {} });
		assert.equal(text.code, 1);
		assert.equal(text.err.length, 2);
		assert.match(text.err[0]!, /^Checking that this machine can mount a worktree image in /u);
		assert.ok(text.err[1]!.startsWith(`Check failed: ${noStorage}`), text.err[1]);
		assert.ok(text.err[1]!.endsWith(`See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`), text.err[1]);
		const asJson = await cli(ws, ["status", "--check", "--json"], { env: {} });
		assert.equal(asJson.code, 1);
		assert.equal(json(asJson).check, null);
		const checkError = json(asJson).checkError as { code: string; message: string };
		assert.equal(checkError.code, "no-storage");
		assert.ok(checkError.message.startsWith(noStorage), checkError.message);

		const badText = await cli(ws, ["status", "--storage", "postgres://db.example/x"], { env: {} });
		assert.equal(badText.code, 0);
		assert.deepEqual(badText.err, []);
		assert.equal(badText.out.filter((line) => line.includes("(bad-storage-url)")).length, 1, badText.out.join("\n"));
		const badJson = await cli(ws, ["status", "--json", "--storage", "postgres://db.example/x"], { env: {} });
		assert.equal(badJson.code, 0);
		assert.deepEqual(badJson.err, []);
		assert.equal((json(badJson).configError as { code: string }).code, "bad-storage-url");
		assert.equal(json(badJson).active, false);
	});

	test("lists removed pre-0.11 settings, the last snapshot, this worktree's chain, and warns when another worktree moved the head", async () => {
		const ws = newWorkspace("atomic-cli-status-chain-", { forMountHelper: true });
		const helper = await startMountHelper(ws);
		const env = {
			...ws.env,
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path,
		};
		const a = await initWorktree(ws, ws.cwd, "c1", helper);
		writeImageBlock(a.imagePath, 4096 * 2, 0x21);
		const savedA = await cli(ws, ["save", "--json"], { env });
		assert.equal(savedA.code, 0, savedA.out.join("\n"));
		const first = json<{ snapshotId: string; engine: string }>(savedA);

		writeFileSync(
			join(ws.agentDir, "settings.json"),
			JSON.stringify({ resume: { setupCommand: "npm ci" }, snapshots: { fullEvery: 10, graceSeconds: 0 } }),
		);
		const status = await cli(ws, ["status"], { env });
		assert.equal(status.code, 0, status.err.join("\n"));
		assert.ok(
			status.out.includes(
				"Removed setting (snapshots.fullEvery, global): `snapshots.fullEvery` was removed in 0.11.0; with Atomic's own mount on Linux and macOS a save usually adds a layer on the last save and starts a new diff against the base automatically (pass `--full` to `atomic snapshots save` to store one diff against the base).",
			),
			status.out.join("\n"),
		);
		assert.ok(
			status.out.includes(
				"Removed setting (snapshots.graceSeconds, global): `snapshots.graceSeconds` was removed in 0.11.0; pass `--grace <seconds>` to `atomic snapshots cleanup`.",
			),
			status.out.join("\n"),
		);
		assert.ok(
			status.out.some((line) => line.startsWith("Removed setting (resume.setupCommand, global): ")),
			status.out.join("\n"),
		);
		const statusJson = json<{
			removedSettings: { key: string }[];
			last: { snapshotId: string; savedAt: string; generation: number; baseId: string; engine: string };
			chain: string;
		}>(await cli(ws, ["status", "--json"], { env }));
		assert.deepEqual(
			statusJson.removedSettings.map((removed) => removed.key),
			["snapshots.fullEvery", "snapshots.graceSeconds", "resume.setupCommand"],
		);
		assert.equal(statusJson.last.snapshotId, first.snapshotId);
		assert.equal(statusJson.chain, "c1");
		assert.ok(
			status.out.includes(
				`Last snapshot: ${first.snapshotId} (generation 1, engine ${first.engine}, base ${a.baseId}, saved ${statusJson.last.savedAt})`,
			),
			status.out.join("\n"),
		);
		assert.ok(
			status.out.includes(`Chain: c1 (this worktree's saved chain; restore elsewhere with --chain c1)`),
			status.out.join("\n"),
		);
		assert.ok(!status.out.some((line) => line.startsWith("Warning:")), status.out.join("\n"));
		assert.ok(
			status.out.includes(
				process.platform === "win32"
					? "Turn-end snapshots: off on Windows with a mount helper (snapshots.mountHelper): snapshots are saved when the session ends or when you run `atomic snapshots save`."
					: process.platform === "darwin"
						? "Turn-end snapshots: off on macOS with a mount helper (snapshots.mountHelper): snapshots are saved when the session ends or when you run `atomic snapshots save`."
						: "Turn-end snapshots: on (after each turn that writes files, and after a reply that runs no tool unless an earlier turn of that reply saved)",
			),
			status.out.join("\n"),
		);

		const cwdB = ws.worktree("wt-b");
		const restoredB = await cli(ws, ["restore", "--chain", "c1", "--json"], { cwd: cwdB, env });
		assert.equal(restoredB.code, 0, restoredB.out.join("\n"));
		writeImageBlock(json<{ imagePath: string }>(restoredB).imagePath, 4096 * 6, 0x66);
		const savedB = await cli(ws, ["save", "--json"], { cwd: cwdB, env });
		assert.equal(json<{ generation: number }>(savedB).generation, 2, savedB.out.join("\n"));

		const behind = await cli(ws, ["status", "--json"], { env });
		const behindInfo = json<{
			behind: { localGeneration: number; headGeneration: number; headSnapshotId: string; headUpdatedAt: string };
		}>(behind).behind;
		assert.equal(behindInfo.localGeneration, 1);
		assert.equal(behindInfo.headGeneration, 2);
		assert.equal(behindInfo.headSnapshotId, json<{ snapshotId: string }>(savedB).snapshotId);
		const behindText = await cli(ws, ["status"], { env });
		assert.ok(
			behindText.out.includes(
				`Warning: this worktree is behind the store head (local generation 1, store head generation 2 updated ${behindInfo.headUpdatedAt}). Run \`${APP_NAME} snapshots restore --chain c1 --into ${quoteShellWord(ws.cwd)}\` to pull the newer head, or \`${APP_NAME} snapshots fork --new-chain --worktree ${quoteShellWord(ws.cwd)}\` to keep local work separately.`,
			),
			behindText.out.join("\n"),
		);
	});
});

describe("a mount helper's content digest of an image", () => {
	test("is the digest it answers while the image is detached, and none while it is attached", async () => {
		const ws = newWorkspace("atomic-helper-digest-", { forMountHelper: true });
		const helper = await startMountHelper(ws);
		const controller = createSocketMountController(helper.path, { imageDir: ws.helperImageDir, slotDir: ws.slotDir });
		const imagePath = join(ws.helperImageDir, "wt.img");
		writeSparseImage(imagePath);
		const mountPoint = join(ws.slotDir, "wt.root");
		const bytes = createHash("sha256").update(readFileSync(imagePath)).digest("hex");

		// The helper is sent the image's ID, never a path.
		assert.equal(await controller.imageDigest?.({ imagePath, mountPoint }), bytes);
		assert.deepEqual(helper.requests.at(-1), { op: "image-digest", imageId: "wt" });
		await controller.mount({ imagePath, mountPoint, format: platformImageFormat() });
		await assert.rejects(controller.imageDigest!({ imagePath, mountPoint }), /attached/u);
		await controller.unmount({ imagePath, mountPoint, format: platformImageFormat() });
		assert.equal(await controller.imageDigest?.({ imagePath, mountPoint }), bytes);
	});
});

describe("atomic snapshots save, state, list, restore, rollback and fork", () => {
	test("save, state and list report a worktree's chain as it grows", async () => {
		const ws = newWorkspace("atomic-cli-save-", { forMountHelper: true });
		const helper = await startMountHelper(ws);
		const env = { ...ws.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path };
		const a = await initWorktree(ws, ws.cwd, undefined, helper);
		writeImageBlock(a.imagePath, 4096 * 2, 0x31);

		const firstJson = await cli(ws, ["save", "--json", "--storage", ws.storageUrl, "--chain", "c1"], { env });
		assert.equal(firstJson.code, 0, firstJson.out.join("\n"));
		assert.deepEqual(firstJson.err, []);
		const first = json<{
			saved: boolean;
			snapshotId: string;
			chain: string;
			generation: number;
			engine: string;
			fallbackReason?: string;
			engineReason?: string;
		}>(firstJson);
		assert.equal(first.saved, true);
		assert.equal(first.chain, "c1");
		assert.equal(first.generation, 1);
		assert.ok(helper.ops.includes("checkpoint"), helper.ops.join(","));

		writeImageBlock(a.imagePath, 4096 * 3, 0x32);
		const secondText = await cli(ws, ["save", "--storage", ws.storageUrl, "--chain", "c1"], { env });
		assert.equal(secondText.code, 0, secondText.err.join("\n"));
		assert.deepEqual(secondText.err, []);
		assert.equal(secondText.out.length, 1);
		const engineNote = first.fallbackReason
			? `${first.engine}: this file system can't report which blocks changed, so Atomic compared them all`
			: first.engine;
		const savedLine = exactly(
			`saved (\\S+) on chain c1 generation 2 \\(${escapeRegExp(engineNote)}\\), ${SIZE} uploaded; restore elsewhere with: ${escapeRegExp(APP_NAME)} snapshots restore --chain c1 --into <empty-folder>`,
		);
		assert.match(secondText.out[0]!, savedLine);
		const secondId = savedLine.exec(secondText.out[0]!)![1]!;

		const state = await cli(ws, ["head", "--storage", ws.storageUrl, "--chain", "c1"], { env });
		// The worktree is in a mount helper's slot, whose files nothing records: head gives the stored head, not "saved".
		assert.deepEqual(state, {
			code: 1,
			out: [
				"head: unknown (chain c1, store head gen 2): Atomic keeps no record of the files in a mount helper's slot, so it can't tell whether this worktree changed. Save it to be sure.",
			],
			err: [],
		});
		const stateJson = await cli(ws, ["head", "--json", "--storage", ws.storageUrl, "--chain", "c1"], {
			env,
		});
		assert.equal(stateJson.code, 1);
		assert.equal(json<{ snapshotId: string }>(stateJson).snapshotId, secondId);
		assert.equal(json<{ head: { generation: number } }>(stateJson).head.generation, 2);

		const listed = await cli(ws, ["list", "--json", "--storage", ws.storageUrl, "--chain", "c1"], { env });
		assert.equal(listed.code, 0);
		const generations = json<{
			chain: string;
			generations: { generation: number; snapshotId: string; createdAt: string; baseId: string }[];
		}>(listed);
		assert.equal(generations.chain, "c1");
		assert.deepEqual(
			generations.generations.map((g) => [g.generation, g.snapshotId]),
			[
				[1, first.snapshotId],
				[2, secondId],
			],
		);
		const listText = await cli(ws, ["list", "--storage", ws.storageUrl, "--chain", "c1"], {
			env,
		});
		assert.equal(listText.code, 0);
		assert.equal(listText.out.length, 2);
		for (const [index, g] of generations.generations.entries()) {
			assert.match(
				listText.out[index]!,
				exactly(`gen ${g.generation}\\t${g.snapshotId}\\t${escapeRegExp(g.createdAt)}\\t${SIZE}\\t${g.baseId}`),
			);
		}

		const empty = await cli(ws, ["list", "--storage", ws.storageUrl, "--chain", "nothing-here"], { env });
		assert.deepEqual(empty, { code: 0, out: ["no generations found on chain nothing-here"], err: [] });
	});

	test("restore wakes a chain into a fresh worktree, refuses to restore over it again without --force, and rollback and fork publish from history", async () => {
		const ws = newWorkspace("atomic-cli-restore-", { forMountHelper: true });
		const helper = await startMountHelper(ws);
		const env = {
			...ws.env,
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path,
		};
		const a = await initWorktree(ws, ws.cwd, "c1", helper);
		writeImageBlock(a.imagePath, 4096 * 2, 0x41);
		const g1 = json<{ snapshotId: string }>(await cli(ws, ["save", "--json"], { env }));
		writeImageBlock(a.imagePath, 4096 * 4, 0x42);
		const g2 = json<{ snapshotId: string }>(await cli(ws, ["save", "--json"], { env }));

		const cwdB = ws.worktree("wt-b");
		const restored = await cli(ws, ["restore", "--chain", "c1"], { cwd: cwdB, env });
		assert.equal(restored.code, 0, restored.err.join("\n"));
		assert.deepEqual(restored.err, []);
		assert.match(
			restored.out[0]!,
			exactly(
				`Restored ${g2.snapshotId} \\(chain c1, generation 2, base ${a.baseId}\\) in ${MS}: Atomic (made a quick copy of the base image|copied the whole base image \\(this file system has no quick copy\\)) and applied ${SIZE} of changes\\.`,
			),
		);
		assert.ok(helper.ops.includes("attach"), helper.ops.join(","));

		// Nothing records the files in a helper's slot, so restoring into one Atomic set up refuses and names --force.
		assert.deepEqual(await cli(ws, ["restore", "--chain", "c1"], { cwd: cwdB, env }), {
			code: 1,
			out: [],
			err: [
				`Error (chain-conflict): "${cwdB}" holds a worktree of chain "c1" that Atomic set up, and Atomic can't tell whether it has unsaved changes: it keeps no record of the files in a mount helper's slot, and the helper may keep them in a copy of the image. Nothing was restored. To keep any changes, save them first (\`atomic snapshots save --worktree ${cwdB}\`, or \`atomic snapshots fork --new-chain --worktree ${cwdB}\` when the chain's head has moved on); then, or right away to discard them, restore generation 2 with \`atomic snapshots restore --chain c1 --force\`.`,
			],
		});
		const refusedJson = await cli(ws, ["restore", "--json", "--chain", "c1"], { cwd: cwdB, env });
		assert.equal(refusedJson.code, 1);
		assert.equal(json<{ error: { code: string } }>(refusedJson).error.code, "chain-conflict");

		// The slot holds the worktree the restore set up, so each rollback into it says so with --force.
		const rolled = await cli(ws, ["rollback", "--chain", "c1", "--generation", "1", "--force"], { cwd: cwdB, env });
		assert.equal(rolled.code, 0, rolled.err.join("\n"));
		const rolledLine = exactly(`rolled back chain c1 -> generation 3 \\((\\S+) in ${MS}\\)`);
		assert.match(rolled.out[0]!, rolledLine);
		const listed = json<{
			generations: {
				generation: number;
				snapshotId: string;
				createdAt: string;
				baseId: string;
				rolledBackFromGeneration?: number;
			}[];
		}>(await cli(ws, ["list", "--json", "--chain", "c1"], { cwd: cwdB, env }));
		assert.equal(listed.generations.length, 3);
		assert.equal(listed.generations[2]!.rolledBackFromGeneration, 1);
		const listText = await cli(ws, ["list", "--chain", "c1"], { cwd: cwdB, env });
		const third = listed.generations[2]!;
		assert.match(
			listText.out[2]!,
			exactly(
				`gen 3\\t${third.snapshotId}\\t${escapeRegExp(third.createdAt)}\\t${SIZE}\\t${third.baseId} \\(rolled back from gen 1\\)`,
			),
		);
		assert.equal(rolledLine.exec(rolled.out[0]!)![1], third.snapshotId);

		const rolledBySnapshot = await cli(
			ws,
			["rollback", "--json", "--chain", "c1", "--snapshot", g2.snapshotId, "--force"],
			{
				cwd: cwdB,
				env,
			},
		);
		assert.equal(rolledBySnapshot.code, 0, rolledBySnapshot.out.join("\n"));
		assert.equal(json(rolledBySnapshot).generation, 4);
		const rolledByTo = await cli(
			ws,
			["rollback", "--json", "--chain", "c1", "--snapshot", g1.snapshotId, "--force"],
			{
				cwd: cwdB,
				env,
			},
		);
		assert.equal(rolledByTo.code, 0, rolledByTo.out.join("\n"));
		assert.equal(json(rolledByTo).generation, 5);

		const cwdC = ws.worktree("wt-c");
		const forked = await cli(
			ws,
			["fork", "--from-chain", "c1", "--generation", "2", "--chain", "c2", "--into", cwdC],
			{
				env,
			},
		);
		assert.equal(forked.code, 0, forked.err.join("\n"));
		assert.match(forked.out[0]!, exactly(`forked c1 gen 2 -> new chain c2 \\(\\S+ in ${MS}\\)`));
		const c2 = json<{ generations: { snapshotId: string; createdAt: string; baseId: string }[] }>(
			await cli(ws, ["list", "--json", "--chain", "c2"], { cwd: cwdC, env }),
		);
		const c2Text = await cli(ws, ["list", "--chain", "c2"], { cwd: cwdC, env });
		const c2First = c2.generations[0]!;
		assert.deepEqual(c2Text.out, [
			`gen 1\t${c2First.snapshotId}\t${c2First.createdAt}\t${c2Text.out[0]!.split("\t")[3]}\t${c2First.baseId} (forked from c1 gen 2)`,
		]);

		const cwdD = ws.worktree("wt-d");
		const forkedByRestore = await cli(ws, ["restore", "--from-chain", "c1", "--new-chain", "--chain", "c3"], {
			cwd: cwdD,
			env,
		});
		assert.equal(forkedByRestore.code, 0, forkedByRestore.err.join("\n"));
		assert.match(forkedByRestore.out[0]!, exactly("forked c1 gen 5 -> new chain c3 \\(\\S+\\)"));

		const cwdE = ws.worktree("wt-e");
		const forkJson = await cli(ws, ["fork", "--json", "--from-chain", "c1", "--chain", "c4", "--into", cwdE], {
			env,
		});
		assert.equal(forkJson.code, 0, forkJson.out.join("\n"));
		assert.deepEqual(json<{ forkedFrom: { chain: string; generation: number } }>(forkJson).forkedFrom.generation, 5);

		// A chain named on the command line that has no snapshots in this storage restores nothing, and says so.
		const nothing =
			`Chain never-saved has no snapshots in ${ws.storageUrl}, so nothing was restored. Check the chain ID ` +
			"(`atomic snapshots list --chain never-saved`) and snapshots.storage.";
		const none = await cli(ws, ["restore", "--chain", "never-saved"], { cwd: ws.worktree("wt-f"), env });
		assert.deepEqual(none, { code: 1, out: [], err: [`Error (no-chain): ${nothing}`] });
		const noneJson = await cli(ws, ["restore", "--json", "--chain", "never-saved", "--into", ws.worktree("wt-f")], {
			env,
		});
		assert.equal(noneJson.code, 1);
		assert.deepEqual(json(noneJson), { error: { code: "no-chain", message: nothing, retryable: false } });
		assert.equal(existsSync(ws.worktree("wt-f")), false, "nothing was created");
		// One that only the environment names is no request to restore it: nothing to do.
		const quiet = await cli(ws, ["restore"], {
			cwd: ws.worktree("wt-f"),
			env: { ...env, ATOMIC_SNAPSHOTS_CHAIN: "never-saved" },
		});
		assert.deepEqual(quiet, { code: 0, out: ["no snapshots found for chain never-saved"], err: [] });
	});

	test("restore of a generation older than the head changes nothing, and the fork and rollback it suggests run", async () => {
		const ws = newWorkspace("atomic-cli-restore-older-", { forMountHelper: true });
		const helper = await startMountHelper(ws);
		const env = {
			...ws.env,
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path,
		};
		const a = await initWorktree(ws, ws.cwd, "c1", helper);
		writeImageBlock(a.imagePath, 4096 * 2, 0x51);
		assert.equal(json<{ generation: number }>(await cli(ws, ["save", "--json"], { env })).generation, 1);
		writeImageBlock(a.imagePath, 4096 * 4, 0x52);
		assert.equal(json<{ generation: number }>(await cli(ws, ["save", "--json"], { env })).generation, 2);
		const generations = async () =>
			json<{ generations: { generation: number }[] }>(
				await cli(ws, ["list", "--json", "--chain", "c1"], { env }),
			).generations.map((g) => g.generation);

		const cwdB = ws.worktree("wt-b");
		const elsewhere = await cli(ws, ["restore", "--chain", "c1", "--generation", "1", "--into", cwdB], { env });
		assert.equal(elsewhere.code, 1, elsewhere.out.join("\n"));
		assert.deepEqual(elsewhere.out, []);
		assert.deepEqual(elsewhere.err, [
			`Error (generation-not-head): Generation 1 is older than the head of chain c1 (generation 2), and restore only brings back the head; nothing was restored and the chain was not changed. To look at generation 1, or keep working from it on a new chain, run \`atomic snapshots fork --from-chain c1 --generation 1 --into ${quoteShellWord(cwdB)}\`. To move chain c1 back to it on purpose, run \`atomic snapshots rollback --generation 1 --worktree <worktree>\`.`,
		]);
		const elsewhereJson = await cli(ws, ["restore", "--json", "--chain", "c1", "--generation", "1", "--into", cwdB], {
			env,
		});
		assert.equal(elsewhereJson.code, 1);
		assert.equal(json<{ error: { code: string } }>(elsewhereJson).error.code, "generation-not-head");
		assert.deepEqual(await generations(), [1, 2]);

		const forked = await cli(ws, ["fork", "--from-chain", "c1", "--generation", "1", "--into", cwdB], { env });
		assert.equal(forked.code, 0, forked.err.join("\n"));
		assert.deepEqual(await generations(), [1, 2]);

		const inPlace = await cli(ws, ["restore", "--chain", "c1", "--generation", "1"], { env });
		assert.equal(inPlace.code, 1, inPlace.out.join("\n"));
		const rollback = `atomic snapshots rollback --generation 1 --worktree ${quoteShellWord(ws.cwd)}`;
		assert.ok(inPlace.err[0]!.endsWith(`run \`${rollback}\`.`), inPlace.err.join("\n"));
		assert.deepEqual(await generations(), [1, 2]);
		// The worktree is in a mount helper's slot Atomic set up, whose files nothing records: the rollback says so and
		// names --force, and runs with it.
		const asWritten = await cli(ws, ["rollback", "--generation", "1", "--worktree", ws.cwd], { env });
		assert.equal(asWritten.code, 1);
		assert.match(asWritten.err[0]!, /can't tell whether it has unsaved changes.*--force`\.$/u);
		assert.deepEqual(await generations(), [1, 2]);
		const rolled = await cli(ws, ["rollback", "--generation", "1", "--worktree", ws.cwd, "--force"], { env });
		assert.equal(rolled.code, 0, rolled.err.join("\n"));
		assert.deepEqual(await generations(), [1, 2, 3]);
	});

	test("a save another worktree moved the head past names the folder in the fork it suggests, which runs from the folder above", async () => {
		const ws = newWorkspace("atomic-cli-head-moved-", { forMountHelper: true });
		const helper = await startMountHelper(ws);
		const env = {
			...ws.env,
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path,
		};
		const a = await initWorktree(ws, ws.cwd, "c1", helper);
		writeImageBlock(a.imagePath, 4096 * 2, 0x81);
		assert.equal((await cli(ws, ["save"], { env })).code, 0);
		const cwdB = ws.worktree("wt-b");
		const restored = await cli(ws, ["restore", "--json", "--chain", "c1"], { cwd: cwdB, env });
		writeImageBlock(json<{ imagePath: string }>(restored).imagePath, 4096 * 5, 0x82);
		assert.equal((await cli(ws, ["save"], { cwd: cwdB, env })).code, 0);
		writeImageBlock(a.imagePath, 4096 * 6, 0x83);

		// Run from the folder above the worktree, as a person who names it with --worktree does.
		const above = ws.slotDir;
		const refused = await cli(ws, ["save", "--worktree", ws.cwd], { cwd: above, env });
		assert.equal(refused.code, 1);
		assert.deepEqual(refused.out, []);
		const folder = quoteShellWord(ws.cwd);
		assert.ok(
			refused.err[0]!.endsWith(
				`Run \`atomic snapshots fork --new-chain --worktree ${folder}\` to save this worktree as generation 1 of a new chain, ` +
					`or move your local changes aside and run \`atomic snapshots restore --chain c1 --into ${folder}\` to switch to generation 2.`,
			),
			refused.err.join("\n"),
		);

		const forked = await cli(ws, ["fork", "--new-chain", "--worktree", ws.cwd], { cwd: above, env });
		assert.equal(forked.code, 0, forked.err.join("\n"));
		const chain = /as generation 1 of the new chain (\S+) /u.exec(forked.out[0] ?? "")?.[1];
		assert.ok(chain !== undefined && chain !== "c1", forked.out.join("\n"));
		assert.deepEqual(
			json<{ generations: { generation: number }[] }>(
				await cli(ws, ["list", "--json", "--chain", chain], { env }),
			).generations.map((g) => g.generation),
			[1],
		);
	});

	test("a fork whose new chain is published but whose files can't then be read names the chain, and the restore it suggests runs", async () => {
		const ws = newWorkspace("atomic-cli-fork-published-", { forMountHelper: true });
		const helper = await startMountHelper(ws);
		const env = { ...ws.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path };
		const storage = ["--storage", ws.storageUrl];
		const a = await initWorktree(ws, ws.cwd, "c1", helper);
		writeImageBlock(a.imagePath, 4096 * 2, 0x91);
		assert.equal((await cli(ws, ["save", ...storage], { env })).code, 0);
		const reads = throttleReadsAfterHeadUpdate();

		const into = ws.worktree("wt-b");
		const refused = await cli(ws, ["fork", "--from-chain", "c1", "--chain", "c2", "--into", into, ...storage], {
			env,
		});
		assert.equal(refused.code, 1);
		assert.deepEqual(refused.out, []);
		const restore = `atomic snapshots restore --snapshots --chain c2 --into ${quoteShellWord(into)} --storage ${quoteShellWord(ws.storageUrl)}`;
		assert.match(
			refused.err[0]!,
			exactly(
				`${escapeRegExp("Error (throttled): Forked chain c1 generation 1 to the new chain c2 (")}snap-[0-9a-f]+` +
					`${escapeRegExp(`), but its files couldn't be put in ${into}: ${READS_THROTTLED} Fix that, then run \`${restore}\`.`)}`,
			),
		);

		reads.on = false;
		const restored = await cli(ws, ["restore", "--snapshots", "--chain", "c2", "--into", into, ...storage], { env });
		assert.equal(restored.code, 0, restored.err.join("\n"));
		assert.deepEqual(
			json<{ generations: { generation: number }[] }>(
				await cli(ws, ["list", "--json", "--chain", "c2", ...storage], { env }),
			).generations.map((g) => g.generation),
			[1],
		);
	});

	test("with snapshots off, save, state, restore and rollback fail with the reason and change nothing", async () => {
		const ws = newWorkspace("atomic-cli-off-commands-");
		const env = { ...ws.env };
		const offMessage = `Snapshots are turned off. Enable them with \`atomic snapshots on --storage <url>\`.`;

		assert.deepEqual(await cli(ws, ["save"], { env }), {
			code: 1,
			out: [],
			err: [`Error (snapshots-off): ${offMessage}`],
		});
		const saveJson = await cli(ws, ["save", "--json"], { env });
		assert.equal(saveJson.code, 1);
		assert.deepEqual(saveJson.err, []);
		const report = json<{ saved: boolean; error: { code: string; message: string } }>(saveJson);
		assert.equal(report.saved, false);
		assert.equal(report.error.code, "snapshots-off");
		assert.equal(report.error.message, offMessage);

		const state = await cli(ws, ["head", "--chain", "c1"], { env });
		assert.deepEqual(state, { code: 1, out: [`head: unsaved (chain c1, error: ${offMessage})`], err: [] });
		const stateJson = await cli(ws, ["head", "--json", "--chain", "c1"], { env });
		assert.equal(stateJson.code, 1);
		assert.equal((json(stateJson).error as { code: string }).code, "snapshots-off");

		const restoreMessage =
			"Worktree snapshots are turned off, so only the conversation was opened; files in this directory were left unchanged.";
		assert.deepEqual(await cli(ws, ["restore", "--chain", "c1"], { env }), {
			code: 1,
			out: [],
			err: [`Error (snapshots-off): ${restoreMessage}`],
		});
		const restoreJson = await cli(ws, ["restore", "--json", "--chain", "c1"], { env });
		assert.equal(restoreJson.code, 1);
		assert.deepEqual(json(restoreJson), {
			status: "conversation-only",
			why: "snapshots-off",
			message: restoreMessage,
			error: { code: "snapshots-off", message: restoreMessage, retryable: false },
		});

		assert.deepEqual(await cli(ws, ["rollback", "--chain", "c1", "--generation", "1"], { env }), {
			code: 1,
			out: [],
			err: [`Error (snapshots-off): ${restoreMessage}`],
		});
		const rollbackJson = await cli(ws, ["rollback", "--json", "--chain", "c1", "--generation", "12"], { env });
		assert.equal(rollbackJson.code, 1);
		assert.equal(json(rollbackJson).why, "snapshots-off");

		assert.equal(existsSync(ws.imageDir), false);
		assert.equal(existsSync(join(ws.agentDir, "settings.json")), false);
	});

	test("commands that need storage say so and exit 1 when none is set", async () => {
		const ws = newWorkspace("atomic-cli-no-storage-");
		const env = { ...ws.env };

		const list = await cli(ws, ["list", "--chain", "c1"], { env });
		assert.equal(list.code, 1);
		assert.deepEqual(list.out, []);
		assert.equal(list.err.length, 1);
		assert.match(list.err[0]!, /snapshots\.storage/);
		const listJson = await cli(ws, ["list", "--json", "--chain", "c1"], { env });
		assert.equal(listJson.code, 1);
		assert.equal((json(listJson).error as { code: string }).code, "no-storage");

		const init = await cli(ws, ["init", "--base", "b1"], { env });
		assert.equal(init.code, 1);
		assert.deepEqual(init.out, []);
		assert.equal(init.err.length, 1);
		assert.match(init.err[0]!, /snapshots\.storage/);
		const initJson = await cli(ws, ["init", "--json", "--base", "b1"], { env });
		assert.equal(initJson.code, 1);
		assert.equal((json(initJson).error as { code: string }).code, "no-storage");

		for (const args of [
			["base", "create"],
			["host", "ensure", "b1"],
			["fork", "--from-chain", "c1"],
		]) {
			const text = await cli(ws, args, { env });
			assert.equal(text.code, 1, args.join(" "));
			assert.deepEqual(text.out, [], args.join(" "));
			assert.equal(text.err.length, 1, args.join(" "));
			const asJson = await cli(ws, [...args, "--json"], { env });
			assert.equal(asJson.code, 1, args.join(" "));
			assert.deepEqual(asJson.err, [], args.join(" "));
			assert.ok("error" in json(asJson), args.join(" "));
		}

		const cleanup = await cli(ws, ["cleanup"], { env });
		assert.equal(cleanup.code, 1);
		assert.deepEqual(cleanup.out, []);
		assert.match(cleanup.err[0]!, /no-storage/);
		const cleanupJson = await cli(ws, ["cleanup", "--json"], { env });
		assert.equal(cleanupJson.code, 1);
		assert.equal((json(cleanupJson).error as { code: string }).code, "no-storage");
		assert.equal(existsSync(ws.imageDir), false);
	});
});

describe("atomic snapshots base and init", () => {
	test("under ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags, base create, host ensure and seed, list and fork take their flags", async () => {
		const ws = newWorkspace("atomic-cli-env-flags-");
		const env = { ...ws.env, ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags" };
		const source = join(ws.root, "source.img");
		writeSparseImage(source);
		const created = await cli(
			ws,
			["base", "create", "--json", "--source-image", source, "--storage", ws.storageUrl],
			{
				env,
			},
		);
		assert.equal(created.code, 0, created.out.join("\n"));
		const baseId = json<{ base: { baseId: string } }>(created).base.baseId;
		const ensured = await cli(ws, ["host", "ensure", baseId, "--json", "--storage", ws.storageUrl], { env });
		assert.equal(ensured.code, 0, ensured.out.join("\n"));
		const seeded = await cli(ws, ["host", "seed", baseId, "--json", "--storage", ws.storageUrl], { env });
		assert.equal(seeded.code, 0, seeded.out.join("\n"));

		// The chain named on the command line is the one listed, as every chain-conflict message tells a host to run.
		const listed = await cli(ws, ["list", "--chain", "doc-42", "--storage", ws.storageUrl], { env });
		assert.deepEqual(listed, { code: 0, out: ["no generations found on chain doc-42"], err: [] });
		const forked = await cli(ws, ["fork", "--from-chain", "never-saved", "--json", "--storage", ws.storageUrl], {
			env,
		});
		assert.equal(forked.code, 1);
		assert.equal(
			(json(forked).error as { message: string }).message,
			'Source chain "never-saved" has no snapshots to fork.',
		);
	});

	test("base create packages an image file as a prepared base, and ensure and seed fetch or reuse it", async () => {
		const ws = newWorkspace("atomic-cli-base-");
		const env = { ...ws.env };
		const source = join(ws.root, "source.img");
		writeSparseImage(source);

		const created = await cli(
			ws,
			[
				"base",
				"create",
				"--json",
				"--source-image",
				source,
				"--env-hash",
				"env-1",
				"--size",
				String(IMAGE_BYTES),
				"--storage",
				ws.storageUrl,
			],
			{ env },
		);
		assert.equal(created.code, 0, created.out.join("\n"));
		const base = json<{ base: { baseId: string; envHash: string; imageFormat: string }; localBasePath: string }>(
			created,
		);
		assert.equal(base.base.envHash, "env-1");
		assert.ok(existsSync(base.localBasePath));
		assert.ok(existsSync(join(ws.storeDir, "bases", `${base.base.baseId}.json`)));

		const otherSource = join(ws.root, "other.img");
		writeSparseImage(otherSource);
		writeImageBlock(otherSource, 4096 * 2, 0x77);
		const createdText = await cli(ws, ["base", "create", "--source-image", otherSource, "--storage", ws.storageUrl], {
			env,
		});
		assert.equal(createdText.code, 0, createdText.err.join("\n"));
		assert.match(
			createdText.out[0]!,
			exactly(`created base \\S+ \\(${escapeRegExp(base.base.imageFormat)}, ${SIZE} stored, cached at .+\\)`),
		);

		const hit = await cli(ws, ["host", "ensure", base.base.baseId, "--storage", ws.storageUrl], { env });
		assert.deepEqual(hit, {
			code: 0,
			out: [`ensured base ${base.base.baseId} (cache hit) at ${base.localBasePath}`],
			err: [],
		});

		const freshCache = join(ws.root, "fresh-bases");
		const freshEnv = { ...env, ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: freshCache };
		const downloaded = await cli(
			ws,
			["host", "ensure", base.base.baseId, "--json", "--verify-base", "--storage", ws.storageUrl],
			{
				env: freshEnv,
			},
		);
		assert.equal(downloaded.code, 0, downloaded.out.join("\n"));
		const ensured = json<{ base: { baseId: string }; localBasePath: string; cacheHit: boolean }>(downloaded);
		assert.equal(ensured.cacheHit, false);
		assert.equal(ensured.base.baseId, base.base.baseId);
		assert.ok(ensured.localBasePath.startsWith(freshCache), ensured.localBasePath);

		const seededById = await cli(ws, ["host", "seed", base.base.baseId, "--storage", ws.storageUrl], {
			env: freshEnv,
		});
		assert.deepEqual(seededById, {
			code: 0,
			out: [`ensured base ${base.base.baseId} (cache hit) at ${ensured.localBasePath}`],
			err: [],
		});
		const seedSource = join(ws.root, "seed.img");
		writeSparseImage(seedSource);
		writeImageBlock(seedSource, 4096 * 3, 0x78);
		const seededFile = await cli(ws, ["host", "seed", seedSource, "--storage", ws.storageUrl], { env });
		assert.equal(seededFile.code, 0, seededFile.err.join("\n"));
		assert.match(seededFile.out[0]!, exactly("seeded base \\S+ at .+"));
		const jsonSource = join(ws.root, "seed-json.img");
		writeSparseImage(jsonSource);
		writeImageBlock(jsonSource, 4096 * 4, 0x79);
		const seededFileJson = await cli(ws, ["host", "seed", jsonSource, "--json", "--storage", ws.storageUrl], { env });
		assert.equal(seededFileJson.code, 0, seededFileJson.out.join("\n"));
		assert.ok(existsSync(json<{ localBasePath: string }>(seededFileJson).localBasePath));

		const missing = await cli(ws, ["host", "ensure", "no-such-base", "--storage", ws.storageUrl], { env });
		assert.equal(missing.code, 1);
		assert.deepEqual(missing.out, []);
		assert.equal(missing.err.length, 1);
	});

	test("init clones a prepared base into the worktree on the chain it is given", async () => {
		const ws = newWorkspace("atomic-cli-init-", { forMountHelper: true });
		const helper = await startMountHelper(ws);
		const env = { ...ws.env, ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path };
		const source = join(ws.root, "source.img");
		writeSparseImage(source);
		const created = json<{ base: { baseId: string } }>(
			await cli(ws, ["base", "create", "--json", "--source-image", source, "--storage", ws.storageUrl], { env }),
		);
		const baseId = created.base.baseId;

		const text = await cli(ws, ["init", "--base", baseId, "--chain", "c9", "--storage", ws.storageUrl], { env });
		assert.deepEqual(text, {
			code: 0,
			out: [`initialized worktree on chain c9 from base ${baseId} at ${ws.cwd}`],
			err: [],
		});
		assert.ok(helper.ops.includes("attach"));

		const cwdB = ws.worktree("wt-b");
		const imagePath = join(ws.helperImageDir, "custom.img");
		const asJson = await cli(
			ws,
			["init", "--json", "--base", baseId, "--chain", "c10", "--image", imagePath, "--storage", ws.storageUrl],
			{ cwd: cwdB, env },
		);
		assert.equal(asJson.code, 0, asJson.out.join("\n"));
		const initialized = json<{ chain: string; imagePath: string; mountPoint: string }>(asJson);
		assert.equal(initialized.chain, "c10");
		assert.equal(initialized.imagePath, imagePath);
		assert.equal(initialized.mountPoint, cwdB);
		assert.ok(existsSync(imagePath));
	});
});

describe("atomic snapshots cleanup", () => {
	test("previews and then deletes storage objects that no snapshot references", async () => {
		const ws = newWorkspace("atomic-cli-cleanup-", { forMountHelper: true });
		const env = { ...ws.env };
		const helper = await startMountHelper(ws);
		const a = await initWorktree(ws, ws.cwd, "c1", helper);
		writeImageBlock(a.imagePath, 4096 * 2, 0x51);
		const saved = await cli(ws, ["save", "--json"], {
			env: {
				...env,
				ATOMIC_SNAPSHOTS: "1",
				ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl,
				ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path,
			},
		});
		assert.equal(saved.code, 0, saved.out.join("\n"));

		const store = await openSnapshotObjectStore({ url: ws.storageUrl });
		const orphan = new TextEncoder().encode("nobody points at me");
		const orphanHash = sha256Bytes(orphan);
		await store.putIfAbsent(dataObjectKey(orphanHash), orphan, { sha256: orphanHash, size: orphan.byteLength });
		await store.close();

		const previewJson = json<{
			manifestsScanned: number;
			dataObjectsScanned: number;
			liveObjects: number;
			candidateObjects: string[];
			bytesReclaimed: number;
		}>(await cli(ws, ["cleanup", "--dry-run", "--grace", "0", "--json", "--storage", ws.storageUrl], { env }));
		assert.deepEqual(previewJson.candidateObjects, [dataObjectKey(orphanHash)]);
		const short = await cli(ws, ["cleanup", "-n", "--grace", "0", "--json", "--storage", ws.storageUrl], { env });
		assert.equal(short.code, 0);
		assert.deepEqual(json(short).candidateObjects, [dataObjectKey(orphanHash)]);
		assert.equal(json(short).dryRun, true);
		const preview = await cli(ws, ["cleanup", "-n", "--grace", "0", "--storage", ws.storageUrl], { env });
		assert.deepEqual(preview, {
			code: 0,
			out: [
				`Dry run on ${ws.storageUrl}: scanned ${previewJson.manifestsScanned} manifest(s) and ${previewJson.dataObjectsScanned} data object(s); ` +
					`${previewJson.liveObjects} live, 1 eligible for deletion (${previewJson.bytesReclaimed} bytes) with grace 0s. ` +
					"A real run checks whether this storage needs --no-active-writers.",
			],
			err: [],
		});

		const tooShort = await cli(ws, ["cleanup", "--grace", "10", "--storage", ws.storageUrl], { env });
		assert.equal(tooShort.code, 1);
		assert.deepEqual(tooShort.out, []);
		assert.match(tooShort.err.join("\n"), /\(invalid-setting\)/);
		assert.match(tooShort.err.join("\n"), /--no-active-writers/);
		const graceKept = await cli(ws, ["cleanup", "--grace", "1800", "--json", "--storage", ws.storageUrl], { env });
		assert.equal(graceKept.code, 0, graceKept.out.join("\n"));
		assert.deepEqual(json(graceKept).deleted, []);

		const collected = await cli(ws, ["cleanup", "--grace", "0", "--no-active-writers", "--storage", ws.storageUrl], {
			env,
		});
		assert.deepEqual(collected, {
			code: 0,
			out: [
				`Deleted 1 unreferenced object(s) (${previewJson.bytesReclaimed} bytes) from ${ws.storageUrl} ` +
					`(${previewJson.liveObjects} live retained, 0 kept because a save was using them, 0 failed).`,
			],
			err: [],
		});

		const again = await cli(ws, ["status", "--json", "--storage", ws.storageUrl, "--chain", "c1"], {
			env: { ...env, ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path },
		});
		assert.equal(again.code, 0);
	});
});

describe("atomic snapshots flags reach the operation they name", () => {
	test("a storage URL that can't be used is named by the flag that gave it", async () => {
		const ws = newWorkspace("atomic-cli-unusable-url-");
		const worktree = join(ws.root, "wt-b");
		mkdirSync(worktree, { recursive: true });
		const unusable = (flag: string) =>
			new RegExp(
				`^Error \\(bad-storage-url\\): Snapshots are turned on by --snapshots, but the snapshot storage from ${flag} can't be used, so no snapshots are being saved: Unsupported snapshot storage URL scheme\\. To turn snapshots off instead: leave out --snapshots\\. `,
				"u",
			);
		for (const flag of ["--storage"]) {
			const saved = await cli(ws, ["save", "--worktree", worktree, "--snapshots", flag, "foo://x"]);
			assert.equal(saved.code, 1, saved.err.join("\n"));
			assert.equal(saved.err.length, 1, saved.err.join("\n"));
			assert.match(saved.err[0]!, unusable(flag));
		}
	});

	test("with --worktree, a relative path option names the file in the folder the command ran in", async () => {
		const ws = newWorkspace("atomic-cli-relative-path-");
		const worktree = join(ws.root, "wt-b");
		mkdirSync(worktree, { recursive: true });
		// The same relative name exists in both folders, so only the folder it's read from tells them apart.
		writeFileSync(join(ws.cwd, "creds.json"), "");
		writeFileSync(join(worktree, "creds.json"), "");
		const checked = await cli(ws, [
			"status",
			"--check",
			"--json",
			"--storage",
			"az://acct/container/prefix",
			"--credential-file",
			"creds.json",
			"--worktree",
			worktree,
		]);
		assert.equal(checked.code, 1);
		const message = (json(checked).check as { message: string }).message;
		assert.ok(message.includes(`Host snapshot credential file "${join(ws.cwd, "creds.json")}" is empty`), message);
		assert.ok(!message.includes(worktree), message);
	});

	test("with only environment variables and flags as sources, every command reads the storage its flags name", async () => {
		const ws = newWorkspace("atomic-cli-flags-only-");
		const env = { ...ws.env, ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags" };
		const missing = join(ws.root, "missing-credential.json");
		const named = `Host snapshot credential file "${missing}" does not exist`;
		const cloud = "az://acct/container/prefix";
		const source = join(ws.root, "source.img");
		writeSparseImage(source);
		const fork = ["fork", "--from-chain", "c1", "--chain", "c2", "--into", join(ws.root, "fork")];
		for (const args of [
			["list", "--storage", cloud, "--chain", "c1", "--credential-file", missing],
			["base", "create", "--source-image", source, "--storage", cloud, "--credential-file", missing],
			["host", "ensure", UNKNOWN_BASE, "--storage", cloud, "--credential-file", missing],
			["host", "seed", UNKNOWN_BASE, "--storage", cloud, "--credential-file", missing],
			["rollback", "--chain", "c1", "--generation", "1", "--storage", cloud, "--credential-file", missing],
			["init", "--base", UNKNOWN_BASE, "--storage", cloud, "--credential-file", missing],
			[...fork, "--storage", cloud, "--credential-file", missing],
			[...fork, "--storage", ws.storageUrl, "--from-storage", cloud, "--from-credential-file", missing],
		]) {
			const result = await cli(ws, args, { env: { ...env, ATOMIC_SNAPSHOTS: "1" } });
			assert.equal(result.code, 1, args.join(" "));
			assert.ok(result.err[0]?.includes(named), `${args.join(" ")}: ${result.err.join("\n")}`);
		}

		// The list command a restore of an empty chain prints runs as printed.
		const refused = await cli(ws, ["restore", "--chain", "c9", "--storage", ws.storageUrl], {
			env: { ...env, ATOMIC_SNAPSHOTS: "1" },
		});
		assert.equal(refused.code, 1);
		const printed = /`atomic snapshots (list [^`]+)`/u.exec(refused.err[0] ?? "")?.[1];
		assert.equal(printed, `list --chain c9 --storage ${ws.storageUrl}`);
		const listed = await cli(ws, printed.split(" "), { env });
		assert.deepEqual(listed, { code: 0, out: ["no generations found on chain c9"], err: [] });
	});

	test("credential file flags reach cloud storage on every command that opens it", async () => {
		const ws = newWorkspace("atomic-cli-cred-flags-");
		const env = { ...ws.env };
		const missing = join(ws.root, "missing-credential.json");
		const named = `Host snapshot credential file "${missing}" does not exist`;
		const cloud = "az://acct/container/prefix";
		const source = join(ws.root, "source.img");
		writeSparseImage(source);
		const image = join(ws.root, "worktree.img");
		writeSparseImage(image);

		for (const flag of ["--credential-file"]) {
			const errCases: string[][] = [
				["list", "--storage", cloud, "--chain", "c1", flag, missing],
				["base", "create", "--source-image", source, "--storage", cloud, flag, missing],
				["host", "ensure", UNKNOWN_BASE, "--storage", cloud, flag, missing],
				["host", "seed", UNKNOWN_BASE, "--storage", cloud, flag, missing],
				["host", "seed", source, "--storage", cloud, flag, missing],
				["rollback", "--chain", "c1", "--generation", "1", "--storage", cloud, flag, missing],
				["init", "--base", UNKNOWN_BASE, "--storage", cloud, flag, missing],
				["save", "--image", image, "--storage", cloud, "--chain", "c1", flag, missing],
				[
					"fork",
					"--from-chain",
					"c1",
					"--storage",
					cloud,
					flag,
					missing,
					"--chain",
					"c2",
					"--into",
					join(ws.root, "fork"),
				],
			];
			for (const args of errCases) {
				const needsSnapshotsOn = args[0] === "save" || args[0] === "rollback";
				const result = await cli(ws, args, { env: needsSnapshotsOn ? { ...env, ATOMIC_SNAPSHOTS: "1" } : env });
				assert.equal(result.code, 1, args.join(" "));
				assert.deepEqual(result.out, [], args.join(" "));
				assert.equal(result.err.length, 1, args.join(" "));
				assert.ok(result.err[0]!.includes(named), `${args.join(" ")}: ${result.err[0]}`);
			}

			const state = await cli(ws, ["head", "--storage", cloud, "--chain", "c1", flag, missing], {
				env: { ...env, ATOMIC_SNAPSHOTS: "1" },
			});
			assert.equal(state.code, 1);
			assert.ok(state.out[0]!.startsWith("head: unsaved (chain c1, error: "), state.out[0]);
			assert.ok(state.out[0]!.includes(named), state.out[0]);

			const check = await cli(ws, ["status", "--check", "--storage", cloud, flag, missing], { env });
			assert.equal(check.code, 1);
			assert.match(check.out.at(-3)!, exactly(`Storage check: failed \\(${MS}\\) - .*${escapeRegExp(named)}.*`));
			assert.equal(check.out.at(-1), "Check: failed");
		}

		const fromStorage = await cli(
			ws,
			[
				"fork",
				"--from-chain",
				"c1",
				"--from-storage",
				cloud,
				"--from-credential-file",
				missing,
				"--chain",
				"c2",
				"--storage",
				ws.storageUrl,
				"--into",
				join(ws.root, "fork2"),
			],
			{ env },
		);
		assert.equal(fromStorage.code, 1);
		assert.ok(fromStorage.err[0]!.includes(named), fromStorage.err[0]);
		const fromStorageOnly = await cli(
			ws,
			[
				"fork",
				"--json",
				"--from-chain",
				"c1",
				"--from-storage",
				cloud,
				"--chain",
				"c2",
				"--storage",
				ws.storageUrl,
				"--into",
				join(ws.root, "fork3"),
			],
			{ env },
		);
		assert.equal(fromStorageOnly.code, 1);
		assert.equal((json(fromStorageOnly).error as { code: string }).code, "credentials-missing");

		const fromCredentialOnly = await cli(
			ws,
			[
				"fork",
				"--from-chain",
				"c1",
				"--from-credential-file",
				missing,
				"--chain",
				"c2",
				"--storage",
				cloud,
				"--into",
				join(ws.root, "fork4"),
			],
			{ env },
		);
		assert.equal(fromCredentialOnly.code, 2);
		assert.deepEqual(fromCredentialOnly.out, []);
		assert.ok(
			fromCredentialOnly.err[0]!.includes("--from-credential-file needs --from-storage <url>"),
			fromCredentialOnly.err[0],
		);

		const rollbackJson = await cli(
			ws,
			["rollback", "--json", "--chain", "c1", "--generation", "1", "--storage", cloud, "--credential-file", missing],
			{
				env: { ...env, ATOMIC_SNAPSHOTS: "1" },
			},
		);
		assert.equal(rollbackJson.code, 1);
		assert.deepEqual(rollbackJson.err, []);
		assert.equal((json(rollbackJson).error as { code: string }).code, "credentials-missing");
	});

	test("save passes its chain, base and mount helper flags, and takes no engine option", async () => {
		const ws = newWorkspace("atomic-cli-save-flags-", { forMountHelper: true });
		const flagged = await startMountHelper(ws, "flagged");
		const ambient = await startMountHelper(ws, "ambient");
		const env = {
			...ws.env,
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER: ambient.path,
		};
		const a = await initWorktree(ws, ws.cwd, "c1", ambient);
		// Setting the worktree up attached it through the ambient helper; nothing after that may reach it.
		const ambientSetUp = ambient.ops.length;

		// Atomic picks how a save finds changed blocks: no option chooses it.
		for (const flag of ["--engine", "--snapshots-engine"]) {
			const removed = await cli(ws, ["save", flag, "content"], { env });
			assert.deepEqual(
				removed,
				{ code: 2, out: [], err: [usageError(`Unknown option for "${APP_NAME} snapshots save": ${flag}.`)] },
				flag,
			);
		}

		writeImageBlock(a.imagePath, 4096 * 2, 0x61);
		const viaFlag = await cli(ws, ["save", "--json", "--mount-helper", flagged.path], { env });
		assert.equal(viaFlag.code, 0, viaFlag.out.join("\n"));
		writeImageBlock(a.imagePath, 4096 * 3, 0x62);
		const viaLongFlag = await cli(ws, ["save", "--json", "--mount-helper", flagged.path], { env });
		assert.equal(viaLongFlag.code, 0, viaLongFlag.out.join("\n"));
		assert.equal(json(viaLongFlag).generation, 2);
		assert.deepEqual(
			flagged.ops.filter((op) => op === "checkpoint"),
			["checkpoint", "checkpoint"],
		);
		assert.deepEqual(ambient.ops.slice(ambientSetUp), []);

		writeImageBlock(a.imagePath, 4096 * 6, 0x65);
		const plainEngine = await cli(ws, ["save", "--mount-helper", flagged.path], { env });
		assert.equal(plainEngine.code, 0, plainEngine.err.join("\n"));
		assert.match(
			plainEngine.out[0]!,
			exactly(
				`saved \\S+ on chain c1 generation 3 \\((content|metadata-only|clone-base)(: this file system can't report which blocks changed, so Atomic compared them all)?\\), ${SIZE} uploaded; restore elsewhere with: ${escapeRegExp(APP_NAME)} snapshots restore --chain c1 --into <empty-folder>`,
			),
		);

		const refused = await cli(ws, ["save", "--new-chain", "--chain", "c1"], { env });
		assert.equal(refused.code, 1);
		assert.ok(refused.err[0]!.startsWith("Error (chain-conflict): "), refused.err[0]);
		assert.ok(refused.err[0]!.includes("already has a live head"), refused.err[0]);

		writeImageBlock(a.imagePath, 4096 * 4, 0x63);
		const missingBase = await cli(ws, ["save", "--base-image", join(ws.root, "no-such-base.img")], { env });
		assert.equal(missingBase.code, 1);
		assert.deepEqual(missingBase.out, []);
		const unknownBase = await cli(ws, ["save", "--base", "base-unknown"], { env });
		assert.equal(unknownBase.code, 1);

		const head = json<{ generations: unknown[] }>(await cli(ws, ["list", "--json"], { env }));
		assert.equal(head.generations.length, 3);

		const otherChain = await cli(ws, ["save", "--json", "--chain", "c7", "--new-chain"], { env });
		assert.equal(otherChain.code, 0, otherChain.out.join("\n"));
		assert.equal(json(otherChain).chain, "c7");
		assert.equal(json(otherChain).generation, 1);

		writeImageBlock(a.imagePath, 4096 * 5, 0x64);
		const minted = await cli(ws, ["save", "--json", "--new-chain"], { env });
		assert.equal(minted.code, 0, minted.out.join("\n"));
		assert.match(String(json(minted).chain), /^chain-[0-9a-f]{16}$/u);
		assert.equal(json(minted).generation, 1);
	});

	test("restore, rollback and fork pass their location, image, expectation, storage and helper flags", async () => {
		const ws = newWorkspace("atomic-cli-wake-flags-", { forMountHelper: true });
		const flagged = await startMountHelper(ws, "flagged");
		const ambient = await startMountHelper(ws, "ambient");
		const saveEnv = {
			...ws.env,
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER: ambient.path,
		};
		const env = { ...ws.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_MOUNT_HELPER: ambient.path };
		const a = await initWorktree(ws, ws.cwd, "c1", ambient);
		const ids: string[] = [];
		for (let generation = 1; generation <= 11; generation++) {
			writeImageBlock(a.imagePath, 4096 * generation, generation);
			const saved = await cli(ws, ["save", "--json"], { env: saveEnv });
			assert.equal(saved.code, 0, saved.out.join("\n"));
			ids.push(json<{ snapshotId: string }>(saved).snapshotId);
		}
		ambient.clear();

		const intoB = ws.worktree("wt-b");
		const imageB = join(ws.helperImageDir, "b.img");
		const restored = await cli(
			ws,
			[
				"host",
				"restore",
				"--json",
				"--chain",
				"c1",
				"--into",
				intoB,
				"--image",
				imageB,
				"--expect",
				'{"digest":"d1"}',
				"--mount-helper",
				flagged.path,
				"--verify-base",
				"--storage",
				ws.storageUrl,
			],
			{ env },
		);
		assert.equal(restored.code, 0, restored.out.join("\n"));
		assert.equal(json(restored).status, "restored");
		assert.equal(json(restored).imagePath, imageB);
		const attachB = flagged.requests.find((request) => request.op === "attach");
		assert.deepEqual(attachB, {
			op: "attach",
			imageId: "b",
			slot: "wt-b",
			generation: 11,
			record: { digest: "d1" },
			chain: "c1",
		});
		assert.deepEqual(ambient.ops, []);

		const intoC = ws.worktree("wt-c");
		const older = await cli(
			ws,
			[
				"host",
				"restore",
				"--chain",
				"c1",
				"--generation",
				"10",
				"--into",
				intoC,
				"--expect",
				'{"digest":"d10"}',
				"--mount-helper",
				flagged.path,
				"--storage",
				ws.storageUrl,
			],
			{ env },
		);
		assert.equal(older.code, 0, older.err.join("\n"));
		assert.match(
			older.out[0]!,
			exactly(
				`Restored \\S+ \\(chain \\S+, generation 12, skipping the unacknowledged head generation 11, base ${a.baseId}\\) in ${MS}: Atomic (made a quick copy of the base image|copied the whole base image \\(this file system has no quick copy\\)) and applied ${SIZE} of changes\\.`,
			),
		);
		assert.deepEqual(flagged.requests.filter((request) => request.op === "attach").at(-1)?.record, { digest: "d10" });
		assert.deepEqual(ambient.ops, []);

		const intoD = ws.worktree("wt-d");
		const bySnapshot = await cli(
			ws,
			[
				"rollback",
				"--json",
				"--chain",
				"c1",
				"--snapshot",
				ids[4]!,
				"--into",
				intoD,
				"--mount-helper",
				flagged.path,
				"--storage",
				ws.storageUrl,
			],
			{ env },
		);
		assert.equal(bySnapshot.code, 0, bySnapshot.out.join("\n"));
		assert.equal(json(bySnapshot).generation, 13);
		assert.equal(json(bySnapshot).skippedUnacknowledged, 12);

		const atHead = await cli(
			ws,
			[
				"rollback",
				"--chain",
				"c1",
				"--generation",
				"13",
				"--into",
				intoD,
				"--mount-helper",
				flagged.path,
				"--storage",
				ws.storageUrl,
			],
			{ env },
		);
		// Nothing records the files in a helper's slot, so a rollback into one Atomic set up refuses and names --force.
		assert.deepEqual(atHead, {
			code: 1,
			out: [],
			err: [
				`Error (chain-conflict): "${intoD}" holds a worktree of chain "c1" that Atomic set up, and Atomic can't tell whether it has unsaved changes: it keeps no record of the files in a mount helper's slot, and the helper may keep them in a copy of the image. Nothing was restored. To keep any changes, save them first (\`atomic snapshots save --worktree ${intoD} --mount-helper ${flagged.path} --storage ${ws.storageUrl}\`, or \`atomic snapshots fork --new-chain --worktree ${intoD} --mount-helper ${flagged.path} --storage ${ws.storageUrl}\` when the chain's head has moved on); then, or right away to discard them, restore generation 13 with \`atomic snapshots rollback --chain c1 --generation 13 --into ${intoD} --mount-helper ${flagged.path} --storage ${ws.storageUrl} --force\`.`,
			],
		});

		const imageE = join(ws.helperImageDir, "e.img");
		const intoE = ws.worktree("wt-e");
		const rolled = await cli(
			ws,
			[
				"host",
				"rollback",
				"--json",
				"--chain",
				"c1",
				"--generation",
				"10",
				"--into",
				intoE,
				"--image",
				imageE,
				"--expect",
				'["x"]',
				"--mount-helper",
				flagged.path,
				"--verify-base",
				"--storage",
				ws.storageUrl,
			],
			{ env },
		);
		assert.equal(rolled.code, 0, rolled.out.join("\n"));
		assert.equal(json(rolled).imagePath, imageE);
		assert.equal(json(rolled).generation, 14);
		const attachE = flagged.requests.filter((request) => request.op === "attach").at(-1);
		assert.equal(attachE?.slot, "wt-e");
		assert.equal(attachE?.generation, 10);
		assert.deepEqual(attachE?.record, ["x"]);
		assert.deepEqual(ambient.ops, []);

		const intoF = ws.worktree("wt-f");
		const imageF = join(ws.helperImageDir, "f.img");
		const forked = await cli(
			ws,
			[
				"fork",
				"--json",
				"--from-chain",
				"c1",
				"--snapshot",
				ids[1]!,
				"--chain",
				"c2",
				"--into",
				intoF,
				"--image",
				imageF,
				"--mount-helper",
				flagged.path,
				"--verify-base",
				"--storage",
				ws.storageUrl,
				"--from-storage",
				ws.storageUrl,
			],
			{ env },
		);
		assert.equal(forked.code, 0, forked.out.join("\n"));
		const forkReport = json<{
			chain: string;
			forkedFrom: { snapshotId: string; generation: number };
			restored?: { imagePath?: string };
		}>(forked);
		assert.equal(forkReport.chain, "c2");
		assert.equal(forkReport.forkedFrom.snapshotId, ids[1]);
		assert.equal(forkReport.forkedFrom.generation, 2);
		assert.ok(existsSync(imageF), "the fork is materialized at the requested image path");
		assert.ok(flagged.requests.some((request) => request.op === "attach" && request.slot === "wt-f"));
		assert.deepEqual(ambient.ops, []);

		const intoF2 = ws.worktree("wt-f2");
		const forkedByGeneration = await cli(
			ws,
			[
				"fork",
				"--json",
				"--from-chain",
				"c1",
				"--generation",
				"10",
				"--chain",
				"c5",
				"--into",
				intoF2,
				"--mount-helper",
				flagged.path,
				"--storage",
				ws.storageUrl,
			],
			{ env },
		);
		assert.equal(forkedByGeneration.code, 0, forkedByGeneration.out.join("\n"));
		assert.equal(json<{ forkedFrom: { generation: number } }>(forkedByGeneration).forkedFrom.generation, 10);

		for (const target of ["x1", "1x"]) {
			const unknown = await cli(
				ws,
				[
					"rollback",
					"--chain",
					"c1",
					"--snapshot",
					target,
					"--into",
					intoD,
					"--mount-helper",
					flagged.path,
					"--storage",
					ws.storageUrl,
				],
				{
					env,
				},
			);
			assert.equal(unknown.code, 1, target);
			assert.ok(unknown.err[0]!.includes(target), unknown.err[0]);
			assert.ok(!unknown.err[0]!.includes("NaN"), unknown.err[0]);
		}

		const forkFailure = await cli(
			ws,
			["restore", "--from-chain", "never-saved", "--new-chain", "--storage", ws.storageUrl],
			{
				cwd: ws.worktree("wt-h"),
				env,
			},
		);
		assert.deepEqual(forkFailure, {
			code: 1,
			out: [],
			err: ['Error (base-unavailable): Source chain "never-saved" has no snapshots to fork.'],
		});
		const forkFailureJson = await cli(
			ws,
			["restore", "--json", "--from-chain", "never-saved", "--new-chain", "--storage", ws.storageUrl],
			{
				cwd: ws.worktree("wt-h"),
				env,
			},
		);
		assert.equal(forkFailureJson.code, 1);
		assert.deepEqual(forkFailureJson.err, []);
		assert.equal(
			(json(forkFailureJson).error as { message: string }).message,
			'Source chain "never-saved" has no snapshots to fork.',
		);

		const intoG = ws.worktree("wt-g");
		const imageG = join(ws.helperImageDir, "g.img");
		const forkedByRestore = await cli(
			ws,
			[
				"restore",
				"--json",
				"--from-chain",
				"c2",
				"--new-chain",
				"--generation",
				"1",
				"--chain",
				"c3",
				"--into",
				intoG,
				"--image",
				imageG,
				"--mount-helper",
				flagged.path,
				"--verify-base",
				"--storage",
				ws.storageUrl,
			],
			{ env },
		);
		assert.equal(forkedByRestore.code, 0, forkedByRestore.out.join("\n"));
		assert.equal(json(forkedByRestore).chain, "c3");
		assert.ok(existsSync(imageG));
		assert.equal(flagged.requests.filter((request) => request.op === "attach").at(-1)?.imageId, "g");

		const newChain = await cli(ws, ["fork", "--new-chain", "--chain", "c4", "--storage", ws.storageUrl], {
			env: saveEnv,
		});
		assert.equal(newChain.code, 0, newChain.err.join("\n"));
		assert.match(
			newChain.out[0]!,
			exactly(
				`Saved this worktree's current files(, edits since generation \\d+ of chain \\S+ included,)? as generation 1 of the new chain c4 \\(\\S+ in ${MS}\\)\\. This worktree now saves to c4; restore it elsewhere with: atomic snapshots restore --chain c4 --into <empty-folder>`,
			),
		);
		const c4 = json<{ generations: { generation: number }[] }>(
			await cli(ws, ["list", "--json", "--chain", "c4", "--storage", ws.storageUrl], { env }),
		);
		assert.deepEqual(
			c4.generations.map((g) => g.generation),
			[1],
		);
	});

	test("base create records the repository it was built from, and ensure refuses a file path where a base id belongs", async () => {
		const ws = newWorkspace("atomic-cli-base-flags-");
		const env = { ...ws.env };
		const source = join(ws.root, "source.img");
		writeSparseImage(source);
		const created = await cli(
			ws,
			[
				"base",
				"create",
				"--json",
				"--source-image",
				source,
				"--repo",
				"https://example.com/acme/app.git",
				"--storage",
				ws.storageUrl,
			],
			{ env },
		);
		assert.equal(created.code, 0, created.out.join("\n"));
		const base = json<{ base: { baseId: string; repoUrl?: string } }>(created).base;
		assert.equal(base.repoUrl, "https://example.com/acme/app.git");

		const downloaded = await cli(ws, ["host", "ensure", base.baseId, "--storage", ws.storageUrl], {
			env: { ...env, ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: join(ws.root, "fresh") },
		});
		assert.equal(downloaded.code, 0, downloaded.err.join("\n"));
		assert.match(downloaded.out[0]!, exactly(`ensured base ${base.baseId} \\(downloaded\\) at .+`));

		const notABaseId = join(ws.root, "not-a-base-id.img");
		writeSparseImage(notABaseId);
		writeImageBlock(notABaseId, 4096 * 7, 0x7a);
		const filePath = await cli(ws, ["host", "ensure", notABaseId, "--storage", ws.storageUrl], { env });
		assert.equal(filePath.code, 1);
		assert.deepEqual(filePath.out, []);
	});

	test("head says plainly when nothing is saved yet, whether files changed since init, and when a worktree is behind", async () => {
		const plain = newWorkspace("atomic-cli-state-plain-");
		const plainEnv = { ...plain.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_STORAGE: plain.storageUrl };
		const p = await initWorktree(plain, plain.cwd, "c1");
		assert.deepEqual(await cli(plain, ["head"], { env: plainEnv }), {
			code: 0,
			out: [
				`head: nothing saved yet (chain c1), and nothing to save: this worktree still holds base ${p.baseId} as \`atomic snapshots init\` set it up.`,
			],
			err: [],
		});
		// An edit, as a mounted worktree takes it: a file changes in the folder and its blocks in the image. The in-process
		// controller doesn't back the folder with the image, so the test makes both changes.
		writeFileSync(join(plain.cwd, "edited.txt"), "edited\n");
		writeImageBlock(p.imagePath, 4096 * 2, 0x71);
		assert.deepEqual(await cli(plain, ["head"], { env: plainEnv }), {
			code: 1,
			out: [
				`head: unsaved (chain c1, nothing saved yet): files changed since \`atomic snapshots init\` set this worktree up from base ${p.baseId}. Run \`atomic snapshots save\` to save them as generation 1.`,
			],
			err: [],
		});

		// Under a mount helper nothing records the slot's files, so head never claims the worktree is saved.
		const ws = newWorkspace("atomic-cli-state-", { forMountHelper: true });
		const helper = await startMountHelper(ws);
		const env = {
			...ws.env,
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path,
		};
		const a = await initWorktree(ws, ws.cwd, "c1", helper);
		const unknown = (stored: string) => ({
			code: 1,
			out: [
				`head: unknown (chain c1, ${stored}): Atomic keeps no record of the files in a mount helper's slot, so it can't tell whether this worktree changed. Save it to be sure.`,
			],
			err: [],
		});
		assert.deepEqual(await cli(ws, ["head"], { env }), unknown("nothing saved yet"));

		writeImageBlock(a.imagePath, 4096 * 2, 0x71);
		assert.equal((await cli(ws, ["save"], { env })).code, 0);
		assert.deepEqual(await cli(ws, ["head"], { env }), unknown("store head gen 1"));
		const cwdB = ws.worktree("wt-b");
		const restored = await cli(ws, ["restore", "--json", "--chain", "c1"], { cwd: cwdB, env });
		writeImageBlock(json<{ imagePath: string }>(restored).imagePath, 4096 * 5, 0x72);
		assert.equal((await cli(ws, ["save"], { cwd: cwdB, env })).code, 0);

		assert.deepEqual(await cli(ws, ["head"], { env }), {
			code: 1,
			out: ["head: unsaved (chain c1, store head gen 2)"],
			err: [],
		});

		// A worktree saved while mounted (plain built-in marker with savedWhileMounted: true) and then unmounted outside a
		// release save prints head: unknown with both recovery commands scoped to the target worktree, chain, and caller
		// flags, even when run from an outside folder with no configured default storage and a path with spaces/apostrophe.
		const unmountedWs = newWorkspace("atomic-cli-head-unmounted-");
		const targetWorktree = join(unmountedWs.root, "work tree's dir");
		mkdirSync(targetWorktree, { recursive: true });
		const outsideDir = join(unmountedWs.root, "outside");
		mkdirSync(outsideDir, { recursive: true });
		const credFile = join(outsideDir, "creds.json");
		const baseCredFile = join(outsideDir, "base-creds.json");
		writeFileSync(credFile, "{}\n");
		writeFileSync(baseCredFile, "{}\n");
		const baseStoreDir = join(unmountedWs.root, "base-store");
		mkdirSync(baseStoreDir, { recursive: true });
		const baseStoreUrl = pathToFileURL(baseStoreDir).toString();
		// Configure no default storage or snapshots.on in settings or env; every setting comes from CLI flags.
		const bareEnv = {
			...unmountedWs.env,
			ATOMIC_SNAPSHOTS_IMAGE_DIR: unmountedWs.imageDir,
			ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: unmountedWs.baseCacheDir,
		};
		const u = await initWorktree(unmountedWs, targetWorktree, "lookup");
		writeImageBlock(u.imagePath, 4096 * 2, 0x74);
		const saved = await saveSnapshot({
			cwd: targetWorktree,
			chain: "lookup",
			snapshots: {
				on: true,
				storage: unmountedWs.storageUrl,
				baseCacheDir: unmountedWs.baseCacheDir,
				imageDir: unmountedWs.imageDir,
				mountController: createMockMount().controller,
			},
			agentDir: unmountedWs.agentDir,
			env: {},
		});
		assert.equal(saved.saved, true);
		writeImageBlock(u.imagePath, 4096 * 3, 0x75);

		const headArgs = [
			"head",
			"--worktree",
			targetWorktree,
			"--snapshots",
			"--chain",
			"lookup",
			"--storage",
			unmountedWs.storageUrl,
			"--credential-file",
			"creds.json",
			"--base-storage",
			baseStoreUrl,
			"--base-credential-file",
			"base-creds.json",
		];
		const expectedShared = [
			"--snapshots",
			"--chain",
			"lookup",
			"--storage",
			unmountedWs.storageUrl,
			"--credential-file",
			credFile,
			"--base-storage",
			baseStoreUrl,
			"--base-credential-file",
			baseCredFile,
		];
		const expectedRestore = `atomic snapshots restore ${[...expectedShared, "--into", targetWorktree]
			.map((w) => quoteShellWord(w))
			.join(" ")}`;
		const expectedSave = `atomic snapshots save ${[...expectedShared, "--worktree", targetWorktree]
			.map((w) => quoteShellWord(w))
			.join(" ")}`;
		const expectedMessage =
			"The worktree image was unmounted since the last save (by `umount`, detaching, a restart, or a crash), which rewrites part of it, so Atomic can't tell whether its files changed. " +
			`Mount it again with \`${expectedRestore}\` and run \`${expectedSave}\`, which stores only what changed.`;

		const unmountedText = await cli(unmountedWs, headArgs, { cwd: outsideDir, env: bareEnv });
		assert.equal(unmountedText.code, 1);
		assert.equal(unmountedText.err.length, 0);
		assert.equal(unmountedText.out[0], `head: unknown (chain lookup, store head gen 1): ${expectedMessage}`);

		const unmountedJson = await cli(unmountedWs, [...headArgs, "--json"], { cwd: outsideDir, env: bareEnv });
		assert.equal(unmountedJson.code, 1);
		const parsedUnmounted = json<{
			saved: boolean;
			omitted: { reason: string; message?: string }[];
			changedPaths: string[];
			changedCount: number;
		}>(unmountedJson);
		assert.equal(parsedUnmounted.saved, false);
		assert.deepEqual(parsedUnmounted.changedPaths, []);
		assert.equal(parsedUnmounted.changedCount, 0);
		assert.deepEqual(parsedUnmounted.omitted, [{ reason: "unverified", message: expectedMessage }]);

		// When ATOMIC_SNAPSHOTS_SETTINGS_SOURCES excludes flags, ignored CLI overrides (including sensitive-looking
		// URLs that were never validated) must never be echoed into text or JSON recovery commands.
		const envOnlyEnv = {
			...bareEnv,
			ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env",
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_STORAGE: unmountedWs.storageUrl,
			ATOMIC_SNAPSHOTS_CHAIN: "lookup",
		};
		const ignoredUrl = "https://user:topsecret@example.com/store?sig=LEAKME";
		const ignoredBaseUrl = "https://user:basesecret@example.com/bases?sig=BASELEAK";
		const envOnlyArgs = [
			"head",
			"--worktree",
			targetWorktree,
			"--snapshots",
			"--storage",
			ignoredUrl,
			"--credential-file",
			"creds.json",
			"--base-storage",
			ignoredBaseUrl,
			"--base-credential-file",
			"base-creds.json",
		];
		const envOnlyText = await cli(unmountedWs, envOnlyArgs, { cwd: outsideDir, env: envOnlyEnv });
		assert.equal(envOnlyText.code, 1);
		assert.equal(envOnlyText.err.length, 0);
		const envOnlyOut = envOnlyText.out.join("\n");
		assert.match(
			envOnlyOut,
			/^head: unknown \(chain lookup, store head gen 1\): The worktree image was unmounted since the last save/u,
		);
		for (const secret of [
			ignoredUrl,
			ignoredBaseUrl,
			"topsecret",
			"basesecret",
			"LEAKME",
			"BASELEAK",
			"--storage",
			"--base-storage",
			"--credential-file",
			"--base-credential-file",
			"--snapshots",
		]) {
			assert.ok(!envOnlyOut.includes(secret), `text leaked ${secret}: ${envOnlyOut}`);
		}
		const envOnlyJson = await cli(unmountedWs, [...envOnlyArgs, "--json"], { cwd: outsideDir, env: envOnlyEnv });
		assert.equal(envOnlyJson.code, 1);
		const envOnlyJsonRaw = envOnlyJson.out.join("\n");
		for (const secret of [
			ignoredUrl,
			ignoredBaseUrl,
			"topsecret",
			"basesecret",
			"LEAKME",
			"BASELEAK",
			"--storage",
			"--base-storage",
			"--credential-file",
			"--base-credential-file",
			"--snapshots",
		]) {
			assert.ok(!envOnlyJsonRaw.includes(secret), `json leaked ${secret}: ${envOnlyJsonRaw}`);
		}
		const parsedEnvOnly = json<{ saved: boolean; omitted: { reason: string; message?: string }[] }>(envOnlyJson);
		assert.equal(parsedEnvOnly.saved, false);
		assert.equal(parsedEnvOnly.omitted[0]?.reason, "unverified");
	});

	test("head never says saved for a folder that init, restore or a save didn't set up, and exits 1 with no chain", async () => {
		const ws = newWorkspace("atomic-cli-head-not-set-up-");
		const env = { ...ws.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl };
		const fresh = ws.worktree("never-set-up");
		mkdirSync(fresh, { recursive: true });
		writeFileSync(join(fresh, "notes.txt"), "never set up\n");
		const notSetUp = (stored: string) => ({
			code: 1,
			out: [`head: unknown (chain c1, ${stored}): ${WORKTREE_NOT_SET_UP}`],
			err: [],
		});
		assert.deepEqual(await cli(ws, ["head", "--chain", "c1"], { cwd: fresh, env }), notSetUp("nothing saved yet"));
		const nothingStored = await cli(ws, ["head", "--json", "--chain", "c1"], { cwd: fresh, env });
		assert.equal(nothingStored.code, 1);
		assert.deepEqual(json(nothingStored), {
			saved: false,
			snapshotId: null,
			chain: "c1",
			omitted: [{ reason: "unverified", message: WORKTREE_NOT_SET_UP }],
			changedPaths: [],
			changedCount: 0,
		});

		// A chain with a stored head, saved from a worktree a mount helper set up; the folder head checks is another one.
		const hw = newWorkspace("atomic-cli-head-not-set-up-stored-", { forMountHelper: true });
		const helper = await startMountHelper(hw);
		const helperEnv = {
			...hw.env,
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_STORAGE: hw.storageUrl,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path,
		};
		const a = await initWorktree(hw, hw.cwd, "c1", helper);
		writeImageBlock(a.imagePath, 4096 * 2, 0x73);
		assert.equal((await cli(hw, ["save"], { env: helperEnv })).code, 0);
		const elsewhere = hw.worktree("never-set-up");
		mkdirSync(elsewhere, { recursive: true });
		assert.deepEqual(
			await cli(hw, ["head", "--chain", "c1"], {
				cwd: elsewhere,
				env: { ...hw.env, ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_STORAGE: hw.storageUrl },
			}),
			notSetUp("store head gen 1"),
		);

		// A worktree set up on chain c1 says nothing about another chain a --chain override asks for.
		const c1 = await initWorktree(ws, ws.cwd, "c1");
		assert.equal((await cli(ws, ["head"], { env })).code, 0);
		assert.deepEqual(await cli(ws, ["head", "--chain", "c2"], { env }), {
			code: 1,
			out: [`head: unknown (chain c2, nothing saved yet): ${WORKTREE_NOT_SET_UP}`],
			err: [],
		});
		assert.ok(existsSync(c1.imagePath));

		const noChain = await cli(ws, ["head"], { cwd: fresh, env });
		assert.equal(noChain.code, 1);
		assert.match(
			noChain.out[0]!,
			/^head: unknown \(no snapshot chain\): This checkout has no snapshot chain yet\. Pass --chain <id>/u,
		);
		const noChainJson = json<{ saved: boolean; chain: string; error: { code: string } }>(
			await cli(ws, ["head", "--json"], { cwd: fresh, env }),
		);
		assert.equal(noChainJson.saved, false);
		assert.equal(noChainJson.chain, "");
		assert.equal(noChainJson.error.code, "no-chain");

		const off = await cli(ws, ["head", "--no-snapshots"], { cwd: fresh, env });
		assert.deepEqual(off, {
			code: 1,
			out: [
				"head: unknown (no snapshot chain): Snapshots are turned off. Enable them with `atomic snapshots on --storage <url>`.",
			],
			err: [],
		});
	});

	test("status prints the filesystem probe it ran, and on refuses a leftover enabled setting without storage", async () => {
		const ws = newWorkspace("atomic-cli-status-probe-");
		const sdk = await snapshotStatus({ cwd: ws.cwd, agentDir: ws.agentDir, env: {} });
		const result = await cli(ws, ["status", "--json"], { env: {} });
		const payload = json(result);
		assert.equal(payload.availableEngine, sdk.availableEngine);
		assert.equal(payload.fsType, sdk.fsType);
		const text = await cli(ws, ["status"], { env: {} });
		const probe = sdk.availableEngine
			? ` | Engine: ${sdk.availableEngine} (on ${sdk.fsType ?? "this file system"})`
			: "";
		assert.equal(text.out[2], `Image format: ${platformImageFormat()}${probe} | Compression: zstd`);

		writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify({ snapshots: { enabled: true } }));
		const refused = await cli(ws, ["on"], { env: {} });
		assert.equal(refused.code, 1);
		assert.match(refused.err[0]!, /^Snapshots weren't turned on/);
		assert.deepEqual(readSettings(join(ws.agentDir, "settings.json")).snapshots, { enabled: true });
	});
});

describe("atomic snapshots output defaults and storage housekeeping", () => {
	test("without output callbacks the command prints to the console", async () => {
		const ws = newWorkspace("atomic-cli-console-");
		const logged = vi.spyOn(console, "log").mockImplementation(() => {});
		const errored = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			assert.equal(await runSnapshotsCommand(["--help"], { cwd: ws.cwd, agentDir: ws.agentDir, env: {} }), 0);
			assert.equal(logged.mock.calls.length, 1);
			assert.ok(String(logged.mock.calls[0]![0]).startsWith("Usage:"));
			assert.equal(await runSnapshotsCommand(["frobnicate"], { cwd: ws.cwd, agentDir: ws.agentDir, env: {} }), 2);
			assert.deepEqual(errored.mock.calls, [[usageError('Unknown snapshots subcommand "frobnicate".')]]);
		} finally {
			logged.mockRestore();
			errored.mockRestore();
		}
	});

	test("status --check reports what the read-through cache holds", async () => {
		const ws = newWorkspace("atomic-cli-cache-stats-");
		const cacheDir = join(ws.root, "cache");
		writeFileSync(
			join(ws.agentDir, "settings.json"),
			JSON.stringify({ snapshots: { cacheDir, cacheMaxBytes: 1024 * 1024 } }),
		);
		const checked = await cli(ws, ["status", "--check", "--json", "--storage", ws.storageUrl], { env: {} });
		assert.equal(checked.code, 0, checked.out.join("\n"));
		const cache = json<{ cache: { dir: string; files: number; bytes: number; maxBytes: number } }>(checked).cache;
		assert.equal(cache.dir, cacheDir);
		assert.equal(cache.maxBytes, 1024 * 1024);
		assert.equal(typeof cache.files, "number");
		assert.equal(typeof cache.bytes, "number");

		const text = await cli(ws, ["status", "--storage", ws.storageUrl], { env: {} });
		assert.ok(text.out.includes(`Read-through cache: ${cacheDir} (limit 1 MiB)`), text.out.join("\n"));
	});

	test("cleanup deletes nothing and exits 3 while another cleanup holds the storage lock", async () => {
		const ws = newWorkspace("atomic-cli-cleanup-busy-");
		const store = await openSnapshotObjectStore({ url: ws.storageUrl });
		const now = Date.now();
		const lock = new TextEncoder().encode(
			JSON.stringify({
				version: 1,
				gcId: "00000000-0000-4000-8000-000000000000",
				createdAt: new Date(now).toISOString(),
				expiresAt: new Date(now + 3_600_000).toISOString(),
			}),
		);
		await store.putIfAbsent(gcLockObjectKey("00000000-0000-4000-8000-000000000000"), lock, {
			sha256: sha256Bytes(lock),
			size: lock.byteLength,
		});
		await store.close();

		assert.deepEqual(await cli(ws, ["cleanup", "--storage", ws.storageUrl], { env: {} }), {
			code: 3,
			out: [
				`No snapshot data was deleted by this run: another cleanup holds the lock on ${ws.storageUrl}. ` +
					"Run this command again after it finishes.",
			],
			err: [],
		});
		const asJson = await cli(ws, ["cleanup", "--json", "--storage", ws.storageUrl], { env: {} });
		assert.equal(asJson.code, 3);
		assert.equal(json(asJson).status, "skipped");
		assert.equal(json(asJson).skipReason, "another-cleanup-running");
		assert.deepEqual(json(asJson).deleted, []);
	});
});

describe("a host save stopped by SIGTERM", () => {
	test("releases the mount helper's checkpoint, reports aborted, and exits 143", async () => {
		const ws = newWorkspace("atomic-cli-stop-", { forMountHelper: true });
		const helper = await startMountHelper(ws);
		const a = await initWorktree(ws, ws.cwd, "c1", helper);
		writeImageBlock(a.imagePath, 4096 * 3, 3);
		const signals = new EventEmitter();
		const lines: string[] = [];
		const code = await runSnapshotsCommand(
			["host", "save", "--json-events", "--mount-helper", helper.path, "--storage", ws.storageUrl],
			{
				cwd: ws.cwd,
				agentDir: ws.agentDir,
				env: { ...ws.env, ATOMIC_SNAPSHOTS: "1" },
				signals,
				stdout: (line) => {
					lines.push(line);
					if (line.includes("checkpoint-captured")) signals.emit("SIGTERM", "SIGTERM");
				},
				stderr: (line) => lines.push(line),
			},
		);
		assert.equal(code, 143, lines.join("\n"));
		const result = JSON.parse(lines.at(-1)!) as { type: string; saved: boolean; error: { code: string } };
		assert.deepEqual([result.type, result.saved, result.error.code], ["result", false, "aborted"]);
		assert.deepEqual(helper.ops, ["attach", "checkpoint", "release"]);
		assert.deepEqual(
			readdirSync(ws.root).filter((name) => name.includes(".helper-")),
			[],
		);
	});
});
