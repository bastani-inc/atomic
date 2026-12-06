import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { quoteShellWord } from "../../packages/coding-agent/src/utils/shell-word.ts";

// A storage flag is checked as a URL, so it must name an absolute folder on this platform (with a drive on Windows).
const STORE = pathToFileURL(resolve("/srv/store")).href;

const stubs = vi.hoisted(() => ({
	report: undefined as unknown,
	statusCalls: [] as unknown[],
	marker: undefined as unknown,
	probe: undefined as unknown,
	probeError: undefined as Error | undefined,
	opened: [] as unknown[],
	closed: 0,
	closeError: undefined as Error | undefined,
	mount: undefined as unknown,
	mountCalls: [] as unknown[],
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...actual,
		snapshotStatusInternal: async (options: unknown) => {
			stubs.statusCalls.push(options);
			return stubs.report;
		},
		readChainMarker: async () => stubs.marker,
	};
});

vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.js", () => ({
	checkSnapshotMounting: async (options: unknown) => {
		stubs.mountCalls.push(options);
		return stubs.mount;
	},
}));

vi.mock("../../packages/coding-agent/src/core/snapshot-storage/index.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshot-storage/index.js")>();
	return {
		...actual,
		openSnapshotObjectStore: async (options: unknown) => {
			stubs.opened.push(options);
			return {
				close: async () => {
					stubs.closed += 1;
					if (stubs.closeError !== undefined) throw stubs.closeError;
				},
			};
		},
		probeSnapshotStorage: async () => {
			if (stubs.probeError !== undefined) throw stubs.probeError;
			return stubs.probe;
		},
	};
});

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");
const { SnapshotStoreError } = await import("../../packages/coding-agent/src/core/snapshot-storage/index.js");

const NOT_A_WORKTREE =
	"This folder: not a snapshot worktree, so nothing here is saved. To make one, prepare a base with `atomic snapshots base create --repo <url>`, then run `atomic snapshots init --base <baseId> --worktree <empty-folder>` and `cd` into that folder.";
const RUN_CHECK =
	"Run `atomic snapshots status --check` to test that Atomic can reach and write to this storage and mount worktree images here.";
const GIB = 1024 * 1024 * 1024;

const OFF_REPORT = {
	on: false,
	active: false,
	source: "default",
	imageFormat: "raw",
	turnEndSupported: false,
};

describe("atomic snapshots status prints each part of the report", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "atomic-status-report-"));
		cwd = join(root, "work");
		agentDir = join(root, "agent");
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		stubs.report = undefined;
		stubs.statusCalls.length = 0;
		stubs.marker = undefined;
		stubs.probe = undefined;
		stubs.probeError = undefined;
		stubs.opened.length = 0;
		stubs.closed = 0;
		stubs.closeError = undefined;
		stubs.mount = undefined;
		stubs.mountCalls.length = 0;
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	const status = async (args: readonly string[] = [], env: NodeJS.ProcessEnv = {}) => {
		const out: string[] = [];
		const err: string[] = [];
		const code = await runSnapshotsCommand(["status", ...args], {
			cwd,
			agentDir,
			env,
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
		});
		return { code, out, err };
	};

	it("a plain folder with snapshots off: off, no storage, the image format, and how to make a worktree", async () => {
		stubs.report = OFF_REPORT;
		assert.deepEqual(await status(), {
			code: 0,
			out: ["Snapshots: off (default)", "Snapshot storage: not configured", "Image format: raw", NOT_A_WORKTREE],
			err: [],
		});
		assert.deepEqual(stubs.statusCalls, [{ cwd, agentDir, env: {}, cli: {} }]);
		assert.deepEqual([stubs.opened.length, stubs.mountCalls.length], [0, 0]);
	});

	it("every line of an active worktree's report, each with its source", async () => {
		stubs.marker = { chain: "chain-1" };
		stubs.report = {
			on: true,
			active: true,
			source: "global",
			storage: "file:///srv/store",
			storageType: "local",
			storageSource: "env",
			baseStorage: "file:///srv/bases",
			baseStorageType: "local",
			baseStorageSource: "cli",
			chain: "chain-1",
			chainSource: "cli",
			availableEngine: "clone-base",
			fsType: "xfs",
			imageFormat: "raw",
			compression: "zstd",
			imageSizeBytes: 16 * GIB,
			imageSizeBytesSource: "global",
			maxDiffBytes: GIB,
			maxDiffBytesSource: "env",
			turnEndSupported: true,
			quickCopyNote: "Quick copies: off on this file system.",
			mountHelper: "/usr/local/bin/mount-helper",
			behind: {
				localGeneration: 2,
				headGeneration: 4,
				headSnapshotId: "snap-4",
				headUpdatedAt: "2026-12-06T10:00:00.000Z",
			},
			removedSettings: [{ key: "snapshots.legacy", source: "global", message: "Removed in 0.11." }],
			last: {
				snapshotId: "snap-2",
				savedAt: "2026-12-06T09:00:00.000Z",
				generation: 2,
				baseId: "base-1",
				engine: "clone-base",
			},
			notMounted: { imagePath: "/img", chain: "chain-1", message: "the image isn't mounted here." },
			credential: { type: "sas", source: "file" },
			imageDir: join(root, "images"),
		};
		assert.deepEqual(await status(), {
			code: 0,
			out: [
				"Snapshots: on (global settings: " + join(agentDir, "settings.json") + ")",
				"Snapshot storage: file:///srv/store (local, from environment variable)",
				"Base storage: file:///srv/bases (local, from CLI flag)",
				"Image format: raw | Engine: clone-base (on xfs) | Compression: zstd",
				"Limits: imageSizeBytes 16 GiB (global settings: " +
					join(agentDir, "settings.json") +
					"), maxDiffBytes 1 GiB (environment variable)",
				"Turn-end snapshots: on (after each turn that writes files, and after a reply that runs no tool unless an earlier turn of that reply saved)",
				"Quick copies: off on this file system.",
				"Mount helper: /usr/local/bin/mount-helper",
				`Warning: this worktree is behind the store head (local generation 2, store head generation 4 updated 2026-12-06T10:00:00.000Z). Run \`atomic snapshots restore --chain chain-1 --into ${quoteShellWord(cwd)}\` to pull the newer head, or \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(cwd)}\` to keep local work separately.`,
				"Removed setting (snapshots.legacy, global): Removed in 0.11.",
				"Last snapshot: snap-2 (generation 2, engine clone-base, base base-1, saved 2026-12-06T09:00:00.000Z)",
				"Chain: chain-1 (CLI flag)",
				"This folder: the image isn't mounted here.",
				"Credential: sas (from file)",
				RUN_CHECK,
			],
			err: [],
		});
	});

	it("leaves out what the report doesn't give, and names the default where no source is given", async () => {
		stubs.marker = { chain: "chain-1" };
		stubs.report = {
			on: true,
			active: true,
			source: "env",
			storage: "file:///srv/store",
			storageType: "local",
			chain: "chain-1",
			chainSource: "default",
			availableEngine: "content",
			imageFormat: "raw",
			imageSizeBytes: 16 * GIB,
			turnEndSupported: false,
			turnEndNote: "Turn-end snapshots are off on this file system: saves happen when the session ends.",
			last: { snapshotId: "snap-1", savedAt: "2026-12-06T08:00:00.000Z", generation: 1 },
			imageDir: join(root, "images"),
		};
		assert.deepEqual((await status()).out, [
			"Snapshots: on (environment variable)",
			"Snapshot storage: file:///srv/store (local, from default)",
			"Image format: raw | Engine: content (on this file system)",
			"Turn-end snapshots: off on this file system: saves happen when the session ends.",
			"Last snapshot: snap-1 (generation 1, saved 2026-12-06T08:00:00.000Z)",
			"Chain: chain-1 (this worktree's saved chain; restore elsewhere with --chain chain-1)",
			RUN_CHECK,
		]);

		stubs.report = {
			...(stubs.report as object),
			chainSource: undefined,
			turnEndNote: undefined,
			imageSizeBytes: undefined,
			maxDiffBytes: GIB,
		};
		const out = (await status()).out;
		assert.ok(out.includes("Turn-end snapshots: off"), out.join("\n"));
		assert.ok(
			out.includes("Chain: chain-1 (this worktree's saved chain; restore elsewhere with --chain chain-1)"),
			out.join("\n"),
		);
		assert.ok(!out.some((line) => line.startsWith("Limits:")), out.join("\n"));
	});

	it("says turned on but not saving, and why, for each kind of storage problem", async () => {
		const requested = (state: string) =>
			`Requested: on (environment variable) · Storage: ${state} · Snapshots: off, nothing is being saved`;
		const base = { ...OFF_REPORT, on: true, active: false, source: "env" };
		for (const [configError, state] of [
			[undefined, "not configured"],
			[{ code: "no-storage", message: "No storage is set." }, "not configured"],
			[{ code: "access-denied", message: "The storage refused." }, "not writable"],
			[{ code: "bad-storage-url", message: "That isn't a storage URL." }, "invalid (bad-storage-url)"],
		] as const) {
			stubs.report = { ...base, ...(configError !== undefined ? { configError } : {}) };
			const { code, out } = await status();
			assert.equal(code, 0);
			assert.deepEqual(
				out.slice(0, configError !== undefined ? 2 : 1),
				[requested(state), ...(configError !== undefined ? [configError.message] : [])],
				state,
			);
			assert.ok(!out.includes(RUN_CHECK), out.join("\n"));
		}
	});

	it("says a 0.10 snapshots.enabled is ignored only while snapshots are off", async () => {
		const removedSettings = [{ key: "snapshots.enabled", source: "global", message: "Use snapshots.on instead." }];
		stubs.report = { ...OFF_REPORT, removedSettings };
		assert.equal(
			(await status()).out[0],
			"Requested: off (snapshots.enabled from Atomic 0.10 is ignored) · Snapshots: off",
		);
		stubs.report = { ...OFF_REPORT, removedSettings: [{ ...removedSettings[0], key: "snapshots.other" }] };
		assert.equal((await status()).out[0], "Snapshots: off (default)");
	});

	it("--check reports the storage and mount checks and exits 1 only when one fails", async () => {
		stubs.report = {
			...OFF_REPORT,
			on: true,
			active: true,
			source: "cli",
			storage: "file:///srv/store",
			storageType: "local",
			imageDir: join(root, "images"),
		};
		stubs.probe = { ok: true, latencyMs: 12, message: "wrote and read the check record" };
		stubs.mount = { ok: true, ms: 3, message: "mounted a test image" };
		const storage = ["--storage", STORE];
		const ok = await status(["--check", ...storage]);
		assert.equal(ok.code, 0);
		assert.deepEqual(ok.err, [
			`Checking that this machine can mount a worktree image in "${join(root, "images")}"${process.platform === "win32" ? " (about 10 seconds on Windows)" : ""}...`,
		]);
		assert.deepEqual(ok.out.slice(-3), [
			"Storage check: ok (12 ms) - wrote and read the check record",
			"Mount check: ok (3 ms) - mounted a test image",
			"Check: ok",
		]);
		assert.ok(!ok.out.includes(RUN_CHECK), ok.out.join("\n"));
		assert.deepEqual(stubs.mountCalls, [{ imageDir: join(root, "images") }]);
		assert.equal(stubs.closed, 1);

		stubs.mount = { ok: false, ms: 4, message: "couldn't mount it" };
		const mountFails = await status(["--check", ...storage]);
		assert.deepEqual(
			[mountFails.code, mountFails.out.slice(-2)],
			[1, ["Mount check: failed (4 ms) - couldn't mount it", "Check: failed"]],
		);

		stubs.mount = { ok: null, ms: 0, message: "a mount helper mounts the images on the host" };
		stubs.report = { ...(stubs.report as object), mountHelper: "/usr/local/bin/mount-helper" };
		stubs.mountCalls.length = 0;
		const helper = await status(["--check", ...storage]);
		assert.deepEqual(
			[helper.code, helper.err, helper.out.slice(-2)],
			[
				0,
				[],
				["Mount check: a mount helper mounts the images on the host", "Check: storage ok; mounting not checked"],
			],
		);
		assert.deepEqual(stubs.mountCalls, [
			{ imageDir: join(root, "images"), mountHelper: "/usr/local/bin/mount-helper" },
		]);

		stubs.probe = { ok: false, latencyMs: 7, message: "the storage didn't answer", errorCode: "unreachable" };
		const unreachable = await status(["--check", ...storage]);
		assert.equal(unreachable.code, 1);
		assert.equal(
			unreachable.out[0],
			"Requested: on (CLI flag) · Storage: unreachable · Snapshots: not saving until the storage answers",
		);
		assert.deepEqual(unreachable.out.slice(-3), [
			"Storage check: failed (7 ms) - the storage didn't answer",
			"Mount check: a mount helper mounts the images on the host",
			"Check: failed",
		]);

		stubs.probe = { ok: false, latencyMs: 7, message: "the storage failed", errorCode: "throttled" };
		assert.equal(
			(await status(["--check", ...storage])).out[0],
			"Requested: on (CLI flag) · Storage: failing (throttled) · Snapshots: not saving until the storage answers",
		);

		stubs.probe = {
			ok: false,
			latencyMs: 7,
			message: "The storage refused the credential.",
			errorCode: "access-denied",
		};
		const refused = await status(["--check", ...storage]);
		assert.equal(refused.code, 1);
		assert.deepEqual(refused.out.slice(0, 3), [
			"Requested: on (CLI flag) · Storage: not writable · Snapshots: off, nothing is being saved",
			"Snapshot storage: file:///srv/store (local, from default)",
			"The storage refused the credential.",
		]);
	});

	it("--check names a storage check that throws, and exits 1", async () => {
		stubs.report = { ...OFF_REPORT, on: true, active: true, source: "cli", storage: "file:///srv/store" };
		stubs.probeError = new SnapshotStoreError({
			code: "unreachable",
			storageUrl: "file:///srv/store",
			operation: "writeProbe",
			summary: "The storage didn't answer",
			hint: "Check the network.",
			retryable: true,
		});
		const result = await status(["--check", "--storage", STORE]);
		assert.equal(result.code, 1);
		assert.deepEqual(result.err, [`Check failed: ${stubs.probeError.message}`]);
		assert.equal(
			result.out[0],
			"Requested: on (CLI flag) · Storage: unreachable · Snapshots: not saving until the storage answers",
		);
		assert.deepEqual(result.out.slice(-1), ["Check: failed"]);
		assert.equal(stubs.closed, 1);
	});

	it("--check when the settings don't resolve: fails with the report's reason, or says they don't resolve", async () => {
		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ snapshots: { imageSizeBytes: "big" } }));
		const configError = { code: "invalid-setting", message: "snapshots.imageSizeBytes isn't a whole number." };
		stubs.report = { ...OFF_REPORT, on: true, active: false, source: "global", configError };
		const explained = await status(["--check"]);
		assert.equal(explained.code, 1);
		assert.deepEqual(explained.err, ["Check failed: snapshots.imageSizeBytes isn't a whole number."]);
		assert.equal(stubs.opened.length, 0);

		stubs.report = { ...OFF_REPORT, on: true, active: false, source: "global" };
		assert.deepEqual((await status(["--check"])).err, ["Check failed: Snapshot settings do not resolve"]);
	});

	it("names the default source for each setting the report gives without one, and reads a note's own wording", async () => {
		stubs.marker = { chain: "chain-1" };
		stubs.report = {
			...OFF_REPORT,
			on: true,
			active: true,
			source: "cli",
			baseStorage: "file:///srv/bases",
			baseStorageType: "local",
			imageSizeBytes: 16 * GIB,
			maxDiffBytes: GIB,
			turnEndNote: "Note: Turn-end snapshots are off here.",
			imageDir: join(root, "images"),
		};
		const { out } = await status();
		assert.ok(out.includes("Base storage: file:///srv/bases (local, from default)"), out.join("\n"));
		assert.ok(out.includes("Limits: imageSizeBytes 16 GiB (default), maxDiffBytes 1 GiB (default)"), out.join("\n"));
		assert.ok(out.includes("Turn-end snapshots: Note: Turn-end snapshots are off here."), out.join("\n"));
	});

	it("prints the read-through cache settings resolve to, even with snapshots on and no storage", async () => {
		const cacheDir = join(root, "cache");
		await writeFile(
			join(agentDir, "settings.json"),
			JSON.stringify({ snapshots: { on: true, cacheDir, cacheMaxBytes: 2 * 1024 * 1024 } }),
		);
		stubs.report = { ...OFF_REPORT, on: true, active: false, source: "global" };
		const { out } = await status();
		assert.equal(out.at(-1), `Read-through cache: ${cacheDir} (limit 2 MiB)`, out.join("\n"));
		assert.deepEqual((JSON.parse((await status(["--json"])).out.join("\n")) as { cache: unknown }).cache, {
			dir: cacheDir,
			maxBytes: 2 * 1024 * 1024,
		});

		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ snapshots: { imageSizeBytes: "big" } }));
		const unresolved = await status(["--json"]);
		assert.deepEqual(unresolved.err, []);
		assert.equal((JSON.parse(unresolved.out.join("\n")) as { cache: unknown }).cache, null);
	});

	it("--check on snapshots that are off reports the check, not a request to turn them on", async () => {
		stubs.report = { ...OFF_REPORT, storage: "file:///srv/store", storageType: "local" };
		stubs.probe = { ok: false, latencyMs: 2, message: "the storage didn't answer", errorCode: "unreachable" };
		const result = await status(["--check", "--storage", STORE]);
		assert.equal(result.code, 1);
		assert.equal(result.out[0], "Snapshots: off (default)");
	});

	it("--check without an image folder checks only the storage, and says mounting wasn't checked", async () => {
		stubs.report = { ...OFF_REPORT, on: true, active: true, source: "cli", storage: "file:///srv/store" };
		stubs.probe = { ok: true, latencyMs: 5, message: "wrote and read the check record" };
		const result = await status(["--check", "--storage", STORE]);
		assert.deepEqual(
			[result.code, result.err, result.out[0], result.out.slice(-2)],
			[
				0,
				[],
				"Snapshots: on (CLI flag)",
				["Storage check: ok (5 ms) - wrote and read the check record", "Check: storage ok; mounting not checked"],
			],
		);
		assert.equal(stubs.mountCalls.length, 0);
	});

	it("--check fails when closing the storage fails after a good write and read, or snapshots are on but not saving", async () => {
		stubs.report = { ...OFF_REPORT, on: true, active: true, source: "cli", storage: "file:///srv/store" };
		stubs.probe = { ok: true, latencyMs: 5, message: "wrote and read the check record" };
		stubs.closeError = new Error("the connection didn't close");
		const closeFails = await status(["--check", "--storage", STORE]);
		assert.deepEqual(
			[closeFails.code, closeFails.err, closeFails.out.slice(-2)],
			[
				1,
				["Check failed: the connection didn't close"],
				["Storage check: ok (5 ms) - wrote and read the check record", "Check: failed"],
			],
		);

		stubs.closeError = undefined;
		stubs.report = {
			...OFF_REPORT,
			on: true,
			active: false,
			source: "cli",
			configError: { code: "no-storage", message: "No storage is set." },
		};
		const notSaving = await status(["--check", "--storage", STORE]);
		assert.deepEqual(
			[notSaving.code, notSaving.err, notSaving.out.at(-1)],
			[1, [], "Check: storage ok; mounting not checked"],
		);
	});

	it("--worktree runs in that folder, and path options keep naming files in the folder it ran in", async () => {
		stubs.report = OFF_REPORT;
		await status(["--worktree", "wt", "--credential-file", "cred-", "--chain", "c1"]);
		assert.deepEqual(stubs.statusCalls, [
			{
				cwd: join(cwd, "wt"),
				agentDir,
				env: {},
				cli: { credentialFile: join(cwd, "cred-"), chain: "c1" },
			},
		]);
	});

	it("--json prints every report key, missing ones as null, with the check results", async () => {
		stubs.report = { ...OFF_REPORT, imageDir: join(root, "images") };
		stubs.probe = { ok: true, latencyMs: 1, message: "ok" };
		stubs.mount = { ok: true, ms: 2, message: "mounted" };
		const result = await status(["--json", "--check", "--storage", STORE]);
		assert.deepEqual(result.err, []);
		const json = JSON.parse(result.out.join("\n")) as Record<string, unknown>;
		assert.deepEqual(json, {
			on: false,
			active: false,
			source: "default",
			configError: null,
			storage: null,
			storageType: null,
			storageSource: null,
			baseStorage: null,
			baseStorageType: null,
			baseStorageSource: null,
			chain: null,
			chainSource: null,
			availableEngine: null,
			fsType: null,
			imageFormat: "raw",
			imageSizeBytes: null,
			imageSizeBytesSource: null,
			maxDiffBytes: null,
			maxDiffBytesSource: null,
			chunkSizeBytes: null,
			chunkSizeBytesSource: null,
			compression: null,
			compressionSource: null,
			keepGenerations: null,
			keepGenerationsSource: null,
			baseCacheDir: null,
			imageDir: join(root, "images"),
			mountHelper: null,
			turnEndSupported: false,
			turnEndNote: null,
			quickCopy: null,
			quickCopyNote: null,
			behind: null,
			removedSettings: null,
			credential: null,
			last: null,
			imageInOtherFolder: null,
			notMounted: null,
			worktree: false,
			cache: null,
			check: { ok: true, latencyMs: 1, message: "ok" },
			checkError: null,
			mountCheck: { ok: true, ms: 2, message: "mounted" },
			leftoverCopies: [],
		});
	});
});
