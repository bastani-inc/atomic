import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileSystemOf, hasExtendedAttribute } from "@bastani/atomic-natives";
import { afterEach, describe, type TestContext, test } from "vitest";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-native-fs-")));
	tempDirs.push(dir);
	return dir;
}

/** `test` on the systems in `platforms`; elsewhere a skipped test whose title says why. */
function testOn(platforms: readonly NodeJS.Platform[], why: string) {
	return (title: string, body: (context: TestContext) => Promise<void>): void => {
		if (platforms.includes(process.platform)) test(title, body);
		else test.skip(`${title} (skipped: ${why})`, body);
	};
}

/** Sets the extended attribute `name` on `path` with Python; false when it can't (no Python, or no user attributes). */
function setExtendedAttribute(path: string, name: string): boolean {
	const res = spawnSync("python3", ["-c", "import os, sys; os.setxattr(sys.argv[1], sys.argv[2], b'1')", path, name]);
	return res.status === 0;
}

describe("the file system that holds a folder, as the native module reads it", () => {
	const reading = testOn(["darwin", "win32"], "only macOS and Windows read it");
	const notReading = testOn(["linux"], "macOS and Windows read it");

	reading("names the local file system of the temporary folder", async () => {
		const fs = await fileSystemOf(makeTempDir());

		assert.equal(fs.local, true);
		const known = process.platform === "darwin" ? ["apfs", "hfs"] : ["NTFS", "ReFS"];
		assert.ok(known.includes(fs.name), fs.name);
	});

	reading("refuses a path with a NUL in it", async () => {
		await assert.rejects(fileSystemOf("a\0b"), { message: "the path contains a NUL byte" });
	});

	testOn(["darwin"], "only macOS reads a missing folder's file system as an error")(
		"says why it can't read a folder that doesn't exist",
		async () => {
			await assert.rejects(fileSystemOf(join(makeTempDir(), "missing")), { message: /^statfs: /u });
		},
	);

	notReading("isn't read on Linux", async () => {
		await assert.rejects(fileSystemOf(makeTempDir()), {
			message: "fileSystemOf is only supported on macOS and Windows",
		});
	});
});

describe("whether a file carries an extended attribute, as the native module reads it", () => {
	const reading = testOn(["linux"], "only Linux reads them");

	reading("finds an attribute a file carries, and not one it doesn't", async (context) => {
		const file = join(makeTempDir(), "f");
		writeFileSync(file, "x");
		if (!setExtendedAttribute(file, "user.atomic-test")) {
			context.skip("this file system keeps no user attributes, or Python isn't installed");
		}

		assert.equal(await hasExtendedAttribute(file, "user.atomic-test"), true);
		assert.equal(await hasExtendedAttribute(file, "user.atomic-other"), false);
	});

	reading("says why it can't read a file that doesn't exist", async () => {
		await assert.rejects(hasExtendedAttribute(join(makeTempDir(), "missing"), "user.x"), {
			message: /^lgetxattr: /u,
		});
	});

	testOn(["darwin", "win32"], "Linux reads them")("isn't read off Linux", async () => {
		await assert.rejects(hasExtendedAttribute(makeTempDir(), "user.x"), {
			message: "hasExtendedAttribute is only supported on Linux",
		});
	});
});
