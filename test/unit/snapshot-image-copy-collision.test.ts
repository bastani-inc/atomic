import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	cloneImageReflinkOrCopy,
	createPrivateCopyFolder,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { createPrivateFolder } from "../../packages/coding-agent/src/core/snapshots/private-state.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function hasCommand(command: string): boolean {
	try {
		execFileSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function folderWithImage(): { readonly dir: string; readonly source: string } {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-copy-publish-")));
	tempDirs.push(dir);
	const source = join(dir, "worktree.img");
	writeFileSync(source, Buffer.alloc(8192, 7));
	return { dir, source };
}

describe("publishing a copy of a worktree image", () => {
	test("a file already at the copy's name is refused, and left as it was", async () => {
		const { dir, source } = folderWithImage();
		const taken = join(dir, "copy.img");
		writeFileSync(taken, "someone else's file");

		await assert.rejects(
			cloneImageReflinkOrCopy(source, taken),
			(error: unknown) => error instanceof SnapshotError && /left as it is/u.test(error.message),
		);

		assert.equal(readFileSync(taken, "utf8"), "someone else's file");
		assert.deepEqual(readdirSync(dir).sort(), ["copy.img", "worktree.img"]);
	});

	test.skipIf(process.platform === "win32")(
		"a link at the copy's name is refused, neither followed nor removed",
		async () => {
			const { dir, source } = folderWithImage();
			const victim = join(dir, "victim.txt");
			writeFileSync(victim, "not to be written");
			const link = join(dir, "copy.img");
			symlinkSync(victim, link);

			await assert.rejects(
				cloneImageReflinkOrCopy(source, link),
				(error: unknown) => error instanceof SnapshotError,
			);

			assert.equal(readFileSync(victim, "utf8"), "not to be written");
			assert.ok(lstatSync(link).isSymbolicLink());
			assert.equal(readlinkSync(link), victim);
			assert.deepEqual(readdirSync(dir).sort(), ["copy.img", "victim.txt", "worktree.img"]);
		},
	);

	test("a copy that fails leaves the folder as it was", async () => {
		const { dir } = folderWithImage();
		writeFileSync(join(dir, "kept.txt"), "kept");

		await assert.rejects(cloneImageReflinkOrCopy(join(dir, "missing.img"), join(dir, "copy.img")));

		assert.deepEqual(readdirSync(dir).sort(), ["kept.txt", "worktree.img"]);
		assert.equal(readFileSync(join(dir, "kept.txt"), "utf8"), "kept");
	});

	test("a copy named by its content replaces the one already there when asked to", async () => {
		const { dir, source } = folderWithImage();
		const cached = join(dir, "base-0123.img");
		writeFileSync(cached, "an older copy");

		await cloneImageReflinkOrCopy(source, cached, { replace: true, mode: 0o444 });

		assert.deepEqual(readFileSync(cached), Buffer.alloc(8192, 7));
		assert.equal(existsSync(cached), true);
		assert.deepEqual(readdirSync(dir).sort(), ["base-0123.img", "worktree.img"]);
	});

	test("a folder that already has the copy folder's name is never adopted or removed", async () => {
		const { dir } = folderWithImage();
		const existing = join(dir, "taken-folder");
		mkdirSync(existing, { mode: 0o700 });
		writeFileSync(join(existing, "kept.txt"), "kept");

		await assert.rejects(createPrivateFolder(existing), (error: unknown) => {
			assert.equal((error as NodeJS.ErrnoException).code, "EEXIST");
			return true;
		});

		assert.equal(readFileSync(join(existing, "kept.txt"), "utf8"), "kept");
	});

	test.skipIf(process.platform === "win32")(
		"a copy folder is made 0700 even under a umask that takes this account's own bits away",
		async () => {
			const { dir } = folderWithImage();
			for (const mask of [0o277, 0o477]) {
				const folder = join(dir, `umask-${mask.toString(8)}`);
				const previous = process.umask(mask);
				try {
					await createPrivateFolder(folder);
				} finally {
					process.umask(previous);
				}
				assert.equal(lstatSync(folder).mode & 0o7777, 0o700, mask.toString(8));
			}
		},
	);

	test.skipIf(process.platform !== "darwin")(
		"a copy folder is refused where the folder it goes in passes another account a right to change new folders",
		async () => {
			const { dir } = folderWithImage();
			// An entry that applies only to new folders, giving another account the right to change their permissions.
			execFileSync("/bin/chmod", [
				"+a",
				"user:nobody allow writesecurity,file_inherit,directory_inherit,only_inherit",
				dir,
			]);
			const folder = join(dir, "copy-folder");
			await assert.rejects(
				createPrivateFolder(folder),
				(error: unknown) =>
					error instanceof SnapshotError &&
					error.code === "state-folder-not-private" &&
					/which passes to new folders/u.test(error.message),
			);
			assert.equal(existsSync(folder), false);

			// Named through a link to that folder: the folder's own list is read, not the link's.
			const link = join(dirname(dir), `${basename(dir)}-link`);
			symlinkSync(dir, link);
			try {
				await assert.rejects(
					createPrivateFolder(join(link, "copy-folder")),
					(error: unknown) =>
						error instanceof SnapshotError &&
						error.code === "state-folder-not-private" &&
						/which passes to new folders/u.test(error.message),
				);
				assert.equal(existsSync(folder), false);
			} finally {
				rmSync(link, { force: true });
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"a copy folder in a folder other accounts can change is refused before anything is made or changed",
		async () => {
			const { dir } = folderWithImage();
			const shared = join(dir, "shared");
			mkdirSync(shared, { mode: 0o700 });
			chmodSync(shared, 0o777);
			const folder = join(shared, "copy-folder");
			await assert.rejects(
				createPrivateFolder(folder),
				(error: unknown) => error instanceof SnapshotError && error.code === "state-folder-not-private",
			);
			assert.equal(existsSync(folder), false, "the folder was made in a folder another account can change");
		},
	);

	test.skipIf(!(process.platform === "darwin" || (process.platform === "linux" && hasCommand("setfacl"))))(
		"a new copy folder keeps no access control entry from the folder it is made in, so only its mode decides",
		async () => {
			const { dir } = folderWithImage();
			// An entry that lets another account search what is made in the folder, without changing the folder itself.
			if (process.platform === "darwin") {
				execFileSync("/bin/chmod", ["+a", "user:nobody allow search,list,file_inherit,directory_inherit", dir]);
			} else {
				execFileSync("setfacl", ["-d", "-m", "u:65534:rx", dir]);
			}
			const folder = join(dir, "copy-folder");
			await createPrivateFolder(folder);
			if (process.platform === "darwin") {
				// `ls -led` prints a line per entry after the folder's own.
				assert.equal(execFileSync("/bin/ls", ["-led", folder], { encoding: "utf8" }).trim().split("\n").length, 1);
			} else {
				const acl = execFileSync("getfacl", ["-c", "-n", "-p", folder], { encoding: "utf8" });
				assert.ok(!acl.includes("65534"), acl);
			}
		},
	);

	test("the copy is made in a new folder inside the destination's folder that only this account can use", async () => {
		const { dir } = folderWithImage();

		const staging = await createPrivateCopyFolder(dir);
		tempDirs.push(staging);

		assert.equal(dirname(staging), dir);
		const st = lstatSync(staging);
		assert.ok(st.isDirectory() && !st.isSymbolicLink());
		if (process.platform !== "win32") {
			assert.equal(st.mode & 0o777, 0o700);
			assert.equal(st.uid, process.getuid!());
		}
	});
});
