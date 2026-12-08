import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	accessSync,
	chmodSync,
	constants,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { exitOnStartupFailure, type StartupFailureIo } from "../src/cli/settings-startup.js";

class Exited extends Error {
	constructor(readonly code: number) {
		super(`exited with ${code}`);
	}
}

/** What a failed startup prints and the status it exits with. */
async function startupFailure(error: unknown): Promise<{ printed: string[]; code: number }> {
	const printed: string[] = [];
	const io: StartupFailureIo = {
		error: (text) => printed.push(text),
		exit: (code) => {
			throw new Exited(code);
		},
	};
	try {
		await exitOnStartupFailure(error, io);
	} catch (exited) {
		if (!(exited instanceof Exited)) throw exited;
		return { printed, code: exited.code };
	}
	assert.fail("the startup failure did not exit");
}

/** The error the operating system gives for creating `path`, run the way Atomic's startup creates its folders. */
function mkdirFailure(path: string): NodeJS.ErrnoException | undefined {
	try {
		mkdirSync(path, { recursive: true });
		return undefined;
	} catch (error) {
		return error as NodeJS.ErrnoException;
	}
}

/** Everything after "run: " on the printed line: the command the person is told to run. */
function fixCommand(printed: readonly string[]): string {
	const line = printed.join("\n");
	const command = /To fix it, run: (.+)$/m.exec(line)?.[1];
	assert.ok(command, `no command to run in ${JSON.stringify(line)}`);
	return command;
}

// The operating system refuses these folders only to an account without root's rights, and only on POSIX file modes.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a startup that can't create Atomic's state folder",
	() => {
		let home: string;
		let atomicHome: string;

		beforeEach(() => {
			// A space and an apostrophe, so the printed command must quote the folder to work.
			home = mkdtempSync(join(tmpdir(), "atomic home it's "));
			// Atomic's state folder is the one in HOME: the message covers only refusals of Atomic's own state.
			vi.stubEnv("HOME", home);
			atomicHome = join(home, ".atomic");
			mkdirSync(atomicHome);
			chmodSync(atomicHome, 0o555);
		});

		afterEach(() => {
			vi.unstubAllEnvs();
			chmodSync(atomicHome, 0o755);
			rmSync(home, { recursive: true, force: true });
		});

		it("prints the folder, the reason and a command that fixes it, then exits with status 1", async () => {
			const agentDir = join(atomicHome, "agent");
			const refusal = mkdirFailure(agentDir);
			assert.equal(refusal?.code, "EACCES");

			const { printed, code } = await startupFailure(refusal);

			assert.equal(code, 1);
			const text = printed.join("\n");
			assert.ok(text.includes(`Atomic can't create ${agentDir}: permission denied`), text);
			assert.ok(text.includes(atomicHome), text);
			assert.doesNotMatch(text, /\n\s+at /, "the message carries a stack trace");
			execFileSync("sh", ["-c", fixCommand(printed)]);
			assert.equal(mkdirFailure(agentDir), undefined);
		});

		it("reads the folder through the storage layer's wrapper around the same refusal", async () => {
			const workflows = join(atomicHome, "workflows");
			const refusal = mkdirFailure(workflows);
			assert.equal(refusal?.code, "EACCES");
			const storage = Object.assign(
				new Error(`Storage unavailable: node-sqlite at ${join(workflows, "journal.sqlite")}: ${refusal?.message}`, {
					cause: refusal,
				}),
				{ name: "StorageUnavailableError" },
			);

			const { printed, code } = await startupFailure(storage);

			assert.equal(code, 1);
			assert.ok(printed.join("\n").includes(`Atomic can't create ${workflows}: permission denied`));
			execFileSync("sh", ["-c", fixCommand(printed)]);
			assert.equal(mkdirFailure(workflows), undefined);
		});

		it("names the session store the native database driver couldn't open, which reports no path or code", async () => {
			chmodSync(atomicHome, 0o755);
			const workflows = join(atomicHome, "workflows");
			mkdirSync(workflows);
			const journal = join(workflows, "journal.sqlite");
			writeFileSync(journal, "");
			chmodSync(journal, 0o000);
			// What the native driver gives: an os-error message, no errno code or path; the store adds its location.
			const driver = Object.assign(new Error("Permission denied (os error 13)"), { code: "GenericFailure" });
			const storage = Object.assign(
				new Error(`Storage unavailable: node-sqlite at ${journal}: Permission denied (os error 13)`, {
					cause: driver,
				}),
				{ name: "StorageUnavailableError", adapter: "node-sqlite", location: journal },
			);

			const { printed, code } = await startupFailure(storage);

			assert.equal(code, 1);
			assert.ok(printed.join("\n").includes(`Atomic can't open ${journal}: permission denied`), printed.join("\n"));
			execFileSync("sh", ["-c", fixCommand(printed)]);
			accessSync(journal, constants.R_OK | constants.W_OK);
		});

		it("doesn't take an OS error spelled in the session store's file name for the driver's error", async () => {
			chmodSync(atomicHome, 0o755);
			const journal = join(atomicHome, "workflows", "main (os error 13).sqlite");
			const driver = Object.assign(new Error("database disk image is malformed"), { code: "SQLITE_CORRUPT" });
			const storage = Object.assign(
				new Error(`Storage unavailable: node-sqlite at ${journal}: database disk image is malformed`, {
					cause: driver,
				}),
				{ name: "StorageUnavailableError", adapter: "node-sqlite", location: journal },
			);

			const { printed, code } = await startupFailure(storage);
			assert.equal(code, 1);
			const text = printed.join("\n");
			assert.doesNotMatch(text, /To fix it, run:/, text);
			assert.ok(text.includes("database disk image is malformed"), text);
		});

		it("offers no command for a folder a link in the state folder leads out to", async () => {
			chmodSync(atomicHome, 0o755);
			const outside = mkdtempSync(join(tmpdir(), "atomic outside "));
			try {
				symlinkSync(outside, join(atomicHome, "agent"));
				chmodSync(outside, 0o555);
				const refusal = mkdirFailure(join(atomicHome, "agent", "sessions"));
				assert.equal(refusal?.code, "EACCES");

				const { printed, code } = await startupFailure(refusal);

				assert.equal(code, 1);
				const text = printed.join("\n");
				assert.doesNotMatch(text, /\brun\b/, text);
				assert.ok(text.includes(`ask whoever manages ${realpathSync(outside)}`), text);
			} finally {
				chmodSync(outside, 0o755);
				rmSync(outside, { recursive: true, force: true });
			}
		});
	},
);

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a startup whose state folder is itself a link",
	() => {
		let home: string;
		let atomicHome: string;

		beforeEach(() => {
			home = mkdtempSync(join(tmpdir(), "atomic home it's "));
			vi.stubEnv("HOME", home);
			atomicHome = join(home, ".atomic");
		});

		afterEach(() => {
			vi.unstubAllEnvs();
			rmSync(home, { recursive: true, force: true });
		});

		it("offers no command for the folder another account owns that the link leads to", async () => {
			// root owns /etc on Linux and macOS.
			symlinkSync("/etc", atomicHome);
			const refusal = mkdirFailure(join(atomicHome, "agent"));
			assert.equal(refusal?.code, "EACCES");

			const { printed, code } = await startupFailure(refusal);

			assert.equal(code, 1);
			const text = printed.join("\n");
			assert.doesNotMatch(text, /\brun\b/, text);
			assert.ok(text.includes(`ask whoever manages ${realpathSync("/etc")}`), text);
		});

		it("offers no command when where the link leads can't be resolved", async () => {
			const locked = join(home, "locked");
			mkdirSync(locked);
			symlinkSync(join(locked, "state"), atomicHome);
			chmodSync(locked, 0o000);
			try {
				const refusal = mkdirFailure(join(atomicHome, "agent"));
				assert.equal(refusal?.code, "EACCES");

				const { printed, code } = await startupFailure(refusal);

				assert.equal(code, 1);
				const text = printed.join("\n");
				assert.doesNotMatch(text, /\brun\b/, text);
				assert.ok(text.includes(`ask whoever manages ${atomicHome}`), text);
			} finally {
				chmodSync(locked, 0o755);
			}
		});
	},
);

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a startup whose home folder refuses the state folder Atomic hasn't made yet",
	() => {
		let home: string;

		beforeEach(() => {
			home = mkdtempSync(join(tmpdir(), "atomic home it's "));
			vi.stubEnv("HOME", home);
			chmodSync(home, 0o555);
		});

		afterEach(() => {
			vi.unstubAllEnvs();
			chmodSync(home, 0o755);
			rmSync(home, { recursive: true, force: true });
		});

		it("changes only the home folder itself, not what is in it", async () => {
			const agentDir = join(home, ".atomic", "agent");
			const refusal = mkdirFailure(agentDir);
			assert.equal(refusal?.code, "EACCES");

			const { printed, code } = await startupFailure(refusal);

			assert.equal(code, 1);
			const command = fixCommand(printed);
			assert.doesNotMatch(command, /-R\b/);
			execFileSync("sh", ["-c", command]);
			assert.equal(mkdirFailure(agentDir), undefined);
		});

		it("offers no command for a home folder another account owns", async () => {
			// root owns /etc on Linux and macOS, on a file system that can be written.
			vi.stubEnv("HOME", "/etc");
			const refusal = mkdirFailure(join("/etc", ".atomic", "agent"));
			assert.equal(refusal?.code, "EACCES");

			const { printed, code } = await startupFailure(refusal);

			assert.equal(code, 1);
			assert.doesNotMatch(printed.join("\n"), /\brun\b/, printed.join("\n"));
		});
	},
);

// Windows file modes don't refuse, so the refusal is made up; the folder, its real location and the command are real.
describe.runIf(process.platform === "win32")("a startup on Windows that can't write in its state folder", () => {
	let home: string;

	beforeEach(() => {
		// A typographic apostrophe, which PowerShell also reads as a single quote.
		home = mkdtempSync(join(tmpdir(), "atomic home it\u2019s "));
		vi.stubEnv("USERPROFILE", home);
		mkdirSync(join(home, ".atomic", "agent"), { recursive: true });
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	});

	it("prints a PowerShell command that quotes the folder literally and runs", async () => {
		const settings = join(home, ".atomic", "agent", "settings.json");
		const refusal = Object.assign(new Error(`EPERM: operation not permitted, open '${settings}'`), {
			code: "EPERM",
			syscall: "open",
			path: settings,
		});

		const { printed, code } = await startupFailure(refusal);

		assert.equal(code, 1);
		const command = /To fix it, run in PowerShell: (.+)$/m.exec(printed.join("\n"))?.[1];
		assert.ok(command, printed.join("\n"));
		assert.ok(command.includes("it\u2019\u2019s"), command);
		execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]);
	});
});

describe("a startup on a read-only file system", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("names the variable that chose the refused agent folder", async () => {
		const agentDir = join(tmpdir(), "read-only volume", "agent");
		vi.stubEnv("ATOMIC_CODING_AGENT_DIR", agentDir);
		const refusal = Object.assign(new Error(`EROFS: read-only file system, mkdir '${join(agentDir, "sessions")}'`), {
			code: "EROFS",
			syscall: "mkdir",
			path: join(agentDir, "sessions"),
		});

		const { printed, code } = await startupFailure(refusal);

		assert.equal(code, 1);
		assert.ok(
			printed.join("\n").includes("To fix it, set ATOMIC_CODING_AGENT_DIR to a folder on a writable file system."),
			printed.join("\n"),
		);
	});

	it("names no one variable when the folders of two hold the refused path", async () => {
		const sessionDir = join(tmpdir(), "read-only volume");
		const agentDir = join(sessionDir, "agent");
		vi.stubEnv("ATOMIC_CODING_AGENT_SESSION_DIR", sessionDir);
		vi.stubEnv("ATOMIC_CODING_AGENT_DIR", agentDir);
		const settings = join(agentDir, "settings.json");
		const refusal = Object.assign(new Error(`EROFS: read-only file system, open '${settings}'`), {
			code: "EROFS",
			syscall: "open",
			path: settings,
		});

		const { printed, code } = await startupFailure(refusal);

		assert.equal(code, 1);
		const text = printed.join("\n");
		assert.doesNotMatch(text, /set ATOMIC_CODING_AGENT_(SESSION_)?DIR to/, text);
		assert.ok(
			text.includes("ATOMIC_CODING_AGENT_SESSION_DIR or ATOMIC_CODING_AGENT_DIR, whichever chose this path"),
			text,
		);
	});
});

describe("other startup failures", () => {
	it("prints an error that isn't a refused file or folder with its stack, and exits 1 (#8016)", async () => {
		const unexpected = new Error("something else");
		const { printed, code } = await startupFailure(unexpected);
		assert.equal(code, 1);
		assert.equal(printed.length, 1);
		assert.match(printed[0]!, /Error: something else\n\s+at /);
	});

	it("prints a refused file or folder outside Atomic's state as it is, with no command for it (#8016)", async () => {
		const outside = Object.assign(new Error("EACCES: permission denied, open '/usr/lib/example/settings.json'"), {
			code: "EACCES",
			syscall: "open",
			path: "/usr/lib/example/settings.json",
		});
		const { printed, code } = await startupFailure(outside);
		assert.equal(code, 1);
		const text = printed.join("\n");
		assert.doesNotMatch(text, /To fix it, run:/, text);
		assert.ok(text.includes("EACCES: permission denied, open '/usr/lib/example/settings.json'"), text);
	});
});
