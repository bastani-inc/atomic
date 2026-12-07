import assert from "node:assert/strict";
import { test, vi } from "vitest";

const calledHere = vi.hoisted(() => ({ files: [] as string[] }));

vi.mock("child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("child_process")>();
	const execFile = ((file: string, ...rest: unknown[]) => {
		calledHere.files.push(file);
		return (actual.execFile as (...args: unknown[]) => unknown)(file, ...rest);
	}) as typeof actual.execFile;
	return { ...actual, execFile };
});

import { probeVersionsOffThisThread, runVersionProbe } from "../src/utils/version-probe.js";

test("once the interactive host asks, a version probe on Windows starts its process on another thread, and reads the same version", async () => {
	probeVersionsOffThisThread();

	const probe = await runVersionProbe(process.execPath, { env: process.env, timeoutMs: 30_000 });

	assert.equal(probe.ok, true);
	assert.equal(probe.stdout.trim(), process.version);
	assert.deepEqual(calledHere.files, process.platform === "win32" ? [] : [process.execPath]);
});
