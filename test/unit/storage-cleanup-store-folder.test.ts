import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { runStorageCommand } from "../../packages/coding-agent/src/cli/storage-command.js";
import {
	folderPermissionProblem,
	storeFolderRefusal,
} from "../../packages/coding-agent/src/core/storage/store-folder.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const ME = 1000;

/** The cases the folders above a snapshot state folder and on the way to a blockdiff output are tested on too. */
function sharedCases() {
	const text = readFileSync(join(import.meta.dirname, "..", "fixtures", "folder-permission-vectors.txt"), "utf8");
	return text
		.split("\n")
		.filter((line) => line.trim() !== "" && !line.startsWith("#"))
		.map((line) => {
			const [name, mode, owner, expect] = line.trim().split(/\s+/u);
			assert.ok(name && mode && owner && expect, `malformed case: ${line}`);
			const uid = owner === "me" ? ME : owner === "root" ? 0 : ME + 1;
			return { name, mode: Number.parseInt(mode, 8), uid, expect };
		});
}

describe("the permission rule for the folders on the way to a store that is cleaned up", () => {
	const cases = sharedCases();

	test("the shared case file has every case", () => {
		assert.ok(cases.length >= 12, `only ${cases.length} cases`);
	});

	for (const { name, mode, uid, expect } of cases) {
		test(name, () => {
			assert.equal(folderPermissionProblem(0o40000 | mode, uid, ME) ?? "ok", expect);
		});
	}
});

const STORAGE_VARIABLES = [
	"ATOMIC_STORAGE",
	"ATOMIC_SESSIONS_STORAGE",
	"ATOMIC_WORKFLOWS_JOURNAL",
	"ATOMIC_CODING_AGENT_SESSION_DIR",
	"ATOMIC_WORKFLOW_JOURNAL_PATH",
];

let root: string;

beforeEach(() => {
	for (const name of STORAGE_VARIABLES) vi.stubEnv(name, "");
	root = makeTempDirectory("storage-cleanup-folder-");
});

afterEach(() => {
	vi.unstubAllEnvs();
	removeTempDirectory(root);
});

async function cleanup(path: string, ...flags: string[]) {
	const out: string[] = [];
	const err: string[] = [];
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const code = await runStorageCommand(["cleanup", ...flags, "--storage", JSON.stringify({ path })], {
		cwd: root,
		agentDir,
		log: (line) => out.push(line),
		error: (line) => err.push(line),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

/** `text` as a regular expression that matches it literally. */
function escaped(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A store in the default mode with 4 MB of free pages, in `folder`. */
function storeIn(folder: string): string {
	mkdirSync(folder, { recursive: true });
	const path = join(folder, "sessions.sqlite");
	const database = new DatabaseSync(path);
	database.exec("PRAGMA journal_mode=WAL; CREATE TABLE filler (data BLOB NOT NULL)");
	for (let row = 0; row < 4; row += 1)
		database.prepare("INSERT INTO filler VALUES (?)").run(new Uint8Array(1024 * 1024));
	database.exec("DELETE FROM filler");
	database.close();
	return path;
}

// POSIX owners and modes; Windows keeps a file SQLite opened from being renamed or removed instead.
describe.skipIf(process.platform === "win32")("a store whose folder another account could change", () => {
	test("is refused, changing nothing, when other accounts can write its folder; a dry run says so", async () => {
		const folder = join(root, "shared");
		const path = storeIn(folder);
		chmodSync(folder, 0o777);
		const before = { size: statSync(path).size, mtime: statSync(path).mtimeMs };

		const planned = await cleanup(path, "--dry-run");
		assert.equal(planned.code, 0, planned.err);
		assert.equal(
			planned.out.split("\n").at(-1),
			`It would be refused now: other accounts can write the folder ${folder} on the way to it (mode 0777), so they could replace the store while it is cleaned up. Fix it with: chmod go-w '${folder}', or keep the store in a folder of your own, such as one under your home folder.`,
		);
		assert.doesNotMatch(planned.out, /^This operation would free/m);
		const plannedJson = JSON.parse((await cleanup(path, "--dry-run", "--json")).out) as {
			kind: string;
			refusals: { kind: string; refusal?: { folder: string; problem: string } }[];
		};
		assert.equal(plannedJson.kind, "would-refuse");
		assert.deepEqual(
			plannedJson.refusals.map(({ kind, refusal }) => ({
				kind,
				folder: refusal?.folder,
				problem: refusal?.problem,
			})),
			[{ kind: "unsafe-folder", folder, problem: "others-can-write" }],
		);

		const refused = await cleanup(path, "--json");
		assert.equal(refused.code, 3);
		assert.equal(
			refused.err,
			`${path} was not cleaned up, and nothing changed: other accounts can write the folder ${folder} on the way to it (mode 0777), so they could replace the store while it is cleaned up. Fix it with: chmod go-w '${folder}', or keep the store in a folder of your own, such as one under your home folder.`,
		);
		const report = JSON.parse(refused.out) as { kind: string; refusal: { folder: string; problem: string } };
		assert.deepEqual(
			{ kind: report.kind, folder: report.refusal.folder, problem: report.refusal.problem },
			{ kind: "unsafe-folder", folder, problem: "others-can-write" },
		);
		assert.deepEqual({ size: statSync(path).size, mtime: statSync(path).mtimeMs }, before);
	});

	test("is refused when its folder is group-writable, and cleaned up once the folder is fixed", async () => {
		const folder = join(root, "group");
		const path = storeIn(folder);
		chmodSync(folder, 0o775);
		const refused = await cleanup(path);
		assert.equal(refused.code, 3);
		assert.match(refused.err, /is group-writable \(mode 0775; a shell with umask 002/);
		assert.match(refused.err, /Fix it with: chmod g-w '/);
		chmodSync(folder, 0o755);
		assert.equal((await cleanup(path)).code, 0);
	});

	test("is cleaned up in a sticky folder others can write, as /tmp is", async () => {
		const folder = join(root, "sticky");
		const path = storeIn(folder);
		chmodSync(folder, 0o1777);
		const result = await cleanup(path);
		assert.equal(result.code, 0, result.err);
	});

	test("is refused when its path leads to another file than the one the cleanup resolved", async () => {
		const planned = storeIn(join(root, "planned"));
		const elsewhere = storeIn(join(root, "private"));
		chmodSync(join(root, "planned"), 0o700);
		chmodSync(join(root, "private"), 0o700);
		const link = join(root, "store.sqlite");
		symlinkSync(elsewhere, link);
		assert.equal(await storeFolderRefusal(link, realpathSync(planned)), "elsewhere");
		assert.equal(await storeFolderRefusal(link, realpathSync(elsewhere)), undefined);
	});

	// SQLite keeps the write-ahead log beside the name it opened, so another name of the same file is another store.
	test("is refused when its path is another hard link of the file the cleanup resolved", async () => {
		const store = storeIn(join(root, "private"));
		chmodSync(join(root, "private"), 0o700);
		const other = join(root, "private", "other.sqlite");
		linkSync(store, other);
		assert.equal(await storeFolderRefusal(other, realpathSync(store)), "elsewhere");
		assert.equal(await storeFolderRefusal(store, realpathSync(store)), undefined);
	});

	// macOS's default volume ignores case: another spelling of the store's path names the same file.
	test.skipIf(process.platform !== "darwin")(
		"is cleaned up when named in another case on a volume that ignores case",
		async (context) => {
			const store = storeIn(join(root, "Folder"));
			chmodSync(join(root, "Folder"), 0o700);
			const spelled = join(root, "FOLDER", "Sessions.SQLITE");
			if (!existsSync(spelled)) context.skip();
			assert.equal(await storeFolderRefusal(spelled, realpathSync.native(spelled)), undefined);
			const result = await cleanup(spelled);
			assert.equal(result.code, 0, result.err);
			assert.ok(statSync(store).size < 1024 * 1024, `${statSync(store).size} bytes`);
		},
	);

	test("is refused for a link on the way that sits in a folder others can write, between trusted folders", async () => {
		const start = join(root, "start");
		const end = join(root, "end");
		const between = join(root, "between");
		const store = storeIn(end);
		for (const folder of [start, end, between]) {
			mkdirSync(folder, { recursive: true });
			chmodSync(folder, 0o700);
		}
		chmodSync(between, 0o777);
		symlinkSync(store, join(between, "middle.sqlite"));
		const named = join(start, "sessions.sqlite");
		symlinkSync(join(between, "middle.sqlite"), named);
		const before = statSync(store).mtimeMs;

		const refused = await cleanup(named);
		assert.equal(refused.code, 3);
		assert.match(
			refused.err,
			new RegExp(`other accounts can write the folder ${escaped(realpathSync(between))} on the way to it`),
		);
		assert.equal(statSync(store).mtimeMs, before);
		chmodSync(between, 0o700);
		assert.equal((await cleanup(named)).code, 0);
	});

	test("is refused for a folder others can write that a link's target passes through before `..`", async () => {
		// start/sessions.sqlite leads to ../via/../end/sessions.sqlite, via to open/hop and open/hop to safe/inner: the
		// system looks hop up in open, goes up from safe/inner to safe and opens safe/end/sessions.sqlite. Read as text,
		// the target names end/sessions.sqlite beside start.
		const open = join(root, "open");
		const safe = join(root, "safe");
		const start = join(root, "start");
		const store = storeIn(join(safe, "end"));
		storeIn(join(root, "end"));
		for (const folder of [open, join(safe, "inner"), start]) mkdirSync(folder, { recursive: true });
		for (const folder of [safe, join(safe, "end"), join(safe, "inner"), start, join(root, "end")]) {
			chmodSync(folder, 0o700);
		}
		chmodSync(open, 0o777);
		symlinkSync(join(safe, "inner"), join(open, "hop"));
		symlinkSync(join(open, "hop"), join(root, "via"));
		const named = join(start, "sessions.sqlite");
		symlinkSync("../via/../end/sessions.sqlite", named);
		assert.equal(realpathSync.native(named), realpathSync(store));
		const before = statSync(store).mtimeMs;

		const refused = await cleanup(named);
		assert.equal(refused.code, 3);
		assert.match(
			refused.err,
			new RegExp(`other accounts can write the folder ${escaped(realpathSync(open))} on the way to it`),
		);
		assert.equal(statSync(store).mtimeMs, before);
		chmodSync(open, 0o700);
		assert.equal((await cleanup(named)).code, 0);
	});

	// An access control entry is a macOS feature its mode bits don't show.
	test.skipIf(process.platform !== "darwin")(
		"is refused when an access control entry lets another account add files to its folder",
		async () => {
			const folder = join(root, "acl");
			const path = storeIn(folder);
			chmodSync(folder, 0o700);
			execFileSync("/bin/chmod", ["+a", "group:everyone allow add_file", folder]);
			const refused = await cleanup(path);
			assert.equal(refused.code, 3);
			assert.match(
				refused.err,
				/the access control list of the folder .*acl on the way to it gives group:everyone add_file/,
			);
			assert.match(refused.err, /Fix it with: chmod -N '/);
		},
	);

	// macOS asks the store file's own list whether it may be deleted before the folder's sticky bit.
	test.skipIf(process.platform !== "darwin")(
		"is refused when an access control entry on the store file lets another account delete it, in a sticky folder",
		async () => {
			const folder = join(root, "sticky");
			const path = storeIn(folder);
			chmodSync(folder, 0o1777);
			execFileSync("/bin/chmod", ["+a", "group:everyone allow delete", path]);
			const before = statSync(path).mtimeMs;
			const refused = await cleanup(path);
			assert.equal(refused.code, 3);
			assert.match(
				refused.err,
				/the access control list of the store file .*sticky\/sessions\.sqlite gives group:everyone delete/,
			);
			assert.equal(statSync(path).mtimeMs, before);
			execFileSync("/bin/chmod", ["-N", path]);
			assert.equal((await cleanup(path)).code, 0);
		},
	);

	test("names the unsafe folder nearest the root first, even one a link's target reaches later", async () => {
		// The walk passes deep/inner before the link sends it to top, which is shorter and so comes first.
		const top = join(root, "top");
		const store = storeIn(top);
		const inner = join(root, "deep", "inner");
		mkdirSync(inner, { recursive: true });
		chmodSync(join(root, "deep"), 0o700);
		chmodSync(inner, 0o777);
		chmodSync(top, 0o777);
		const named = join(inner, "sessions.sqlite");
		symlinkSync(store, named);
		const refusal = await storeFolderRefusal(named, realpathSync(store));
		assert.ok(refusal !== undefined && refusal !== "elsewhere");
		assert.deepEqual(
			{ folder: refusal.folder, problem: refusal.problem },
			{ folder: realpathSync(top), problem: "others-can-write" },
		);
	});

	test("can't be checked through a name that is a file, not a folder, and says why", async () => {
		const file = join(root, "plain.txt");
		writeFileSync(file, "not a folder");
		const refusal = await storeFolderRefusal(
			join(file, "sessions.sqlite"),
			join(realpathSync(file), "sessions.sqlite"),
		);
		assert.deepEqual(refusal, {
			folder: join(realpathSync(file), "sessions.sqlite"),
			problem: "cannot-check",
			reason: "ENOTDIR",
		});
	});

	test("can't be checked through links that lead to each other, and stops", async () => {
		const first = join(root, "first.sqlite");
		const second = join(root, "second.sqlite");
		symlinkSync(second, first);
		symlinkSync(first, second);
		const refusal = await storeFolderRefusal(first, join(realpathSync(root), "first.sqlite"));
		assert.ok(refusal !== undefined && refusal !== "elsewhere");
		assert.deepEqual(
			{ kind: refusal.kind, problem: refusal.problem, reason: refusal.reason },
			{ kind: "link", problem: "cannot-check", reason: "ELOOP" },
		);
		assert.ok(
			[first, second].map((link) => join(realpathSync(root), link.slice(root.length + 1))).includes(refusal.folder),
		);
	});

	test("walks a relative path from the working folder", async () => {
		const store = storeIn(join(root, "private"));
		chmodSync(join(root, "private"), 0o700);
		vi.spyOn(process, "cwd").mockReturnValue(realpathSync(root));
		try {
			assert.equal(await storeFolderRefusal(join("private", "sessions.sqlite"), realpathSync(store)), undefined);
		} finally {
			vi.restoreAllMocks();
		}
	});

	test("is refused when a folder above it is the one others can write", async () => {
		const above = join(root, "above");
		const path = storeIn(join(above, "inner"));
		chmodSync(above, 0o777);
		const refused = await cleanup(path);
		assert.equal(refused.code, 3);
		assert.match(refused.err, new RegExp(`other accounts can write the folder ${escaped(above)} on the way to it`));
	});
});
