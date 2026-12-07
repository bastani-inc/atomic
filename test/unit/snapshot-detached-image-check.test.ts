/**
 * The check that decides a detached macOS or Windows worktree image is untouched although its stamp moved (detaching
 * rewrites the image's own bookkeeping). It counts only when the image is the file the worktree recorded, a private
 * read-only attach shows the recorded listing, the detach is confirmed and its folder removed, and the image is still
 * that file, unwritten, afterwards. Run against fake `hdiutil` and `powershell.exe` commands, with what the attached
 * volume shows given by the test.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	type BackingFileStatStamp,
	readBackingFileStamp,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";

/** Whether the attached volume shows the recorded listing; the attach and detach are what these cases vary. */
const listing = vi.hoisted(() => ({ matches: true }));

vi.mock("../../packages/coding-agent/src/core/snapshots/worktree-changes.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/worktree-changes.js")>();
	return { ...real, worktreeMatchesRecordedListing: async () => listing.matches };
});

const { detachedImageShowsListing } = await import("../../packages/coding-agent/src/core/snapshots/detached-image.js");
type RecordedListing = import("../../packages/coding-agent/src/core/snapshots/worktree-changes.js").RecordedListing;

/** The listing a save recorded; whether the attached volume shows it is `listing.matches`. */
const RECORDED: RecordedListing = { digest: "d".repeat(64), fixedAt: { wallMs: 0, monotonicMs: 0, bootId: "boot" } };
const roots: string[] = [];
let previousEnv: Readonly<Record<string, string | undefined>> | undefined;

afterEach(() => {
	listing.matches = true;
	for (const [name, value] of Object.entries(previousEnv ?? {})) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	previousEnv = undefined;
	while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

interface Image {
	readonly root: string;
	readonly path: string;
	readonly stamp: BackingFileStatStamp;
	/** Every run of the fake attach tool, as its arguments joined by spaces. */
	calls(): string[];
	/** The private folder the last run named, as one argument. */
	folder(): string;
}

/**
 * An image file and a fake `tool` command on PATH. For `hdiutil`, `attach` and `detach` are fixed shell lines run for
 * those steps (`$folder` is the private folder, `$image` the image); every run exits 0 unless its line says otherwise.
 */
async function image(
	tool: "hdiutil" | "powershell.exe",
	steps: { readonly attach?: string; readonly detach?: string } = {},
): Promise<Image> {
	const root = mkdtempSync(join(tmpdir(), "atomic-detached-check-"));
	roots.push(root);
	const path = join(root, "worktree.img");
	writeFileSync(path, "image");
	const stamp = await readBackingFileStamp(path);
	const bin = join(root, "bin");
	mkdirSync(bin);
	const log = join(root, "calls");
	writeFileSync(log, "");
	// The fake reads every path from the environment, so no path is ever part of its shell source. hdiutil gets the
	// folder after `-mountpoint` to attach, and last to detach.
	const script =
		tool === "hdiutil"
			? [
					'image="$ATOMIC_TEST_IMAGE"',
					'folder=""; prev=""; for a in "$@"; do [ "$prev" = -mountpoint ] && folder="$a"; prev="$a"; done',
					'[ "$1" = detach ] && folder="$prev"',
					'printf "%s" "$folder" > "$ATOMIC_TEST_FOLDER_FILE"',
					`if [ "$1" = attach ]; then ${steps.attach ?? "exit 0"}; else ${steps.detach ?? "exit 0"}; fi`,
				].join("\n")
			: [
					// The Windows check's PowerShell session: ready, read the folder, attached; read the next line, detached.
					'case "$*" in',
					"*ATOMIC_CHECK_READY*)",
					"  echo ATOMIC_CHECK_READY",
					"  IFS= read -r line || exit 0",
					"  echo ATOMIC_CHECK_ATTACHED",
					"  IFS= read -r next",
					"  echo ATOMIC_CHECK_DETACHED",
					"  ;;",
					"esac",
				].join("\n");
	writeFileSync(join(bin, tool), `#!/bin/sh\necho "$*" >> "$ATOMIC_TEST_CALLS"\n${script}\nexit 0\n`);
	chmodSync(join(bin, tool), 0o755);
	previousEnv ??= {
		PATH: process.env.PATH,
		ATOMIC_TEST_IMAGE: process.env.ATOMIC_TEST_IMAGE,
		ATOMIC_TEST_FOLDER_FILE: process.env.ATOMIC_TEST_FOLDER_FILE,
		ATOMIC_TEST_CALLS: process.env.ATOMIC_TEST_CALLS,
	};
	process.env.PATH = `${bin}${delimiter}${previousEnv.PATH ?? ""}`;
	process.env.ATOMIC_TEST_IMAGE = path;
	process.env.ATOMIC_TEST_FOLDER_FILE = join(root, "folder");
	process.env.ATOMIC_TEST_CALLS = log;
	return {
		root,
		path,
		stamp,
		calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
		folder: () => readFileSync(join(root, "folder"), "utf8"),
	};
}

const check = (at: Image, expectedFile: Pick<BackingFileStatStamp, "dev" | "ino"> | undefined = at.stamp) =>
	detachedImageShowsListing(at.path, "apfs-sparseimage", RECORDED, expectedFile, undefined);

describe.skipIf(process.platform === "win32")("whether a detached image shows its recorded listing", () => {
	test("a Windows image is checked through its own read-only attach, as a macOS one is", async () => {
		const at = await image("powershell.exe");
		assert.deepEqual(await detachedImageShowsListing(at.path, "vhdx-ntfs", RECORDED, at.stamp, undefined), at.stamp);
		assert.equal(at.calls().length, 1, "one PowerShell session attached and detached the image");
	});

	test("nothing is attached for a worktree that recorded no listing or no image file", async () => {
		const at = await image("hdiutil");
		assert.equal(
			await detachedImageShowsListing(at.path, "apfs-sparseimage", undefined, at.stamp, undefined),
			undefined,
		);
		assert.equal(
			await detachedImageShowsListing(at.path, "apfs-sparseimage", RECORDED, undefined, undefined),
			undefined,
		);
		assert.deepEqual(at.calls(), []);
	});

	test("nothing is attached when the image is gone or another file is at its path", async () => {
		const at = await image("hdiutil");
		assert.equal(await check(at, { dev: at.stamp.dev, ino: `${BigInt(at.stamp.ino) + 1n}` }), undefined);
		assert.equal(await check(at, { dev: `${BigInt(at.stamp.dev) + 1n}`, ino: at.stamp.ino }), undefined);
		rmSync(at.path);
		assert.equal(await check(at), undefined);
		assert.deepEqual(at.calls(), []);
	});

	test("is no when the attached volume doesn't show the recorded listing", async () => {
		const at = await image("hdiutil");
		listing.matches = false;
		assert.equal(await check(at), undefined);
	});

	test("is no when the private folder can't be removed after the detach", async () => {
		// The detach says it is done but leaves a file behind, so the folder is no empty, unmounted folder.
		const at = await image("hdiutil", { detach: 'touch "$folder/left-behind"' });
		assert.equal(await check(at), undefined);
		// The check's own folder beside the image, left behind with the folder the volume was attached at, which still
		// holds the file.
		const folder = at.folder();
		assert.equal(basename(folder), "mnt");
		assert.equal(dirname(dirname(folder)), at.root);
		assert.match(basename(dirname(folder)), /^\.atomic-image-check-/u);
	});

	test("is no when the image file was written, replaced or removed while it was checked", async () => {
		for (const detach of [
			'touch -t 203001010000 "$image"',
			'cp "$image" "$image.new" && mv "$image.new" "$image"',
			'rm "$image"',
		]) {
			const at = await image("hdiutil", { detach });
			assert.equal(await check(at), undefined, detach);
		}
	});

	test("is yes, with the image's stamp, when all of that holds", async () => {
		const at = await image("hdiutil");
		const later = new Date(Date.now() + 60_000);
		// Detaching rewrites the image's bookkeeping in the real tool: the stamp it records moved before the check.
		utimesSync(at.path, later, later);
		const moved = await readBackingFileStamp(at.path);
		assert.deepEqual(await check(at), moved);
	});
});
