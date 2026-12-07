import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { ancestorProcessIds } from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";

/** The folder holding this test's stand-in `powershell.exe`. */
const standIn = vi.hoisted(() => ({ bin: "" }));

// Windows PowerShell is started from Windows' own folder, which this machine doesn't have; here it is the stand-in.
vi.mock("../../packages/coding-agent/src/core/snapshots/host-tools.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/host-tools.js")>();
	return {
		...real,
		findProgram: async (command: string, ...rest: [NodeJS.ProcessEnv?, NodeJS.Platform?]) =>
			process.platform === "win32" && command.toLowerCase() === "powershell.exe"
				? join(standIn.bin, "powershell.exe")
				: real.findProgram(command, ...rest),
	};
});

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

/** Windows' process table as the stand-in lists it: process ID, parent ID, and when it started (100-ns ticks). */
function listProcesses(rows: readonly (readonly [number, number, number | undefined])[]): void {
	const lines = rows.map(([pid, parent, started]) => `${pid} ${parent} ${started ?? ""}`.trim());
	writeFileSync(
		join(standIn.bin, "powershell.exe"),
		`#!/bin/sh\nprintf '%s\\n' ${lines.map((line) => `'${line}'`).join(" ")}\n`,
	);
	chmodSync(join(standIn.bin, "powershell.exe"), 0o755);
}

// The stand-in is a shell script, so this runs where `powershell.exe` can be one: off Windows.
describe.skipIf(process.platform === "win32")("the processes that started this one, on Windows", () => {
	beforeEach(() => {
		standIn.bin = realpathSync(mkdtempSync(join(tmpdir(), "atomic-win-ancestors-")));
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
	});
	afterEach(() => {
		Object.defineProperty(process, "platform", platform);
		rmSync(standIn.bin, { recursive: true, force: true });
	});

	const now = 639_000_000_000_000_000;

	test("are each one's parent in turn while every parent started before its child", async () => {
		listProcesses([
			[process.pid, process.ppid, now],
			[process.ppid, 7000, now - 10_000],
			[7000, 7100, now - 20_000],
			[7100, 4, now - 30_000],
			[4, 0, undefined],
		]);
		assert.deepEqual(await ancestorProcessIds(), [process.ppid, 7000, 7100]);
	});

	test("stop at a listed parent that started after its child: that ID was given to a later process", async () => {
		listProcesses([
			[process.pid, process.ppid, now],
			[process.ppid, 7000, now - 10_000],
			// The process that started this one's parent has exited, and a later process got its ID.
			[7000, 7100, now - 5_000],
			[7100, 4, now - 30_000],
		]);
		assert.deepEqual(await ancestorProcessIds(), [process.ppid]);
	});

	test("stop at a parent whose start Windows doesn't list", async () => {
		listProcesses([
			[process.pid, process.ppid, now],
			[process.ppid, 7000, now - 10_000],
			[7000, 7100, undefined],
		]);
		assert.deepEqual(await ancestorProcessIds(), [process.ppid]);
	});
});
