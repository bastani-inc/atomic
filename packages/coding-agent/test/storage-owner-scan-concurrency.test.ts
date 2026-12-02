import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { makeTempDirectory, removeTempDirectory } from "../../../test/helpers/runtime.js";
import {
	defaultSessionDatabasePath,
	defaultSessionDatabasePathAsync,
	resetStorageHomeCacheForTests,
} from "../src/core/storage/file-identity.ts";

/**
 * What the mocked file system does to a path: the error code every operation on it fails with, or only its stat, whether
 * directory listings leave out each entry's type, how many event-loop turns a non-blocking operation waits before it
 * settles, and how many non-blocking operations are pending at once.
 */
const fileSystem = vi.hoisted(() => ({
	faults: new Map<string, string>(),
	statFaults: new Map<string, string>(),
	untypedListings: false,
	turns: (): number => 0,
	pending: 0,
	mostPending: 0,
}));

function faultOf(path: unknown, operation?: "stat"): NodeJS.ErrnoException | undefined {
	const resolved = resolve(String(path));
	const code =
		fileSystem.faults.get(resolved) ?? (operation === undefined ? undefined : fileSystem.statFaults.get(resolved));
	return code === undefined ? undefined : Object.assign(new Error(`${code}: injected for ${path}`), { code });
}

/** A directory entry of a type the file system did not report, as some file systems list them. */
function untypedEntry(name: string) {
	return { name, isDirectory: () => false, isFile: () => false, isSymbolicLink: () => false };
}

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	const failing =
		<A extends unknown[], R>(operation: (...args: A) => R, kind?: "stat") =>
		(...args: A): R => {
			const fault = faultOf(args[0], kind);
			if (fault !== undefined) throw fault;
			return operation(...args);
		};
	const realpathSync = Object.assign(failing(fs.realpathSync), { native: failing(fs.realpathSync.native) });
	const opendirSync = failing(fs.opendirSync);
	return {
		...fs,
		statSync: failing(fs.statSync, "stat"),
		readFileSync: failing(fs.readFileSync),
		opendirSync: ((...args: Parameters<typeof fs.opendirSync>) => {
			const directory = opendirSync(...args);
			if (!fileSystem.untypedListings) return directory;
			return {
				readSync: () => {
					const entry = directory.readSync();
					return entry === null ? null : untypedEntry(entry.name);
				},
				closeSync: () => directory.closeSync(),
			};
		}) as typeof fs.opendirSync,
		realpathSync,
		existsSync: (path: Parameters<typeof fs.existsSync>[0]) => faultOf(path) === undefined && fs.existsSync(path),
		lstatSync: ((path: string, options?: { throwIfNoEntry?: boolean }) => {
			const fault = faultOf(path);
			if (fault === undefined) return fs.lstatSync(path, options as never);
			if (fault.code === "ENOENT" && options?.throwIfNoEntry === false) return undefined;
			throw fault;
		}) as typeof fs.lstatSync,
	};
});

vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	const delayed =
		<A extends unknown[], R>(operation: (...args: A) => Promise<R>, kind?: "stat") =>
		async (...args: A): Promise<R> => {
			fileSystem.pending++;
			fileSystem.mostPending = Math.max(fileSystem.mostPending, fileSystem.pending);
			try {
				for (let turn = fileSystem.turns(); turn > 0; turn--) await new Promise((settle) => setImmediate(settle));
				const fault = faultOf(args[0], kind);
				if (fault !== undefined) throw fault;
				return await operation(...args);
			} finally {
				fileSystem.pending--;
			}
		};
	return {
		...fs,
		stat: delayed(fs.stat, "stat"),
		lstat: delayed(fs.lstat),
		access: delayed(fs.access),
		readFile: delayed(fs.readFile),
		realpath: delayed(fs.realpath),
		opendir: delayed(async (...args: Parameters<typeof fs.opendir>) => {
			const directory = await fs.opendir(...args);
			if (!fileSystem.untypedListings) return directory;
			return {
				async *[Symbol.asyncIterator]() {
					for await (const entry of directory) yield untypedEntry(entry.name);
				},
			} as unknown as typeof directory;
		}),
	};
});

let root: string;

beforeEach(() => {
	root = makeTempDirectory("atomic-owner-scan-");
	// An agent directory that becomes the owner of its parent's store records where it is under the home directory.
	useHome(join(root, "home"));
	fileSystem.faults.clear();
	fileSystem.statFaults.clear();
	fileSystem.untypedListings = false;
	fileSystem.turns = () => 0;
	fileSystem.pending = 0;
	fileSystem.mostPending = 0;
});

afterEach(() => {
	vi.unstubAllEnvs();
	resetStorageHomeCacheForTests();
	removeTempDirectory(root);
});

function useHome(home: string): void {
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
}

/** A seeded generator of numbers in [0, 1), so every generated case can be built again from its seed. */
function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
	};
}

function pick<T>(random: () => number, values: readonly T[]): T {
	return values[Math.floor(random() * values.length)]!;
}

type Identity = { readonly of: string; readonly decision: boolean } | "unknown";

/** A parent directory that claims its store for an owner, among siblings that may or may not be that owner. */
interface ParentState {
	readonly parentStore: boolean;
	readonly entries: readonly {
		readonly name: string;
		readonly kind: "directory" | "file" | "link";
		readonly linkTo?: string;
		readonly decisionId?: string;
		readonly ownStore?: boolean;
	}[];
	readonly owner: {
		readonly path: string;
		readonly identity: Identity;
		readonly homeIdentity: boolean;
		readonly decisionId?: string;
		readonly directoryIdentity?: Identity;
	};
	/** Paths, relative to the parent, whose every operation fails with this code. */
	readonly faults: ReadonlyMap<string, string>;
	/**
	 * Whether the parent has no claim, or one that records its owner missing from the parent (`"missing"`) or from another
	 * directory (`"missing elsewhere"`), or that the search for its owner stopped at the cap an hour ago, two days ago or
	 * in another directory.
	 */
	readonly claim?: "absent" | "missing" | "missing elsewhere" | "stopped" | "stopped expired" | "stopped elsewhere";
	/** The directory entry the next start finds the store for, without settings. */
	readonly nextStart?: string;
	/**
	 * Whether the claim names its owner by an ID; the entry with an ID file for it, written for that entry or copied
	 * from another directory; and where the owners index says the owner is.
	 */
	readonly ownerId?: { readonly idFileIn?: string; readonly copied: boolean; readonly indexed?: string };
	/** Whether other users share the parent, as any user may write to it with the sticky bit set, like /tmp. */
	readonly shared?: boolean;
}

const OWNER_ID = "00000000-0000-4000-8000-000000000001";

function generateState(random: () => number, entryCount: number): ParentState {
	const names = ["agent", ...Array.from({ length: entryCount }, (_, index) => `sibling-${index}`)];
	const ids = [undefined, "decision-a", "decision-b"];
	const entries = names.map((name, index) => {
		const kind =
			index === 0
				? ("directory" as const)
				: pick(
						random,
						process.platform === "win32" ? ["directory", "file"] : ["directory", "directory", "file", "link"],
					);
		return {
			name,
			kind,
			...(kind === "link" ? { linkTo: pick(random, names.slice(0, index)) } : {}),
			...(kind === "directory" && random() < 0.6 ? { decisionId: pick(random, ids) ?? "" } : {}),
			...(kind === "directory" && random() < 0.15 ? { ownStore: true } : {}),
		};
	});
	const identity = (): Identity =>
		random() < 0.2 ? "unknown" : { of: pick(random, names), decision: random() < 0.5 };
	const decisionId = pick(random, ids);
	const directoryIdentity = random() < 0.5 ? identity() : undefined;
	const faults = new Map<string, string>();
	if (random() < 0.3) {
		for (let count = 1 + Math.floor(random() * 3); count > 0; count--) {
			const name = pick(random, names);
			faults.set(
				random() < 0.5 ? name : join(name, ".atomic-storage-home"),
				pick(random, ["EIO", "EMFILE", "ENOENT"]),
			);
		}
	}
	const state = {
		parentStore: random() < 0.8,
		entries,
		owner: {
			path: random() < 0.6 ? "gone" : pick(random, names),
			identity: identity(),
			homeIdentity: random() < 0.5,
			...(decisionId === undefined ? {} : { decisionId }),
			...(directoryIdentity === undefined ? {} : { directoryIdentity }),
		},
		faults,
	};
	const claim = pick(random, [
		undefined,
		undefined,
		undefined,
		"absent",
		"missing",
		"missing elsewhere",
		"stopped",
		"stopped expired",
		"stopped elsewhere",
	] as const);
	const directories = entries.filter((entry) => entry.kind === "directory").map((entry) => entry.name);
	const nextStart = pick(random, directories);
	const ownerId =
		random() < 0.4
			? {
					idFileIn: pick(random, [undefined, ...directories]),
					copied: random() < 0.3,
					indexed: pick(random, [undefined, "gone", ...names]),
				}
			: undefined;
	// Windows reports no such bits.
	const shared = random() < 0.15 && process.platform !== "win32";
	return {
		...state,
		...(claim === undefined ? {} : { claim }),
		nextStart,
		...(ownerId === undefined ? {} : { ownerId }),
		...(shared ? { shared } : {}),
	};
}

/** Builds `state` under `copy` and returns its agent directory; identities name this copy's own files. */
function buildState(copy: string, state: ParentState): string {
	const parent = join(copy, "parent");
	mkdirSync(parent, { recursive: true });
	if (state.parentStore) {
		mkdirSync(join(parent, "workflows"));
		writeFileSync(join(parent, "workflows", "journal.sqlite"), "");
	}
	for (const entry of state.entries) {
		const path = join(parent, entry.name);
		if (entry.kind === "file") writeFileSync(path, "not a directory");
		else if (entry.kind === "link") symlinkSync(join(parent, entry.linkTo!), path, "dir");
		else {
			mkdirSync(path);
			if (entry.decisionId !== undefined) {
				writeFileSync(
					join(path, ".atomic-storage-home"),
					`${JSON.stringify({ home: parent, parentOwner: path, ...(entry.decisionId ? { id: entry.decisionId } : {}) })}\n`,
				);
			}
			if (entry.ownStore) {
				mkdirSync(join(path, "workflows"));
				writeFileSync(join(path, "workflows", "journal.sqlite"), "");
			}
		}
	}
	const identityOf = (identity: Identity): string => {
		if (identity === "unknown") return "1:1";
		const target = join(parent, identity.of, ...(identity.decision ? [".atomic-storage-home"] : []));
		try {
			const { dev, ino } = statSync(target, { bigint: true });
			return `${dev}:${ino}`;
		} catch {
			return "1:2";
		}
	};
	const { owner, ownerId } = state;
	if (ownerId?.idFileIn !== undefined) {
		const holder = join(parent, ownerId.idFileIn);
		const { dev, ino, birthtimeNs } = statSync(holder, { bigint: true });
		const directory = ownerId.copied ? "1:2:3" : `${dev}:${ino}:${birthtimeNs}`;
		writeFileSync(join(holder, ".atomic-storage-owner-id"), `${JSON.stringify({ id: OWNER_ID, directory })}\n`);
	}
	if (ownerId?.indexed !== undefined) {
		const index = join(copy, "home", ".atomic", "agent", "storage-owners");
		mkdirSync(index, { recursive: true });
		writeFileSync(join(index, OWNER_ID), `${JSON.stringify({ path: join(parent, ownerId.indexed) })}\n`);
	}
	if (state.claim === "absent") return join(parent, "agent");
	const { dev, ino } = statSync(parent, { bigint: true });
	const said = {
		path: join(parent, owner.path),
		identity: identityOf(owner.identity),
		homeIdentity: owner.homeIdentity,
		...(owner.decisionId === undefined ? {} : { decisionId: owner.decisionId }),
		...(owner.directoryIdentity === undefined ? {} : { directoryIdentity: identityOf(owner.directoryIdentity) }),
		...(ownerId === undefined ? {} : { ownerId: OWNER_ID }),
	};
	// Records hold for the digest of what the claim says about its owner.
	const claim = createHash("sha256").update(JSON.stringify(said)).digest("hex").slice(0, 32);
	const here = `${dev}:${ino}`;
	const record =
		state.claim === "missing" || state.claim === "missing elsewhere"
			? { ownerMissing: { parent: state.claim === "missing" ? here : "1:3", claim } }
			: state.claim === undefined
				? {}
				: {
						searchStopped: {
							parent: state.claim === "stopped elsewhere" ? "1:3" : here,
							claim,
							at: Date.now() - (state.claim === "stopped expired" ? 2 * 86_400_000 : 3_600_000),
						},
					};
	writeFileSync(join(parent, ".atomic-storage-parent-owner"), `${JSON.stringify({ ...said, ...record })}\n`);
	return join(parent, "agent");
}

function withFaults(copy: string, state: ParentState): void {
	fileSystem.faults.clear();
	for (const [path, code] of state.faults) fileSystem.faults.set(resolve(copy, "parent", path), code);
}

/** Every file under `copy` and its contents, with this copy's root, file identities and generated IDs made neutral. */
function snapshotOf(copy: string): Record<string, string> {
	const identities = new Map<string, string>();
	const files: [string, string][] = [];
	const visit = (path: string) => {
		const stats = lstatSync(path, { bigint: true });
		identities.set(`${stats.dev}:${stats.ino}`, relative(copy, path) || ".");
		if (stats.isSymbolicLink()) return;
		if (stats.isDirectory()) {
			for (const name of readdirSync(path).sort()) visit(join(path, name));
			return;
		}
		files.push([relative(copy, path), readFileSync(path, "utf8")]);
	};
	visit(copy);
	const neutral = (text: string) =>
		text
			.replaceAll(JSON.stringify(copy).slice(1, -1), "<copy>")
			.replaceAll(copy, "<copy>")
			.replace(/\d+:\d+/g, (identity) => (identities.has(identity) ? `<${identities.get(identity)}>` : identity))
			.replace(/"claimBirthtimeNs":"\d+"/g, '"claimBirthtimeNs":"<birthtime>"')
			.replace(/"directory":"[^"]*"/g, '"directory":"<directory>"')
			.replace(/"claim":"[0-9a-f]{32}"/g, '"claim":"<digest>"')
			.replace(/"at":\d+/g, '"at":"<time>"')
			.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>");
	return Object.fromEntries(files.map(([path, contents]) => [neutral(path), neutral(contents)]));
}

function outcomeOf(copy: string, run: () => string): string {
	try {
		return run().replaceAll(copy, "<copy>");
	} catch (error) {
		return `error: ${(error as Error).message.replaceAll(copy, "<copy>")}`;
	}
}

async function outcomeOfAsync(copy: string, run: () => Promise<string>): Promise<string> {
	try {
		return (await run()).replaceAll(copy, "<copy>");
	} catch (error) {
		return `error: ${(error as Error).message.replaceAll(copy, "<copy>")}`;
	}
}

test("finding a parent's storage owner without blocking gives what the blocking lookup gives, whatever order the file system answers in, on this start and the next (#6975)", async () => {
	const failures: string[] = [];
	for (let seed = 1; seed <= 120; seed++) {
		const random = seeded(seed);
		const state = generateState(random, Math.floor(random() * 11));
		const blocking = join(root, `${seed}-blocking`);
		const nonBlocking = join(root, `${seed}-non-blocking`);
		const blockingAgent = buildState(blocking, state);
		const nonBlockingAgent = buildState(nonBlocking, state);
		const share = (copy: string, mode: number) => {
			if (state.shared) chmodSync(join(copy, "parent"), mode);
		};
		share(blocking, 0o1777);
		share(nonBlocking, 0o1777);
		const nextStart = (copy: string) => join(copy, "parent", state.nextStart!);

		resetStorageHomeCacheForTests();
		useHome(join(blocking, "home"));
		withFaults(blocking, state);
		const expected = outcomeOf(blocking, () => defaultSessionDatabasePath(blockingAgent, {}));
		resetStorageHomeCacheForTests();
		const expectedNext = outcomeOf(blocking, () => defaultSessionDatabasePath(nextStart(blocking)));

		resetStorageHomeCacheForTests();
		useHome(join(nonBlocking, "home"));
		withFaults(nonBlocking, state);
		const turns = seeded(seed * 7919);
		fileSystem.turns = () => Math.floor(turns() * 4);
		const actual = await outcomeOfAsync(nonBlocking, () => defaultSessionDatabasePathAsync(nonBlockingAgent, {}));
		resetStorageHomeCacheForTests();
		const actualNext = await outcomeOfAsync(nonBlocking, () =>
			defaultSessionDatabasePathAsync(nextStart(nonBlocking)),
		);
		fileSystem.faults.clear();
		fileSystem.turns = () => 0;
		share(blocking, 0o755);
		share(nonBlocking, 0o755);

		if (actual !== expected) failures.push(`seed ${seed}: blocking ${expected}, non-blocking ${actual}`);
		else if (actualNext !== expectedNext)
			failures.push(`seed ${seed}, next start: blocking ${expectedNext}, non-blocking ${actualNext}`);
		else assert.deepEqual(snapshotOf(nonBlocking), snapshotOf(blocking), `seed ${seed}`);
	}
	assert.deepEqual(failures, []);
});

test("finding a parent's storage owner without blocking reads several entries at once, never more than 32 (#6975)", async () => {
	const state: ParentState = {
		parentStore: true,
		entries: [
			{ name: "agent", kind: "directory" },
			...Array.from({ length: 200 }, (_, index) => ({ name: `sibling-${index}`, kind: "directory" as const })),
		],
		owner: { path: "gone", identity: "unknown", homeIdentity: true, decisionId: "decision-a" },
		faults: new Map(),
	};
	const blocking = join(root, "blocking");
	const nonBlocking = join(root, "non-blocking");
	const expected = outcomeOf(blocking, () => defaultSessionDatabasePath(buildState(blocking, state), {}));
	const nonBlockingAgent = buildState(nonBlocking, state);
	resetStorageHomeCacheForTests();
	const turns = seeded(6975);
	fileSystem.turns = () => Math.floor(turns() * 4);

	const actual = (await defaultSessionDatabasePathAsync(nonBlockingAgent, {})).replaceAll(nonBlocking, "<copy>");

	assert.equal(actual, expected);
	assert.ok(fileSystem.mostPending > 1, `${fileSystem.mostPending} operations were pending at once`);
	assert.ok(fileSystem.mostPending <= 32, `${fileSystem.mostPending} operations were pending at once`);
});

/**
 * A parent whose store an agent directory claimed and then moved inside it: the claim records a path that is gone, so
 * finding its owner checks every entry of the parent, and the agent directory is the owner it finds.
 */
const MOVED_OWNER: ParentState = {
	parentStore: true,
	entries: [
		{ name: "agent", kind: "directory", decisionId: "decision-a" },
		{ name: "sibling", kind: "directory" },
		{ name: "notes", kind: "file" },
	],
	owner: { path: "gone", identity: { of: "agent", decision: true }, homeIdentity: true },
	faults: new Map(),
};

test("finds the storage owner among entries whose type the directory listing does not report (#6975)", async () => {
	const parentStore = join("<copy>", "parent", "workflows", "journal.sqlite");
	fileSystem.untypedListings = true;
	const blocking = join(root, "blocking");
	assert.equal(
		outcomeOf(blocking, () => defaultSessionDatabasePath(buildState(blocking, MOVED_OWNER), {})),
		parentStore,
	);

	resetStorageHomeCacheForTests();
	const nonBlocking = join(root, "non-blocking");
	const nonBlockingAgent = buildState(nonBlocking, MOVED_OWNER);
	assert.equal(
		(await defaultSessionDatabasePathAsync(nonBlockingAgent, {})).replaceAll(nonBlocking, "<copy>"),
		parentStore,
	);
});

test("reads a decision file whose stat failed for a reason other than its absence, as a busy one (#6975)", async () => {
	const parentStore = join("<copy>", "parent", "workflows", "journal.sqlite");
	const byDecisionId: ParentState = {
		...MOVED_OWNER,
		owner: { path: "gone", identity: "unknown", homeIdentity: true, decisionId: "decision-a" },
	};
	const blocking = join(root, "blocking");
	const blockingAgent = buildState(blocking, byDecisionId);
	fileSystem.statFaults.set(join(blockingAgent, ".atomic-storage-home"), "EBUSY");
	assert.equal(
		outcomeOf(blocking, () => defaultSessionDatabasePath(blockingAgent, {})),
		parentStore,
	);

	resetStorageHomeCacheForTests();
	const nonBlocking = join(root, "non-blocking");
	const nonBlockingAgent = buildState(nonBlocking, byDecisionId);
	fileSystem.statFaults.set(join(nonBlockingAgent, ".atomic-storage-home"), "EBUSY");
	assert.equal(
		(await defaultSessionDatabasePathAsync(nonBlockingAgent, {})).replaceAll(nonBlocking, "<copy>"),
		parentStore,
	);
});

test("leaves a parent's store to a sibling agent directory whose type the directory listing does not report (#6975)", async () => {
	const ownStore = join("<copy>", "parent", "agent", "workflows", "journal.sqlite");
	/** A parent store, a new agent directory, and a sibling an earlier agent used: the store is the sibling's. */
	const buildParentOfUsedSibling = (copy: string) => {
		const parent = join(copy, "parent");
		mkdirSync(join(parent, "workflows"), { recursive: true });
		writeFileSync(join(parent, "workflows", "journal.sqlite"), "");
		mkdirSync(join(parent, "agent"));
		mkdirSync(join(parent, "earlier-agent"));
		writeFileSync(join(parent, "earlier-agent", "trust.json"), "{}\n");
		return join(parent, "agent");
	};
	fileSystem.untypedListings = true;
	const blocking = join(root, "blocking");
	assert.equal(
		outcomeOf(blocking, () => defaultSessionDatabasePath(buildParentOfUsedSibling(blocking), {})),
		ownStore,
	);

	resetStorageHomeCacheForTests();
	const nonBlocking = join(root, "non-blocking");
	const nonBlockingAgent = buildParentOfUsedSibling(nonBlocking);
	assert.equal(
		(await defaultSessionDatabasePathAsync(nonBlockingAgent, {})).replaceAll(nonBlocking, "<copy>"),
		ownStore,
	);
});
