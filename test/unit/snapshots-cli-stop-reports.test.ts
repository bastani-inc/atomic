/**
 * A command that SIGTERM or SIGINT stops reports `aborted`, even when the step it was in then fails with an error of
 * its own, or finishes: what stopped the run is the stop.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
	stop: undefined as (() => void) | undefined,
	/** What each stood-in step does once it has stopped the run: throw this error, or return this value. */
	after: {} as Record<string, unknown>,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	/** Stops the run, then fails, or finishes with what the test set in `stubs.after` for this step. */
	const step = (name: string) => async () => {
		stubs.stop?.();
		const after = stubs.after[name] ?? new Error("The storage read failed.");
		if (after instanceof Error) throw after;
		return after;
	};
	return {
		...actual,
		fetchSnapshotBase: step("fetch"),
		initSnapshotWorktreeInternal: step("init"),
		listSnapshotGenerationsInternal: step("list"),
		snapshotHeadInternal: step("head"),
		prepareSnapshotBaseInternal: step("prepare"),
		ensureSnapshotBaseInternal: step("ensure"),
		checkpointSnapshotBase: step("checkpoint"),
		releaseSnapshotBaseCheckpoint: step("release"),
		publishSnapshotBaseFromHandle: step("publish"),
	};
});

vi.mock("../../packages/coding-agent/src/core/snapshot-storage/index.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshot-storage/index.js")>();
	const step = (name: string) => async () => {
		if (stubs.after.stopOnClose !== true) stubs.stop?.();
		const after = stubs.after[name];
		if (after instanceof Error) throw after;
		return after;
	};
	return {
		...actual,
		openSnapshotObjectStore: async () => ({
			url: "az://acct/container/stop-reports",
			close: async () => {
				if (stubs.after.stopOnClose === true) stubs.stop?.();
			},
		}),
		probeSnapshotStorage: step("probe"),
		collectSnapshotStoreGarbage: step("collect"),
	};
});

vi.mock("../../packages/coding-agent/src/core/snapshots/base-image.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/base-image.js")>();
	return {
		...actual,
		verifyLocalBaseCache: async () => {
			stubs.stop?.();
			return stubs.after.verify;
		},
	};
});

vi.mock("../../packages/coding-agent/src/core/settings-manager.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/settings-manager.js")>();
	const createAsync = actual.SettingsManager.createAsync.bind(actual.SettingsManager);
	/** The settings of a run, whose writes stop the run once they are flushed when the test asks for that. */
	const SettingsManager = new Proxy(actual.SettingsManager, {
		get(target, property, receiver) {
			if (property !== "createAsync") return Reflect.get(target, property, receiver);
			return async (...args: Parameters<typeof createAsync>) => {
				const manager = await createAsync(...args);
				const flush = manager.flush.bind(manager);
				manager.flush = async () => {
					await flush();
					if (stubs.after.stopOnFlush === true) stubs.stop?.();
				};
				return manager;
			};
		},
	});
	return { ...actual, SettingsManager };
});

vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.js", () => ({
	checkSnapshotMounting: async () => ({ ok: true, ms: 1, message: "mounted a test image" }),
}));

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");
const { SnapshotStoreError } = await import("../../packages/coding-agent/src/core/snapshot-storage/index.js");

const STOPPED =
	"Stopped by SIGTERM before it finished. Any checkpoint it held was released and nothing was reported as done; if it got as far as updating the chain head, `atomic snapshots head` shows it.";
const STOPPED_JSON = JSON.stringify({ error: { code: "aborted", message: STOPPED, retryable: true } }, null, 2);
const STORAGE = "az://acct/container/stop-reports";
const SHA = "a".repeat(64);

describe("a command stopped by a signal", () => {
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "atomic-stop-reports-"));
		stubs.after = {};
	});

	afterEach(async () => {
		stubs.stop = undefined;
		await rm(root, { recursive: true, force: true });
	});

	const run = async (args: readonly string[], env: NodeJS.ProcessEnv = {}) => {
		const listeners: ((signal: "SIGTERM" | "SIGINT") => void)[] = [];
		stubs.stop = () => {
			for (const listener of listeners) listener("SIGTERM");
		};
		const out: string[] = [];
		const err: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd: root,
			agentDir: join(root, "agent"),
			env: { ATOMIC_SNAPSHOTS_STORAGE: STORAGE, ...env },
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
			signals: { on: (_event, listener) => listeners.push(listener), off: () => undefined },
		});
		return { code, out, err };
	};

	it("while a host base fetch fails reports the stop, with --json too", async () => {
		const fetch = ["host", "fetch", "b1", "--output", join(root, "b1.img"), "--expect-raw-sha256", SHA];
		assert.deepEqual(await run(fetch), { code: 143, out: [], err: [`Error (aborted): ${STOPPED}`] });
		assert.deepEqual(await run([...fetch, "--json"]), { code: 143, out: [STOPPED_JSON], err: [] });
	});

	it("while init fails reports the stop", async () => {
		assert.deepEqual(await run(["init", "--base", "b1"]), {
			code: 143,
			out: [],
			err: [`Error (aborted): ${STOPPED}`],
		});
	});

	it("while collect fails, finishes, or closes the store reports the stop, not the failure's own advice or the result", async () => {
		stubs.after.collect = new SnapshotStoreError({
			code: "invalid-setting",
			storageUrl: STORAGE,
			operation: "collectGarbage",
			summary: "graceSeconds 10 is too short",
			hint: "Use a longer grace.",
			retryable: false,
		});
		assert.deepEqual(await run(["collect", "--grace", "10", "--json"]), { code: 143, out: [STOPPED_JSON], err: [] });
		stubs.after.collect = new SnapshotStoreError({
			code: "conditional-delete-unsupported",
			storageUrl: STORAGE,
			operation: "collectGarbage",
			summary: "Nothing was deleted",
			hint: "Pass --no-active-writers.",
			retryable: false,
		});
		assert.deepEqual(await run(["collect", "--json"]), { code: 143, out: [STOPPED_JSON], err: [] });
		stubs.after.collect = {
			status: "collected",
			dryRun: false,
			manifestsScanned: 1,
			headsScanned: 1,
			dataObjectsScanned: 1,
			liveObjects: 1,
			candidateObjects: [],
			deleted: [],
			skippedPrecondition: [],
			failed: [],
			bytesReclaimed: 0,
		};
		assert.deepEqual(await run(["collect"]), { code: 143, out: [], err: [`Error (aborted): ${STOPPED}`] });

		stubs.after.stopOnClose = true;
		assert.deepEqual(await run(["collect", "--dry-run", "--json"]), { code: 143, out: [STOPPED_JSON], err: [] });
	});

	it("after list, head or a host base fetch finishes reports the stop, not the result", async () => {
		stubs.after.list = { chain: "c1", generations: [] };
		assert.deepEqual(await run(["list", "--chain", "c1", "--json"]), { code: 143, out: [STOPPED_JSON], err: [] });
		stubs.after.head = { saved: true, chain: "c1", generation: 2, snapshotId: "s2" };
		assert.deepEqual(await run(["head", "--json"]), { code: 143, out: [STOPPED_JSON], err: [] });
		stubs.after.fetch = { alreadyPresent: false, base: { baseId: "b1" }, path: join(root, "b1.img") };
		const fetch = ["host", "fetch", "b1", "--output", join(root, "b1.img"), "--expect-raw-sha256", SHA];
		assert.deepEqual(await run(fetch), { code: 143, out: [], err: [`Error (aborted): ${STOPPED}`] });
	});

	it("after base create or a host base step finishes reports the stop, not the result", async () => {
		const base = { baseId: "b1" };
		stubs.after.prepare = { base, localBasePath: join(root, "b1.img"), reused: false };
		stubs.after.ensure = { base, localBasePath: join(root, "b1.img"), cacheHit: true };
		stubs.after.verify = { cached: 0, checked: 0, notDue: 0, evicted: [], failed: [] };
		stubs.after.release = { alreadyReleased: false };
		stubs.after.publish = { base };
		const handle = JSON.stringify({ handle: "h1" });
		const SEED_IMAGE = join(root, "seed.img");
		await writeFile(SEED_IMAGE, "image");
		for (const args of [
			["base", "create", "--repo", "https://example.com/r.git", "--json"],
			["host", "ensure", "b1", "--json"],
			["host", "seed", SEED_IMAGE, "--json"],
			["host", "verify", "--json"],
			["host", "release", "--handle", handle, "--json"],
			["host", "publish", "--handle", handle, "--json"],
		]) {
			assert.deepEqual(await run(args), { code: 143, out: [STOPPED_JSON], err: [] }, args.join(" "));
		}
	});

	it("after a host checkpoint finishes still gives its handle, which is the only way to release the copy", async () => {
		stubs.after.checkpoint = { handle: "h1" };
		assert.deepEqual(await run(["host", "checkpoint", "--image", join(root, "base.img"), "--json"]), {
			code: 143,
			out: [JSON.stringify({ handle: "h1" }, null, 2)],
			err: [],
		});
	});

	it("while off or storage saves the setting says it saved it, then reports the stop", async () => {
		stubs.after.stopOnFlush = true;
		assert.deepEqual(await run(["off"]), {
			code: 143,
			out: ["Snapshots turned off in global settings."],
			err: [`Error (aborted): ${STOPPED}`],
		});
		assert.deepEqual(await run(["storage", STORAGE]), {
			code: 143,
			out: [`Saved snapshot storage ${STORAGE} (azure) in global settings.`],
			err: [`Error (aborted): ${STOPPED}`],
		});
	});

	it("while on saves the setting says it saved it, then reports the stop, even when another setting doesn't resolve", async () => {
		stubs.after.stopOnFlush = true;
		assert.deepEqual(await run(["on", "--storage", STORAGE], { ATOMIC_SNAPSHOTS_COMPRESSION: "bogus" }), {
			code: 143,
			out: [`Saved snapshots on in global settings (storage: ${STORAGE}).`],
			err: [`Error (aborted): ${STOPPED}`],
		});
		assert.deepEqual(await run(["on", "--storage", STORAGE]), {
			code: 143,
			out: [`Snapshots turned on in global settings (storage: ${STORAGE}).`],
			err: [`Error (aborted): ${STOPPED}`],
		});
	});

	it("while status --check checks the storage reports the stop instead of the report", async () => {
		stubs.after.probe = new Error("The storage didn't answer.");
		assert.deepEqual(await run(["status", "--check", "--json"]), { code: 143, out: [STOPPED_JSON], err: [] });
	});

	it("while on checks the storage says it turned snapshots on, then reports the stop", async () => {
		stubs.after.probe = new Error("The storage didn't answer.");
		assert.deepEqual(await run(["on", "--storage", STORAGE]), {
			code: 143,
			out: [`Snapshots turned on in global settings (storage: ${STORAGE}).`],
			err: [`Error (aborted): ${STOPPED}`],
		});
	});
});
