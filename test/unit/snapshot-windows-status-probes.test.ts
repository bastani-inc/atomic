import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
	createDefaultMountController,
	resolveWorktreeStateDir,
	snapshotStatus,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

// Windows checks who can change a state folder with a native call this machine doesn't have; here it is taken as passed.
vi.mock("../../packages/coding-agent/src/core/snapshots/private-state.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/private-state.js")>();
	return {
		...real,
		assertPrivateStateFolder: async (folder: string) =>
			process.platform === "win32" ? true : real.assertPrivateStateFolder(folder),
		ensurePrivateStateFolder: async (folder: string) => {
			if (process.platform === "win32") mkdirSync(folder, { recursive: true, mode: 0o700 });
			else await real.ensurePrivateStateFolder(folder);
		},
	};
});

/** The folder holding this test's stand-in `powershell.exe`, and when it was last looked up to be started. */
const standIn = vi.hoisted(() => ({ bin: "", lookedUpAt: 0 }));

// Windows PowerShell is started from Windows' own folder, which this machine doesn't have; here it is the stand-in.
vi.mock("../../packages/coding-agent/src/core/snapshots/host-tools.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/host-tools.js")>();
	return {
		...real,
		findProgram: async (command: string, ...rest: [NodeJS.ProcessEnv?, NodeJS.Platform?]) => {
			if (process.platform !== "win32" || command.toLowerCase() !== "powershell.exe") {
				return real.findProgram(command, ...rest);
			}
			standIn.lookedUpAt = performance.now();
			return join(standIn.bin, "powershell.exe");
		},
	};
});

/**
 * `atomic snapshots status` on Windows, with a stand-in for `powershell.exe` in Windows' own folder. Each PowerShell start costs Windows
 * a few hundred milliseconds, so the number a status call makes is what these tests pin. A link stands in for a
 * folder with a volume mounted at it: on Windows both are reparse points, which the folder's entry shows.
 */
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const savedPath = process.env.PATH;
const tempDirs: string[] = [];
let bin = "";

beforeEach(() => {
	bin = makeTempDir();
	standIn.bin = bin;
	// PowerShell: logs each start as one line, answers the shadow-copy probe, and names the image mounted at the worktree
	// when the file `mounted` says which. With the file `meet` there, each start waits (for up to 10 seconds) until another
	// has started too, and notes `alone` when none did: two starts that overlap both see the other. A start writes its
	// line, newline included, in one append, so two starts at the same time never run their lines together.
	writeFileSync(
		join(bin, "powershell.exe"),
		[
			"#!/bin/sh",
			'd=$(dirname "$0"); script=$6',
			'line=$(printf "%s" "$script" | head -c 200); printf "%s\\n" "$line" >> "$d/powershell.log"',
			'if [ -f "$d/meet" ]; then',
			'  echo start >> "$d/powershell.starts"; i=0',
			'  while [ "$(grep -c start "$d/powershell.starts")" -lt 2 ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done',
			'  [ "$(grep -c start "$d/powershell.starts")" -lt 2 ] && echo alone >> "$d/powershell.starts"',
			"fi",
			'case "$script" in',
			'  *Win32_ShadowCopy*|*"Volume Shadow Copy"*) echo AVAILABLE ;;',
			'  *MSFT_Disk*|*Get-Disk*) [ -f "$d/mounted" ] && cat "$d/mounted" ;;',
			"esac",
			"exit 0",
			"",
		].join("\n"),
	);
	chmodSync(join(bin, "powershell.exe"), 0o755);
	process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
	Object.defineProperty(process, "platform", { ...platform, value: "win32" });
});

afterEach(() => {
	Object.defineProperty(process, "platform", platform);
	process.env.PATH = savedPath;
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-win-status-")));
	tempDirs.push(dir);
	return dir;
}

/** The PowerShell scripts started since the test began, one line each. */
function powershellStarts(): string[] {
	const log = join(bin, "powershell.log");
	return existsSync(log)
		? readFileSync(log, "utf8")
				.split("\n")
				.filter((line) => line.trim().length > 0)
		: [];
}

/**
 * A folder, settings that resolve, and, when `worktree`, a worktree set up there whose image file exists. With
 * `reparsePoint`, the folder is a link to another folder, as a folder with a volume mounted at it is a reparse point.
 */
async function setUp(options: { readonly worktree: boolean; readonly reparsePoint?: boolean }) {
	const root = makeTempDir();
	const cwd = join(root, "repo");
	if (options.reparsePoint) {
		mkdirSync(join(root, "volume"));
		symlinkSync(join(root, "volume"), cwd, "dir");
	} else {
		mkdirSync(cwd);
	}
	const snapshots = {
		on: true,
		storage: pathToFileURL(join(root, "store")).href,
		imageDir: join(root, "images"),
		baseCacheDir: join(root, "bases"),
	};
	let imagePath = "";
	if (options.worktree) {
		const { worktreeId, stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, cwd);
		imagePath = join(stateDir, "worktree.vhdx");
		await writeChainMarker(stateDir, {
			version: 2,
			worktreeId,
			chain: "chain-0123456789abcdef",
			generation: 1,
			snapshotId: "snap-0123456789abcdef0123456789abcdef",
			manifestSha256: "b".repeat(64),
			baseId: "base-0123456789abcdef0123456789abcdef",
			baseRawSha256: "a".repeat(64),
			imagePath,
			mountPoint: cwd,
			imageFormat: "vhdx-ntfs",
			imageBytes: 32 * 1024 * 1024,
			updatedAt: "2026-12-07T00:00:00.000Z",
		});
		writeFileSync(imagePath, "image");
	}
	const status = () => snapshotStatus({ cwd, agentDir: join(root, "agent"), env: {}, snapshots });
	return { cwd, imagePath, status };
}

// The stand-in is a shell script, so this runs where `powershell.exe` can be one: off Windows.
describe.skipIf(process.platform === "win32")("atomic snapshots status on Windows", () => {
	test("in a folder that isn't a worktree, with nothing mounted there, starts PowerShell once", async () => {
		const { status } = await setUp({ worktree: false });
		const report = await status();
		assert.equal(report.turnEndSupported, true);
		assert.equal(report.imageInOtherFolder, undefined);
		assert.equal(powershellStarts().length, 1, powershellStarts().join("\n"));
	});

	test("in a worktree whose image isn't mounted, starts PowerShell once and says so", async () => {
		const { status } = await setUp({ worktree: true });
		const report = await status();
		assert.ok(report.notMounted, "the worktree isn't mounted");
		assert.equal(powershellStarts().length, 1, powershellStarts().join("\n"));
	});

	test("in a worktree whose image is mounted, starts PowerShell twice, at the same time", async () => {
		const { imagePath, status } = await setUp({ worktree: true, reparsePoint: true });
		writeFileSync(join(bin, "mounted"), `${imagePath}\n`);
		writeFileSync(join(bin, "meet"), "");
		const report = await status();
		assert.equal(report.notMounted, undefined);
		assert.equal(powershellStarts().length, 2, powershellStarts().join("\n"));
		assert.deepEqual(readFileSync(join(bin, "powershell.starts"), "utf8").trim().split("\n"), ["start", "start"]);
	});
});

describe.skipIf(process.platform === "win32")("what is mounted at a folder, told from its own entry", () => {
	const mountedImage = (folder: string) => createDefaultMountController("win32").mountedImagePath!(folder);

	test("a plain folder has nothing mounted at it, told without PowerShell", async () => {
		const folder = join(makeTempDir(), "repo");
		mkdirSync(folder);
		assert.equal(await mountedImage(folder), undefined);
		assert.equal(powershellStarts().length, 0);
	});

	test("a folder that is a reparse point, as one with a volume mounted at it is, is always asked about", async () => {
		const root = makeTempDir();
		mkdirSync(join(root, "volume"));
		symlinkSync(join(root, "volume"), join(root, "repo"), "dir");
		writeFileSync(join(bin, "mounted"), "D:\\images\\other.vhdx\n");
		assert.equal(await mountedImage(join(root, "repo")), "D:\\images\\other.vhdx");
		assert.equal(powershellStarts().length, 1);
	});

	test("a folder whose entry can't be read is asked about", async () => {
		const locked = join(makeTempDir(), "locked");
		mkdirSync(join(locked, "repo"), { recursive: true });
		chmodSync(locked, 0o300);
		try {
			assert.equal(await mountedImage(join(locked, "repo")), undefined);
			// Only a process that may read any folder lists it anyway, and then finds a plain folder.
			assert.equal(powershellStarts().length, process.getuid?.() === 0 ? 0 : 1);
		} finally {
			chmodSync(locked, 0o700);
		}
	});

	test("a missing folder has nothing mounted at it; a drive's own folder is always asked about", async () => {
		const missing = join(makeTempDir(), "gone");
		assert.equal(await mountedImage(missing), undefined);
		assert.equal(await mountedImage(join(makeTempDir(), "gone", "deeper")), undefined);
		assert.equal(powershellStarts().length, 0);
		assert.equal(await mountedImage("/"), undefined);
		assert.equal(powershellStarts().length, 1, "the root folder has no folder above it to read its entry from");
	});

	test("mountedImagePath trims trailing backslashes and handles long backslash runs in linear time", async () => {
		const root = makeTempDir();
		mkdirSync(join(root, "volume"));
		const link = join(root, "repo");
		symlinkSync(join(root, "volume"), link, "dir");
		writeFileSync(join(bin, "mounted"), "D:\\images\\wt.vhdx\n");
		assert.equal(await mountedImage(`${link}\\\\\\`), "D:\\images\\wt.vhdx");
		const logLine = readFileSync(join(bin, "powershell.log"), "utf8").trim().split("\n").at(-1) ?? "";
		assert.ok(logLine.includes(`$target = '${link}';`), logLine);

		// Trimming this path takes milliseconds; the backtracking regular expression it replaced took seconds. Only the
		// time until PowerShell is looked up counts, since starting it is a round trip of its own. The path stays shorter
		// than the longest argument Linux passes to a program (128 KiB).
		const budgetMs = 1_000;
		const adversarial = `C:\\${"\\".repeat(120_000)}x`;
		standIn.lookedUpAt = 0;
		const start = performance.now();
		await mountedImage(adversarial);
		assert.ok(standIn.lookedUpAt > start, "PowerShell was started for the folder");
		const elapsedMs = standIn.lookedUpAt - start;
		assert.ok(elapsedMs < budgetMs, `Expected linear-time mountPoint trimming, took ${elapsedMs.toFixed(1)} ms`);
	});
});
