/**
 * The words S3, Azure Blob Storage and Google Cloud Storage use for three answers a caller has to act on: storage that
 * is full, a list the service can't find, and requests the service is rate-limiting. Each names the service and what
 * Atomic was doing, so a person reading it knows which storage to free, fix or wait for.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, test } from "vitest";
import {
	dataObjectKey,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
	SnapshotStoreError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
});

/** A server that answers every request with `answer`, after reading its body. */
async function serverAnswering(answer: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => answer(req, res));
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

async function open(store: Promise<SnapshotObjectStore>): Promise<SnapshotObjectStore> {
	const opened = await store;
	closers.push(() => opened.close());
	return opened;
}

const s3 = (endpoint: string) =>
	open(
		openSnapshotObjectStore({
			url: "s3://worded-bucket/prefix",
			s3: { endpoint, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
			tuning: fastRetries,
		}),
	);

const azure = (endpoint: string) =>
	open(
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
	);

const gcs = (endpoint: string) =>
	open(
		openSnapshotObjectStore({
			url: "gs://worded-bucket/prefix",
			gcs: { endpoint },
			credential: { type: "gcs-token", accessToken: "tok", expiresAt: "2099-01-01T00:00:00Z" },
			tuning: fastRetries,
		}),
	);

/** The error `run` rejects with, which must be a snapshot storage error. */
async function storeErrorOf(run: () => Promise<unknown>): Promise<SnapshotStoreError> {
	const error = await run().then(
		() => assert.fail("expected a rejection"),
		(err: unknown) => err,
	);
	assert.ok(error instanceof SnapshotStoreError, String(error));
	return error;
}

/** Answers a read of an object that isn't stored yet with 404, and every write with `full`. */
function fullOnWrite(full: (res: ServerResponse) => void) {
	return (req: IncomingMessage, res: ServerResponse) => {
		if (req.method === "HEAD" || req.method === "GET") {
			res.writeHead(404, { "x-ms-error-code": "BlobNotFound", "content-type": "application/json" });
			res.end(
				req.method === "HEAD" ? undefined : JSON.stringify({ error: { code: 404, message: "No such object" } }),
			);
			return;
		}
		full(res);
	};
}

async function uploadRefusal(store: SnapshotObjectStore): Promise<SnapshotStoreError> {
	const payload = new Uint8Array(4096).fill(3);
	const sha = sha256Bytes(payload);
	return storeErrorOf(() => store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength }));
}

describe("storage that is full is named by its service", () => {
	test("S3", async () => {
		const store = await s3(
			await serverAnswering(
				fullOnWrite((res) => {
					res.writeHead(507, { "content-type": "application/xml" });
					res.end("<Error><Code>InsufficientStorage</Code><Message>unused</Message></Error>");
				}),
			),
		);
		const refusal = await uploadRefusal(store);
		assert.equal(refusal.code, "no-space");
		assert.match(refusal.summary, /^The S3 storage s3:\/\/worded-bucket\/prefix is full or over its quota: /u);
	});

	test("Azure Blob Storage", async () => {
		const store = await azure(
			await serverAnswering(
				fullOnWrite((res) => {
					res.writeHead(507, { "content-type": "application/xml", "x-ms-error-code": "InsufficientStorage" });
					res.end('<?xml version="1.0" encoding="utf-8"?><Error><Code>InsufficientStorage</Code></Error>');
				}),
			),
		);
		const refusal = await uploadRefusal(store);
		assert.equal(refusal.code, "no-space");
		assert.match(
			refusal.summary,
			/^The Azure Blob Storage storage az:\/\/devstoreaccount1\/snapshots\/prefix is full or over its quota: /u,
		);
	});

	test("Google Cloud Storage", async () => {
		const store = await gcs(
			await serverAnswering(
				fullOnWrite((res) => {
					res.writeHead(507, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { code: 507, message: "unused" } }));
				}),
			),
		);
		const refusal = await uploadRefusal(store);
		assert.equal(refusal.code, "no-space");
		assert.match(refusal.summary, /^The GCS storage gs:\/\/worded-bucket\/prefix is full or over its quota: /u);
	});
});

describe("a list the service answers as not found, without saying the bucket is missing", () => {
	test("S3 says nothing was found while it was listing", async () => {
		const store = await s3(
			await serverAnswering((_req, res) => {
				res.writeHead(404);
				res.end();
			}),
		);
		const refusal = await storeErrorOf(() => store.listPage("manifests/"));
		assert.equal(refusal.code, "not-found");
		assert.equal(refusal.summary, "S3 snapshot object not found while listing s3://worded-bucket/prefix");
	});

	test("Azure Blob Storage says nothing was found while it was listing", async () => {
		const store = await azure(
			await serverAnswering((_req, res) => {
				res.writeHead(404, { "content-type": "application/xml", "x-ms-error-code": "ResourceNotFound" });
				res.end('<?xml version="1.0" encoding="utf-8"?><Error><Code>ResourceNotFound</Code></Error>');
			}),
		);
		const refusal = await storeErrorOf(() => store.listPage("manifests/"));
		assert.equal(refusal.code, "not-found");
		assert.equal(
			refusal.summary,
			"Azure snapshot object not found while listing az://devstoreaccount1/snapshots/prefix",
		);
	});

	test("Google Cloud Storage says the object or bucket wasn't found while it was listing", async () => {
		const store = await gcs(
			await serverAnswering((_req, res) => {
				res.writeHead(404, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { code: 404, message: "Not Found" } }));
			}),
		);
		const refusal = await storeErrorOf(() => store.listPage("manifests/"));
		assert.equal(refusal.code, "not-found");
		assert.equal(refusal.summary, "GCS snapshot object or bucket not found while listing gs://worded-bucket/prefix");
	});
});

describe("requests the service keeps rate-limiting", () => {
	test("S3 says it throttled the read, naming the object and the code it answered, or its HTTP status without one", async () => {
		const slowDown = await s3(
			await serverAnswering((_req, res) => {
				res.writeHead(503, { "content-type": "application/xml" });
				res.end("<Error><Code>SlowDown</Code><Message>unused</Message></Error>");
			}),
		);
		const coded = await storeErrorOf(() => slowDown.get("manifests/a.json"));
		assert.equal(coded.code, "throttled");
		assert.equal(
			coded.summary,
			'S3 throttled requests while reading "manifests/a.json" under s3://worded-bucket/prefix (SlowDown)',
		);

		const bare = await s3(
			await serverAnswering((_req, res) => {
				res.writeHead(429);
				res.end();
			}),
		);
		const uncoded = await storeErrorOf(() => bare.get("manifests/a.json"));
		assert.equal(uncoded.code, "throttled");
		assert.equal(
			uncoded.summary,
			'S3 throttled requests while reading "manifests/a.json" under s3://worded-bucket/prefix (429)',
		);
	});

	test("Azure Blob Storage says it throttled the read, naming the object and the HTTP status", async () => {
		const store = await azure(
			await serverAnswering((_req, res) => {
				res.writeHead(429, { "content-type": "application/xml", "x-ms-error-code": "TooManyRequests" });
				res.end('<?xml version="1.0" encoding="utf-8"?><Error><Code>TooManyRequests</Code></Error>');
			}),
		);
		const refusal = await storeErrorOf(() => store.get("manifests/a.json"));
		assert.equal(refusal.code, "throttled");
		assert.equal(
			refusal.summary,
			'Azure Blob Storage throttled requests while reading "manifests/a.json" under az://devstoreaccount1/snapshots/prefix (HTTP 429)',
		);
	});

	test("Google Cloud Storage says it throttled the read, naming the object and the HTTP status", async () => {
		const store = await gcs(
			await serverAnswering((_req, res) => {
				res.writeHead(429, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { code: 429, message: "rate limited" } }));
			}),
		);
		const refusal = await storeErrorOf(() => store.get("manifests/a.json"));
		assert.equal(refusal.code, "throttled");
		assert.equal(
			refusal.summary,
			'GCS throttled requests while reading "manifests/a.json" under gs://worded-bucket/prefix (HTTP 429)',
		);
	});
});
