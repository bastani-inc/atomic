import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { initSnapshotWorktree, prepareSnapshotBase } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { BLOCK, createMockMount, writeImageBlock } from "../helpers/snapshot-image-fixtures.js";
import { startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
});

/**
 * An S3 endpoint that holds nothing (`404 NoSuchKey`) and throttles with `503 SlowDown` the requests `throttling` names:
 * every one (from the start), only those that write, or none. It counts the requests it throttled.
 */
async function throttlingS3(): Promise<{
	readonly url: string;
	throttling: "all" | "writes" | "none";
	readonly throttled: () => number;
}> {
	let throttled = 0;
	const stub = {
		url: "",
		throttling: "all" as "all" | "writes" | "none",
		throttled: () => throttled,
	};
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		req.resume();
		req.on("end", () => {
			const writes = req.method !== "GET" && req.method !== "HEAD";
			if (stub.throttling === "none" || (stub.throttling === "writes" && !writes)) {
				res.writeHead(404, { "content-type": "application/xml" });
				res.end("<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>");
				return;
			}
			throttled += 1;
			res.writeHead(503, { "content-type": "application/xml" });
			res.end("<Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	closers.push(
		() =>
			new Promise<void>((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve());
			}),
	);
	const address = server.address();
	assert.ok(address && typeof address === "object");
	stub.url = `http://127.0.0.1:${address.port}`;
	return stub;
}

const STORAGE = "s3://throttled-bucket/prefix";
const IMAGE_BYTES = 16 * 1024 * 1024;

/**
 * A machine whose snapshots go to the S3 endpoint `endpoint`, where Atomic retries a throttled request twice: three
 * tries in all. Its bases are kept in a local folder, and its worktrees in the slots of a stand-in mount helper.
 */
function machine(endpoint: string) {
	const root = mkdtempSync(join(tmpdir(), "snap-cli-throttled-"));
	closers.push(async () => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	const baseStore = join(root, "base-store");
	const helperImages = join(root, "helper-images");
	const slots = join(root, "slots");
	for (const folder of [agentDir, cwd, baseStore, helperImages, slots]) mkdirSync(folder, { recursive: true });
	const snapshots = {
		on: true,
		storage: STORAGE,
		baseStorage: pathToFileURL(baseStore).toString(),
		s3: { endpoint, region: "us-east-1", forcePathStyle: true },
		tuning: { maxRetries: 2, retryBaseDelayMs: 1, retryMaxDelayMs: 2 },
	};
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ snapshots }));
	const env: NodeJS.ProcessEnv = {
		AWS_ACCESS_KEY_ID: "testkey",
		AWS_SECRET_ACCESS_KEY: "testsecret",
		AWS_REGION: "us-east-1",
		ATOMIC_SNAPSHOTS_IMAGE_DIR: join(root, "images"),
		ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: join(root, "bases"),
		ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR: helperImages,
		ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR: slots,
	};
	const cli = async (
		args: readonly string[],
		options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
	) => {
		const out: string[] = [];
		const err: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd: options.cwd ?? cwd,
			agentDir,
			env: options.env ?? env,
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
		});
		return { code, out, err };
	};
	/** Sets up a worktree of chain `chain` in a stand-in mount helper's slot, on a base kept in the local folder. */
	const worktree = async (chain: string) => {
		const helper = await startStandInMountHelper({
			root,
			images: helperImages,
			slots,
			onCleanup: (cleanup) => closers.push(async () => await cleanup()),
		});
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots: {
				on: true,
				storage: snapshots.baseStorage,
				imageDir: env.ATOMIC_SNAPSHOTS_IMAGE_DIR,
				baseCacheDir: env.ATOMIC_SNAPSHOTS_BASE_CACHE_DIR,
				imageSizeBytes: IMAGE_BYTES,
				mountController: createMockMount().controller,
			},
			agentDir,
			env: {},
		});
		const slot = join(slots, "wt.root");
		const init = await initSnapshotWorktree({
			cwd: slot,
			baseId: prepared.base.baseId,
			chain,
			imagePath: join(helperImages, "wt.img"),
			snapshots: {
				...snapshots,
				imageDir: env.ATOMIC_SNAPSHOTS_IMAGE_DIR,
				baseCacheDir: env.ATOMIC_SNAPSHOTS_BASE_CACHE_DIR,
				imageSizeBytes: IMAGE_BYTES,
				mountHelper: helper.path,
				mountHelperImageDir: helperImages,
				mountHelperSlotDir: slots,
			},
			agentDir,
			env,
		});
		return { slot, imagePath: init.imagePath, env: { ...env, ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper.path } };
	};
	return { root, cli, worktree };
}

/** What S3's throttling reads as after the request's own words, once Atomic gave up after three tries. */
const GAVE_UP =
	"The storage service is limiting how many requests it takes. " +
	"Atomic gave up after 3 tries, waiting between them; the last one was throttled too.";

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** The advice a throttled command ends with. */
const RUN_AGAIN = "Wait a minute, then run the command again.";

describe("a snapshot command the storage keeps throttling until Atomic gives up", () => {
	test("restore says nothing was restored and to run it again, keeping the code throttled and retryable", async () => {
		const s3 = await throttlingS3();
		const { root, cli } = machine(s3.url);
		const into = join(root, "restored");

		const refused = await cli(["restore", "--chain", "c1", "--into", into]);
		assert.deepEqual(refused, {
			code: 1,
			out: [],
			err: [
				`Error (throttled): S3 throttled requests while checking "heads/c1.json" under ${STORAGE} (503). ${GAVE_UP} Nothing was restored. ${RUN_AGAIN}`,
			],
		});
		assert.equal(s3.throttled(), 3);

		const asJson = await cli(["restore", "--json", "--chain", "c1", "--into", into]);
		assert.equal(asJson.code, 1);
		assert.deepEqual(JSON.parse(asJson.out.join("\n")), {
			error: {
				code: "throttled",
				message: `S3 throttled requests while checking "heads/c1.json" under ${STORAGE} (503). ${GAVE_UP} Nothing was restored. ${RUN_AGAIN}`,
				retryable: true,
			},
		});
	});
	test("fork says no new chain was made and to run it again", async () => {
		const s3 = await throttlingS3();
		const { root, cli } = machine(s3.url);

		const refused = await cli(["fork", "--from-chain", "c1", "--chain", "c2", "--into", join(root, "forked")]);
		assert.deepEqual(refused, {
			code: 1,
			out: [],
			err: [
				`Error (throttled): S3 throttled requests while checking "heads/c2.json" under ${STORAGE} (503). ${GAVE_UP} No new chain was made. ${RUN_AGAIN}`,
			],
		});
	});

	test("cleanup says it stopped before it finished and to run it again", async () => {
		const s3 = await throttlingS3();
		const { cli } = machine(s3.url);

		// Cleanup takes its lock first, an object whose name is new each run.
		const refused = await cli(["cleanup"]);
		assert.equal(refused.code, 1);
		assert.deepEqual(refused.out, []);
		assert.equal(refused.err.length, 1, refused.err.join("\n"));
		const [line] = refused.err;
		assert.ok(line?.startsWith('Error (throttled): S3 throttled requests while uploading "locks/gc-'), line);
		assert.ok(
			line.endsWith(
				`.json" under ${STORAGE} (SlowDown). ${GAVE_UP} Cleanup stopped before it finished. ${RUN_AGAIN}`,
			),
			line,
		);
	});
	test("save says nothing was saved and to run it again", async () => {
		const s3 = await throttlingS3();
		s3.throttling = "none";
		const { cli, worktree } = machine(s3.url);
		const wt = await worktree("c1");
		writeImageBlock(wt.imagePath, BLOCK * 4, 0x5a);
		s3.throttling = "writes";

		// The save stops at the first upload that runs out of tries, an object named by its content.
		const refused = await cli(["save"], { cwd: wt.slot, env: wt.env });
		assert.equal(refused.code, 1);
		assert.deepEqual(refused.out, []);
		assert.equal(refused.err.length, 1, refused.err.join("\n"));
		assert.match(
			refused.err[0]!,
			new RegExp(
				`^${escapeRegExp(`Error (throttled): S3 throttled requests while uploading "`)}data/sha256/[0-9a-f]{2}/[0-9a-f]{64}` +
					`${escapeRegExp(`" under ${STORAGE} (SlowDown). ${GAVE_UP} Nothing was saved. ${RUN_AGAIN}`)}$`,
				"u",
			),
		);

		const asJson = await cli(["save", "--json"], { cwd: wt.slot, env: wt.env });
		assert.equal(asJson.code, 1);
		const report = JSON.parse(asJson.out.join("\n")) as {
			saved: boolean;
			error: { code: string; message: string; retryable: boolean };
		};
		assert.equal(report.saved, false);
		assert.deepEqual([report.error.code, report.error.retryable], ["throttled", true]);
		assert.ok(report.error.message.endsWith(`${GAVE_UP} Nothing was saved. ${RUN_AGAIN}`), report.error.message);
	});
});
