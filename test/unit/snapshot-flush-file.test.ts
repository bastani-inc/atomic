import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { fdatasyncFile } from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";

const realPlatform = process.platform;
const tempDirs: string[] = [];

afterEach(() => {
	Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
	for (const dir of tempDirs.splice(0)) {
		chmodSync(dir, 0o700);
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-flush-")));
	tempDirs.push(dir);
	return dir;
}

/** Runs the rest of the test as Windows would: the flush opens the file for writing there. */
function asOnWindows(): void {
	Object.defineProperty(process, "platform", { value: "win32", configurable: true });
}

/** Whether file modes stop this process: not as root, and not on Windows, which keeps only a read-only attribute. */
const posixPermissions = realPlatform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
const withPermissions = posixPermissions ? test : test.skip;
const permissionsTitle = (title: string) =>
	posixPermissions ? title : `${title} (skipped: as root, or on Windows, file modes refuse nothing)`;
/** Whether a file can be made one this process may not write: a mode off Windows (not as root), the read-only attribute on it. */
const readOnlyApplies = realPlatform === "win32" || posixPermissions;

describe("flushing a disk image file", () => {
	test("on Windows, flushes a file it can write, which it opens for writing", async () => {
		asOnWindows();
		const file = join(makeTempDir(), "image.vhdx");
		writeFileSync(file, "content");

		await fdatasyncFile(file);

		assert.equal(readFileSync(file, "utf8"), "content");
	});

	(readOnlyApplies ? test : test.skip)(
		`on Windows, a file it may not write has nothing to flush${readOnlyApplies ? "" : " (skipped: root writes every file)"}`,
		async () => {
			asOnWindows();
			const file = join(makeTempDir(), "image.vhdx");
			writeFileSync(file, "content");
			chmodSync(file, 0o444);

			await fdatasyncFile(file);
		},
	);

	withPermissions(permissionsTitle("elsewhere, flushes a file it may only read"), async () => {
		const file = join(makeTempDir(), "image.img");
		writeFileSync(file, "content");
		chmodSync(file, 0o444);

		await fdatasyncFile(file);
	});

	withPermissions(permissionsTitle("elsewhere, a file it may not read is reported"), async () => {
		const file = join(makeTempDir(), "image.img");
		writeFileSync(file, "content");
		chmodSync(file, 0o000);

		let error: unknown;
		try {
			error = await fdatasyncFile(file).then(
				() => assert.fail("expected a refusal"),
				(caught: unknown) => caught,
			);
		} finally {
			chmodSync(file, 0o600);
		}

		assert.ok(isSnapshotError(error), String(error));
		assert.ok(error.message.startsWith(`Could not flush "${file}" to disk: EACCES`), error.message);
	});

	withPermissions(
		permissionsTitle(
			"on Windows, a file it can neither write nor look at is reported with why it can't be looked at",
		),
		async () => {
			asOnWindows();
			const dir = makeTempDir();
			const shut = join(dir, "shut");
			mkdirSync(shut);
			const file = join(shut, "image.vhdx");
			writeFileSync(file, "content");
			chmodSync(shut, 0o000);

			let error: unknown;
			try {
				error = await fdatasyncFile(file).then(
					() => assert.fail("expected a refusal"),
					(caught: unknown) => caught,
				);
			} finally {
				chmodSync(shut, 0o700);
			}

			assert.ok(isSnapshotError(error), String(error));
			assert.equal(error.code, "io");
			assert.equal(error.retryable, false);
			assert.ok(error.message.startsWith(`Could not flush "${file}" to disk: EACCES`), error.message);
			assert.match(error.message, /, lstat '/u);
		},
	);

	test("a missing file can't be flushed, on Windows too, and trying again won't help", async () => {
		asOnWindows();
		const missing = join(makeTempDir(), "missing.vhdx");

		const error = await fdatasyncFile(missing).then(
			() => assert.fail("expected a refusal"),
			(caught: unknown) => caught,
		);

		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.retryable, false);
		assert.ok(error.message.startsWith(`Could not flush "${missing}" to disk: ENOENT`), error.message);
		assert.match(error.message, /, open '/u, "the error from opening it, not from looking at it");
	});
});
