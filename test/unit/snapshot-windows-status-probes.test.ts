import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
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

/**
 * `atomic snapshots status` on Windows, with stand-ins for `powershell.exe` and `mountvol.exe` on PATH. Each PowerShell
 * start costs Windows a few hundred milliseconds, so the number a status call makes is what these tests pin.
 */
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const savedPath = process.env.PATH;
const tempDirs: string[] = [];
let bin = "";

beforeEach(() => {
	bin = makeTempDir();
	// PowerShell: logs each start, answers the shadow-copy probe, and names the image mounted at the worktree when the
	// state file says it is mounted.
	writeFileSync(
		join(bin, "powershell.exe"),
		[
			"#!/bin/sh",
			'd=$(dirname "$0"); script=$6',
			'printf "%s\\n" "$script" | head -c 200 >> "$d/powershell.log"; printf "\\n" >> "$d/powershell.log"',
			// Each start takes a while, as on Windows, and says when it ran.
			'echo "start $(date +%s%N)" >> "$d/powershell.times"; sleep 0.3',
			'case "$script" in',
			'  *Win32_ShadowCopy*|*"Volume Shadow Copy"*) echo AVAILABLE ;;',
			'  *MSFT_Disk*|*Get-Disk*) [ -f "$d/mounted" ] && cat "$d/mounted" ;;',
			"esac",
			'echo "end $(date +%s%N)" >> "$d/powershell.times"',
			"exit 0",
			"",
		].join("\n"),
	);
	// mountvol: the volume mounted at the folder, or Windows' refusal for a folder that isn't a mount point.
	writeFileSync(
		join(bin, "mountvol.exe"),
		[
			"#!/bin/sh",
			'd=$(dirname "$0")',
			'if [ -f "$d/mounted" ] || [ -f "$d/volume-shown" ]; then echo \'    \\\\?\\Volume{11111111-2222-3333-4444-555555555555}\\\'; exit 0; fi',
			'echo "The file or directory is not a reparse point."; exit 1',
			"",
		].join("\n"),
	);
	chmodSync(join(bin, "powershell.exe"), 0o755);
	chmodSync(join(bin, "mountvol.exe"), 0o755);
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

/** A folder, settings that resolve, and, when `worktree`, a worktree set up there whose image file exists. */
async function setUp(options: { readonly worktree: boolean }) {
	const root = makeTempDir();
	const cwd = join(root, "repo");
	mkdirSync(cwd);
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

// The stand-ins are shell scripts, so this runs where `powershell.exe` can be one: off Windows.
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
		const { imagePath, status } = await setUp({ worktree: true });
		writeFileSync(join(bin, "mounted"), `${imagePath}\n`);
		const report = await status();
		assert.equal(report.notMounted, undefined);
		assert.equal(powershellStarts().length, 2, powershellStarts().join("\n"));
		// The second starts before the first ends.
		const times = readFileSync(join(bin, "powershell.times"), "utf8").trim().split("\n");
		assert.deepEqual(
			times.map((line) => line.split(" ")[0]),
			["start", "start", "end", "end"],
		);
	});
});

/** A folder on another volume than the folder above it, as a volume mounted at it is; `undefined` when none is found. */
const folderOnAnotherVolume = ["/dev/shm", "/run", "/tmp", "/dev", "/proc"].find((folder) => {
	try {
		return statSync(folder).dev !== statSync(dirname(folder)).dev;
	} catch {
		return false;
	}
});

describe.skipIf(process.platform === "win32")("what is mounted at a folder, told without PowerShell", () => {
	test("nothing is mounted where mountvol reads no volume and the folder is on its parent's volume", async () => {
		const folder = join(makeTempDir(), "repo");
		mkdirSync(folder);
		assert.equal(await createDefaultMountController("win32").mountedImagePath!(folder), undefined);
		assert.equal(powershellStarts().length, 0);
	});

	test("a volume mountvol reads at the folder is asked about, even on the parent's volume", async () => {
		const folder = join(makeTempDir(), "repo");
		mkdirSync(folder);
		writeFileSync(join(bin, "volume-shown"), "");
		writeFileSync(join(bin, "mounted"), "D:\\images\\other.vhdx\n");
		assert.equal(await createDefaultMountController("win32").mountedImagePath!(folder), "D:\\images\\other.vhdx");
		assert.equal(powershellStarts().length, 1);
	});

	test.skipIf(folderOnAnotherVolume === undefined)(
		"a folder on another volume than its parent is asked about, even when mountvol reads none there",
		async () => {
			// mountvol says no volume, but the folder's volume serial differs from its parent's: another volume is there.
			writeFileSync(join(bin, "answer"), "D:\\images\\other.vhdx\n");
			writeFileSync(
				join(bin, "powershell.exe"),
				[
					"#!/bin/sh",
					'd=$(dirname "$0")',
					'printf "x\\n" >> "$d/powershell.log"',
					'cat "$d/answer"',
					"exit 0",
					"",
				].join("\n"),
			);
			assert.equal(
				await createDefaultMountController("win32").mountedImagePath!(folderOnAnotherVolume!),
				"D:\\images\\other.vhdx",
			);
			assert.equal(powershellStarts().length, 1);
		},
	);

	test("a missing folder has nothing mounted at it; a drive's own folder is always asked about", async () => {
		const missing = join(makeTempDir(), "gone");
		assert.equal(await createDefaultMountController("win32").mountedImagePath!(missing), undefined);
		assert.equal(powershellStarts().length, 0);
		assert.equal(await createDefaultMountController("win32").mountedImagePath!("/"), undefined);
		assert.equal(powershellStarts().length, 1, "the root folder has no folder above it to compare with");
	});
});
