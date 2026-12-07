import assert from "node:assert/strict";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	findPrivilegedProgram,
	missingTools,
	programFolders,
	windowsPowerShell,
} from "../../packages/coding-agent/src/core/snapshots/host-tools.js";
import { WindowsReadOnlyCheckSession } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { isSnapshotError, runCommandAsync } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { windowsAccountLabel } from "../../packages/coding-agent/src/core/snapshots/private-state.js";

/**
 * Programs the snapshot code runs by name are found only in the absolute folders on PATH: never in the current folder,
 * whether PATH names it (an empty entry, `.`, or any relative entry) or Windows would look there first. Such a folder
 * can be a cloned repository's, and the run can be elevated.
 */
const tempDirs: string[] = [];
const cwd = process.cwd();

afterEach(() => {
	process.chdir(cwd);
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-program-lookup-")));
	tempDirs.push(dir);
	return dir;
}

/** A shell script `name` in `folder` that prints `says` and, when `marker` is given, leaves that file behind. */
function program(folder: string, name: string, says: string, marker?: string): void {
	const path = join(folder, name);
	writeFileSync(path, `#!/bin/sh\n${marker ? `: > '${marker}'\n` : ""}echo ${says}\n`);
	chmodSync(path, 0o755);
}

describe.skipIf(process.platform === "win32")("a program the snapshot code runs by name, off Windows", () => {
	const tool = "atomic-lookup-probe";

	test("runs from PATH's absolute folders, never from the current folder that an empty or relative entry names", async () => {
		const repo = makeTempDir();
		const real = makeTempDir();
		const marker = join(makeTempDir(), "ran-from-the-repo");
		program(repo, tool, "repo", marker);
		program(join(repo), "sub-dir-tool", "repo");
		program(real, tool, "real");
		// An empty entry and `.` both name the current folder, and come first.
		for (const PATH of [`:${real}`, `.:${real}`, `bin/..:${real}`, `${real}:`]) {
			const passed = await runCommandAsync(tool, [], { cwd: repo, env: { PATH } });
			assert.equal(passed.stdout.trim(), "real", PATH);
			process.chdir(repo);
			const inherited = await runCommandAsync(tool, [], { env: { PATH } });
			process.chdir(cwd);
			assert.equal(inherited.stdout.trim(), "real", PATH);
		}
		assert.equal(existsSync(marker), false, "the program in the current folder never ran");
	});

	test("a program found only in the current folder is missing, and nothing runs", async () => {
		const repo = makeTempDir();
		const marker = join(makeTempDir(), "ran-from-the-repo");
		program(repo, tool, "repo", marker);
		await assert.rejects(
			runCommandAsync(tool, [], { cwd: repo, env: { PATH: ":." } }),
			(error) => isSnapshotError(error) && error.code === "missing-tool" && error.message.includes(`\`${tool}\``),
		);
		process.chdir(repo);
		assert.deepEqual(await missingTools([tool], { PATH: ":.:bin" }), [tool]);
		process.chdir(cwd);
		assert.equal(existsSync(marker), false);
	});

	test("without PATH, programs are looked for in /usr/bin and /bin", async () => {
		const res = await runCommandAsync("sh", ["-c", "echo found"], { env: {} });
		assert.equal(res.stdout.trim(), "found");
		assert.deepEqual(await missingTools(["sh", tool], {}), [tool]);
	});
});

describe.skipIf(process.platform === "win32")("a program the snapshot code runs as root on Linux", () => {
	const SYSTEM = [
		"/usr/local/sbin/",
		"/usr/local/bin/",
		"/usr/sbin/",
		"/usr/bin/",
		"/sbin/",
		"/bin/",
		"/run/wrappers/bin/",
		"/run/current-system/sw/bin/",
	];
	const savedPath = process.env.PATH;
	afterEach(() => {
		process.env.PATH = savedPath;
	});

	test("comes only from the system's own folders: a same-named program in a folder on PATH is ignored", async () => {
		const early = makeTempDir();
		program(early, "sh", "impostor");
		program(early, "atomic-root-probe", "impostor");
		process.env.PATH = `${early}:${savedPath ?? ""}`;
		const sh = await findPrivilegedProgram("sh");
		assert.ok(sh !== undefined && SYSTEM.some((folder) => sh.startsWith(folder)), sh);
		assert.equal(await findPrivilegedProgram("atomic-root-probe"), undefined);
	});

	test("never comes from the current folder", async () => {
		const repo = makeTempDir();
		program(repo, "atomic-root-probe", "repo");
		process.chdir(repo);
		process.env.PATH = ".::bin";
		assert.equal(await findPrivilegedProgram("atomic-root-probe"), undefined);
	});
});

describe("the folders Windows programs are looked for in", () => {
	test("only PATH entries on a drive or a server share: never one relative to the current drive or a drive's folder", () => {
		const Path = [
			"C:\\Tools",
			"\\tools",
			"C:tools",
			"tools",
			"",
			".",
			"\\\\server\\share\\bin",
			"\\\\server",
			"D:/bin",
			'"C:\\Program Files\\Git\\cmd"',
			'"\\quoted"',
		].join(";");
		assert.deepEqual(programFolders({ Path }, "win32"), [
			"C:\\Tools",
			"\\\\server\\share\\bin",
			"D:/bin",
			"C:\\Program Files\\Git\\cmd",
		]);
	});

	test("PowerShell only from a SystemRoot that is a full path on a drive, never a guessed or relative one", () => {
		assert.equal(
			windowsPowerShell({ SYSTEMROOT: "D:\\Win" }),
			"D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
		);
		for (const SystemRoot of [undefined, "", "Windows", "\\Windows", "C:Windows", "\\\\server\\share\\Windows"]) {
			assert.equal(windowsPowerShell(SystemRoot === undefined ? {} : { SystemRoot }), undefined, SystemRoot);
		}
	});
});

describe.skipIf(process.platform === "win32")("the read-only check's PowerShell session, off Windows", () => {
	test("runs only a powershell.exe from PATH's absolute folders, never one in the current folder", async () => {
		const repo = makeTempDir();
		const marker = join(makeTempDir(), "ran-from-the-repo");
		program(repo, "powershell.exe", "repo", marker);
		const previousPath = process.env.PATH;
		// `.` names the current folder, and comes first; no other folder on PATH has a powershell.exe.
		process.env.PATH = `.:${makeTempDir()}`;
		process.chdir(repo);
		let session: WindowsReadOnlyCheckSession;
		try {
			session = await WindowsReadOnlyCheckSession.start(join(repo, "image.vhdx"));
		} finally {
			process.env.PATH = previousPath;
		}

		assert.equal(await session.attach(join(repo, "check")), "ATOMIC_CHECK_NOT_ATTACHED");
		assert.equal(session.errorText, "powershell.exe isn't installed.");
		assert.equal(existsSync(marker), false, "the powershell.exe in the current folder never ran");
	});
});

describe.skipIf(process.platform !== "win32")("PowerShell, as the snapshot code runs it on Windows", () => {
	/** A `powershell.exe` in `folder` that isn't PowerShell: it prints the account name instead. */
	function impostor(folder: string): void {
		copyFileSync(
			join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"),
			join(folder, "powershell.exe"),
		);
	}

	test("is Windows' own, never a powershell.exe in the folder it runs in or the folder Atomic runs in", async () => {
		const repo = makeTempDir();
		impostor(repo);
		const args = ["-NoProfile", "-NonInteractive", "-Command", "Write-Output real-powershell"];
		assert.equal((await runCommandAsync("powershell.exe", args, { cwd: repo })).stdout.trim(), "real-powershell");
		process.chdir(repo);
		assert.equal((await runCommandAsync("powershell.exe", args)).stdout.trim(), "real-powershell");
		// The account names Windows gives through PowerShell too.
		assert.equal(await windowsAccountLabel("S-1-5-32-544"), "BUILTIN\\Administrators, S-1-5-32-544");
	});

	test("the read-only check's session is Windows' own, never a powershell.exe on PATH or in the folder Atomic runs in", async () => {
		const repo = makeTempDir();
		impostor(repo);
		const previousPath = process.env.PATH;
		process.env.PATH = `${repo};${previousPath ?? ""}`;
		process.chdir(repo);
		let session: WindowsReadOnlyCheckSession;
		try {
			session = await WindowsReadOnlyCheckSession.start(join(repo, "no-such-image.vhdx"));
		} finally {
			process.env.PATH = previousPath;
		}
		// PowerShell runs the check's script, which can't attach an image that isn't there and says why on its error
		// output; the impostor prints only the account name, on its standard output.
		assert.equal(await session.attach(join(repo, "check")), undefined);
		assert.notEqual(session.errorText, "", "PowerShell ran the check's script");
	});

	test("a program found only in the current folder is missing", async () => {
		const repo = makeTempDir();
		mkdirSync(join(repo, "bin"));
		copyFileSync(
			join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"),
			join(repo, "atomic-lookup-probe.exe"),
		);
		await assert.rejects(
			runCommandAsync("atomic-lookup-probe", [], { cwd: repo, env: { PATH: `.;bin;${join(repo, "nothing")}` } }),
			(error) => isSnapshotError(error) && error.code === "missing-tool",
		);
	});
});
