import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../src/config.js";
import { SessionManager } from "../src/core/session-manager.ts";
import { listSessionsFromDir } from "../src/core/session-manager-list.ts";
import {
	getDefaultSessionDirPath,
	getLegacySessionDirPath,
	sessionFolderName,
} from "../src/core/session-manager-paths.ts";
import { resolveSessionStore } from "../src/core/session-storage.ts";
import { JsonlSessionStore } from "../src/core/storage/session/jsonl-session-store.ts";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.ts";
import { sessionScratchDir } from "../src/core/storage/session/scratch-directory.ts";
import { buildSystemPromptSections } from "../src/core/system-prompt.ts";
import { getPathComparisonKey, resolvePath } from "../src/utils/paths.ts";

const AGENT_DIR = process.platform === "win32" ? "C:\\agent" : "/agent";
const folderOf = (cwd: string) => basename(getDefaultSessionDirPath(cwd, AGENT_DIR));

describe("session folder names (#7101)", () => {
	it.runIf(process.platform !== "win32")("gives /work/a-b, /work/a/b and /work/a:b folders of their own", () => {
		assert.equal(folderOf("/work/a-b"), "--work-a-b--812eaaeb954a");
		assert.equal(folderOf("/work/a/b"), "--work-a-b--ddaf707935d9");
		assert.equal(folderOf("/work/a:b"), "--work-a-b--fdf4e621c8d1");
		assert.equal(dirname(getDefaultSessionDirPath("/work/a/b", AGENT_DIR)), join(AGENT_DIR, "sessions"));
	});

	it("gives every distinct path over a small alphabet a folder of its own, directly inside sessions/", () => {
		const alphabet = ["a", "B", "b", "-", ":", "/", "\\", "."];
		const cwds = ["/"];
		for (let length = 1, layer = ["/"]; length <= 4; length++) {
			layer = layer.flatMap((prefix) => alphabet.map((character) => prefix + character));
			cwds.push(...layer);
		}
		const folderByKey = new Map<string, string>();
		const keyByFolder = new Map<string, string>();
		for (const cwd of cwds) {
			const path = getDefaultSessionDirPath(cwd, AGENT_DIR);
			assert.equal(dirname(path), join(AGENT_DIR, "sessions"), cwd);
			const folder = basename(path);
			assert.ok(folder !== "." && folder !== ".." && Buffer.byteLength(folder) <= 180, cwd);
			const key = getPathComparisonKey(resolvePath(cwd));
			const seen = folderByKey.get(key);
			if (seen === undefined) folderByKey.set(key, folder);
			else assert.equal(folder, seen, `${cwd} names the same directory as an earlier path`);
			// Distinct keys differ in their hash, so their folders differ even where file names ignore case.
			const owner = keyByFolder.get(folder.toLowerCase());
			assert.ok(owner === undefined || owner === key, `${cwd} and ${owner} share ${folder}`);
			keyByFolder.set(folder.toLowerCase(), key);
		}
		// The alphabet reaches paths the name without its hash merged.
		const merged = ["/a-b", "/a/b", "/a:b"].map((cwd) => folderByKey.get(getPathComparisonKey(resolvePath(cwd))));
		assert.equal(new Set(merged).size, 3);
	});

	it("keeps a long cwd's folder name within 180 bytes without splitting a character", () => {
		const root = process.platform === "win32" ? "C:\\" : "/";
		const long = `${root}${"\u00e9".repeat(81)}`;
		const folder = basename(getDefaultSessionDirPath(`${long}x`, AGENT_DIR));
		assert.ok(Buffer.byteLength(folder) <= 180);
		assert.equal(Buffer.from(folder).toString(), folder);
		// 160 bytes of the readable part: 80 two-byte characters, or the drive and 78 on Windows.
		assert.match(
			folder,
			process.platform === "win32" ? /^--c--\u00e9{78}--[0-9a-f]{12}$/ : /^--\u00e9{80}--[0-9a-f]{12}$/,
		);
		assert.notEqual(basename(getDefaultSessionDirPath(`${long}y`, AGENT_DIR)), folder);
	});

	describe("Windows paths", () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		afterEach(() => {
			Object.defineProperty(process, "platform", platform);
		});

		it("gives a path one folder whatever its case or separators, and distinct paths folders of their own", () => {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			for (const spelling of ["C:\\Work\\a-b", "c:\\work\\a-b", "C:/Work/a-b", "C:\\Work\\.\\x\\..\\a-b\\"]) {
				assert.equal(sessionFolderName(spelling), "--c--work-a-b--c7dbe9b93b51", spelling);
			}
			assert.equal(sessionFolderName("C:\\Work\\a\\b"), "--c--work-a-b--455356b480d7");
			const others = ["D:\\Work\\a-b", "\\\\server\\share\\a-b", "C:\\Work\\a-b-"].map(sessionFolderName);
			const all = [sessionFolderName("C:\\Work\\a-b"), sessionFolderName("C:\\Work\\a\\b"), ...others];
			assert.equal(new Set(all).size, all.length);
		});

		it("cuts two spellings of one long path at the same place", () => {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			// The capital sharp s takes three bytes and the small one two, past 158 bytes of readable part.
			const long = `C:\\${"a".repeat(155)}`;
			const name = sessionFolderName(`${long}\u1e9ez`);
			assert.equal(sessionFolderName(`${long}\u00dfz`), name);
			assert.ok(Buffer.byteLength(name) <= 180);
		});

		it.runIf(process.platform === "win32")("names one directory for a path in any case or separators", () => {
			const folder = getDefaultSessionDirPath("C:\\Work\\a-b", AGENT_DIR);
			assert.equal(basename(folder), "--c--work-a-b--c7dbe9b93b51");
			assert.equal(getDefaultSessionDirPath("c:/work/a-b/", AGENT_DIR), folder);
			assert.notEqual(getDefaultSessionDirPath("C:\\Work\\a\\b", AGENT_DIR), folder);
		});
	});
});

describe("one session folder per project (#7101)", () => {
	let root: string;
	let agentDir: string;
	let cwdA: string;
	let cwdB: string;
	let earlier: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-session-folder-")));
		agentDir = join(root, "agent");
		cwdA = join(root, "work", "a-b");
		cwdB = join(root, "work", "a", "b");
		mkdirSync(cwdA, { recursive: true });
		mkdirSync(cwdB, { recursive: true });
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		vi.stubEnv(ENV_SESSION_DIR, "");
		earlier = getLegacySessionDirPath(cwdA);
		assert.equal(getLegacySessionDirPath(cwdB), earlier);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	/** Saves a session with one message in `dir`, as a version before #7101 did in the folder it shared. */
	async function save(dir: string, cwd: string, id: string, at: number): Promise<string> {
		const manager = await SessionManager.create(cwd, dir, { id });
		await manager.appendMessage({ role: "user", content: `hello from ${id}`, timestamp: at });
		await manager.getSessionStore().close();
		return manager.getSessionFile()!;
	}

	const ids = (sessions: readonly { id: string }[]) => sessions.map((session) => session.id).sort();

	/** The session files in `dir` and their contents. */
	const files = (dir: string) =>
		Object.fromEntries(
			readdirSync(dir)
				.filter((name) => name.endsWith(".jsonl"))
				.map((name) => [name, readFileSync(join(dir, name), "utf8")]),
		);

	it("gives each project its own scratch folder and names it in the prompt", () => {
		const folderA = getDefaultSessionDirPath(cwdA, agentDir);
		const folderB = getDefaultSessionDirPath(cwdB, agentDir);
		assert.notEqual(folderA, folderB);
		assert.equal(sessionScratchDir(agentDir, cwdA, "session"), folderA);
		assert.equal(sessionScratchDir(agentDir, cwdB, "session"), folderB);
		for (const [cwd, folder] of [
			[cwdA, folderA],
			[cwdB, folderB],
		]) {
			const sections = buildSystemPromptSections({ selectedTools: ["read"], contextFiles: [], skills: [], cwd });
			assert.equal(
				sections.session_folder,
				`<session_folder>\nSession folder of this project: ${folder}\n</session_folder>`,
			);
		}
	});

	it("lists a shared earlier folder's sessions only for the project that recorded them", async () => {
		await save(earlier, cwdA, "a-old", 1_000);
		await save(earlier, cwdB, "b-old", 2_000);
		await save(getDefaultSessionDirPath(cwdA), cwdA, "a-new", 3_000);

		assert.deepEqual(ids(await SessionManager.list(cwdA, getDefaultSessionDirPath(cwdA))), ["a-new", "a-old"]);
		assert.deepEqual(ids(await SessionManager.list(cwdB, getDefaultSessionDirPath(cwdB))), ["b-old"]);
		assert.deepEqual(ids(await SessionManager.list(cwdA, earlier)), ["a-old"]);
		assert.deepEqual(ids(await SessionManager.list(cwdB, earlier)), ["b-old"]);
	});

	it("still resumes and finds an existing user's sessions after the upgrade, moving nothing", async () => {
		const pathA = await save(earlier, cwdA, "a-old", 1_000);
		await save(earlier, cwdB, "b-old", 2_000);
		const before = files(earlier);

		const store = await resolveSessionStore(cwdA, { agentDir, settings: {} });
		try {
			assert.equal((await SessionManager.continueRecent(store, cwdA)).getSessionId(), "a-old");
			assert.equal((await SessionManager.continueRecent(store, cwdB)).getSessionId(), "b-old");
			assert.deepEqual(ids(await SessionManager.list(cwdA, store)), ["a-old"]);
		} finally {
			await store.close();
		}

		const continued = await SessionManager.continueRecent(cwdA, getDefaultSessionDirPath(cwdA));
		assert.equal(continued.getSessionId(), "a-old");
		assert.equal(continued.getSessionFile(), pathA);
		assert.ok(continued.usesDefaultSessionDir());
		await continued.getSessionStore().close();
		const other = await SessionManager.continueRecent(cwdB, getDefaultSessionDirPath(cwdB));
		assert.equal(other.getSessionId(), "b-old");
		await other.getSessionStore().close();
		assert.equal(await SessionManager.findById(cwdA, "a-old", getDefaultSessionDirPath(cwdA)), pathA);
		assert.equal(await SessionManager.findById(cwdA, "b-old", getDefaultSessionDirPath(cwdA)), undefined);
		assert.deepEqual(ids(await SessionManager.list(cwdA, getDefaultSessionDirPath(cwdA))), ["a-old"]);

		assert.deepEqual(files(earlier), before);
		// Reading created no folder either.
		assert.equal(existsSync(getDefaultSessionDirPath(cwdA)), false);
		assert.equal(existsSync(getDefaultSessionDirPath(cwdB)), false);
	});

	it("lists only the project's own sessions from its folder when another project saved one there", async () => {
		await save(getDefaultSessionDirPath(cwdA), cwdA, "a-own", 1_000);
		await save(getDefaultSessionDirPath(cwdA), cwdB, "b-in-a", 2_000);
		assert.deepEqual(ids(await SessionManager.list(cwdA, getDefaultSessionDirPath(cwdA))), ["a-own"]);
		assert.equal(await SessionManager.findById(cwdA, "b-in-a", getDefaultSessionDirPath(cwdA)), undefined);
	});

	it("continues a newer session in the project's own folder over an older one in the earlier folder", async () => {
		await save(earlier, cwdA, "a-old", 1_000);
		const newer = await save(getDefaultSessionDirPath(cwdA), cwdA, "a-new", 5_000);
		const continued = await SessionManager.continueRecent(cwdA, getDefaultSessionDirPath(cwdA));
		assert.equal(continued.getSessionFile(), newer);
		await continued.getSessionStore().close();
	});

	it("starts a new session in the project's own folder without creating the earlier one", async () => {
		const manager = await SessionManager.continueRecent(cwdA, getDefaultSessionDirPath(cwdA));
		await manager.appendMessage({ role: "user", content: "first", timestamp: 1_000 });
		assert.equal(dirname(manager.getSessionFile()!), getDefaultSessionDirPath(cwdA));
		await manager.getSessionStore().close();
		assert.equal(existsSync(earlier), false);
		assert.deepEqual(ids(await SessionManager.list(cwdB, getDefaultSessionDirPath(cwdB))), []);
	});

	it("saves through a store of the whole sessions folder into the project's own folder", async () => {
		await save(earlier, cwdA, "a-old", 1_000);
		await save(earlier, cwdB, "b-old", 2_000);
		const store = await JsonlSessionStore.open(join(agentDir, "sessions"));
		try {
			const manager = await SessionManager.create(store, cwdA);
			await manager.appendMessage({ role: "user", content: "new", timestamp: 3_000 });
			assert.equal(dirname(manager.getSessionFile()!), getDefaultSessionDirPath(cwdA));
			assert.deepEqual(ids(await SessionManager.list(cwdA, store)), ["a-old", manager.getSessionId()].sort());
			assert.deepEqual(ids(await SessionManager.list(cwdB, store)), ["b-old"]);
		} finally {
			await store.close();
		}
	});
	describe("reading the earlier folder only where it belongs", () => {
		it("continues the project's own newest session when the earlier folder's newest belongs to another project", async () => {
			await save(earlier, cwdA, "a-old", 1_000);
			await save(earlier, cwdB, "b-newest", 9_000);
			const own = await save(getDefaultSessionDirPath(cwdA), cwdA, "a-new", 5_000);
			const continued = await SessionManager.continueRecent(cwdA, getDefaultSessionDirPath(cwdA));
			assert.equal(continued.getSessionFile(), own);
			await continued.getSessionStore().close();
		});

		it("does not count sessions in subfolders of the earlier folder", async () => {
			await save(join(earlier, "nested"), cwdA, "a-nested", 9_000);
			const own = await save(getDefaultSessionDirPath(cwdA), cwdA, "a-new", 5_000);
			const continued = await SessionManager.continueRecent(cwdA, getDefaultSessionDirPath(cwdA));
			assert.equal(continued.getSessionFile(), own);
			await continued.getSessionStore().close();
		});

		it("prefers a session with messages over a newer empty one in the earlier folder", async () => {
			const empty = await SessionManager.create(cwdA, earlier, { id: "a-empty" });
			await empty.appendThinkingLevelChange("high");
			await empty.getSessionStore().close();
			const own = await save(getDefaultSessionDirPath(cwdA), cwdA, "a-new", 5_000);
			const continued = await SessionManager.continueRecent(cwdA, getDefaultSessionDirPath(cwdA));
			assert.equal(continued.getSessionFile(), own);
			await continued.getSessionStore().close();
		});

		it("treats a folder the caller chose as not the default one", async () => {
			const custom = await SessionManager.create(cwdA, join(root, "custom"));
			assert.equal(custom.usesDefaultSessionDir(), false);
			await custom.getSessionStore().close();
			const own = await SessionManager.create(cwdA, getDefaultSessionDirPath(cwdA));
			assert.equal(own.usesDefaultSessionDir(), true);
			await own.getSessionStore().close();
		});

		it("gives a session continued from a store no session folder", async () => {
			const continued = await SessionManager.continueRecent(new MemorySessionStore(), cwdA);
			assert.equal(continued.getSessionDir(), "");
		});

		it("finds a session in the project's own folder while the earlier folder exists", async () => {
			await save(earlier, cwdB, "b-old", 1_000);
			const own = await save(getDefaultSessionDirPath(cwdA), cwdA, "a-new", 5_000);
			assert.equal(await SessionManager.findById(cwdA, "a-new", getDefaultSessionDirPath(cwdA)), own);
		});

		it("finds a session only in the folder the caller chose, not in the default store or its subfolders", async () => {
			const store = await resolveSessionStore(cwdA, { agentDir, settings: {} });
			try {
				const stored = await SessionManager.create(store, cwdA, { id: "in-default-store" });
				await stored.appendMessage({ role: "user", content: "stored", timestamp: 1_000 });
			} finally {
				await store.close();
			}
			const custom = join(root, "custom");
			await save(custom, cwdA, "a-custom", 2_000);
			await save(join(custom, "nested"), cwdA, "a-nested", 3_000);
			assert.equal(await SessionManager.findById(cwdA, "in-default-store", custom), undefined);
			assert.equal(await SessionManager.findById(cwdA, "a-nested", custom), undefined);
			assert.ok(await SessionManager.findById(cwdA, "a-custom", custom));
		});

		it("lists the project's own folder when the earlier folder's path is a file", async () => {
			await save(getDefaultSessionDirPath(cwdA), cwdA, "a-new", 5_000);
			mkdirSync(dirname(earlier), { recursive: true });
			writeFileSync(earlier, "not a folder");
			assert.deepEqual(ids(await SessionManager.list(cwdA, getDefaultSessionDirPath(cwdA))), ["a-new"]);
		});

		it("lists a folder's sessions newest first", async () => {
			const dir = join(root, "listed");
			const created: string[] = [];
			// A session's file name starts with its creation time: give each session its own second.
			vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
			try {
				for (let index = 0; index < 8; index++) {
					vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 0, index));
					await save(dir, cwdA, `s${index}`, 1_000 + index);
					created.push(`s${index}`);
				}
			} finally {
				vi.useRealTimers();
			}
			// Every name has its own second, so the order cannot rest on a tie.
			const names = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
			assert.equal(new Set(names.map((name) => name.slice(0, 19))).size, 8);
			assert.deepEqual(
				(await listSessionsFromDir(dir)).map((session) => session.id),
				created.reverse(),
			);
		});
	});
});
