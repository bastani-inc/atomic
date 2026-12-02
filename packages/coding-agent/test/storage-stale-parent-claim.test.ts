import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { makeTempDirectory, removeTempDirectory } from "../../../test/helpers/runtime.js";
import {
	defaultSessionDatabasePath,
	defaultSessionDatabasePathAsync,
	resetStorageHomeCacheForTests,
} from "../src/core/storage/file-identity.ts";

/**
 * What the mocked file system does: every directory listed, blocking or not, and a hook run as it is listed; how many
 * made-up directory entries a listing ends with; and directories where creating a file fails as in a read-only one.
 */
const fileSystem = vi.hoisted(() => ({
	listed: [] as string[],
	onList: undefined as ((path: string) => void) | undefined,
	extraEntries: new Map<string, number>(),
	readOnly: new Set<string>(),
}));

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
			if (extra === 0) return directory;
			let index = 0;
			return {
				readSync: () => directory.readSync() ?? (index < extra ? filler(index++) : null),
				closeSync: () => directory.closeSync(),
			};
		}) as typeof fs.opendirSync,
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
			if (extra === 0) return directory;
			return {
				async *[Symbol.asyncIterator]() {
					for await (const entry of directory) yield entry;
					for (let index = 0; index < extra; index++) yield filler(index);
				},
			} as unknown as typeof directory;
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
	resetStorageHomeCacheForTests();
	fileSystem.listed.length = 0;
	fileSystem.onList = undefined;
	fileSystem.extraEntries.clear();
	fileSystem.readOnly.clear();
});

afterEach(() => {
	vi.restoreAllMocks();
	resetStorageHomeCacheForTests();
	removeTempDirectory(root);
});

/** Where a lookup without settings finds sessions, as a start does that selects no store of its own. */
const LOOKUPS = {
	blocking: (agentDir: string) => Promise.resolve(defaultSessionDatabasePath(agentDir)),
	"non-blocking": (agentDir: string) => defaultSessionDatabasePathAsync(agentDir),
};
const DRIVERS = Object.keys(LOOKUPS) as (keyof typeof LOOKUPS)[];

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
		assert.deepEqual(JSON.parse(readFileSync(claim, "utf8")), {
			...stale,
			ownerMissing: {
				parent: identityOf(parent),
				...(birthtimeNs > 0n ? { claimBirthtimeNs: String(birthtimeNs) } : {}),
			},
		});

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

test.each(DRIVERS)(
	"stops looking for a parent claim's owner among more than 50,000 entries, uses the agent directory's own store and says why once (%s) (#6975)",
	async (driver) => {
		const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		const { parent, claim, agent } = parentClaimedByGoneOwner();
		const stale = readFileSync(claim, "utf8");
		fileSystem.extraEntries.set(parent, 50_001);

		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		assert.equal(await LOOKUPS[driver](join(parent, "one")), ownStore(join(parent, "one")));

		assert.equal(readFileSync(claim, "utf8"), stale);
		assert.equal(listingsOf(parent), 1);
		assert.deepEqual(
			warnings.mock.calls.map(([message]) => message),
			[
				`Atomic stopped looking for the agent directory that ${claim} names as the owner of storage in ${parent} after finding more than 50,000 entries there, and treats it as gone, so agent directories there use their own storage. If ${join(parent, "gone")} was deleted, delete ${claim}; if it moved, replace that file's contents with its new absolute path.`,
			],
		);
	},
);

test.each(DRIVERS)(
	"stops looking for a parent claim's owner after a second and uses the agent directory's own store (%s) (#6975)",
	async (driver) => {
		const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		const { parent, claim, agent } = parentClaimedByGoneOwner();
		const stale = readFileSync(claim, "utf8");
		// Once the parent is listed, each entry the lookup starts on finds 0.4 s more gone: the third finds 1.2 s.
		let now = 0;
		let listed = false;
		vi.spyOn(performance, "now").mockImplementation(() => {
			if (listed) now += 400;
			return now;
		});
		fileSystem.onList = (path) => {
			if (path === parent) listed = true;
		};

		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		assert.equal(readFileSync(claim, "utf8"), stale);
		assert.match(
			String(warnings.mock.calls[0]?.[0]),
			/after checking 2 entries for 1 s there, and treats it as gone/,
		);
	},
);

test.each(DRIVERS)(
	"stops looking among more than 50,000 entries for an agent directory that uses the parent's store, and uses its own (%s) (#6975)",
	async (driver) => {
		const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		const parent = resolve(root, "parent");
		const agent = join(parent, "agent");
		mkdirSync(agent, { recursive: true });
		mkdirSync(join(parent, "workflows"));
		writeFileSync(join(parent, "workflows", "journal.sqlite"), "");
		fileSystem.extraEntries.set(parent, 50_001);

		assert.equal(await LOOKUPS[driver](agent), ownStore(agent));
		assert.deepEqual(
			warnings.mock.calls.map(([message]) => message),
			[
				`Atomic stopped looking for another agent directory that uses the Atomic store in ${parent} after finding more than 50,000 entries there, so ${agent} uses its own storage. To use that store, select it with an absolute path; to avoid this check, keep agent directories in a directory with fewer entries.`,
			],
		);
	},
);
