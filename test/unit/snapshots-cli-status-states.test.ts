import assert from "node:assert/strict";
import {
	closeSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import {
	registerSnapshotObjectStoreProvider,
	SnapshotStoreError,
	type SnapshotStoreErrorCode,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	type SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { chainMarkerPath, resolveWorktreeStateDir } from "../../packages/coding-agent/src/core/snapshots/markers.js";

/** These tests mount nothing: the mount check `--check` runs always passes. */
vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.ts", () => ({
	checkSnapshotMounting: async (options: { readonly imageDir: string }) => ({
		ok: true,
		ms: 2,
		message: `Made, mounted and detached a test disk image in "${options.imageDir}".`,
	}),
}));

const IMAGE_BYTES = 16 * 1024 * 1024;
const tempDirs: string[] = [];
const unregister: (() => void)[] = [];

afterEach(() => {
	while (unregister.length > 0) unregister.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Workspace {
	readonly root: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly storeDir: string;
	readonly storageUrl: string;
	readonly imageDir: string;
	readonly baseCacheDir: string;
	readonly env: NodeJS.ProcessEnv;
}

function newWorkspace(prefix: string): Workspace {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "wt-a");
	const storeDir = join(root, "store");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	mkdirSync(storeDir, { recursive: true });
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
		env: { ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir, ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir },
	};
}

interface CliResult {
	readonly code: number;
	readonly out: string[];
	readonly err: string[];
}

async function cli(ws: Workspace, args: readonly string[], env: NodeJS.ProcessEnv = ws.env): Promise<CliResult> {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runSnapshotsCommand(args, {
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		env,
		stdout: (line) => out.push(line),
		stderr: (line) => err.push(line),
	});
	return { code, out, err };
}

/** File storage whose write check fails with `code`, as a store that refuses or can't be reached does. */
function storageThatFailsWith(code: SnapshotStoreErrorCode, summary: string): void {
	unregister.push(
		registerSnapshotObjectStoreProvider("file", (parsed) => {
			const local = new LocalSnapshotObjectStore(
				(parsed as { readonly rootDir: string }).rootDir,
				parsed.canonicalUrl,
			);
			const refuse = async (): Promise<never> => {
				throw new SnapshotStoreError({
					code,
					storageUrl: local.url,
					operation: "writeProbe",
					summary,
					hint: "Check the storage.",
					retryable: false,
				});
			};
			return {
				storageType: local.storageType,
				url: local.url,
				putIfAbsent: refuse,
				head: (k, o) => local.head(k, o),
				get: (k, o) => local.get(k, o),
				getToFile: (k, d, o) => local.getToFile(k, d, o),
				listPage: (p, o) => local.listPage(p, o),
				list: (p, o) => local.list(p, o),
				deleteMany: (k, o) => local.deleteMany(k, o),
				touch: (k, o) => local.touch(k, o),
				getHead: (c, o) => local.getHead(c, o),
				compareAndSwapHead: (c, n, o) => local.compareAndSwapHead(c, n, o),
				writeProbe: refuse,
				close: () => local.close(),
			};
		}),
	);
}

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

/** Initializes `ws.cwd` as a worktree on a freshly prepared base without naming a chain, and returns the chain init made. */
async function initWorktreeWithoutChain(ws: Workspace): Promise<string> {
	const snapshots = {
		on: true,
		storage: ws.storageUrl,
		imageDir: ws.imageDir,
		baseCacheDir: ws.baseCacheDir,
		imageSizeBytes: IMAGE_BYTES,
		mountController: inProcessMountController(),
	};
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		snapshots,
		agentDir: ws.agentDir,
		env: {},
	});
	const init = await initSnapshotWorktree({
		cwd: ws.cwd,
		baseId: prepared.base.baseId,
		snapshots,
		agentDir: ws.agentDir,
		env: {},
	});
	return init.chain;
}

const NOT_A_WORKTREE =
	"This folder: not a snapshot worktree, so nothing here is saved. To make one, prepare a base with `atomic snapshots base create --repo <url>`, then run `atomic snapshots init --base <baseId> --worktree <empty-folder>` and `cd` into that folder.";
const RUN_CHECK =
	"Run `atomic snapshots status --check` to test that Atomic can reach and write to this storage and mount worktree images here.";

describe("atomic snapshots status says what was asked for and why nothing is saved", () => {
	test("turned on without storage: says storage isn't configured, prints no storage line, then the fix", async () => {
		const ws = newWorkspace("atomic-status-on-no-storage-");
		const result = await cli(ws, ["status"], { ...ws.env, ATOMIC_SNAPSHOTS: "1" });
		assert.equal(result.code, 0);
		assert.deepEqual(result.err, []);
		assert.equal(
			result.out[0],
			"Requested: on (environment variable) · Storage: not configured · Snapshots: off, nothing is being saved",
		);
		assert.ok(
			result.out[1]!.startsWith(
				"Snapshots are turned on by ATOMIC_SNAPSHOTS, but no snapshot storage is set, so no snapshots are being saved (no-storage). Set an az://, s3://, gs://, or file:// URL with ATOMIC_SNAPSHOTS_STORAGE=<url>.",
			),
			result.out[1],
		);
		assert.ok(!result.out.some((line) => line.startsWith("Snapshot storage:")), result.out.join("\n"));
		assert.ok(!result.out.includes(RUN_CHECK), "nothing to check while snapshots are off");
	});

	test("turned on with a storage value that isn't a storage URL: says it's invalid with its code", async () => {
		const ws = newWorkspace("atomic-status-on-bad-url-");
		const result = await cli(ws, ["status", "--snapshots", "--storage", "postgres://db.example/x"]);
		assert.equal(result.code, 0);
		assert.equal(
			result.out[0],
			"Requested: on (CLI flag) · Storage: invalid (bad-storage-url) · Snapshots: off, nothing is being saved",
		);
		assert.ok(!result.out.some((line) => line.startsWith("Snapshot storage:")), result.out.join("\n"));
		assert.ok(result.out[1]!.includes("(bad-storage-url)"), result.out[1]);
	});

	test("--check on storage that refuses writes says it's not writable and that nothing is saved", async () => {
		const ws = newWorkspace("atomic-status-not-writable-");
		storageThatFailsWith("access-denied", "Writing the test object was denied");
		const result = await cli(ws, ["status", "--check", "--snapshots", "--storage", ws.storageUrl]);
		assert.equal(result.code, 1);
		assert.equal(
			result.out[0],
			"Requested: on (CLI flag) · Storage: not writable · Snapshots: off, nothing is being saved",
		);
		assert.equal(result.out.at(-1), "Check: failed");
		const asJson = await cli(ws, ["status", "--check", "--json", "--snapshots", "--storage", ws.storageUrl]);
		assert.equal(asJson.code, 1);
		const payload = JSON.parse(asJson.out.join("\n")) as { active: boolean; configError: { code: string } };
		assert.equal(payload.active, false);
		assert.equal(payload.configError.code, "access-denied");
	});

	test("--check on storage that doesn't answer says it's unreachable, and on one that fails otherwise names the code", async () => {
		const ws = newWorkspace("atomic-status-unreachable-");
		storageThatFailsWith("unreachable", "The storage did not answer");
		const unreachable = await cli(ws, ["status", "--check", "--snapshots", "--storage", ws.storageUrl]);
		assert.equal(unreachable.code, 1);
		assert.equal(
			unreachable.out[0],
			"Requested: on (CLI flag) · Storage: unreachable · Snapshots: not saving until the storage answers",
		);
		assert.ok(
			unreachable.out.includes(`Snapshot storage: ${ws.storageUrl} (local, from CLI flag)`),
			unreachable.out.join("\n"),
		);
		assert.ok(!unreachable.out.includes(RUN_CHECK), unreachable.out.join("\n"));

		unregister.pop()!();
		storageThatFailsWith("throttled", "The storage is throttling requests");
		const throttled = await cli(ws, ["status", "--check", "--snapshots", "--storage", ws.storageUrl]);
		assert.equal(throttled.code, 1);
		assert.equal(
			throttled.out[0],
			"Requested: on (CLI flag) · Storage: failing (throttled) · Snapshots: not saving until the storage answers",
		);
	});

	test("settings.json's 0.10 enabled switch is reported as ignored when nothing else turns snapshots on", async () => {
		const ws = newWorkspace("atomic-status-legacy-enabled-");
		writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify({ snapshots: { enabled: true } }));
		const result = await cli(ws, ["status"]);
		assert.equal(result.code, 0);
		assert.equal(result.out[0], "Requested: off (snapshots.enabled from Atomic 0.10 is ignored) · Snapshots: off");

		const turnedOn = await cli(ws, ["status", "--snapshots", "--storage", ws.storageUrl]);
		assert.equal(turnedOn.out[0], "Snapshots: on (CLI flag)", "another layer that turns them on wins");
	});
});

describe("atomic snapshots status lists each setting with where it came from", () => {
	test("names the base storage and its source, and leaves the line out when there is none", async () => {
		const ws = newWorkspace("atomic-status-base-storage-");
		const baseUrl = pathToFileURL(join(ws.root, "bases-store")).toString();
		const fromFlag = await cli(ws, ["status", "--base-storage", baseUrl]);
		assert.equal(fromFlag.code, 0);
		assert.ok(fromFlag.out.includes(`Base storage: ${baseUrl} (local, from CLI flag)`), fromFlag.out.join("\n"));

		writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify({ snapshots: { baseStorage: baseUrl } }));
		const fromSettings = await cli(ws, ["status"]);
		assert.ok(
			fromSettings.out.includes(
				`Base storage: ${baseUrl} (local, from global settings: ${join(ws.agentDir, "settings.json")})`,
			),
			fromSettings.out.join("\n"),
		);

		const none = await cli(newWorkspace("atomic-status-no-base-storage-"), ["status"], {});
		assert.ok(!none.out.some((line) => line.startsWith("Base storage:")), none.out.join("\n"));
	});

	test("a setting that doesn't resolve is reported without stopping the rest of the report", async () => {
		const ws = newWorkspace("atomic-status-bad-engine-");
		writeFileSync(
			join(ws.agentDir, "settings.json"),
			JSON.stringify({ snapshots: { on: true, storage: "s3://bucket/prefix", engine: "fast" } }),
		);
		const result = await cli(ws, ["status"]);
		assert.equal(result.code, 0);
		assert.deepEqual(result.err, []);
		assert.ok(
			result.out.includes(
				'Invalid snapshots.engine value "fast" (invalid-setting). Set snapshots.engine to one of: auto, metadata-only, or content.',
			),
			result.out.join("\n"),
		);
		assert.ok(!result.out.some((line) => line.startsWith("Read-through cache:")), result.out.join("\n"));
		assert.ok(result.out.includes(NOT_A_WORKTREE), result.out.join("\n"));
	});

	test("when snapshots are active, says how to check the storage, and not when --check already ran", async () => {
		const ws = newWorkspace("atomic-status-active-hint-");
		const active = await cli(ws, ["status", "--snapshots", "--storage", ws.storageUrl]);
		assert.equal(active.code, 0);
		assert.equal(active.out.at(-1), RUN_CHECK);
		assert.equal(active.out.filter((line) => line === RUN_CHECK).length, 1);

		const checked = await cli(ws, ["status", "--check", "--snapshots", "--storage", ws.storageUrl]);
		assert.equal(checked.code, 0, checked.out.join("\n"));
		assert.ok(!checked.out.includes(RUN_CHECK), checked.out.join("\n"));
		assert.equal(checked.out.at(-1), "Check: ok");

		const off = await cli(ws, ["status", "--storage", ws.storageUrl]);
		assert.ok(!off.out.includes(RUN_CHECK), "snapshots off: nothing is saved, so nothing to check");
	});
});

describe("atomic snapshots status in a worktree", () => {
	test("names the chain init gave the worktree, and gives no turn-end line while snapshots are off", async () => {
		const ws = newWorkspace("atomic-status-worktree-chain-");
		const chain = await initWorktreeWithoutChain(ws);
		const off = await cli(ws, ["status"]);
		assert.equal(off.code, 0, off.err.join("\n"));
		assert.ok(
			off.out.includes(`Chain: ${chain} (this worktree's saved chain; restore elsewhere with --chain ${chain})`),
			off.out.join("\n"),
		);
		assert.ok(!off.out.some((line) => line.startsWith("Turn-end snapshots")), off.out.join("\n"));
		assert.ok(!off.out.includes(NOT_A_WORKTREE), off.out.join("\n"));
		assert.equal(
			(JSON.parse((await cli(ws, ["status", "--json"])).out.join("\n")) as { worktree: boolean }).worktree,
			true,
		);

		const on = await cli(ws, ["status", "--snapshots", "--storage", ws.storageUrl]);
		assert.equal(on.out.filter((line) => line.startsWith("Turn-end snapshots")).length, 1, on.out.join("\n"));
		assert.ok(!on.out.includes(NOT_A_WORKTREE), on.out.join("\n"));
	});

	test("a hand-edited worktree record that names no chain says there's none yet and how to give one, unless one is given", async () => {
		const ws = newWorkspace("atomic-status-worktree-no-chain-");
		await initWorktreeWithoutChain(ws);
		const { stateDir } = await resolveWorktreeStateDir(ws.imageDir, ws.cwd);
		const markerPath = chainMarkerPath(stateDir);
		const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { chain: string };
		writeFileSync(markerPath, JSON.stringify({ ...marker, chain: "" }));

		const none = await cli(ws, ["status"]);
		assert.equal(none.code, 0, none.err.join("\n"));
		assert.deepEqual(
			none.out.filter((line) => line.startsWith("Chain:")),
			["Chain: none yet (made on the first save, or pass --chain <chain-id> / ATOMIC_SNAPSHOTS_CHAIN)"],
		);
		assert.ok(!none.out.includes(NOT_A_WORKTREE), none.out.join("\n"));

		const given = await cli(ws, ["status"], { ...ws.env, ATOMIC_SNAPSHOTS_CHAIN: "chain-from-env" });
		assert.equal(given.code, 0, given.err.join("\n"));
		assert.deepEqual(
			given.out.filter((line) => line.startsWith("Chain:")),
			["Chain: chain-from-env (environment variable)"],
		);

		const plain = newWorkspace("atomic-status-plain-folder-no-chain-");
		const folder = await cli(plain, ["status"]);
		assert.ok(!folder.out.some((line) => line.startsWith("Chain:")), folder.out.join("\n"));
		assert.ok(folder.out.includes(NOT_A_WORKTREE), folder.out.join("\n"));
	});
});
