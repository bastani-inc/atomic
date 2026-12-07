/**
 * A download in ranges with no checksum to compare pins each range to the version the HEAD saw, with If-Match, so the
 * file can't be assembled from two versions. A HEAD that gives no ETag leaves the ranges unpinned instead of sending an
 * empty condition, so the download still works.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
});

/**
 * A server holding one object of `body`, with `etag` when given. It answers HEAD, whole and ranged GETs, and refuses a
 * GET whose If-Match isn't the object's ETag with HTTP 412, as the services do. `conditions` collects each GET's
 * If-Match.
 */
async function objectServer(
	body: Buffer,
	etag: string | undefined,
): Promise<{ readonly url: string; readonly conditions: (string | undefined)[] }> {
	const conditions: (string | undefined)[] = [];
	const versionHeaders = etag === undefined ? {} : { etag };
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		req.resume();
		if (req.method === "HEAD") {
			res.writeHead(200, { ...versionHeaders, "content-length": String(body.length) });
			res.end();
			return;
		}
		const ifMatch = req.headers["if-match"];
		conditions.push(ifMatch);
		if (ifMatch !== undefined && ifMatch !== etag) {
			res.writeHead(412, { "x-ms-error-code": "ConditionNotMet", "content-type": "application/xml" });
			res.end("<Error><Code>PreconditionFailed</Code></Error>");
			return;
		}
		const range = /^bytes=(\d+)-(\d+)$/u.exec(String(req.headers["x-ms-range"] ?? req.headers.range ?? ""));
		if (range) {
			const start = Number(range[1]);
			const end = Math.min(Number(range[2]), body.length - 1);
			res.writeHead(206, {
				...versionHeaders,
				"content-length": String(end - start + 1),
				"content-range": `bytes ${start}-${end}/${body.length}`,
			});
			res.end(body.subarray(start, end + 1));
			return;
		}
		res.writeHead(200, { ...versionHeaders, "content-length": String(body.length) });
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
	return { url: `http://127.0.0.1:${address.port}`, conditions };
}

const fastRetries = { maxRetries: 0, retryBaseDelayMs: 5, retryMaxDelayMs: 10 };

const services: readonly {
	readonly name: string;
	readonly bytes: number;
	readonly etag: string;
	readonly open: (endpoint: string) => Promise<SnapshotObjectStore>;
}[] = [
	{
		name: "S3",
		// S3's ranges are at least 5 MiB, so the object needs more than one.
		bytes: 6 * 1024 * 1024,
		etag: '"etag-1"',
		open: (endpoint) =>
			openSnapshotObjectStore({
				url: "s3://ranged-bucket/prefix",
				s3: { endpoint, region: "us-east-1", forcePathStyle: true },
				env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
				tuning: { ...fastRetries, multipartThresholdBytes: 1024 * 1024, multipartPartBytes: 5 * 1024 * 1024 },
			}),
	},
	{
		name: "Azure Blob Storage",
		bytes: 3 * 1024,
		etag: '"0x8DC0000000000001"',
		open: (endpoint) =>
			openSnapshotObjectStore({
				url: "az://devstoreaccount1/snapshots/prefix",
				azure: { endpoint },
				credential: {
					type: "azure-sas",
					sas: "sv=2025-01-05&se=2099-01-01T00%3A00%3A00Z&sp=rcw&sig=OK",
					expiresAt: "2099-01-01T00:00:00Z",
				},
				tuning: { ...fastRetries, multipartThresholdBytes: 1024, multipartPartBytes: 1024 },
			}),
	},
];

describe("a download in ranges that checks no SHA-256", () => {
	for (const service of services) {
		test(`${service.name}: pins every range to the ETag the HEAD gave, and to nothing when it gave none`, async () => {
			const body = Buffer.alloc(service.bytes, 7);
			const dir = await mkdtemp(join(tmpdir(), "atomic-ranged-pin-"));
			closers.push(() => rm(dir, { recursive: true, force: true }));

			for (const etag of [service.etag, undefined]) {
				const server = await objectServer(body, etag);
				const store = await service.open(server.url);
				closers.push(() => store.close());
				const dest = join(dir, etag === undefined ? "unversioned" : "versioned");

				assert.equal(await store.getToFile("manifests/a.json", dest, { expectedSha256: null }), true);
				assert.deepEqual(await readFile(dest), body);
				assert.ok(server.conditions.length > 1, "the object was downloaded in ranges");
				assert.deepEqual(new Set(server.conditions), new Set([etag]));
			}
		});
	}
});
