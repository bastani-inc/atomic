import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
	attachImageReadOnly,
	builtInWorktreeMountState,
	holderName,
	readWindowsAttachment,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import { createDefaultMountController, isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { type FakeCommands, installFakeCommands } from "../helpers/fake-commands.ts";
import { writeVhdxFixture } from "../helpers/vhdx-fixture.ts";

// The built-in Windows controller's handling of what PowerShell prints, with `powershell.exe` replaced by a fake that
// prints exactly what a test sets. What the scripts themselves do runs in snapshot-windows-mount-controller.test.ts.

/** The fake is a shell script, which Windows can't run as a command. */
function posixDescribe(title: string, body: () => void): void {
	if (process.platform === "win32") describe.skip(`${title} (skipped on Windows: the fake is a shell script)`, body);
	else describe(title, body);
}

let fakes: FakeCommands;
const dirs: string[] = [];
const started = process.cwd();
beforeEach(() => {
	if (process.platform !== "win32") fakes = installFakeCommands(["powershell.exe"]);
});
afterEach(() => {
	process.chdir(started);
	if (process.platform !== "win32") fakes.dispose();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A VHDX image and an empty folder to mount it at. */
function world() {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-win-output-")));
	dirs.push(dir);
	mkdirSync(join(dir, "images"));
	const imagePath = writeVhdxFixture(join(dir, "images", "wt.vhdx"));
	const mountPoint = join(dir, "wt");
	mkdirSync(mountPoint);
	return { dir, imagePath, mountPoint, format: "vhdx-ntfs" as const };
}

async function rejection(promise: Promise<unknown>): Promise<Error & { code?: string; retryable?: boolean }> {
	try {
		await promise;
	} catch (error) {
		assert.ok(error instanceof Error, String(error));
		return error;
	}
	assert.fail("expected a rejection");
}

/** What the script that refuses new files in the worktree folder prints when it did. */
const DENIED = { stdout: "DENIED\n" };

posixDescribe("what a failed Windows mount reports from PowerShell", () => {
	test("the first line of standard error that isn't blank, without what follows it", async () => {
		const w = world();
		fakes.queue("powershell.exe", [
			DENIED,
			{
				code: 1,
				stderr: "   \n\nThe device is not ready.\n    + CategoryInfo          : NotSpecified: (:) [], Exception\n",
			},
			DENIED,
			{ code: 1, stderr: "Mount-DiskImage : The device is not ready. At line:1 char:5\n+ x\n" },
		]);
		const controller = createDefaultMountController("win32");
		const action = `Failed to mount VHDX "${w.imagePath}" at "${w.mountPoint}"`;

		const first = await rejection(controller.mount(w));
		assert.ok(isSnapshotError(first));
		assert.equal(first.code, "io");
		assert.equal(first.message, `${action}: The device is not ready.`);
		assert.equal(
			(await rejection(controller.mount(w))).message,
			`${action}: Mount-DiskImage : The device is not ready.`,
		);
	});

	test("standard output when standard error holds only a newline", async () => {
		const w = world();
		fakes.queue("powershell.exe", [DENIED, { code: 1, stderr: "\n", stdout: "The device is not ready.\n" }]);

		const error = await rejection(createDefaultMountController("win32").mount(w));

		assert.equal(
			error.message,
			`Failed to mount VHDX "${w.imagePath}" at "${w.mountPoint}": The device is not ready.`,
		);
	});

	for (const [ending, stdout] of [
		["with no line ending", "NOTADMIN"],
		["with a Windows line ending", "NOTADMIN\r\n"],
	] as const) {
		test(`that it needs an Administrator shell when the script says NOTADMIN ${ending}`, async () => {
			const w = world();
			fakes.queue("powershell.exe", [DENIED, { code: 1, stdout }]);

			const error = await rejection(createDefaultMountController("win32").mount(w));

			assert.ok(isSnapshotError(error));
			assert.equal(error.code, "privileges");
			assert.match(error.message, /^Mounting worktree images on Windows needs an Administrator shell/u);
		});
	}

	test("a refusal from its tag line, wherever that line is and whatever follows the tag", async () => {
		const w = world();
		fakes.queue("powershell.exe", [
			DENIED,
			{ code: 7, stdout: "attached\nFOREIGN\t\\\\?\\Volume{22222222}\\  \n" },
			DENIED,
			{ code: 7, stdout: "attached\nFOREIGN\n" },
		]);
		const controller = createDefaultMountController("win32");

		const tagged = await rejection(controller.mount(w));
		assert.ok(isSnapshotError(tagged));
		assert.equal(tagged.code, "mount-mismatch");
		assert.ok(
			tagged.message.startsWith(
				`The folder "${w.mountPoint}" shows another disk's volume (\\\\?\\Volume{22222222}\\), not this worktree's image`,
			),
			tagged.message,
		);
		const bare = await rejection(controller.mount(w));
		assert.ok(bare.message.startsWith(`The folder "${w.mountPoint}" shows another disk's volume (unknown), not`));
	});

	test("that it couldn't check whether the image is attached, when that check fails", async () => {
		const w = world();
		// The image carries another chain's identity, so the mount asks first whether it is attached somewhere.
		fakes.queue("powershell.exe", [DENIED, { code: 1, stderr: "Get-DiskImage : The service is unavailable.\n" }]);

		const error = await rejection(createDefaultMountController("win32").mount({ ...w, chain: "chain-a" }));

		assert.equal(
			error.message,
			`Failed to check whether "${w.imagePath}" is attached: Get-DiskImage : The service is unavailable.`,
		);
	});

	test("deletes a shadow copy cleanly when PowerShell exits 0", async () => {
		fakes.queue("powershell.exe", [{ code: 0 }]);

		await createDefaultMountController("win32").release!({
			handle: { shadowId: "{11111111-2222-3333-4444-555555555555}" },
		});

		assert.equal(fakes.callsTo("powershell.exe").length, 1);
	});

	test("leaves a folder Node can't make to PowerShell, and goes on when its script succeeds", async () => {
		const w = world();
		// A folder under a file: Node can neither see nor make it, as with a mount point whose volume is gone.
		writeFileSync(join(w.dir, "file"), "");
		const folder = join(w.dir, "file", "wt");
		fakes.queue("powershell.exe", [{ stdout: "REMOVED\t\\??\\Volume{33333333}\\\n" }, DENIED]);

		await createDefaultMountController("win32").prepareMountPoint!(folder);

		assert.equal(fakes.callsTo("powershell.exe").length, 2);
	});

	test("stops a mount script as soon as it is stopped", { timeout: 20_000 }, async () => {
		const w = world();
		const stop = new AbortController();
		fakes.queue("powershell.exe", [DENIED, { sleepSeconds: 30 }]);
		const mounting = rejection(createDefaultMountController("win32").mount({ ...w, signal: stop.signal }));
		await vi.waitFor(() => assert.equal(fakes.callsTo("powershell.exe").length, 2), {
			timeout: 10_000,
			interval: 20,
		});
		const stoppedAt = performance.now();
		stop.abort(new Error("stopped by the test"));

		assert.equal((await mounting).message, "stopped by the test");
		assert.ok(performance.now() - stoppedAt < 10_000);
	});
});

posixDescribe("what the Windows controller says is attached and mounted, from PowerShell", () => {
	test("an image is attached or detached by the last line the script printed", async () => {
		const w = world();
		fakes.queue("powershell.exe", [{ stdout: "noise\nattached\n" }, { stdout: "noise\r\ndetached\r\n" }]);
		const controller = createDefaultMountController("win32");

		assert.deepEqual(await controller.attachedDevices!(w.imagePath), [w.imagePath]);
		assert.deepEqual(await controller.attachedDevices!(w.imagePath), []);
	});

	test("a script that failed fails the check, with what it wrote to standard error or its exit code", async () => {
		const w = world();
		fakes.queue("powershell.exe", [
			{ code: 1, stdout: "attached\n", stderr: "  Get-DiskImage : The service is unavailable.  \n" },
			{ code: 2, stdout: "attached\n" },
		]);
		const controller = createDefaultMountController("win32");

		await assert.rejects(controller.attachedDevices!(w.imagePath), {
			message: "Get-DiskImage : The service is unavailable.",
		});
		await assert.rejects(controller.attachedDevices!(w.imagePath), { message: "Get-DiskImage exited 2" });
	});

	test("a folder whose volume can't be told reports why, from its UNKNOWN line, standard error or the exit code", async () => {
		const w = world();
		// A mount point is a reparse point; Windows' storage is asked what it shows only then, and a link is one here too.
		const folder = join(w.dir, "mounted");
		mkdirSync(join(w.dir, "volume"));
		symlinkSync(join(w.dir, "volume"), folder, "dir");
		fakes.queue("powershell.exe", [
			{ code: 5, stdout: "noise\nUNKNOWN\tThe RPC server is unavailable.  \n" },
			{ code: 5, stderr: "  Get-Partition : Access is denied.  \n" },
			{ code: 5 },
		]);
		const controller = createDefaultMountController("win32");
		const prefix = `Windows couldn't tell whether a worktree image is mounted at "${folder}"`;

		const unknown = await rejection(controller.mountedImagePath!(folder));
		assert.ok(isSnapshotError(unknown));
		assert.equal(unknown.code, "io");
		assert.equal(unknown.message, `${prefix}: The RPC server is unavailable.`);
		assert.equal(
			(await rejection(controller.mountedImagePath!(folder))).message,
			`${prefix}: Get-Partition : Access is denied.`,
		);
		assert.equal((await rejection(controller.mountedImagePath!(folder))).message, `${prefix}: PowerShell exited 5`);
	});

	test("builtInWorktreeMountState resolves a parent alias before querying PowerShell, preserves leaf, and reports unknown on unresolved parent or PowerShell failure", async () => {
		const w = world();
		const realParent = join(w.dir, "real-parent");
		const aliasParent = join(w.dir, "alias-parent");
		mkdirSync(realParent);
		symlinkSync(realParent, aliasParent, "dir");
		const volumeTarget = join(w.dir, "volume");
		mkdirSync(volumeTarget);
		const canonicalFolder = join(realParent, "mounted");
		symlinkSync(volumeTarget, canonicalFolder, "dir");
		const aliasedFolder = join(aliasParent, "mounted");

		const controller = createDefaultMountController("win32");

		// 1. Reached through a parent alias: PowerShell must receive the canonical parent + leaf spelling and return "mounted".
		fakes.queue("powershell.exe", [{ code: 0, stdout: `${w.imagePath}\n` }]);
		assert.equal(await builtInWorktreeMountState(aliasedFolder, controller), "mounted");
		const psCalls = fakes.callsTo("powershell.exe");
		assert.equal(psCalls.length, 1);
		assert.ok(
			psCalls[0]!.join(" ").includes(canonicalFolder),
			`expected PowerShell query to use canonical parent spelling "${canonicalFolder}", got: ${psCalls[0]!.join(" ")}`,
		);

		// 2. PowerShell failure (exit 5) returns "unknown", never "detached".
		fakes.queue("powershell.exe", [{ code: 5, stdout: "UNKNOWN\tThe RPC server is unavailable.\n" }]);
		assert.equal(await builtInWorktreeMountState(aliasedFolder, controller), "unknown");

		// 3. Unresolvable parent returns "unknown" without claiming detached or calling PowerShell.
		fakes.clearCalls();
		assert.equal(await builtInWorktreeMountState(join(w.dir, "missing-parent", "mounted"), controller), "unknown");
		assert.equal(fakes.callsTo("powershell.exe").length, 0);
	});
});

posixDescribe("detaching a worktree with the Windows controller, as PowerShell reports it", () => {
	/** Restart Manager's report of a program using the worktree, as the detach script prints it. */
	const holder = (pid: string, name?: string) => (name === undefined ? `HOLDER\t${pid}` : `HOLDER\t${pid}\t${name}`);

	test("names at most eight programs using a busy worktree, each once, only from lines that name one", async () => {
		const w = world();
		const many = Array.from({ length: 10 }, (_, i) => holder(String(100 + i), `tool${i}`));
		fakes.queue("powershell.exe", [
			DENIED,
			{
				code: 3,
				stdout: [
					"LOCKED\t555\tsystem",
					holder("x12", "bad"),
					holder("12x", "bad"),
					holder("99"),
					...many,
					holder("100", "again"),
				].join("\n"),
			},
		]);

		const error = await rejection(createDefaultMountController("win32").unmount(w));

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "busy");
		const named = Array.from({ length: 7 }, (_, i) => `tool${i} (pid ${100 + i})`);
		assert.equal(
			error.message,
			`Windows can't detach the worktree image at "${w.mountPoint}" to save it, because programs are using the folder: unknown (pid 99), ${named.join(", ")}. Stop them (or leave the folder and close them), then save again. To detach anyway, run \`atomic snapshots save --force\`: those programs then lose their open files and fail their writes.`,
		);
	});

	test("names a program by at most 64 characters, and one with no name as unknown", () => {
		assert.equal(holderName(` ${"n".repeat(70)} `), "n".repeat(64));
		assert.equal(holderName("  "), "unknown");
	});

	test("goes back into the worktree after a detach that failed busy", async () => {
		const w = world();
		process.chdir(w.mountPoint);
		fakes.queue("powershell.exe", [DENIED, { code: 3, stdout: holder("100", "vim") }]);

		await rejection(createDefaultMountController("win32").unmount(w));

		assert.equal(process.cwd(), w.mountPoint);
	});

	test("goes back into the worktree and names at most eight programs when another program opens the image during detach", async () => {
		const w = world();
		process.chdir(w.mountPoint);
		const many = Array.from({ length: 10 }, (_, i) => holder(String(200 + i), `backup${i}`));
		fakes.queue("powershell.exe", [DENIED, { code: 9, stdout: ["IMAGE_IN_USE", ...many].join("\n") }]);

		const error = await rejection(createDefaultMountController("win32").unmount(w));

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "busy");
		assert.equal(error.retryable, true);
		const named = Array.from({ length: 8 }, (_, i) => `backup${i} (pid ${200 + i})`);
		assert.equal(
			error.message,
			`Nothing was saved: Windows couldn't finish detaching the worktree at "${w.mountPoint}", because another program (${named.join(", ")}) opened its image "${w.imagePath}" meanwhile. Close that program, such as a backup or sync tool, then save again.`,
		);
		assert.equal(process.cwd(), w.mountPoint);
	});

	for (const [what, replies, options] of [
		["the detach", [DENIED], {}],
		[
			"the detach that forces past the caller's own shells",
			[DENIED, { code: 3, stdout: `${holder("100", "zsh")}\n` }],
			{ forceWhenOnlyHeldBy: [100] },
		],
		[
			"the forced detach after only this process holds the worktree",
			[DENIED, { code: 3, stdout: `${holder(String(process.pid), "node")}\n` }],
			{ forceWhenOnlyHeldBy: [process.pid] },
		],
	] as const) {
		test(`goes back into the worktree when ${what} is stopped`, { timeout: 20_000 }, async () => {
			const w = world();
			process.chdir(w.mountPoint);
			const stop = new AbortController();
			fakes.queue("powershell.exe", [...replies, { sleepSeconds: 30 }]);
			const unmounting = rejection(
				createDefaultMountController("win32").unmount({ ...w, ...options, signal: stop.signal }),
			);
			await vi.waitFor(() => assert.equal(fakes.callsTo("powershell.exe").length, replies.length + 1), {
				timeout: 10_000,
				interval: 20,
			});
			assert.equal(process.cwd(), dirname(w.mountPoint));
			stop.abort(new Error("stopped by the test"));

			assert.equal((await unmounting).message, "stopped by the test");
			assert.equal(process.cwd(), w.mountPoint);
		});
	}
});

posixDescribe("asking Windows whether an image is attached, when PowerShell can't run", () => {
	test("leaves both questions unanswered", async () => {
		const w = world();
		rmSync(join(fakes.dir, "powershell.exe"));

		assert.deepEqual(await readWindowsAttachment(w.imagePath, w.mountPoint), {
			folderMounted: undefined,
			devices: undefined,
		});
	});
});

describe("read-only attach of an unsupported image format on Windows", () => {
	test("refuses attaching an xfs-raw image read-only on Windows with the format name", async () => {
		const w = world();
		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		try {
			await assert.rejects(
				attachImageReadOnly(w.imagePath, "xfs-raw", w.mountPoint),
				(error: unknown) =>
					error instanceof Error && error.message === 'Atomic has no read-only attach for "xfs-raw" images.',
			);
		} finally {
			if (originalPlatform !== undefined) Object.defineProperty(process, "platform", originalPlatform);
		}
	});
});
