import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	cpSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	changedBetween,
	keepChangedSince,
	makeTreeMatch,
	readTreeStamps,
	treeDifferences,
} from "../../packages/coding-agent/src/core/snapshots/files-in-place.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function folder(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function write(path: string, text: string, mtimeSeconds = 1_700_000_000): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
	utimesSync(path, mtimeSeconds, mtimeSeconds);
}

const posix = process.platform !== "win32";

/** The files as last saved: a copy of `live` as it is now, links copied as links. */
function savedCopy(live: string): string {
	const saved = folder("atomic-files-saved-");
	cpSync(live, saved, { recursive: true, verbatimSymlinks: true });
	return saved;
}

describe("making a live worktree hold an earlier version's files in place", () => {
	test("files, folders and links end up exactly like the earlier version, and extra entries go", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "src/index.ts"), "export const answer = 1;\n");
		write(join(earlier, "README.md"), "hello\n");
		write(join(earlier, "nested/deep/data.json"), "{}\n");
		if (posix) {
			symlinkSync("src/index.ts", join(earlier, "entry"));
			chmodSync(join(earlier, "README.md"), 0o640);
		}

		write(join(live, "src/index.ts"), "export const answer = 2;\n", 1_800_000_000);
		write(join(live, "src/added-later.ts"), "later\n");
		write(join(live, "nested"), "now a file\n");
		write(join(live, "README.md"), "hello\n");
		if (posix) symlinkSync("README.md", join(live, "entry"));

		const report = await makeTreeMatch(earlier, live, { saved: savedCopy(live) });

		assert.deepEqual(await treeDifferences(earlier, live), []);
		assert.equal(readFileSync(join(live, "src/index.ts"), "utf8"), "export const answer = 1;\n");
		assert.equal(readFileSync(join(live, "nested/deep/data.json"), "utf8"), "{}\n");
		assert.deepEqual(readdirSync(join(live, "src")), ["index.ts"]);
		assert.ok(report.removed >= 1, "the file added later is removed");
		assert.deepEqual(report.kept, []);
		if (posix) {
			assert.equal(readlinkSync(join(live, "entry")), "src/index.ts");
			assert.equal(statSync(join(live, "README.md")).mode & 0o777, 0o640);
		}
		assert.deepEqual(
			readdirSync(live).filter((name) => name.startsWith(".atomic-restore-files-")),
			[],
			"no temporary files are left behind",
		);
	});

	test.skipIf(!posix)(
		"a link in the live worktree is replaced, never written through, so nothing outside changes",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			const outside = folder("atomic-files-outside-");
			write(join(outside, "keep.txt"), "outside stays\n");
			write(join(earlier, "config/settings.json"), '{ "restored": true }\n');
			write(join(earlier, "secret-link-target.txt"), "inside\n");
			symlinkSync(outside, join(live, "config"));
			symlinkSync(join(outside, "keep.txt"), join(live, "secret-link-target.txt"));

			await makeTreeMatch(earlier, live, { saved: savedCopy(live) });

			assert.deepEqual(readdirSync(outside), ["keep.txt"]);
			assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "outside stays\n");
			assert.ok(lstatSync(join(live, "config")).isDirectory());
			assert.ok(lstatSync(join(live, "secret-link-target.txt")).isFile());
			assert.equal(readFileSync(join(live, "config/settings.json"), "utf8"), '{ "restored": true }\n');
			assert.deepEqual(await treeDifferences(earlier, live), []);
		},
	);

	test.skipIf(!posix)(
		"a link the earlier version holds is restored as a link that points where it pointed",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			const outside = folder("atomic-files-outside-");
			symlinkSync(outside, join(earlier, "cache"));
			write(join(live, "cache/stale.txt"), "stale\n");

			await makeTreeMatch(earlier, live, { saved: savedCopy(live) });

			assert.ok(lstatSync(join(live, "cache")).isSymbolicLink());
			assert.equal(readlinkSync(join(live, "cache")), outside);
			assert.deepEqual(readdirSync(outside), [], "restoring the link didn't write into what it points to");
		},
	);

	test("files that share contents through a hard link still share them afterwards", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "store/blob"), "shared\n");
		linkSync(join(earlier, "store/blob"), join(earlier, "node_modules-pkg"));

		await makeTreeMatch(earlier, live, { saved: savedCopy(live) });

		assert.equal(statSync(join(live, "store/blob")).ino, statSync(join(live, "node_modules-pkg")).ino);
	});

	test("a file changed after the match shows up as a difference", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "app.js"), "v1\n");
		await makeTreeMatch(earlier, live, { saved: savedCopy(live) });
		write(join(live, "app.js"), "v2 written by a dev server\n", 1_800_000_000);
		write(join(live, "server.log"), "started\n");

		assert.deepEqual(await treeDifferences(earlier, live), ["app.js", "server.log"]);
	});

	test("a file a running program changed after the save is kept and reported, never overwritten", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "app.js"), "v1\n");
		write(join(earlier, "server.log"), "old log\n");
		write(join(live, "app.js"), "v2\n", 1_800_000_000);
		write(join(live, "server.log"), "log at save time\n", 1_800_000_000);
		write(join(live, "scratch.txt"), "made before the save\n");
		const saved = await readTreeStamps(live);
		const savedFiles = savedCopy(live);

		writeFileSync(join(live, "server.log"), "a dev server kept logging\n");
		write(join(live, "new-after-save.txt"), "made after the save\n");

		const report = await makeTreeMatch(earlier, live, { saved: savedFiles, keep: keepChangedSince(saved) });

		assert.deepEqual(report.kept, ["new-after-save.txt", "server.log"]);
		assert.equal(readFileSync(join(live, "server.log"), "utf8"), "a dev server kept logging\n");
		assert.equal(readFileSync(join(live, "new-after-save.txt"), "utf8"), "made after the save\n");
		assert.equal(readFileSync(join(live, "app.js"), "utf8"), "v1\n", "unchanged since the save, so restored");
		assert.ok(!readdirSync(live).includes("scratch.txt"), "unchanged since the save, so removed");
		assert.deepEqual(await treeDifferences(earlier, live), ["new-after-save.txt", "server.log"]);
	});

	test("a file with the same size, time and permissions but other bytes is restored and counted as a difference", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "app.js"), "AAAA\n");
		write(join(live, "app.js"), "BBBB\n");

		assert.deepEqual(await treeDifferences(earlier, live), ["app.js"]);
		await makeTreeMatch(earlier, live, { saved: savedCopy(live) });

		assert.equal(readFileSync(join(live, "app.js"), "utf8"), "AAAA\n");
		assert.deepEqual(await treeDifferences(earlier, live), []);
	});

	test("folders a running program creates, removes or replaces after the save are kept as they are", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "logs/old.log"), "old\n");
		write(join(earlier, "cache/entry"), "v1\n");
		write(join(live, "logs/old.log"), "old\n");
		write(join(live, "cache/entry"), "v2\n", 1_800_000_000);
		const saved = await readTreeStamps(live);
		const savedFiles = savedCopy(live);

		mkdirSync(join(live, "uploads"));
		rmSync(join(live, "logs"), { recursive: true });
		rmSync(join(live, "cache"), { recursive: true });
		mkdirSync(join(live, "cache"));

		const report = await makeTreeMatch(earlier, live, { saved: savedFiles, keep: keepChangedSince(saved) });

		assert.deepEqual(report.kept, ["cache", "logs", "uploads"]);
		assert.ok(lstatSync(join(live, "uploads")).isDirectory(), "the empty folder made after the save stays");
		assert.equal(existsSync(join(live, "logs")), false, "the folder removed after the save isn't made again");
		assert.deepEqual(readdirSync(join(live, "cache")), [], "the folder made again after the save is left alone");
	});

	test.skipIf(!posix)(
		"a folder swapped for a link while the files are restored never leads a write outside the worktree",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			const outside = folder("atomic-files-outside-");
			write(join(outside, "keep.txt"), "outside stays\n");
			write(join(outside, "a-removed-first.txt"), "outside, same name\n");
			write(join(earlier, "config/settings.json"), '{ "restored": true }\n');
			write(join(earlier, "config/extra/deep.txt"), "deep\n");
			write(join(live, "config/settings.json"), '{ "restored": false }\n', 1_800_000_000);
			mkdirSync(join(live, "config/extra"));
			write(join(live, "config/a-removed-first.txt"), "goes\n");

			let swapped = false;
			const report = await makeTreeMatch(earlier, live, {
				saved: savedCopy(live),
				keep: (relPath) => {
					// Asked right before the first change inside "config", once its folder is open: swap that folder for a
					// link to a folder outside the worktree.
					if (relPath === "config/a-removed-first.txt" && !swapped) {
						swapped = true;
						renameSync(join(live, "config"), join(live, "config-moved"));
						symlinkSync(outside, join(live, "config"));
					}
					return false;
				},
			});

			assert.ok(swapped);
			assert.deepEqual(readdirSync(outside).sort(), ["a-removed-first.txt", "keep.txt"]);
			assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "outside stays\n");
			assert.equal(
				readFileSync(join(live, "config-moved/settings.json"), "utf8"),
				'{ "restored": true }\n',
				"the writes went on into the folder that was opened, now under its new name inside the worktree",
			);
			assert.ok(report.written >= 1);
			assert.deepEqual(await treeDifferences(earlier, live), ["config", "config-moved"]);
		},
	);

	test.skipIf(!posix)(
		"a folder swapped for a link right before it is opened stops the restore, and nothing outside changes",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			const outside = folder("atomic-files-outside-");
			write(join(earlier, "config/settings.json"), '{ "restored": true }\n');
			write(join(live, "config/settings.json"), '{ "restored": false }\n', 1_800_000_000);
			const saved = savedCopy(live);

			await assert.rejects(
				makeTreeMatch(earlier, live, {
					saved,
					keep: (relPath) => {
						// Asked about the folder itself, before it is opened: a program swaps it for a link.
						if (relPath === "config") {
							renameSync(join(live, "config"), join(live, "config-moved"));
							symlinkSync(outside, join(live, "config"));
						}
						return false;
					},
				}),
				(error: { code?: string; message?: string }) =>
					error.code === "busy" &&
					/A folder in the worktree was replaced while its files were restored \(".*config"\), so Atomic stopped instead of following it/u.test(
						error.message ?? "",
					),
			);

			assert.deepEqual(readdirSync(outside), [], "nothing is written through the link");
			assert.equal(readFileSync(join(live, "config-moved/settings.json"), "utf8"), '{ "restored": false }\n');
		},
	);

	test.skipIf(!posix)("a worktree reached through a link is refused before anything changes", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		const links = folder("atomic-files-links-");
		write(join(earlier, "app.js"), "v1\n");
		write(join(live, "app.js"), "v2\n");
		symlinkSync(live, join(links, "worktree"));

		await assert.rejects(
			makeTreeMatch(earlier, join(links, "worktree"), { saved: savedCopy(live) }),
			(error: { code?: string }) => {
				return error.code === "busy";
			},
		);
		assert.equal(readFileSync(join(live, "app.js"), "utf8"), "v2\n");
	});

	test("an equal time stamp never passes for unchanged: a file holding other bytes than the saved ones is kept", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		const saved = folder("atomic-files-saved-");
		write(join(earlier, "app.js"), "v1\n");
		write(join(saved, "app.js"), "v2\n");
		// Written in the same clock tick as the save, or after the clock stepped back: same size, same times.
		write(join(live, "app.js"), "v3\n");

		const report = await makeTreeMatch(earlier, live, { saved, keep: () => false });

		assert.deepEqual(report.kept, ["app.js"]);
		assert.equal(readFileSync(join(live, "app.js"), "utf8"), "v3\n");
		assert.deepEqual(await treeDifferences(earlier, live), ["app.js"]);
	});

	test("a file still holding its saved bytes is replaced, and a removed one goes", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		const saved = folder("atomic-files-saved-");
		write(join(earlier, "app.js"), "v1\n");
		write(join(saved, "app.js"), "v2\n");
		write(join(saved, "extra.txt"), "only in v2\n");
		write(join(live, "app.js"), "v2\n");
		write(join(live, "extra.txt"), "only in v2\n");

		const report = await makeTreeMatch(earlier, live, { saved, keep: () => false });

		assert.deepEqual(report.kept, []);
		assert.equal(readFileSync(join(live, "app.js"), "utf8"), "v1\n");
		assert.deepEqual(readdirSync(live), ["app.js"], "nothing is left of the private folder either");
	});

	test("a write through a handle a program opened before a file was removed puts the file back", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		const saved = folder("atomic-files-saved-");
		write(join(saved, "server.log"), "started\n");
		write(join(live, "server.log"), "started\n");
		const program = openSync(join(live, "server.log"), "r+");

		const report = await makeTreeMatch(earlier, live, {
			saved,
			keep: () => false,
			check: async () => {
				// The removed file is out of the way now; the program writes to it through the handle it still has.
				writeSync(program, "started\nstill logging\n", 0);
				closeSync(program);
				return true;
			},
		});

		assert.deepEqual(report.kept, ["server.log"]);
		assert.equal(report.keptIn, undefined);
		assert.equal(readFileSync(join(live, "server.log"), "utf8"), "started\nstill logging\n");
		assert.deepEqual(readdirSync(live), ["server.log"], "the private folder is gone");
	});

	test("a write through a handle to a replaced file is kept beside the new one, never over it", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		const saved = folder("atomic-files-saved-");
		write(join(earlier, "src/app.js"), "v1\n");
		write(join(saved, "src/app.js"), "v2\n");
		write(join(live, "src/app.js"), "v2\n");
		const program = openSync(join(live, "src/app.js"), "r+");

		const report = await makeTreeMatch(earlier, live, {
			saved,
			keep: () => false,
			check: async () => {
				writeSync(program, "v2 and a line the program wrote\n", 0);
				closeSync(program);
				return true;
			},
		});

		assert.deepEqual(report.kept, ["src/app.js"]);
		assert.ok(report.keptIn?.startsWith(".atomic-restore-files-"));
		assert.equal(readFileSync(join(live, "src/app.js"), "utf8"), "v1\n");
		assert.equal(
			readFileSync(join(live, report.keptIn!, "kept/src/app.js"), "utf8"),
			"v2 and a line the program wrote\n",
		);
	});

	test("while another program uses the worktree, every file replaced or removed is kept rather than deleted", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		const saved = folder("atomic-files-saved-");
		write(join(earlier, "app.js"), "v1\n");
		for (const tree of [saved, live]) {
			write(join(tree, "app.js"), "v2\n");
			write(join(tree, "extra.txt"), "only in v2\n");
		}

		const report = await makeTreeMatch(earlier, live, { saved, keep: () => false, check: async () => false });

		assert.deepEqual(report.kept, []);
		assert.equal(readFileSync(join(live, "app.js"), "utf8"), "v1\n");
		assert.equal(existsSync(join(live, "extra.txt")), false);
		assert.ok(report.keptIn !== undefined);
		assert.equal(readFileSync(join(live, report.keptIn, "kept/app.js"), "utf8"), "v2\n");
		assert.equal(readFileSync(join(live, report.keptIn, "kept/extra.txt"), "utf8"), "only in v2\n");
	});

	test("when the final check fails, the files moved out of the way are kept, and the failure stands", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		const saved = folder("atomic-files-saved-");
		write(join(earlier, "app.js"), "v1\n");
		write(join(saved, "app.js"), "v2\n");
		write(join(live, "app.js"), "v2\n");

		await assert.rejects(
			makeTreeMatch(earlier, live, {
				saved,
				keep: () => false,
				check: async () => {
					throw new Error("couldn't list the programs using the worktree");
				},
			}),
			/couldn't list the programs/,
		);
		const privateFolder = readdirSync(live).find((name) => name.startsWith(".atomic-restore-files-"));
		assert.ok(privateFolder !== undefined);
		assert.equal(readFileSync(join(live, privateFolder, "kept/app.js"), "utf8"), "v2\n");
	});

	/** The entries moved out of the way into the private folder `name` at the top of `live`, by what they hold. */
	function asideByContent(live: string, name: string, content: string): string {
		const found = readdirSync(join(live, name)).find((entry) => {
			const path = join(live, name, entry);
			return lstatSync(path).isFile() && readFileSync(path, "utf8") === content;
		});
		assert.ok(found !== undefined, `nothing moved aside holds ${JSON.stringify(content)}`);
		return join(live, name, found);
	}

	test("a file whose permissions a program changes after it was moved out of the way goes back instead of away", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "app.js"), "v1\n");
		write(join(live, "app.js"), "v1\n");
		write(join(live, "extra.txt"), "made before the save\n");
		chmodSync(join(live, "extra.txt"), 0o644);

		const report = await makeTreeMatch(earlier, live, {
			saved: savedCopy(live),
			keep: () => false,
			check: async (privateFolder) => {
				// A program holding the file open makes it read-only: same bytes, other permissions.
				chmodSync(asideByContent(live, privateFolder, "made before the save\n"), 0o444);
				return true;
			},
		});

		assert.deepEqual(report.kept, ["extra.txt"]);
		assert.equal(readFileSync(join(live, "extra.txt"), "utf8"), "made before the save\n");
		assert.equal(statSync(join(live, "extra.txt")).mode & 0o200, 0, "still read-only, as the program left it");
		chmodSync(join(live, "extra.txt"), 0o644);
	});

	test("a file whose name is taken again while it is out of the way is kept in the private folder, not put over it", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(live, "extra.txt"), "made before the save\n");
		chmodSync(join(live, "extra.txt"), 0o644);

		const report = await makeTreeMatch(earlier, live, {
			saved: savedCopy(live),
			keep: () => false,
			check: async (privateFolder) => {
				chmodSync(asideByContent(live, privateFolder, "made before the save\n"), 0o444);
				writeFileSync(join(live, "extra.txt"), "written meanwhile\n");
				return true;
			},
		});

		assert.equal(readFileSync(join(live, "extra.txt"), "utf8"), "written meanwhile\n");
		assert.ok(report.keptIn !== undefined);
		const keptCopy = join(live, report.keptIn, "kept/extra.txt");
		assert.equal(readFileSync(keptCopy, "utf8"), "made before the save\n");
		chmodSync(keptCopy, 0o644);
	});

	test("a file that is gone by the time it would be moved out of the way is reported, and the rest goes on", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "app.js"), "v1\n");
		write(join(live, "app.js"), "v2\n", 1_800_000_000);
		write(join(live, "extra.txt"), "removed by a program\n");

		const report = await makeTreeMatch(earlier, live, {
			saved: savedCopy(live),
			keep: (relPath) => {
				if (relPath === "extra.txt") rmSync(join(live, "extra.txt"));
				return false;
			},
		});

		assert.deepEqual(report.kept, ["extra.txt"]);
		assert.equal(existsSync(join(live, "extra.txt")), false);
		assert.equal(readFileSync(join(live, "app.js"), "utf8"), "v1\n");
	});

	test("a folder replaced by another folder right before it is opened is left as the program made it", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "config/settings.json"), '{ "restored": true }\n');
		write(join(live, "config/settings.json"), '{ "restored": false }\n', 1_800_000_000);

		const report = await makeTreeMatch(earlier, live, {
			saved: savedCopy(live),
			keep: (relPath) => {
				if (relPath === "config") {
					renameSync(join(live, "config"), join(live, "config-moved"));
					write(join(live, "config/new.txt"), "made by a program\n");
				}
				return false;
			},
		});

		assert.ok(report.kept.includes("config"));
		assert.deepEqual(readdirSync(join(live, "config")), ["new.txt"], "the new folder is untouched");
		assert.equal(readFileSync(join(live, "config-moved/settings.json"), "utf8"), '{ "restored": false }\n');
	});

	test.skipIf(!posix)(
		"a link whose target a program changes after it was moved out of the way goes back",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			symlinkSync("a", join(live, "current"));

			const report = await makeTreeMatch(earlier, live, {
				saved: savedCopy(live),
				keep: () => false,
				check: async (privateFolder) => {
					const aside = readdirSync(join(live, privateFolder)).find((entry) =>
						lstatSync(join(live, privateFolder, entry)).isSymbolicLink(),
					);
					assert.ok(aside !== undefined);
					rmSync(join(live, privateFolder, aside));
					symlinkSync("b", join(live, privateFolder, aside));
					return true;
				},
			});

			assert.deepEqual(report.kept, ["current"]);
			assert.equal(readlinkSync(join(live, "current")), "b");
		},
	);

	test.skipIf(!posix)("a file where the saved version held a link goes back instead of away", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		symlinkSync("a", join(live, "current"));
		const saved = savedCopy(live);
		rmSync(join(live, "current"));
		write(join(live, "current"), "a file now\n");

		const report = await makeTreeMatch(earlier, live, { saved, keep: () => false });

		assert.deepEqual(report.kept, ["current"]);
		assert.equal(readFileSync(join(live, "current"), "utf8"), "a file now\n");
	});

	test.skipIf(!posix)("a link that points elsewhere than when last saved goes back instead of away", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		symlinkSync("c", join(earlier, "current"));
		symlinkSync("a", join(live, "current"));
		const saved = savedCopy(live);
		rmSync(join(live, "current"));
		symlinkSync("b", join(live, "current"));

		const report = await makeTreeMatch(earlier, live, { saved, keep: () => false });

		assert.deepEqual(report.kept, ["current"]);
		assert.equal(readlinkSync(join(live, "current")), "b");
	});

	test.skipIf(!posix)("a named pipe in the worktree is kept and reported, never removed", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		const saved = savedCopy(live);
		assert.equal(spawnSync("mkfifo", [join(live, "pipe")]).status, 0);

		const report = await makeTreeMatch(earlier, live, { saved, keep: () => false });

		assert.deepEqual(report.kept, ["pipe"]);
		assert.ok(lstatSync(join(live, "pipe")).isFIFO());
	});

	test("a file in a folder made after the last save is kept, never removed", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		const saved = savedCopy(live);
		write(join(live, "new/notes.txt"), "written after the save\n");

		const report = await makeTreeMatch(earlier, live, { saved, keep: () => false });

		assert.deepEqual(report.kept, ["new/notes.txt"]);
		assert.equal(readFileSync(join(live, "new/notes.txt"), "utf8"), "written after the save\n");
	});

	const unprivileged = posix && process.getuid?.() !== 0;

	test.skipIf(!unprivileged)(
		"an entry that must go back to a folder that no longer takes it is kept in the private folder, and the rest goes on",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			write(join(earlier, "app.js"), "v1\n");
			write(join(live, "app.js"), "v2\n", 1_800_000_000);
			write(join(live, "logs/extra.log"), "made before the save\n");
			mkdirSync(join(earlier, "logs"));
			chmodSync(join(live, "logs/extra.log"), 0o644);

			const report = await makeTreeMatch(earlier, live, {
				saved: savedCopy(live),
				keep: () => false,
				check: async (privateFolder) => {
					// A program changes the moved file, so it must go back, and makes its folder read-only meanwhile.
					chmodSync(asideByContent(live, privateFolder, "made before the save\n"), 0o444);
					chmodSync(join(live, "logs"), 0o555);
					return true;
				},
			});
			chmodSync(join(live, "logs"), 0o755);

			assert.ok(report.kept.includes("logs/extra.log"));
			assert.ok(report.keptIn !== undefined);
			assert.equal(readFileSync(join(live, report.keptIn, "kept/logs/extra.log"), "utf8"), "made before the save\n");
			assert.equal(readFileSync(join(live, "app.js"), "utf8"), "v1\n");
			chmodSync(join(live, report.keptIn, "kept/logs/extra.log"), 0o644);
		},
	);

	test.skipIf(!unprivileged)(
		"an entry that must go back to a folder that can no longer be opened is kept in the private folder too",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			mkdirSync(join(earlier, "logs"));
			write(join(live, "logs/extra.log"), "made before the save\n");
			chmodSync(join(live, "logs/extra.log"), 0o644);

			let report: Awaited<ReturnType<typeof makeTreeMatch>>;
			try {
				report = await makeTreeMatch(earlier, live, {
					saved: savedCopy(live),
					keep: () => false,
					check: async (privateFolder) => {
						chmodSync(asideByContent(live, privateFolder, "made before the save\n"), 0o444);
						// Nobody may open the folder now, Atomic included.
						chmodSync(join(live, "logs"), 0o000);
						return true;
					},
				});
			} finally {
				chmodSync(join(live, "logs"), 0o755);
			}

			assert.ok(report.kept.includes("logs/extra.log"));
			assert.ok(report.keptIn !== undefined);
			const keptCopy = join(live, report.keptIn, "kept/logs/extra.log");
			assert.equal(readFileSync(keptCopy, "utf8"), "made before the save\n");
			chmodSync(keptCopy, 0o644);
		},
	);

	test.skipIf(!unprivileged)(
		"a file that can't be moved out of the way (its folder is read-only) stays and is reported, and the rest goes on",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			write(join(earlier, "app.js"), "v1\n");
			mkdirSync(join(earlier, "locked"));
			write(join(live, "app.js"), "v2\n", 1_800_000_000);
			write(join(live, "locked/extra.txt"), "stays\n");
			const saved = savedCopy(live);
			chmodSync(join(live, "locked"), 0o555);

			try {
				const report = await makeTreeMatch(earlier, live, { saved, keep: () => false });
				assert.ok(report.kept.includes("locked/extra.txt"), report.kept.join(", "));
			} finally {
				chmodSync(join(live, "locked"), 0o755);
			}
			assert.equal(readFileSync(join(live, "locked/extra.txt"), "utf8"), "stays\n");
			assert.equal(readFileSync(join(live, "app.js"), "utf8"), "v1\n");
		},
	);

	test("an entry a program removes from the private folder before the end is simply gone", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(live, "extra.txt"), "made before the save\n");

		const report = await makeTreeMatch(earlier, live, {
			saved: savedCopy(live),
			keep: () => false,
			check: async (privateFolder) => {
				rmSync(asideByContent(live, privateFolder, "made before the save\n"));
				return true;
			},
		});

		assert.equal(existsSync(join(live, "extra.txt")), false);
		assert.equal(report.keptIn, undefined);
		assert.deepEqual(
			readdirSync(live).filter((name) => name.startsWith(".atomic-restore-files-")),
			[],
		);
	});

	test("a folder that is to be removed but was replaced by another folder right before it is opened is left alone", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(live, "old/stale.txt"), "stale\n");

		const report = await makeTreeMatch(earlier, live, {
			saved: savedCopy(live),
			keep: (relPath) => {
				if (relPath === "old") {
					renameSync(join(live, "old"), join(live, "old-moved"));
					write(join(live, "old/new.txt"), "made by a program\n");
				}
				return false;
			},
		});

		assert.ok(report.kept.includes("old"));
		assert.deepEqual(readdirSync(join(live, "old")), ["new.txt"]);
	});

	test("the report counts each file written and each entry removed once", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "changed.txt"), "new\n");
		write(join(earlier, "added.txt"), "added\n");
		write(join(live, "changed.txt"), "old\n", 1_800_000_000);
		write(join(live, "extra.txt"), "extra\n");

		const report = await makeTreeMatch(earlier, live, { saved: savedCopy(live), keep: () => false });

		assert.equal(report.written, 2, "changed.txt replaced and added.txt made");
		assert.equal(report.removed, 1, "extra.txt removed; a replaced file isn't counted as removed");
	});

	test.skipIf(!posix)("the worktree folder itself gets the earlier version's permissions", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		chmodSync(earlier, 0o750);
		chmodSync(live, 0o755);

		await makeTreeMatch(earlier, live, { saved: savedCopy(live), keep: () => false });

		assert.equal(statSync(live).mode & 0o777, 0o750);
	});

	test.skipIf(!posix)(
		"a folder whose permissions a program changes while its files are restored keeps them",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			write(join(earlier, "dir/a.txt"), "v1\n");
			write(join(live, "dir/a.txt"), "v2\n", 1_800_000_000);
			chmodSync(join(earlier, "dir"), 0o755);
			chmodSync(join(live, "dir"), 0o755);

			const report = await makeTreeMatch(earlier, live, {
				saved: savedCopy(live),
				keep: (relPath) => {
					if (relPath === "dir/a.txt") chmodSync(join(live, "dir"), 0o700);
					return false;
				},
			});

			assert.equal(statSync(join(live, "dir")).mode & 0o777, 0o700, "the program's change stays");
			assert.ok(report.kept.includes("dir"));
			assert.equal(readFileSync(join(live, "dir/a.txt"), "utf8"), "v1\n");
		},
	);

	test.skipIf(!posix)(
		"a link's name taken by a program right before the link is made is left to the program",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			symlinkSync("target", join(earlier, "current"));
			write(join(earlier, "app.js"), "v1\n");

			const report = await makeTreeMatch(earlier, live, {
				saved: savedCopy(live),
				keep: (relPath) => {
					if (relPath === "current") write(join(live, "current"), "made by a program\n");
					return false;
				},
			});

			assert.deepEqual(report.kept, ["current"]);
			assert.equal(readFileSync(join(live, "current"), "utf8"), "made by a program\n");
			assert.equal(report.written, 1, "app.js only");
		},
	);

	test.skipIf(!posix)("each link made counts as written", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		symlinkSync("a", join(earlier, "first"));
		symlinkSync("b", join(earlier, "second"));

		const report = await makeTreeMatch(earlier, live, { saved: savedCopy(live), keep: () => false });

		assert.equal(report.written, 2);
		assert.equal(readlinkSync(join(live, "second")), "b");
	});

	test.skipIf(!unprivileged)(
		"a folder Atomic may not open fails the restore with that reason, not as a swapped folder",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			write(join(earlier, "dir/a.txt"), "v1\n");
			write(join(live, "dir/a.txt"), "v2\n", 1_800_000_000);
			const saved = savedCopy(live);
			chmodSync(join(live, "dir"), 0o000);

			try {
				await assert.rejects(
					makeTreeMatch(earlier, live, { saved, keep: () => false }),
					(error: { code?: string }) => error.code === "EACCES",
				);
				chmodSync(live, 0o000);
				await assert.rejects(
					makeTreeMatch(earlier, live, { saved, keep: () => false }),
					(error: { code?: string }) => error.code === "EACCES",
				);
			} finally {
				chmodSync(live, 0o755);
				chmodSync(join(live, "dir"), 0o755);
			}
		},
	);

	test("entries that already match the earlier version are left as they are", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "same.txt"), "same\n");
		write(join(live, "same.txt"), "same\n");
		if (posix) {
			symlinkSync("same.txt", join(earlier, "link"));
			symlinkSync("same.txt", join(live, "link"));
		}
		const before = statSync(join(live, "same.txt")).ino;

		const report = await makeTreeMatch(earlier, live, { saved: savedCopy(live), keep: () => false });

		assert.equal(report.written, 0);
		assert.equal(report.removed, 0);
		assert.equal(statSync(join(live, "same.txt")).ino, before, "the very same file");
	});

	test.skipIf(!posix)(
		"an earlier version holding something that isn't a file, folder or link is refused",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			assert.equal(spawnSync("mkfifo", [join(earlier, "pipe")]).status, 0);

			await assert.rejects(
				makeTreeMatch(earlier, live, { saved: savedCopy(live), keep: () => false }),
				/"pipe" is not a file, folder or link, so it can't be restored/u,
			);
		},
	);

	test.skipIf(!unprivileged)(
		"a link that can't be made in a read-only folder fails the restore with that reason",
		async () => {
			const earlier = folder("atomic-files-earlier-");
			const live = folder("atomic-files-live-");
			mkdirSync(join(earlier, "locked"));
			symlinkSync("target", join(earlier, "locked/current"));
			mkdirSync(join(live, "locked"));
			const saved = savedCopy(live);
			chmodSync(join(live, "locked"), 0o555);

			try {
				await assert.rejects(
					makeTreeMatch(earlier, live, { saved, keep: () => false }),
					(error: { code?: string }) => error.code === "EACCES",
				);
			} finally {
				chmodSync(join(live, "locked"), 0o755);
			}
		},
	);

	test("a folder gets the earlier version's modification time back", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "dir/a.txt"), "v1\n");
		utimesSync(join(earlier, "dir"), 1_600_000_000, 1_600_000_000);
		write(join(live, "dir/a.txt"), "v2\n", 1_800_000_000);

		await makeTreeMatch(earlier, live, { saved: savedCopy(live), keep: () => false });

		assert.equal(Math.round(statSync(join(live, "dir")).mtimeMs / 1000), 1_600_000_000);
	});

	test("the stamps read before a restore skip the named private folder only at the top", async () => {
		const live = folder("atomic-files-live-");
		write(join(live, ".atomic-restore-files-x/kept.txt"), "private\n");
		write(join(live, "sub/.atomic-restore-files-x"), "a file of the person's\n");

		const stamps = await readTreeStamps(live, { skipTop: ".atomic-restore-files-x" });

		assert.deepEqual([...stamps.keys()].sort(), [".", "sub", "sub/.atomic-restore-files-x"]);
	});

	test("differences skip the named private folder only at the top of the worktree", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		mkdirSync(join(earlier, "sub"));
		write(join(live, ".atomic-restore-files-x/kept.txt"), "private\n");
		write(join(live, "sub/.atomic-restore-files-x"), "a file of the person's\n");

		assert.deepEqual(await treeDifferences(earlier, live, { skipTop: ".atomic-restore-files-x" }), [
			"sub/.atomic-restore-files-x",
		]);
	});

	test("differences name a folder that is a file, other folder permissions, another link target and another size", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		mkdirSync(join(earlier, "was-folder"));
		write(join(live, "was-folder"), "a file now\n");
		// The same permission bits: only the kind differs.
		chmodSync(join(earlier, "was-folder"), 0o755);
		chmodSync(join(live, "was-folder"), 0o755);
		write(join(earlier, "sized.txt"), "short\n");
		write(join(live, "sized.txt"), "much longer\n");
		if (posix) {
			mkdirSync(join(earlier, "perms"), { mode: 0o750 });
			mkdirSync(join(live, "perms"), { mode: 0o755 });
			chmodSync(join(earlier, "perms"), 0o750);
			chmodSync(join(live, "perms"), 0o755);
			symlinkSync("a", join(earlier, "link"));
			symlinkSync("b", join(live, "link"));
			symlinkSync("a", join(earlier, "was-link"));
			write(join(live, "was-link"), "a");
		}

		assert.deepEqual(
			await treeDifferences(earlier, live),
			posix ? ["link", "perms", "sized.txt", "was-folder", "was-link"] : ["sized.txt", "was-folder"],
		);
	});

	test.skipIf(!posix)("differences name the worktree folder itself when its permissions differ", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		chmodSync(earlier, 0o750);
		chmodSync(live, 0o755);

		assert.deepEqual(await treeDifferences(earlier, live), ["."]);
	});

	test("a folder that gets a new file while it is emptied stays, with that file", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(live, "build/out.js"), "old\n");

		const report = await makeTreeMatch(earlier, live, {
			saved: savedCopy(live),
			keep: (relPath) => {
				if (relPath === "build/out.js") write(join(live, "build/new.js"), "written meanwhile\n");
				return false;
			},
		});

		assert.deepEqual(report.kept, ["build"]);
		assert.deepEqual(readdirSync(join(live, "build")), ["new.js"]);
	});

	test.skipIf(!posix)("a folder whose permissions changed after the save is kept as it is", async () => {
		const earlier = folder("atomic-files-earlier-");
		const live = folder("atomic-files-live-");
		write(join(earlier, "scripts/run.sh"), "v1\n");
		write(join(live, "scripts/run.sh"), "v2\n");
		chmodSync(join(earlier, "scripts"), 0o755);
		chmodSync(join(live, "scripts"), 0o755);
		const saved = await readTreeStamps(live);
		const savedFiles = savedCopy(live);
		chmodSync(join(live, "scripts"), 0o700);

		const report = await makeTreeMatch(earlier, live, { saved: savedFiles, keep: keepChangedSince(saved) });

		assert.deepEqual(report.kept, ["scripts"]);
		assert.equal(statSync(join(live, "scripts")).mode & 0o777, 0o700);
		assert.equal(readFileSync(join(live, "scripts/run.sh"), "utf8"), "v2\n");
	});

	test("recordings taken before and after a change name exactly what changed", async () => {
		const live = folder("atomic-files-live-");
		write(join(live, "a.txt"), "a\n");
		write(join(live, "b/c.txt"), "c\n");
		const before = await readTreeStamps(live);
		writeFileSync(join(live, "b/c.txt"), "changed\n");
		write(join(live, "d.txt"), "new\n");
		rmSync(join(live, "a.txt"));
		const after = await readTreeStamps(live);
		assert.deepEqual(changedBetween(before, after), ["a.txt", "b/c.txt", "d.txt"]);
	});
});
