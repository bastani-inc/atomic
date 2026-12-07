import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import { ancestorProcessIds } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { type FakeCommands, installFakeCommands } from "../helpers/fake-commands.js";

/**
 * What `/bin/ps` lists when a test sets it: its `pid ppid` lines, or `null` for a `/bin/ps` that can't start. Other
 * commands, and `/bin/ps` when nothing is set, run as they are.
 */
const processTable = vi.hoisted(() => ({ binPs: undefined as string | null | undefined }));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const spawn = ((command: string, args: readonly string[], options: Parameters<typeof actual.spawn>[2]) => {
		if (command !== "/bin/ps" || processTable.binPs === undefined) return actual.spawn(command, args, options);
		return processTable.binPs === null
			? actual.spawn("/nonexistent/atomic-test/ps", [...args], options)
			: actual.spawn("/bin/sh", ["-c", 'printf "%s" "$1"', "sh", processTable.binPs], options);
	}) as typeof actual.spawn;
	return { ...actual, spawn };
});

let fakes: FakeCommands | undefined;

afterEach(() => {
	processTable.binPs = undefined;
	vi.unstubAllEnvs();
	fakes?.dispose();
	fakes = undefined;
});

/** `pid ppid` lines for a chain of processes from this one's parent up: each started by the next, the last by process 1. */
function chainTable(ids: readonly number[]): string {
	const chain = [process.ppid, ...ids];
	return chain.map((pid, index) => ` ${pid} ${chain[index + 1] ?? 1}\n`).join("");
}

describe.skipIf(process.platform === "win32")("finding the processes that started this one", () => {
	test("names at most 32 of them, nearest first", async () => {
		const ids = Array.from({ length: 40 }, (_, index) => 900_001 + index);
		processTable.binPs = chainTable(ids);

		assert.deepEqual(await ancestorProcessIds(), [process.ppid, ...ids.slice(0, 31)]);
	});

	test("reads the process table from the ps on PATH when /bin/ps can't run", async () => {
		processTable.binPs = null;
		fakes = installFakeCommands(["ps"]);
		fakes.respond("ps", { stdout: chainTable([900_001, 900_002]) });

		assert.deepEqual(await ancestorProcessIds(), [process.ppid, 900_001, 900_002]);
		assert.deepEqual(fakes.callsTo("ps"), [["-A", "-o", "pid=,ppid="]]);
	});

	test("without any process table, names only the process that started this one", async () => {
		processTable.binPs = null;
		vi.stubEnv("PATH", "");

		assert.deepEqual(await ancestorProcessIds(), [process.ppid]);
	});
});
