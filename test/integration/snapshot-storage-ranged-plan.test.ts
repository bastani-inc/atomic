/**
 * A download in ranges is planned from the size the storage service reports for the object, when the caller names
 * none. A reported size that isn't a whole, non-negative number of bytes JavaScript can count exactly is refused
 * before anything is planned or downloaded; a real size downloads in ranges as before.
 */
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	openSnapshotObjectStore,
	SnapshotStoreError,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { downloadRangesToFileAtomic } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
});

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "atomic-ranged-plan-"));
	closers.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

/** A GCS-like server holding `body`, whose metadata reports the object's size as `reportedSize()` says. */
async function gcsServer(
	body: Buffer,
	reportedSize: () => unknown,
): Promise<{ readonly url: string; readonly mediaGets: () => number }> {
	let mediaGets = 0;
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		req.resume();
		const url = new URL(req.url ?? "/", "http://localhost");
		if (url.searchParams.get("alt") !== "media") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ name: "object", size: reportedSize(), generation: "1", metageneration: "1" }));
			return;
		}
		mediaGets += 1;
		const range = /^bytes=(\d+)-(\d+)$/u.exec(String(req.headers.range ?? ""));
		if (range === null) {
			res.writeHead(200, { "content-length": String(body.length) });
			res.end(body);
			return;
		}
		const start = Number(range[1]);
		const end = Math.min(Number(range[2]), body.length - 1);
		res.writeHead(206, {
			"content-length": String(end - start + 1),
			"content-range": `bytes ${start}-${end}/${body.length}`,
		});
		res.end(body.subarray(start, end + 1));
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
	return { url: `http://127.0.0.1:${address.port}`, mediaGets: () => mediaGets };
}

function isReportedSizeRefusal(size: number) {
	return (error: unknown): boolean =>
		error instanceof SnapshotStoreError &&
		error.code === "corrupt" &&
		(Number.isNaN(size)
			? error.message.startsWith(
					`Snapshot storage didn't report a valid size for "manifests/object.json" (a whole number of bytes), so Atomic didn't download it`,
				)
			: error.message.includes(`reported a size of ${size} bytes`) &&
				error.message.includes("isn't a whole number of bytes"));
}

/** An Azure-like server whose HEAD gives no Content-Length, and whose GET serves `body`. */
async function headWithoutLength(body: Buffer): Promise<{ readonly url: string; readonly gets: () => number }> {
	let gets = 0;
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		req.resume();
		if (req.method === "HEAD") {
			res.writeHead(200, { etag: '"v1"' });
			res.end();
			return;
		}
		gets += 1;
		res.writeHead(200, { etag: '"v1"', "content-length": String(body.length) });
		res.end(body);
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
	return { url: `http://127.0.0.1:${address.port}`, gets: () => gets };
}

describe("a download planned from the size the storage reports", () => {
	const body = Buffer.alloc(1024 * 1024);
	for (let i = 0; i < body.length; i += 4) body.writeUInt32LE(i, i);

	test("refuses a reported size that isn't a whole number of bytes before downloading anything, and downloads a real one in ranges", async () => {
		const dir = await tempDir();
		let reported: unknown = body.length;
		const server = await gcsServer(body, () => reported);
		const store = await openSnapshotObjectStore({
			url: "gs://plan-bucket/prefix",
			gcs: { endpoint: server.url },
			credential: { type: "gcs-token", accessToken: "token", expiresAt: "2099-01-01T00:00:00Z" },
			tuning: {
				maxRetries: 0,
				multipartThresholdBytes: 512 * 1024,
				multipartPartBytes: 256 * 1024,
				multipartConcurrency: 4,
			},
		});
		closers.push(() => store.close());
		const dest = join(dir, "object");

		// Only a JSON string of decimal digits (or a JSON whole number) is a byte count: nothing is made of anything else.
		for (const [size, shown] of [
			["not a size", Number.NaN],
			["-5", Number.NaN],
			["1.5", Number.NaN],
			["0x4", Number.NaN],
			["", Number.NaN],
			[true, Number.NaN],
			[null, Number.NaN],
			[[], Number.NaN],
			[{ toString: null }, Number.NaN],
			[[{ toString: null }], Number.NaN],
			[undefined, Number.NaN],
			[-5, Number.NaN],
			[1.5, Number.NaN],
			["100000000000000000000", 1e20],
		] as const) {
			reported = size;
			await assert.rejects(
				store.getToFile("manifests/object.json", dest, { expectedSha256: null }),
				isReportedSizeRefusal(shown),
				JSON.stringify(size),
			);
		}
		assert.equal(server.mediaGets(), 0, "nothing was downloaded");
		assert.deepEqual(await readdir(dir), [], "no file is left behind");

		reported = String(body.length);
		assert.equal(await store.getToFile("manifests/object.json", dest, { expectedSha256: null }), true);
		assert.deepEqual(await readFile(dest), body);
		assert.equal(server.mediaGets(), 4, "the object came in four ranges");
		// Zero is a byte count: it plans one whole read, not a refusal.
		reported = "0";
		assert.equal(await store.getToFile("manifests/object.json", dest, { expectedSha256: null }), true);
		assert.equal(server.mediaGets(), 5);
	});

	for (const service of ["S3", "Azure Blob Storage"] as const) {
		test(`${service}: a HEAD that gives no Content-Length is no size, and nothing is downloaded`, async () => {
			const dir = await tempDir();
			const server = await headWithoutLength(body);
			const store =
				service === "S3"
					? await openSnapshotObjectStore({
							url: "s3://plan-bucket/prefix",
							s3: { endpoint: server.url, region: "us-east-1", forcePathStyle: true },
							env: {
								AWS_ACCESS_KEY_ID: "testkey",
								AWS_SECRET_ACCESS_KEY: "testsecret",
								AWS_REGION: "us-east-1",
							},
							tuning: { maxRetries: 0 },
						})
					: await openSnapshotObjectStore({
							url: "az://devstoreaccount1/snapshots/prefix",
							azure: { endpoint: server.url },
							credential: {
								type: "azure-sas",
								sas: "sv=2025-01-05&se=2099-01-01T00%3A00%3A00Z&sp=rcw&sig=OK",
								expiresAt: "2099-01-01T00:00:00Z",
							},
							tuning: { maxRetries: 0 },
						});
			closers.push(() => store.close());
			await assert.rejects(
				store.getToFile("manifests/object.json", join(dir, "object"), { expectedSha256: null }),
				isReportedSizeRefusal(Number.NaN),
			);
			assert.equal(server.gets(), 0, "nothing was downloaded");
			assert.deepEqual(await readdir(dir), [], "no file is left behind");
		});
	}

	test("the download in ranges refuses a total size that isn't a whole number of bytes before asking for any range", async () => {
		const dir = await tempDir();
		let asked = 0;
		for (const totalSize of [Number.NaN, -1, 1.5, 2 ** 60, Number.POSITIVE_INFINITY]) {
			await assert.rejects(
				downloadRangesToFileAtomic({
					destPath: join(dir, "object"),
					totalSize,
					rangeBytes: 1,
					concurrency: 4,
					storageUrl: "gs://plan-bucket/prefix",
					key: "manifests/object.json",
					fetchRange: async () => {
						asked += 1;
						throw new Error("no range should be asked for");
					},
				}),
				isReportedSizeRefusal(totalSize),
				String(totalSize),
			);
		}
		assert.equal(asked, 0);
		assert.deepEqual(await readdir(dir), [], "no file is left behind");
	});
});
