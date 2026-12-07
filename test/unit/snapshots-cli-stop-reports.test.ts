/**
 * A command that SIGTERM or SIGINT stops reports `aborted`, even when the step it was in then fails with an error of
 * its own: what stopped the run is the stop.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({ stop: undefined as (() => void) | undefined }));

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

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");

const STOPPED =
	"Stopped by SIGTERM before it finished. Any checkpoint it held was released and nothing was reported as done; if it got as far as updating the chain head, `atomic snapshots head` shows it.";
const SHA = "a".repeat(64);

describe("a command stopped by a signal while its step fails", () => {
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "atomic-stop-reports-"));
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
			env: { ATOMIC_SNAPSHOTS_STORAGE: "az://acct/container/stop-reports" },
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
			signals: { on: (_event, listener) => listeners.push(listener), off: () => undefined },
		});
		return { code, out, err };
	};

	it("reports the stop for a host base fetch, with --json too", async () => {
		const fetch = ["host", "fetch", "b1", "--output", join(root, "b1.img"), "--expect-raw-sha256", SHA];
		assert.deepEqual(await run(fetch), { code: 143, out: [], err: [`Error (aborted): ${STOPPED}`] });
		assert.deepEqual(await run([...fetch, "--json"]), {
			code: 143,
			out: [JSON.stringify({ error: { code: "aborted", message: STOPPED, retryable: true } }, null, 2)],
			err: [],
		});
	});

	it("reports the stop for init", async () => {
		assert.deepEqual(await run(["init", "--base", "b1"]), {
			code: 143,
			out: [],
			err: [`Error (aborted): ${STOPPED}`],
		});
	});
});
