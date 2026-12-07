/**
 * What a read of a snapshot object reports about the object's version, for S3, Azure Blob Storage and Google Cloud
 * Storage: a caller that checks the bytes of a whole-object read vouches for exactly the version those bytes came from.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, test } from "vitest";
import {
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

const BODY = Buffer.from("hello");
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
});

/** A server that answers every GET with `BODY`, or the bytes its Range asks for, and the version headers given. */
async function objectServer(versionHeaders: Record<string, string>): Promise<string> {
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		req.resume();
		const range = /^bytes=(\d+)-(\d+)$/u.exec(req.headers.range ?? "");
		if (range) {
			const start = Number(range[1]);
			const end = Math.min(Number(range[2]), BODY.length - 1);
			res.writeHead(206, {
				...versionHeaders,
				"content-length": String(end - start + 1),
				"content-range": `bytes ${start}-${end}/${BODY.length}`,
			});
			res.end(BODY.subarray(start, end + 1));
			return;
		}
		res.writeHead(200, { ...versionHeaders, "content-length": String(BODY.length) });
		res.end(BODY);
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
	return `http://127.0.0.1:${address.port}`;
}

const fastRetries = { maxRetries: 1, retryBaseDelayMs: 5, retryMaxDelayMs: 10 };

const services: readonly {
	readonly name: string;
	readonly headers: Record<string, string>;
	readonly version: { readonly etag?: string; readonly generation?: string };
	readonly open: (endpoint: string) => Promise<SnapshotObjectStore>;
}[] = [
	{
		name: "S3",
		headers: { etag: '"etag-1"' },
		version: { etag: '"etag-1"' },
		open: (endpoint) =>
			openSnapshotObjectStore({
				url: "s3://versioned-bucket/prefix",
				s3: { endpoint, region: "us-east-1", forcePathStyle: true },
				env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
				tuning: fastRetries,
			}),
	},
	{
		name: "Azure Blob Storage",
		headers: { etag: '"0x8DC0000000000001"' },
		version: { etag: '"0x8DC0000000000001"' },
		open: (endpoint) =>
			openSnapshotObjectStore({
				url: "az://devstoreaccount1/snapshots/prefix",
				azure: { endpoint },
				credential: {
					type: "azure-sas",
					sas: "sv=2025-01-05&se=2099-01-01T00%3A00%3A00Z&sp=rcw&sig=OK",
					expiresAt: "2099-01-01T00:00:00Z",
				},
				tuning: fastRetries,
			}),
	},
	{
		name: "Google Cloud Storage",
		headers: { "x-goog-generation": "1765000000000001" },
		version: { generation: "1765000000000001" },
		open: (endpoint) =>
			openSnapshotObjectStore({
				url: "gs://versioned-bucket/prefix",
				gcs: { endpoint },
				credential: { type: "gcs-token", accessToken: "tok", expiresAt: "2099-01-01T00:00:00Z" },
				tuning: fastRetries,
			}),
	},
];

describe("the version a snapshot object read reports", () => {
	for (const service of services) {
		test(`${service.name}: a whole-object read reports the version its bytes came from, once; a ranged read reports none`, async () => {
			const store = await service.open(await objectServer(service.headers));
			closers.push(() => store.close());
			const key = "manifests/a.json";

			assert.deepEqual(Buffer.from((await store.get(key)) ?? []), BODY);
			const whole: object[] = [];
			assert.deepEqual(
				Buffer.from((await store.get(key, { onVersion: (version) => whole.push(version) })) ?? []),
				BODY,
			);
			assert.deepEqual(whole, [service.version]);

			const ranged: object[] = [];
			const part = await store.get(key, {
				range: { start: 0, endInclusive: 1 },
				onVersion: (version) => ranged.push(version),
			});
			assert.deepEqual(Buffer.from(part ?? []), BODY.subarray(0, 2));
			assert.deepEqual(ranged, []);
		});
	}
});
