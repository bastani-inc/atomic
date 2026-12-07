/**
 * A command that SIGTERM or SIGINT stops reports `aborted`, even when the step it was in then fails with an error of
 * its own, or finishes: what stopped the run is the stop.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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
	const stoppedThenFails = async () => {
		stubs.stop?.();
		throw new Error("The storage read failed.");
	};
	return {
		...actual,
		fetchSnapshotBase: stoppedThenFails,
		initSnapshotWorktreeInternal: stoppedThenFails,
	};
});

vi.mock("../../packages/coding-agent/src/core/snapshot-storage/index.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshot-storage/index.js")>();
	const step = (name: string) => async () => {
		stubs.stop?.();
		const after = stubs.after[name];
		if (after instanceof Error) throw after;
		return after;
	};
	return {
		...actual,
		openSnapshotObjectStore: async () => ({ url: "az://acct/container/stop-reports", close: async () => undefined }),
		probeSnapshotStorage: step("probe"),
		collectSnapshotStoreGarbage: step("collect"),
	};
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

	const run = async (args: readonly string[]) => {
		const listeners: ((signal: "SIGTERM" | "SIGINT") => void)[] = [];
		stubs.stop = () => {
			for (const listener of listeners) listener("SIGTERM");
		};
		const out: string[] = [];
		const err: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd: root,
			agentDir: join(root, "agent"),
			env: { ATOMIC_SNAPSHOTS_STORAGE: STORAGE },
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

	it("while collect fails or finishes reports the stop, not the failure's own advice or the result", async () => {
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
