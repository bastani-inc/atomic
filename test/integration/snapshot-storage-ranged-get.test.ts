/**
 * Ranged `get` against local Azure Blob, S3 and GCS mock servers that honor, ignore, shorten or misreport the
 * requested range. A ranged read returns bytes only when the response is exactly the requested range; anything else
 * fails with `corrupt` instead of handing back bytes from another part of the object.
 */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, it } from "vitest";
import {
	dataObjectKey,
	openSnapshotObjectStore,
	SnapshotStoreError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

type Backend = "s3" | "azure" | "gcs";
type Mode =
	| "honor"
	| "ignore"
	| "ignore-chunked"
	| "ignore-with-range"
	| "short"
	| "long"
	| "wrong-range"
	| "inverted-range"
	| "no-content-range";

const OBJECT = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7 + 3) & 0xff));
const SHA = sha256Bytes(OBJECT);

async function startRangeServer(backend: Backend) {
	let mode: Mode = "honor";
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		if (req.method !== "GET" || !decodeURIComponent(req.url ?? "").includes(SHA)) {
			res.writeHead(404, backend === "azure" ? { "x-ms-error-code": "BlobNotFound" } : {});
			res.end();
			return;
		}
		const match = /^bytes=(\d+)-(\d+)$/u.exec(String(req.headers["x-ms-range"] ?? req.headers.range ?? ""));
		if (!match || mode === "ignore") {
			res.writeHead(200, { "content-length": String(OBJECT.byteLength) });
			res.end(OBJECT);
			return;
		}
		if (mode === "ignore-chunked") {
			res.writeHead(200);
			res.end(OBJECT);
			return;
		}
		if (mode === "ignore-with-range") {
			res.writeHead(200, { "content-length": String(OBJECT.byteLength), "content-range": "bytes 5-9/4096" });
			res.end(OBJECT);
			return;
		}
		const start = Number(match[1]);
		if (mode === "inverted-range") {
			res.writeHead(206, { "content-length": "0", "content-range": `bytes ${start}-${start - 1}/${start}` });
			res.end();
			return;
		}
		const end = Math.min(Number(match[2]), OBJECT.byteLength - 1);
		const shift = mode === "wrong-range" ? 1 : 0;
		const slice = OBJECT.subarray(start + shift, end + 1 + shift);
		const body =
			mode === "short"
				? slice.subarray(0, slice.byteLength - 1)
				: mode === "long"
					? Buffer.concat([slice, Buffer.alloc(64 * 1024)])
					: slice;
		res.writeHead(206, {
			"content-length": String(body.byteLength),
			...(mode === "no-content-range"
				? {}
				: { "content-range": `bytes ${start + shift}-${end + shift}/${OBJECT.byteLength}` }),
		});
		res.end(body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${port}`,
		setMode: (next: Mode) => {
			mode = next;
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

function storeOptions(backend: Backend, endpoint: string): Parameters<typeof openSnapshotObjectStore>[0] {
	const target =
		backend === "s3"
			? { url: "s3://range-bucket/p", s3: { endpoint, region: "us-east-1", forcePathStyle: true } }
			: backend === "azure"
				? {
						url: "az://devstoreaccount1/snapshots/p",
						azure: { endpoint },
						credential: {
							type: "azure-sas",
							sas: "sv=2025-01-05&sp=r&sig=OK",
							expiresAt: "2099-01-01T00:00:00Z",
						},
					}
				: {
						url: "gs://range-bucket/p",
						gcs: { endpoint },
						credential: { type: "gcs-token", accessToken: "token", expiresAt: "2099-01-01T00:00:00Z" },
					};
	return {
		...target,
		env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
		proxyUrl: "none",
		tuning: { maxRetries: 0 },
	} as Parameters<typeof openSnapshotObjectStore>[0];
}

describe("snapshot storage ranged get", () => {
	const cleanups: (() => Promise<void>)[] = [];

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
	});

	for (const backend of ["s3", "azure", "gcs"] as const) {
		describe(backend, () => {
			async function setup() {
				const server = await startRangeServer(backend);
				cleanups.push(server.close);
				const store = await openSnapshotObjectStore(storeOptions(backend, server.url));
				cleanups.push(() => store.close());
				return { server, store };
			}

			async function rejection(promise: Promise<unknown>): Promise<SnapshotStoreError> {
				const error = await promise.then(
					() => undefined,
					(err: unknown) => err,
				);
				assert.ok(error instanceof SnapshotStoreError, `expected SnapshotStoreError, got ${String(error)}`);
				return error;
			}

			it("returns exactly the requested bytes, clamps a range past the end, and accepts a whole-object 200", async () => {
				const { server, store } = await setup();
				const key = dataObjectKey(SHA);

				const middle = await store.get(key, { range: { start: 16, endInclusive: 47 } });
				assert.deepEqual(Buffer.from(middle ?? []), OBJECT.subarray(16, 48));

				const tail = await store.get(key, { range: { start: 4000, endInclusive: 9999 } });
				assert.deepEqual(Buffer.from(tail ?? []), OBJECT.subarray(4000));

				server.setMode("ignore");
				const whole = await store.get(key, { range: { start: 0, endInclusive: 9999 } });
				assert.deepEqual(Buffer.from(whole ?? []), OBJECT);
			});

			it("fails when the server ignores the range and sends the whole object", async () => {
				const { server, store } = await setup();
				server.setMode("ignore");

				const error = await rejection(store.get(dataObjectKey(SHA), { range: { start: 16, endInclusive: 47 } }));

				assert.equal(error.code, "corrupt");
				assert.match(error.message, /asked for bytes 16-47 but got the whole object \(HTTP 200\)/u);
			});

			it("fails when the body is shorter than the range it claims", async () => {
				const { server, store } = await setup();
				server.setMode("short");

				const error = await rejection(store.get(dataObjectKey(SHA), { range: { start: 16, endInclusive: 47 } }));

				assert.equal(error.code, "corrupt");
				assert.match(error.message, /returned 31 bytes \(expected 32\)/u);
			});

			it("stops reading a body that runs past the range it claims", async () => {
				const { server, store } = await setup();
				server.setMode("long");
				const long = await rejection(store.get(dataObjectKey(SHA), { range: { start: 16, endInclusive: 47 } }));
				assert.equal(long.code, "corrupt");
				assert.match(long.message, /returned more than 32 bytes/u);

				server.setMode("ignore-chunked");
				const chunked = await rejection(store.get(dataObjectKey(SHA), { range: { start: 0, endInclusive: 99 } }));
				assert.equal(chunked.code, "corrupt");
				assert.match(chunked.message, /returned more than 100 bytes/u);
			});

			it("fails when Content-Range names other bytes, an empty interval, or is missing or contradicts a 200", async () => {
				const { server, store } = await setup();
				server.setMode("wrong-range");
				const shifted = await rejection(store.get(dataObjectKey(SHA), { range: { start: 16, endInclusive: 47 } }));
				assert.equal(shifted.code, "corrupt");
				assert.match(shifted.message, /asked for bytes 16-47 but got a partial response for other bytes/u);
				assert.doesNotMatch(shifted.message, /17-48/u);

				server.setMode("no-content-range");
				const missing = await rejection(store.get(dataObjectKey(SHA), { range: { start: 16, endInclusive: 47 } }));
				assert.equal(missing.code, "corrupt");
				assert.match(missing.message, /a partial response without Content-Range/u);

				server.setMode("inverted-range");
				const inverted = await rejection(store.get(dataObjectKey(SHA), { range: { start: 10, endInclusive: 20 } }));
				assert.equal(inverted.code, "corrupt");
				assert.match(inverted.message, /a partial response for other bytes/u);

				server.setMode("ignore-with-range");
				const contradicted = await rejection(
					store.get(dataObjectKey(SHA), { range: { start: 0, endInclusive: 9999 } }),
				);
				assert.equal(contradicted.code, "corrupt");
				assert.match(contradicted.message, /HTTP 200 with a Content-Range/u);
			});
		});
	}
});
