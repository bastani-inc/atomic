import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { makeTempDirectory, removeTempDirectory } from "../../../test/helpers/runtime.js";
import { claimFileAtomically, claimFileAtomicallyAsync } from "../src/core/storage/file-identity.ts";

/** A file system without hard links, where Atomic runs without its native addon. */
vi.mock("node:module", async (original) => {
	const module = await original<typeof import("node:module")>();
	return {
		...module,
		createRequire: (anchor: string | URL) => {
			const load = module.createRequire(anchor);
			return Object.assign((id: string) => {
				if (id === "@bastani/atomic-natives") throw new Error("the native addon is not installed");
				return load(id);
			}, load);
		},
	};
});

const noHardLinks = () => Object.assign(new Error("EPERM: hard links are not supported"), { code: "EPERM" });

/** Every path written with exclusive create (`wx`), in order. */
const exclusiveCreates = vi.hoisted(() => [] as string[]);

function noteExclusiveCreate(path: unknown, options: unknown): void {
	if ((options as { flag?: string } | undefined)?.flag === "wx") exclusiveCreates.push(String(path));
}

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return {
		...fs,
		linkSync: () => {
			throw noHardLinks();
		},
		writeFileSync: ((...args: Parameters<typeof fs.writeFileSync>) => {
			noteExclusiveCreate(args[0], args[2]);
			return fs.writeFileSync(...args);
		}) as typeof fs.writeFileSync,
	};
});

vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		link: async () => Promise.reject(noHardLinks()),
		writeFile: ((...args: Parameters<typeof fs.writeFile>) => {
			noteExclusiveCreate(args[0], args[2]);
			return fs.writeFile(...args);
		}) as typeof fs.writeFile,
	};
});

let root: string;

beforeEach(() => {
	root = makeTempDirectory("atomic-claim-exclusive-create-");
	exclusiveCreates.length = 0;
});

afterEach(() => {
	removeTempDirectory(root);
});

test("without hard links or the native addon, a claim is published by exclusive create and never replaced (#6975)", async () => {
	const blocking = join(root, "blocking.claim");
	assert.equal(claimFileAtomically(blocking, "first\n"), true);
	assert.equal(claimFileAtomically(blocking, "second\n"), false);
	assert.equal(readFileSync(blocking, "utf8"), "first\n");

	const nonBlocking = join(root, "non-blocking.claim");
	assert.equal(await claimFileAtomicallyAsync(nonBlocking, "first\n"), true);
	assert.equal(await claimFileAtomicallyAsync(nonBlocking, "second\n"), false);
	assert.equal(readFileSync(nonBlocking, "utf8"), "first\n");

	assert.deepEqual(
		exclusiveCreates.filter((path) => path === blocking || path === nonBlocking),
		[blocking, blocking, nonBlocking, nonBlocking],
	);
	assert.deepEqual(readdirSync(root).sort(), ["blocking.claim", "non-blocking.claim"]);
});
