import assert from "node:assert/strict";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";

const IMAGE_BYTES = 16 * 1024 * 1024;
const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Workspace {
	readonly root: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly storageUrl: string;
	readonly env: NodeJS.ProcessEnv;
}

function newWorkspace(prefix: string): Workspace {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "wt");
	const storeDir = join(root, "store");
	for (const dir of [agentDir, cwd, storeDir]) mkdirSync(dir, { recursive: true });
	return {
		root,
		agentDir,
		cwd,
		storageUrl: pathToFileURL(storeDir).toString(),
		env: {
			ATOMIC_SNAPSHOTS_IMAGE_DIR: join(root, "images"),
			ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: join(root, "bases"),
		},
	};
}

async function cli(ws: Workspace, args: readonly string[]) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runSnapshotsCommand(args, {
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		env: ws.env,
		stdout: (line) => out.push(line),
		stderr: (line) => err.push(line),
	});
	return { code, out, err };
}

/** A sparse 16 MiB image with one block of `fill` at the start and a tail marker. */
function writeSourceImage(path: string, fill: number): void {
	const fd = openSync(path, "w");
	try {
		writeSync(fd, Buffer.alloc(4096, fill), 0, 4096, 0);
		writeSync(fd, Buffer.from("TAIL"), 0, 4, IMAGE_BYTES - 4);
	} finally {
		closeSync(fd);
	}
}

describe("atomic snapshots base create says what it is doing", () => {
	test("from an image file: copies, hashes, packs, uploads and caches, one line each on stderr", async () => {
		const ws = newWorkspace("atomic-base-progress-");
		const source = join(ws.root, "source.img");
		writeSourceImage(source, 0x5a);
		const created = await cli(ws, ["base", "create", "--source-image", source, "--storage", ws.storageUrl]);
		assert.equal(created.code, 0, created.err.join("\n"));
		assert.equal(created.err.length, 5, created.err.join("\n"));
		assert.deepEqual(created.err.slice(0, 3), [
			"Copying the source image...",
			"Hashing the image (it reads the whole image, so a large one takes a while)...",
			"Packing the image for upload...",
		]);
		assert.match(created.err[3]!, /^Uploading \d+(?:\.\d)? (?:B|KiB|MiB)\.\.\.$/u);
		assert.notEqual(created.err[3], "Uploading 0 B...", "the upload line says how much it uploads");
		assert.equal(created.err[4], "Caching the base on this machine...");
		assert.match(created.out[0]!, /^created base \S+ \(/u);
	});

	test("the same image again reuses the base it made and says so", async () => {
		const ws = newWorkspace("atomic-base-progress-reuse-");
		const source = join(ws.root, "source.img");
		writeSourceImage(source, 0x5b);
		const first = await cli(ws, ["base", "create", "--json", "--source-image", source, "--storage", ws.storageUrl]);
		assert.equal(first.code, 0, first.out.join("\n"));
		assert.deepEqual(first.err, [], "--json prints no progress lines");
		const baseId = (JSON.parse(first.out.join("\n")) as { base: { baseId: string } }).base.baseId;

		const again = await cli(ws, ["base", "create", "--source-image", source, "--storage", ws.storageUrl]);
		assert.equal(again.code, 0, again.err.join("\n"));
		assert.ok(again.err.includes(`Base ${baseId} already holds this; reusing it...`), again.err.join("\n"));
		assert.ok(!again.err.some((line) => line.startsWith("Uploading ")), again.err.join("\n"));
		assert.match(again.out[0]!, new RegExp(`^reused base ${baseId}, prepared before \\(`, "u"));
	});
});
