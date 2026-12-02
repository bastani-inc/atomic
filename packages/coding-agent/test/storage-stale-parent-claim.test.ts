import assert from "node:assert/strict";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { makeTempDirectory, removeTempDirectory } from "../../../test/helpers/runtime.js";
import {
	coLocatesWorkflowStore,
	coLocatesWorkflowStoreAsync,
	defaultSessionDatabasePath,
	defaultSessionDatabasePathAsync,
	resetStorageHomeCacheForTests,
	storagePathBaseDir,
} from "../src/core/storage/file-identity.ts";

/**
 * What the mocked file system does: every directory listed, blocking or not, and a hook run as it is listed; how many
 * made-up directory entries a listing ends with; whether listings come in name order; directories where creating a
 * file fails as in a read-only one; and every agent directory's decision file checked for.
 */
const fileSystem = vi.hoisted(() => ({
	listed: [] as string[],
	onList: undefined as ((path: string) => void) | undefined,
	extraEntries: new Map<string, number>(),
	sortedListings: false,
	readOnly: new Set<string>(),
	decisionsChecked: [] as string[],
}));

function checking(path: unknown): void {
	const resolved = resolve(String(path));
	if (resolved.endsWith(".atomic-storage-home")) fileSystem.decisionsChecked.push(resolved);
}

/** A made-up directory entry, which nothing on disk backs. */
function filler(index: number) {
	return { name: `filler-${index}`, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false };
}

function listing(path: unknown): number {
	const resolved = resolve(String(path));
	fileSystem.listed.push(resolved);
	fileSystem.onList?.(resolved);
	return fileSystem.extraEntries.get(resolved) ?? 0;
}

function readOnlyFault(path: unknown): NodeJS.ErrnoException | undefined {
	if (!fileSystem.readOnly.has(dirname(resolve(String(path))))) return undefined;
	return Object.assign(new Error(`EACCES: injected for ${path}`), { code: "EACCES" });
}

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return {
		...fs,
		opendirSync: ((...args: Parameters<typeof fs.opendirSync>) => {
			const extra = listing(args[0]);
			const directory = fs.opendirSync(...args);
			if (extra === 0 && !fileSystem.sortedListings) return directory;
			const entries: { name: string }[] = [];
			for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) entries.push(entry);
			if (fileSystem.sortedListings) entries.sort((left, right) => (left.name < right.name ? -1 : 1));
			for (let index = 0; index < extra; index++) entries.push(filler(index));
			return { readSync: () => entries.shift() ?? null, closeSync: () => directory.closeSync() };
		}) as typeof fs.opendirSync,
		existsSync: (path: Parameters<typeof fs.existsSync>[0]) => {
			checking(path);
			return fs.existsSync(path);
		},
		writeFileSync: ((...args: Parameters<typeof fs.writeFileSync>) => {
			const fault = readOnlyFault(args[0]);
			if (fault !== undefined) throw fault;
			return fs.writeFileSync(...args);
		}) as typeof fs.writeFileSync,
	};
});

vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		opendir: async (...args: Parameters<typeof fs.opendir>) => {
			const extra = listing(args[0]);
			const directory = await fs.opendir(...args);
			if (extra === 0 && !fileSystem.sortedListings) return directory;
			return {
				async *[Symbol.asyncIterator]() {
					const entries: { name: string }[] = [];
					for await (const entry of directory) entries.push(entry);
					if (fileSystem.sortedListings) entries.sort((left, right) => (left.name < right.name ? -1 : 1));
					yield* entries;
					for (let index = 0; index < extra; index++) yield filler(index);
				},
			} as unknown as typeof directory;
		},
		access: async (...args: Parameters<typeof fs.access>) => {
			checking(args[0]);
			return fs.access(...args);
		},
		writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
			const fault = readOnlyFault(args[0]);
			if (fault !== undefined) throw fault;
			return fs.writeFile(...args);
		},
	};
});

let root: string;

beforeEach(() => {
	root = makeTempDirectory("atomic-stale-parent-claim-");
	// An agent directory that becomes the owner of its parent's store records where it is under the home directory,
	// and when Atomic last warned about a claim is kept there too.
	vi.stubEnv("HOME", join(root, "home"));
	vi.stubEnv("USERPROFILE", join(root, "home"));
	resetStorageHomeCacheForTests();
	fileSystem.listed.length = 0;
	fileSystem.onList = undefined;
	fileSystem.extraEntries.clear();
	fileSystem.sortedListings = false;
	fileSystem.readOnly.clear();
	fileSystem.decisionsChecked.length = 0;
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	resetStorageHomeCacheForTests();
	removeTempDirectory(root);
});

/** Where a lookup without settings finds sessions, as a start does that selects no store of its own. */
const LOOKUPS = {
	blocking: (agentDir: string) => Promise.resolve(defaultSessionDatabasePath(agentDir)),
	"non-blocking": (agentDir: string) => defaultSessionDatabasePathAsync(agentDir),
};
const DRIVERS = Object.keys(LOOKUPS) as (keyof typeof LOOKUPS)[];
/** Where a start that settles its storage home finds sessions, as one with the default store does. */
const SETTLED_LOOKUPS: typeof LOOKUPS = {
	blocking: (agentDir) => Promise.resolve(defaultSessionDatabasePath(agentDir, {})),
	"non-blocking": (agentDir) => defaultSessionDatabasePathAsync(agentDir, {}),
};

function ownStore(agentDir: string): string {
	return join(agentDir, "workflows", "journal.sqlite");
}

/**
 * A parent that holds an Atomic store beside other directories, and a claim naming an owner of that store that is
 * gone: finding the owner looks through every entry of the parent.
 */
function parentClaimedByGoneOwner(): { readonly parent: string; readonly claim: string; readonly agent: string } {
	const parent = resolve(root, "parent");
	const agent = join(parent, "agent");
	mkdirSync(agent, { recursive: true });
	for (const sibling of ["one", "two", "three"]) mkdirSync(join(parent, sibling));
	mkdirSync(join(parent, "workflows"));
	writeFileSync(join(parent, "workflows", "journal.sqlite"), "");
	const claim = join(parent, ".atomic-storage-parent-owner");
	writeFileSync(
		claim,
		`${JSON.stringify({ path: join(parent, "gone"), identity: "1:1", homeIdentity: true, decisionId: "gone" })}\n`,
	);
	return { parent, claim, agent };
}

function identityOf(path: string): string {
	const { dev, ino } = statSync(path, { bigint: true });
	return `${dev}:${ino}`;
}

function listingsOf(directory: string): number {
	return fileSystem.listed.filter((path) => path === directory).length;
}

test.each(DRIVERS)(
	"records in a parent claim that its owner is gone, so the next start does not list the parent (%s) (#6975)",
	async (driver) => {
		const { parent, claim, agent } = parentClaimedByGoneOwner();
		const stale = JSON.parse(readFileSync(claim, "utf8")) as object;
		const { birthtimeNs } = statSync(claim, { bigint: true });

		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		assert.equal(listingsOf(parent), 1);
		const { ownerMissing, ...said } = JSON.parse(readFileSync(claim, "utf8")) as { ownerMissing: { claim: string } };
		assert.deepEqual(said, stale);
		assert.deepEqual(ownerMissing, {
			parent: identityOf(parent),
			claim: ownerMissing.claim,
			...(birthtimeNs > 0n ? { claimBirthtimeNs: String(birthtimeNs) } : {}),
		});
		assert.match(ownerMissing.claim, /^[0-9a-f]{32}$/);

		resetStorageHomeCacheForTests();
		fileSystem.listed.length = 0;
		const late = join(parent, "late");
		mkdirSync(late);
		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		assert.equal(await LOOKUPS[driver](late), ownStore(late));
		assert.equal(listingsOf(parent), 0);
	},
);

test("an owner moved back beside a claim that records it missing uses the parent's store again when it starts (#6975)", () => {
	const parent = resolve(root, "parent");
	const owner = join(parent, "a1");
	const sibling = join(parent, "sibling");
	const parentStore = join(parent, "workflows", "journal.sqlite");
	mkdirSync(owner, { recursive: true });
	mkdirSync(sibling);
	mkdirSync(join(parent, "workflows"));
	writeFileSync(parentStore, "");
	writeFileSync(join(owner, "settings.json"), JSON.stringify({ defaultThinkingLevel: "high" }));
	assert.equal(defaultSessionDatabasePath(owner, {}), parentStore);
	const claim = join(parent, ".atomic-storage-parent-owner");

	renameSync(owner, join(root, "away"));
	resetStorageHomeCacheForTests();
	assert.equal(defaultSessionDatabasePath(sibling), ownStore(sibling));
	assert.equal(
		(JSON.parse(readFileSync(claim, "utf8")) as { ownerMissing?: object }).ownerMissing !== undefined,
		true,
	);

	const returned = join(parent, "main");
	renameSync(join(root, "away"), returned);
	resetStorageHomeCacheForTests();
	assert.equal(defaultSessionDatabasePath(returned, {}), parentStore);
	const repaired = JSON.parse(readFileSync(claim, "utf8")) as { relativePath?: string; ownerMissing?: object };
	assert.equal(repaired.relativePath, "main");
	assert.equal(repaired.ownerMissing, undefined);
});

test.each(DRIVERS)(
	"keeps a parent claim that another process replaced while the lookup looked for its owner (%s) (#6975)",
	async (driver) => {
		const { parent, claim, agent } = parentClaimedByGoneOwner();
		const replaced = `${join(parent, "one")}\n`;
		fileSystem.onList = (path) => {
			if (path === parent) writeFileSync(claim, replaced);
		};

		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		assert.equal(readFileSync(claim, "utf8"), replaced);
	},
);

test.each(DRIVERS)(
	"remembers that a read-only parent's claim names no owner until an entry of the parent changes (%s) (#6975)",
	async (driver) => {
		const { parent, claim, agent } = parentClaimedByGoneOwner();
		const stale = readFileSync(claim, "utf8");
		fileSystem.readOnly.add(parent);
		// Makes the parent's modification time unlike the one adding an entry gives it below, however coarse the clock.
		utimesSync(parent, new Date(2_000_000_000), new Date(2_000_000_000));

		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		assert.equal(readFileSync(claim, "utf8"), stale);
		assert.equal(await LOOKUPS[driver](join(parent, "one")), ownStore(join(parent, "one")));
		assert.equal(listingsOf(parent), 1);

		mkdirSync(join(parent, "late"));
		assert.equal(await LOOKUPS[driver](join(parent, "two")), ownStore(join(parent, "two")));
		assert.equal(listingsOf(parent), 2);
		assert.equal(readFileSync(claim, "utf8"), stale);
	},
);

/** The warning that the search for the owner `claim` names in `parent` stopped at the cap. */
function searchStoppedWarning(parent: string, claim: string): string {
	return `Atomic stopped looking for the agent directory that ${claim} names as the owner of storage in ${parent} after finding more than 50,000 entries there, so agent directories there use their own storage; it looks again after a day, or once the claim changes. If ${join(parent, "gone")} was deleted, delete ${claim}; if it moved, replace that file's contents with its new absolute path.`;
}

const HOUR_MS = 3_600_000;

test.each(DRIVERS)(
	"records in the claim that the search for its owner stopped among more than 50,000 entries, so starts within a day neither search nor warn, and a day later both happen once more (%s) (#6975)",
	async (driver) => {
		const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		let now = Date.parse("2026-12-02T08:00:00.000Z");
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const { parent, claim, agent } = parentClaimedByGoneOwner();
		const stale = JSON.parse(readFileSync(claim, "utf8")) as object;
		const { birthtimeNs } = statSync(claim, { bigint: true });
		fileSystem.extraEntries.set(parent, 50_001);

		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		const { searchStopped, ...said } = JSON.parse(readFileSync(claim, "utf8")) as {
			searchStopped: { claim: string };
		};
		assert.deepEqual(said, stale);
		assert.deepEqual(searchStopped, {
			parent: identityOf(parent),
			claim: searchStopped.claim,
			at: now,
			...(birthtimeNs > 0n ? { claimBirthtimeNs: String(birthtimeNs) } : {}),
		});

		// Later starts that day, also after the parent gained an entry.
		now += 23 * HOUR_MS;
		const late = join(parent, "late");
		mkdirSync(late);
		resetStorageHomeCacheForTests();
		assert.equal(await LOOKUPS[driver](late), ownStore(late));
		resetStorageHomeCacheForTests();
		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		assert.equal(listingsOf(parent), 1);

		now += HOUR_MS;
		resetStorageHomeCacheForTests();
		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		assert.equal(listingsOf(parent), 2);
		assert.deepEqual(
			warnings.mock.calls.map(([message]) => message),
			[searchStoppedWarning(parent, claim), searchStoppedWarning(parent, claim)],
		);
	},
);

test.each(DRIVERS)(
	"keeps in memory that the search for a read-only parent's owner stopped at the cap, and still warns once a day across starts (%s) (#6975)",
	async (driver) => {
		const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		const { parent, claim, agent } = parentClaimedByGoneOwner();
		const stale = readFileSync(claim, "utf8");
		fileSystem.readOnly.add(parent);
		fileSystem.extraEntries.set(parent, 50_001);

		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		assert.equal(await LOOKUPS[driver](join(parent, "one")), ownStore(join(parent, "one")));
		assert.equal(listingsOf(parent), 1);
		assert.equal(readFileSync(claim, "utf8"), stale);

		resetStorageHomeCacheForTests();
		assert.equal(await LOOKUPS[driver](join(parent, "two")), ownStore(join(parent, "two")));
		assert.equal(listingsOf(parent), 2);
		assert.deepEqual(
			warnings.mock.calls.map(([message]) => message),
			[searchStoppedWarning(parent, claim)],
		);
	},
);

test.each(["ownerMissing", "searchStopped"] as const)(
	"a %s record left in a claim edited in place does not hold for what the claim now says (#6975)",
	(record) => {
		vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		const { parent, claim, agent } = parentClaimedByGoneOwner();
		if (record === "searchStopped") fileSystem.extraEntries.set(parent, 50_001);
		assert.equal(defaultSessionDatabasePath(agent), ownStore(agent));
		const recorded = JSON.parse(readFileSync(claim, "utf8")) as Record<string, unknown>;
		assert.notEqual(recorded[record], undefined);

		// The claim now names another owner, also gone; the record stays, and the file keeps its inode.
		writeFileSync(claim, `${JSON.stringify({ ...recorded, path: join(parent, "also-gone"), identity: "1:9" })}\n`);
		resetStorageHomeCacheForTests();
		fileSystem.listed.length = 0;
		assert.equal(defaultSessionDatabasePath(agent), ownStore(agent));
		assert.equal(listingsOf(parent), 1);
	},
);

test.each(DRIVERS)(
	"stops looking for a parent claim's owner after a second and uses the agent directory's own store (%s) (#6975)",
	async (driver) => {
		const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		const { parent, claim, agent } = parentClaimedByGoneOwner();
		// Listing the parent takes 2 s, so the lookup starts on none of its entries.
		let listed = false;
		vi.spyOn(performance, "now").mockImplementation(() => (listed ? 2_000 : 0));
		fileSystem.onList = (path) => {
			if (path === parent) listed = true;
		};

		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		assert.notEqual((JSON.parse(readFileSync(claim, "utf8")) as { searchStopped?: object }).searchStopped, undefined);
		assert.match(
			String(warnings.mock.calls[0]?.[0]),
			/after checking 0 entries for 1 s there, so agent directories there use their own storage/,
		);
	},
);

/** A parent holding an Atomic store that the agent directory `a1` beside `sibling` took over, as a start does. */
function parentAdoptedByOwner(): {
	readonly parent: string;
	readonly owner: string;
	readonly sibling: string;
	readonly claim: string;
	readonly parentStore: string;
} {
	const parent = resolve(root, "parent");
	const owner = join(parent, "a1");
	const sibling = join(parent, "sibling");
	const parentStore = join(parent, "workflows", "journal.sqlite");
	mkdirSync(owner, { recursive: true });
	mkdirSync(sibling);
	mkdirSync(join(parent, "workflows"));
	writeFileSync(parentStore, "");
	writeFileSync(join(owner, "settings.json"), JSON.stringify({ defaultThinkingLevel: "high" }));
	assert.equal(defaultSessionDatabasePath(owner, {}), parentStore);
	resetStorageHomeCacheForTests();
	return { parent, owner, sibling, claim: join(parent, ".atomic-storage-parent-owner"), parentStore };
}

test.each(DRIVERS)(
	"an owner moved inside a parent of more than 50,000 entries finds its store by its owner ID, without listing the parent (%s) (#6975)",
	async (driver) => {
		const { parent, owner, claim, parentStore } = parentAdoptedByOwner();
		const moved = join(parent, "main");
		renameSync(owner, moved);
		fileSystem.extraEntries.set(parent, 50_001);
		fileSystem.listed.length = 0;

		assert.equal(await SETTLED_LOOKUPS[driver](moved), parentStore);
		assert.equal(listingsOf(parent), 0);
		assert.equal((JSON.parse(readFileSync(claim, "utf8")) as { relativePath?: string }).relativePath, "main");
	},
);

test.each(DRIVERS)(
	"a sibling finds a moved owner through the owners index, without listing the parent, when the parent's claim cannot be updated (%s) (#6975)",
	async (driver) => {
		const { parent, owner, sibling, claim, parentStore } = parentAdoptedByOwner();
		const stale = readFileSync(claim, "utf8");
		const moved = join(parent, "main");
		renameSync(owner, moved);
		fileSystem.readOnly.add(parent);

		assert.equal(await SETTLED_LOOKUPS[driver](moved), parentStore);
		assert.equal(readFileSync(claim, "utf8"), stale);
		resetStorageHomeCacheForTests();
		fileSystem.listed.length = 0;
		assert.equal(await LOOKUPS[driver](sibling), ownStore(sibling));
		assert.equal(listingsOf(parent), 0);
	},
);

test("a copy of the owner put where the owners index says the owner is, after the owner was deleted, is not taken for the owner (#6975)", () => {
	const { parent, owner } = parentAdoptedByOwner();
	const copy = join(parent, "copy");
	cpSync(owner, copy, { recursive: true });
	mkdirSync(join(copy, "workflows"));
	writeFileSync(join(copy, "workflows", "journal.sqlite"), "");
	rmSync(owner, { recursive: true });
	renameSync(copy, owner);

	assert.equal(defaultSessionDatabasePath(owner, {}), ownStore(owner));
});

// Windows has no permission bits to keep.
test.skipIf(process.platform === "win32")(
	"a claim a lookup rewrites keeps its permission bits, so other users of a shared directory can still read it (#6975)",
	() => {
		const { claim, agent } = parentClaimedByGoneOwner();
		chmodSync(claim, 0o664);
		assert.equal(defaultSessionDatabasePath(agent), ownStore(agent));
		assert.notEqual((JSON.parse(readFileSync(claim, "utf8")) as { ownerMissing?: object }).ownerMissing, undefined);
		assert.equal(statSync(claim).mode & 0o777, 0o664);
	},
);

test.skipIf(process.platform === "win32")(
	"an owner that moved updates its claim with the claim's permission bits, so other users of a shared directory can still read it (#6975)",
	() => {
		const { parent, owner, claim, parentStore } = parentAdoptedByOwner();
		chmodSync(claim, 0o644);
		renameSync(owner, join(parent, "main"));
		assert.equal(defaultSessionDatabasePath(join(parent, "main"), {}), parentStore);
		assert.equal((JSON.parse(readFileSync(claim, "utf8")) as { relativePath?: string }).relativePath, "main");
		assert.equal(statSync(claim).mode & 0o777, 0o644);
	},
);

test("a copy of a parent whose owner is still in the original resolves the copy's claim in the copy, not to the original (#6975)", () => {
	const { parent, parentStore } = parentAdoptedByOwner();
	const copy = resolve(root, "parent-copy");
	cpSync(parent, copy, { recursive: true });

	assert.equal(defaultSessionDatabasePath(join(copy, "a1"), {}), join(copy, "workflows", "journal.sqlite"));
	resetStorageHomeCacheForTests();
	assert.equal(defaultSessionDatabasePath(join(parent, "a1"), {}), parentStore);
});

test("an owner that left its parent for another is no longer the owner of the parent it left (#6975)", () => {
	const { owner, sibling, claim } = parentAdoptedByOwner();
	const elsewhere = resolve(root, "elsewhere");
	mkdirSync(elsewhere);
	renameSync(owner, join(elsewhere, "a1"));
	// It starts in its new place, so the owners index names it there.
	defaultSessionDatabasePath(join(elsewhere, "a1"), {});
	resetStorageHomeCacheForTests();

	assert.equal(defaultSessionDatabasePath(sibling), ownStore(sibling));
	assert.notEqual((JSON.parse(readFileSync(claim, "utf8")) as { ownerMissing?: object }).ownerMissing, undefined);
});

test("a process still running a day later warns again when the search for the claim's owner stops again then (#6975)", () => {
	const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	let now = Date.parse("2026-12-02T08:00:00.000Z");
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const { parent, claim, agent } = parentClaimedByGoneOwner();
	fileSystem.extraEntries.set(parent, 50_001);

	assert.equal(defaultSessionDatabasePath(agent), ownStore(agent));
	now += 24 * HOUR_MS;
	// The same process, a day later, for an agent directory it has not looked up yet.
	assert.equal(defaultSessionDatabasePath(join(parent, "one")), ownStore(join(parent, "one")));
	resetStorageHomeCacheForTests();
	assert.equal(defaultSessionDatabasePath(join(parent, "two")), ownStore(join(parent, "two")));

	assert.deepEqual(
		warnings.mock.calls.map(([message]) => message),
		[searchStoppedWarning(parent, claim), searchStoppedWarning(parent, claim)],
	);
});

test("the warning that the search for a claim's owner stopped is shown once a day for a directory, whichever path names it (#6975)", () => {
	const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
	const { parent, agent } = parentClaimedByGoneOwner();
	const alias = resolve(root, "alias");
	symlinkSync(parent, alias, "junction");
	// Read-only, so every start searches again.
	for (const path of [parent, alias]) {
		fileSystem.readOnly.add(path);
		fileSystem.extraEntries.set(path, 50_001);
	}

	assert.equal(defaultSessionDatabasePath(agent), ownStore(agent));
	resetStorageHomeCacheForTests();
	assert.equal(defaultSessionDatabasePath(join(alias, "agent")), ownStore(join(alias, "agent")));
	assert.equal(listingsOf(alias), 1);
	assert.equal(warnings.mock.calls.length, 1);
});
/** A parent holding an Atomic store that no agent directory claimed, beside an agent directory that used Atomic before. */
function parentWithUnclaimedStore(): { readonly parent: string; readonly agent: string; readonly claim: string } {
	const parent = resolve(root, "parent");
	const agent = join(parent, "agent");
	mkdirSync(agent, { recursive: true });
	mkdirSync(join(parent, "workflows"));
	writeFileSync(join(parent, "workflows", "journal.sqlite"), "");
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultThinkingLevel: "high" }));
	return { parent, agent, claim: join(parent, ".atomic-storage-parent-owner") };
}

const SHARED_DIRECTORIES = [
	["any user may write to, with the sticky bit set, like /tmp", "1777", 0o1777],
	["any user may write to", "777", 0o777],
	["with the sticky bit set", "1755", 0o1755],
] as const;

// Windows reports neither bit.
test
	.skipIf(process.platform === "win32")
	.each(
		SHARED_DIRECTORIES.flatMap(([what, label, mode]) =>
			DRIVERS.map((driver) => [what, label, mode, driver] as const),
		),
	)(
	"an agent directory in a directory %s keeps its own store and claims nothing there (mode %s, %s) (#6975)",
	async (_what, _label, mode, driver) => {
		const { parent, agent, claim } = parentWithUnclaimedStore();
		chmodSync(parent, mode);
		try {
			assert.equal(await SETTLED_LOOKUPS[driver](agent), ownStore(agent));
			assert.equal(existsSync(claim), false);
			assert.equal(coLocatesWorkflowStore(agent, {}), true);
		} finally {
			chmodSync(parent, 0o755);
		}
	},
);

test.each(DRIVERS)(
	"an agent directory in a directory of more than 50,000 entries keeps its own store and claims nothing there (%s) (#6975)",
	async (driver) => {
		const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		const { parent, agent, claim } = parentWithUnclaimedStore();
		fileSystem.extraEntries.set(parent, 50_001);

		assert.equal(await SETTLED_LOOKUPS[driver](agent), ownStore(agent));
		assert.equal(existsSync(claim), false);
		// Nothing was cut short: no claim is made in such a directory.
		assert.equal(warnings.mock.calls.length, 0);
	},
);

test.skipIf(process.platform === "win32")(
	"a claim made before its directory became one other users share is still honored, and is not made again once deleted (#6975)",
	() => {
		const { parent, owner, sibling, claim, parentStore } = parentAdoptedByOwner();
		chmodSync(parent, 0o1777);
		try {
			assert.equal(defaultSessionDatabasePath(owner, {}), parentStore);
			assert.equal(defaultSessionDatabasePath(sibling, {}), ownStore(sibling));
			rmSync(claim);
			resetStorageHomeCacheForTests();
			assert.equal(defaultSessionDatabasePath(owner, {}), ownStore(owner));
			assert.equal(existsSync(claim), false);
		} finally {
			chmodSync(parent, 0o755);
		}
	},
);

test.each(DRIVERS)(
	"stops checking the siblings of an agent directory once the first in directory order that used Atomic has the parent's store before it (%s) (#6975)",
	async (driver) => {
		const parent = resolve(root, "parent");
		const agent = join(parent, "agent");
		mkdirSync(agent, { recursive: true });
		mkdirSync(join(parent, "workflows"));
		writeFileSync(join(parent, "workflows", "journal.sqlite"), "");
		mkdirSync(join(parent, "a-used", "extensions"), { recursive: true });
		for (let index = 0; index < 500; index++) mkdirSync(join(parent, `z-${index}`));
		fileSystem.sortedListings = true;

		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		// The blocking lookup checks one sibling at a time, so none after it; the non-blocking one checks up to 32 at once,
		// so those it started before the first one decided.
		const later = fileSystem.decisionsChecked.filter((path) => basename(dirname(path)).startsWith("z-")).length;
		assert.ok(later < (driver === "blocking" ? 1 : 250), `${later} of 500 siblings after the first were checked`);
	},
);

const LEFT_BEHIND = [
	["its parent's claim was deleted and the legacy adoption record remains", ["claim"]],
	["its parent's claim and the legacy adoption record were deleted", ["claim", "adopted-by"]],
	["only the legacy adoption record remains, without its decision", ["claim", "decision"]],
] as const;
const WHY_UNCLAIMABLE = [
	...(process.platform === "win32" ? [] : (["shared with other users"] as const)),
	"of more than 50,000 entries",
] as const;

test.each(LEFT_BEHIND.flatMap(([state, removed]) => WHY_UNCLAIMABLE.map((why) => [state, why, removed] as const)))(
	"every way of finding where an owner's sessions are stored agrees once %s, in a parent %s (#6975)",
	async (_state, why, removed) => {
		const { parent, owner } = parentAdoptedByOwner();
		const files = {
			claim: join(parent, ".atomic-storage-parent-owner"),
			"adopted-by": join(parent, "workflows", ".adopted-by"),
			decision: join(owner, ".atomic-storage-home"),
		};
		for (const file of removed) rmSync(files[file]);
		if (why === "shared with other users") chmodSync(parent, 0o1777);
		else fileSystem.extraEntries.set(parent, 50_001);
		try {
			const own = ownStore(owner);
			resetStorageHomeCacheForTests();
			assert.equal(defaultSessionDatabasePath(owner), own);
			resetStorageHomeCacheForTests();
			assert.equal(coLocatesWorkflowStore(owner, {}), true);
			resetStorageHomeCacheForTests();
			assert.equal(await coLocatesWorkflowStoreAsync(owner, {}), true);
			resetStorageHomeCacheForTests();
			assert.equal(await defaultSessionDatabasePathAsync(owner, {}), own);
			resetStorageHomeCacheForTests();
			assert.equal(defaultSessionDatabasePath(owner, {}), own);
			assert.equal(storagePathBaseDir("history.sqlite", owner, {}), owner);
			assert.equal(existsSync(files.claim), false);
		} finally {
			chmodSync(parent, 0o755);
		}
	},
);
