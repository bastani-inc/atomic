import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { FileSettingsStorage } from "../src/core/settings-storage.ts";

// Windows reports a lock folder another process is creating or removing as EPERM; the trust and auth locks wait it out.
describe("Windows settings lock acquisition (#4952)", () => {
	const originalPlatform = process.platform;
	let sandbox: string;
	let agentDir: string;
	const eperm = () =>
		Object.assign(new Error("EPERM: operation not permitted, mkdir 'settings.json.lock'"), { code: "EPERM" });
	const setPlatform = (platform: NodeJS.Platform) =>
		Object.defineProperty(process, "platform", { value: platform, configurable: true });

	beforeEach(() => {
		sandbox = realpathSync(mkdtempSync(join(tmpdir(), "atomic-settings-windows-lock-")));
		agentDir = join(sandbox, "agent");
		mkdirSync(agentDir);
		writeFileSync(join(agentDir, "settings.json"), "{}");
	});
	afterEach(() => {
		setPlatform(originalPlatform);
		vi.restoreAllMocks();
		rmSync(sandbox, { recursive: true, force: true });
	});

	const saved = () => JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>;

	it("a save waits out a Windows EPERM on the lock and saves", () => {
		setPlatform("win32");
		const lockSync = lockfile.lockSync;
		const lock = vi
			.spyOn(lockfile, "lockSync")
			.mockImplementationOnce(() => {
				throw eperm();
			})
			.mockImplementation(lockSync);
		new FileSettingsStorage(join(sandbox, "project"), agentDir).withLock("global", () => '{ "theme": "saved" }');
		assert.deepEqual(saved(), { theme: "saved" });
		assert.equal(lock.mock.calls.length, 2);
	});

	it("an asynchronous save waits out a Windows EPERM on the lock and saves", async () => {
		setPlatform("win32");
		const lockAsync = lockfile.lock;
		const lock = vi.spyOn(lockfile, "lock").mockRejectedValueOnce(eperm()).mockImplementation(lockAsync);
		await new FileSettingsStorage(join(sandbox, "project"), agentDir).withLockAsync(
			"global",
			() => '{ "theme": "saved" }',
		);
		assert.deepEqual(saved(), { theme: "saved" });
		assert.equal(lock.mock.calls.length, 2);
	});

	it("an EPERM on the lock elsewhere than Windows fails the save at once", () => {
		setPlatform("linux");
		const lock = vi.spyOn(lockfile, "lockSync").mockImplementation(() => {
			throw eperm();
		});
		assert.throws(() => new FileSettingsStorage(join(sandbox, "project"), agentDir).withLock("global", () => "{}"), {
			code: "EPERM",
		});
		assert.equal(lock.mock.calls.length, 1);
	});
});
