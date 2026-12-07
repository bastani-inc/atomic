import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import {
	checkLeftAttached,
	detachedImageShowsListing,
} from "../../packages/coding-agent/src/core/snapshots/detached-image.js";
import {
	ImageAttachedElsewhere,
	ReadOnlyCheckLeftAttached,
	readBackingFileStamp,
	WindowsReadOnlyCheckSession,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { tempOwnerName } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import type { WorktreeImageFormat } from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * What a folder shows, at the file system's boundary: another volume while it holds a `.volume` file (the fake
 * `hdiutil` below makes and removes it as it attaches and detaches), and nothing readable while it holds `.unreadable`.
 */
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const { existsSync: exists } = await import("node:fs");
	/** What `read` answers for `path`, as the folder's markers say it shows. */
	const shown = async <S extends { dev: number | bigint }>(path: string, read: () => Promise<S>): Promise<S> => {
		if (exists(`${path}/.unreadable`)) {
			throw Object.assign(new Error(`EACCES: permission denied, stat '${path}'`), { code: "EACCES" });
		}
		const real = await read();
		if (!exists(`${path}/.volume`)) return real;
		const dev = typeof real.dev === "bigint" ? real.dev + 1n : real.dev + 1;
		return Object.assign(Object.create(Object.getPrototypeOf(real)), real, { dev });
	};
	const stat = ((...args: Parameters<typeof actual.stat>) =>
		shown(String(args[0]), () => actual.stat(...args))) as typeof actual.stat;
	const lstat = ((...args: Parameters<typeof actual.lstat>) =>
		shown(String(args[0]), () => actual.lstat(...args))) as typeof actual.lstat;
	return { ...actual, default: { ...actual, stat, lstat }, stat, lstat };
});

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** Runs `run` with fake tools first on `PATH`; each logs its arguments to `calls`. */
async function withFakeTools(
	root: string,
	tools: Readonly<Record<string, string>>,
	run: () => Promise<void>,
): Promise<void> {
	const bin = join(root, "bin");
	mkdirSync(bin, { recursive: true });
	for (const [name, body] of Object.entries(tools)) {
		writeFileSync(join(bin, name), `#!/bin/sh\necho "$*" >> "${join(root, "calls")}"\n${body}\n`);
		chmodSync(join(bin, name), 0o755);
	}
	const previousPath = process.env.PATH;
	process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
	try {
		await run();
	} finally {
		process.env.PATH = previousPath;
	}
}

/** A detached worktree image in its own folder, and what a save recorded for it. */
async function detachedImage(format: WorktreeImageFormat = "apfs-sparseimage") {
	const root = mkdtempSync(join(tmpdir(), "atomic-image-check-"));
	tempDirs.push(root);
	mkdirSync(join(root, "images"));
	const imagePath = join(root, "images", format === "vhdx-ntfs" ? "worktree.vhdx" : "worktree.sparseimage");
	writeFileSync(imagePath, "image");
	const stamp = await readBackingFileStamp(imagePath);
	const check = () => detachedImageShowsListing(imagePath, format, "d".repeat(64), stamp, undefined);
	const calls = () =>
		existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n") : [];
	/** A check folder beside the image, as a process with ID `pid` names it. */
	const checkFolder = async (pid: number, suffix: string) => {
		const ownTag = (await tempOwnerName()).split("-")[1]!;
		const folder = join(root, "images", `.atomic-image-check-${pid}-${ownTag}-${suffix}`);
		mkdirSync(folder);
		return folder;
	};
	return { root, imagePath, stamp, check, calls, checkFolder };
}

/** The source of the image-platform module, for a process this test starts. */
const imagePlatformSource = fileURLToPath(
	new URL("../../packages/coding-agent/src/core/snapshots/image-platform.ts", import.meta.url),
);
const has = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();

/** The ID of a process that has exited. */
const deadPid = () => spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;

// `$6` is the folder `hdiutil attach ... -mountpoint FOLDER IMAGE` attaches at; `$2` the one `hdiutil detach FOLDER` names.
const attachesThenFails = 'if [ "$1" = attach ]; then touch "$6/.volume"; exit 1; fi';
const detachRemovesVolume = 'if [ "$1" = detach ]; then rm -f "$2/.volume"; fi';
/** `hdiutil info -plist` listing `paths` as attached images. */
const infoListing = (...paths: string[]) =>
	`if [ "$1" = info ]; then printf '%s' '<plist><dict><key>images</key><array>${paths.map((path) => `<dict><key>image-path</key><string>${path}</string></dict>`).join("")}</array></dict></plist>'; fi`;

describe.skipIf(process.platform === "win32")("a read-only check of a detached image", () => {
	test("whose attach failed but left a volume it can't detach stops the caller and says how to detach it", async () => {
		const image = await detachedImage();

		await withFakeTools(image.root, { hdiutil: `${attachesThenFails}; exit 1` }, async () => {
			await assert.rejects(image.check(), (error: unknown) => {
				assert.ok(error instanceof ReadOnlyCheckLeftAttached);
				assert.equal(error.code, "busy");
				assert.match(error.message, /read-only at "[^"]*\.atomic-image-check-[^"]*" to check its files/u);
				assert.match(error.message, /`hdiutil detach -force [^`]*\.atomic-image-check-[^`]*`/u);
				assert.match(checkLeftAttached(error), /couldn't detach it again/u);
				return true;
			});
		});
		const folder = image.calls()[0]!.split(" ")[5]!;
		assert.deepEqual(image.calls().slice(1), [`detach ${folder}`, `detach -force ${folder}`]);
		assert.ok(existsSync(folder), "the folder the image is still attached at stays");
	});

	test("whose attach failed and whose undo detached what it left reports the image unchecked", async () => {
		const image = await detachedImage();

		await withFakeTools(
			image.root,
			{ hdiutil: `${attachesThenFails}; ${detachRemovesVolume}; ${infoListing()}; exit 0` },
			async () => {
				assert.equal(await image.check(), undefined);
			},
		);
		const folder = image.calls()[0]!.split(" ")[5]!;
		assert.deepEqual(image.calls().slice(1), [`detach ${folder}`, "info -plist"]);
		assert.equal(existsSync(folder), false);
	});

	test("whose attach failed because another program has the image attached, under any spelling, stops the caller", async () => {
		const image = await detachedImage();
		// The same file through a linked folder, as `hdiutil info` may list it.
		const linked = join(image.root, "linked");
		symlinkSync(join(image.root, "images"), linked);
		const other = join(image.root, "other.sparseimage");
		writeFileSync(other, "another image");

		await withFakeTools(
			image.root,
			{
				hdiutil: `if [ "$1" = attach ]; then exit 1; fi; ${infoListing(other, join(linked, "worktree.sparseimage"))}; exit 0`,
			},
			async () => {
				await assert.rejects(image.check(), (error: unknown) => {
					assert.ok(error instanceof ImageAttachedElsewhere);
					assert.equal(error.code, "busy");
					assert.match(error.message, /is attached by another program/u);
					return true;
				});
			},
		);
		const folder = image.calls()[0]!.split(" ")[5]!;
		assert.equal(existsSync(folder), false, "the check's own folder is removed");
	});

	for (const [name, info] of [
		["can't be read", "exit 1"],
		["isn't a listing", "echo garbage"],
		["lists an image that can't be found", ""],
		[
			"has a record that names no file",
			`echo '<plist><dict><key>images</key><array><dict><key>image-type</key><string>sparse disk image</string></dict></array></dict></plist>'`,
		],
		[
			"ends part way",
			`echo '<plist><dict><key>images</key><array><dict><key>image-path</key><string>/x</string></dict>'`,
		],
		// The first list holds this image; a reader that kept the last would see none.
		["gives a key twice", "duplicate"],
	] as const) {
		test(`whose attach failed and whose attachment listing ${name} stops the caller as unknown`, async () => {
			const image = await detachedImage();
			const listing =
				info === ""
					? infoListing(join(image.root, "gone.sparseimage"))
					: info === "duplicate"
						? `if [ "$1" = info ]; then echo '<plist><dict><key>images</key><array><dict><key>image-path</key><string>${image.imagePath}</string></dict></array><key>images</key><array/></dict></plist>'; fi`
						: `if [ "$1" = info ]; then ${info}; fi`;

			await withFakeTools(
				image.root,
				{ hdiutil: `if [ "$1" = attach ]; then exit 1; fi; ${listing}; exit 0` },
				async () => {
					await assert.rejects(image.check(), (error: unknown) => {
						assert.ok(error instanceof ReadOnlyCheckLeftAttached);
						assert.match(error.message, /couldn't tell whether the worktree image .* is attached/u);
						assert.match(error.message, /`hdiutil info`/u);
						return true;
					});
				},
			);
		});
	}

	test("that can't read what its folder shows after a failed attach stops the caller and keeps the folder", async () => {
		const image = await detachedImage();

		await withFakeTools(
			image.root,
			{ hdiutil: 'if [ "$1" = attach ]; then touch "$6/.unreadable"; exit 1; fi; exit 0' },
			async () => {
				await assert.rejects(image.check(), (error: unknown) => {
					assert.ok(error instanceof ReadOnlyCheckLeftAttached);
					// Not known to be attached: the text says it can't tell, and points at `hdiutil info` for the device.
					assert.match(error.message, /couldn't tell whether the worktree image .* is attached/u);
					assert.match(error.message, /`hdiutil detach DEVICE`, DEVICE being the one that command lists/u);
					return true;
				});
			},
		);
		const folder = image.calls()[0]!.split(" ")[5]!;
		assert.ok(existsSync(join(folder, ".unreadable")), "the folder stays as it is");
	});

	test("first detaches and removes the check folders a killed process left, and leaves any it can't confirm", async () => {
		const image = await detachedImage();
		const left = await image.checkFolder(deadPid(), "abc123");
		writeFileSync(join(left, ".volume"), "");
		const unreadable = await image.checkFolder(deadPid(), "ghi789");
		writeFileSync(join(unreadable, ".unreadable"), "");
		const live = await image.checkFolder(process.pid, "def456");
		writeFileSync(join(live, ".volume"), "");

		await withFakeTools(
			image.root,
			{ hdiutil: `if [ "$1" = attach ]; then exit 1; fi; ${detachRemovesVolume}; ${infoListing()}; exit 0` },
			async () => {
				assert.equal(await image.check(), undefined);
			},
		);

		assert.equal(image.calls()[0], `detach ${left}`);
		assert.equal(existsSync(left), false, "the killed process's check is detached and removed");
		assert.ok(existsSync(join(unreadable, ".unreadable")), "a check folder whose state can't be read stays");
		assert.ok(existsSync(join(live, ".volume")), "a running process's check stays attached");
	});

	/**
	 * A stand-in for the Windows check's PowerShell session: it says it is ready, reads the folder, answers with
	 * `attach`, and, when that leaves the image attached, reads the next line and answers with `detach`. It notes what
	 * it was asked in `session-log`, and a reclaim (another PowerShell) gets `reclaim`.
	 */
	const windowsTools = (root: string, attach: string, detach = "", reclaim = "exit 1") => {
		const log = join(root, "session-log");
		return {
			"powershell.exe": [
				'case "$*" in',
				"*ATOMIC_CHECK_READY*)",
				`  echo started >> "${log}"`,
				"  echo ATOMIC_CHECK_READY",
				`  IFS= read -r line || { echo "ended before attaching" >> "${log}"; exit 0; }`,
				'  folder=$(printf %s "$line" | base64 -d)',
				`  echo "attach $folder" >> "${log}"`,
				`  ${attach}`,
				`  IFS= read -r next; echo "then \${next:-end of input}" >> "${log}"`,
				`  ${detach}`,
				"  ;;",
				`*"Get-Partition | Where-Object"*) ${reclaim} ;;`,
				"esac",
				"exit 0",
			].join("\n"),
		};
	};
	const sessionLog = (root: string) =>
		existsSync(join(root, "session-log")) ? readFileSync(join(root, "session-log"), "utf8").trim().split("\n") : [];

	// What the Windows session prints decides: only a confirmed outcome lets the caller go on.
	for (const [name, attach, stops] of [
		["failed and reported that its undo left the image attached", 'echo "Mount-DiskImage failed" >&2; exit 1', true],
		["ended without an outcome", "exit 0", true],
		["failed and confirmed that nothing of it is attached", "echo ATOMIC_CHECK_NOT_ATTACHED; exit 1", false],
		["found the image attached already", "echo ATOMIC_CHECK_ATTACHED_ELSEWHERE; exit 1", true],
	] as const) {
		test(`on Windows, whose attach ${name}, ${stops ? "stops the caller" : "reports the image unchecked"}`, async () => {
			const image = await detachedImage("vhdx-ntfs");

			await withFakeTools(image.root, windowsTools(image.root, attach), async () => {
				if (stops) {
					await assert.rejects(image.check(), (error: unknown) => {
						assert.ok(error instanceof ReadOnlyCheckLeftAttached || error instanceof ImageAttachedElsewhere);
						assert.equal(error instanceof ImageAttachedElsewhere, name === "found the image attached already");
						assert.match(error.message, /`Dismount-DiskImage -ImagePath [^`]*worktree\.vhdx`/u);
						return true;
					});
				} else {
					assert.equal(await image.check(), undefined);
				}
			});
		});
	}

	test("on Windows, whose session never starts, or ends before it reads the folder, reports the image unchecked", async () => {
		// No PowerShell at all: the session never starts.
		const missing = await detachedImage("vhdx-ntfs");
		const previousPath = process.env.PATH;
		process.env.PATH = join(missing.root, "no-programs");
		try {
			assert.equal(await missing.check(), undefined);
		} finally {
			process.env.PATH = previousPath;
		}

		// A PowerShell that fails before it says it is ready never had a folder to attach the image at.
		const failed = await detachedImage("vhdx-ntfs");
		await withFakeTools(failed.root, { "powershell.exe": 'echo "Import-Module failed" >&2; exit 1' }, async () => {
			assert.equal(await failed.check(), undefined);
		});
	});

	test("on Windows detaches through the same session after the walk, and stops when it can't confirm it", async () => {
		for (const [detach, stops] of [
			["echo ATOMIC_CHECK_DETACHED", false],
			['echo "Dismount-DiskImage failed" >&2; echo ATOMIC_CHECK_LEFT_ATTACHED; exit 1', true],
			['echo "Get-DiskImage failed" >&2; echo ATOMIC_CHECK_DETACH_UNKNOWN; exit 1', true],
		] as const) {
			const image = await detachedImage("vhdx-ntfs");

			await withFakeTools(image.root, windowsTools(image.root, "echo ATOMIC_CHECK_ATTACHED", detach), async () => {
				if (stops) {
					await assert.rejects(image.check(), (error: unknown) => {
						assert.ok(error instanceof ReadOnlyCheckLeftAttached);
						// Only a reported leftover is called attached; a state Windows didn't report is unknown.
						if (detach.includes("UNKNOWN")) assert.match(error.message, /couldn't tell whether/u);
						else assert.match(error.message, /couldn't detach it again/u);
						return true;
					});
				} else assert.equal(await image.check(), undefined);
			});

			const log = sessionLog(image.root);
			assert.equal(log.filter((line) => line === "started").length, 1, "one PowerShell session for the check");
			assert.match(log[1]!, /^attach .*\.atomic-image-check-/u);
			assert.equal(log[2], "then detach");
		}
	});

	test("on Windows uses a session started before the detach, and ends one it didn't need", async () => {
		const image = await detachedImage("vhdx-ntfs");

		await withFakeTools(
			image.root,
			windowsTools(image.root, "echo ATOMIC_CHECK_ATTACHED", "echo ATOMIC_CHECK_DETACHED"),
			async () => {
				const early = await WindowsReadOnlyCheckSession.start(image.imagePath);
				assert.equal(
					await detachedImageShowsListing(
						image.imagePath,
						"vhdx-ntfs",
						"d".repeat(64),
						image.stamp,
						undefined,
						early,
					),
					undefined,
				);
				// A session for a check that never attaches (here: no recorded files) ends with nothing attached.
				const unused = await WindowsReadOnlyCheckSession.start(image.imagePath);
				assert.equal(
					await detachedImageShowsListing(image.imagePath, "vhdx-ntfs", undefined, image.stamp, undefined, unused),
					undefined,
				);
				await new Promise((resolve) => setTimeout(resolve, 200));
			},
		);

		const log = sessionLog(image.root);
		assert.equal(log.filter((line) => line === "started").length, 2, "no session besides the two started early");
		assert.equal(log.at(-1), "ended before attaching");
	});

	test.skipIf(has("bun") === "")(
		"on Windows detaches the image by itself when the process that started the check dies while it is attached",
		async () => {
			const image = await detachedImage("vhdx-ntfs");
			const folder = join(image.root, "images", "check");
			mkdirSync(folder);
			const script = join(image.root, "start-check.ts");
			writeFileSync(
				script,
				[
					`import { WindowsReadOnlyCheckSession } from ${JSON.stringify(imagePlatformSource)};`,
					`const session = await WindowsReadOnlyCheckSession.start(${JSON.stringify(image.imagePath)});`,
					`console.log(await session.attach(${JSON.stringify(folder)}));`,
					"await new Promise(() => {});",
					"",
				].join("\n"),
			);

			await withFakeTools(
				image.root,
				windowsTools(
					image.root,
					"echo ATOMIC_CHECK_ATTACHED",
					`echo detached >> "${join(image.root, "session-log")}"; echo ATOMIC_CHECK_DETACHED`,
				),
				async () => {
					const parent = spawn("bun", [script], { stdio: ["ignore", "pipe", "inherit"] });
					const said = await new Promise<string>((resolve) =>
						parent.stdout.once("data", (chunk) => resolve(String(chunk).trim())),
					);
					assert.equal(said, "ATOMIC_CHECK_ATTACHED");
					parent.kill("SIGKILL");
					await new Promise((resolve) => parent.once("exit", resolve));
				},
			);
			const deadline = Date.now() + 10_000;
			while (!sessionLog(image.root).includes("detached") && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}

			assert.deepEqual(sessionLog(image.root), ["started", `attach ${folder}`, "then end of input", "detached"]);
		},
	);

	test("on Windows reclaims a killed process's check folder only when this image is what it shows", async () => {
		const image = await detachedImage("vhdx-ntfs");
		// Another image's check, beside this one: the reclaim finds another disk at the folder and leaves it.
		const other = await image.checkFolder(deadPid(), "other1");
		const own = await image.checkFolder(deadPid(), "own111");
		// The folder's own volume and the partitions' access paths disagree: what it shows isn't known, so it stays.
		const unsure = await image.checkFolder(deadPid(), "unsure");
		writeFileSync(join(image.root, "answers"), `${other} OTHER\n${own} BARE\n${unsure} UNKNOWN\n`);

		await withFakeTools(
			image.root,
			windowsTools(
				image.root,
				"echo ATOMIC_CHECK_NOT_ATTACHED; exit 1",
				"",
				`while read -r folder answer; do case "$*" in *"$folder"*) echo "$answer"; exit 0 ;; esac; done < "${join(image.root, "answers")}"; exit 1`,
			),
			async () => {
				assert.equal(await image.check(), undefined);
			},
		);

		assert.ok(existsSync(other), "another image's check folder stays");
		assert.ok(existsSync(unsure), "a check folder whose volume isn't known stays");
		assert.equal(existsSync(own), false, "this image's check folder, confirmed bare, is removed");
	});
});
