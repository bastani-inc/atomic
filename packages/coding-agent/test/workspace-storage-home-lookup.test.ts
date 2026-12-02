import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { makeTempDirectory, removeTempDirectory } from "../../../test/helpers/runtime.js";
import { resetStorageHomeCacheForTests, storageHomeDir } from "../src/core/storage/file-identity.ts";
import { atomicHome, sharedStorePath } from "../src/core/workspace/resolve.ts";
import { classifyRepository } from "../src/core/workspace/spec.ts";

/** Every directory listed with a blocking call and without one, as a resolved path. */
const listings = vi.hoisted(() => ({ blocking: [] as string[], nonBlocking: [] as string[] }));

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return {
		...fs,
		opendirSync: (...args: Parameters<typeof fs.opendirSync>) => {
			listings.blocking.push(resolve(String(args[0])));
			return fs.opendirSync(...args);
		},
	};
});

vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		opendir: (...args: Parameters<typeof fs.opendir>) => {
			listings.nonBlocking.push(resolve(String(args[0])));
			return fs.opendir(...args);
		},
	};
});

let root: string;
const previousAgentDir = process.env.ATOMIC_CODING_AGENT_DIR;

beforeEach(() => {
	root = makeTempDirectory("atomic-workspace-storage-home-");
	listings.blocking.length = 0;
	listings.nonBlocking.length = 0;
	resetStorageHomeCacheForTests();
});

afterEach(() => {
	resetStorageHomeCacheForTests();
	if (previousAgentDir === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
	else process.env.ATOMIC_CODING_AGENT_DIR = previousAgentDir;
	removeTempDirectory(root);
});

/**
 * Uses an agent directory whose parent claims a shared store for an owner that is gone, beside other directories:
 * finding its storage home lists every entry of the parent.
 */
function useAgentDirBesideGoneOwner(): { readonly parent: string; readonly agentDir: string } {
	const parent = resolve(root, "parent");
	const agentDir = join(parent, "agent");
	mkdirSync(agentDir, { recursive: true });
	for (const sibling of ["one", "two", "three"]) mkdirSync(join(parent, sibling));
	writeFileSync(
		join(parent, ".atomic-storage-parent-owner"),
		`${JSON.stringify({ path: join(parent, "gone"), identity: "1:1" })}\n`,
	);
	process.env.ATOMIC_CODING_AGENT_DIR = agentDir;
	return { parent, agentDir };
}

test("a workspace finds where it keeps clones and worktrees without blocking the event loop (#6975)", async () => {
	const { parent, agentDir } = useAgentDirBesideGoneOwner();
	const remote = classifyRepository("https://github.com/acme/widgets.git");
	assert.ok(remote?.kind === "remote");

	const home = await atomicHome();
	const store = await sharedStorePath(remote);

	assert.deepEqual(listings.blocking, [], "nothing is listed with a blocking call");
	assert.deepEqual(
		listings.nonBlocking.filter((path) => path === parent),
		[parent],
		"the parent is listed once, without blocking",
	);
	assert.equal(home, agentDir, "a custom agent directory whose parent's owner is gone keeps its own home");
	assert.equal(store, join(agentDir, "repos", "github.com", "acme", "widgets.git"));
	resetStorageHomeCacheForTests();
	assert.equal(home, storageHomeDir(agentDir), "the same home the blocking lookup finds");
});
