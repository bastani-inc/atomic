/**
 * Ranged `get` against local Azure Blob, S3 and GCS mock servers that honor, ignore, shorten or misreport the
 * requested range. A ranged read returns bytes only when the response is exactly the requested range; anything else
 * fails with `corrupt` instead of handing back bytes from another part of the object.
 */

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import {
	dataObjectKey,
	openSnapshotObjectStore,
	SnapshotStoreError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	checkRangedResponse,
	readRangedBody,
} from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";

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
	| "no-content-range"
	| "unknown-size"
	| "short-end"
	| "late-start"
	| "unreadable-range"
	| "tampered";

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
		if (!match && mode === "tampered") {
			const tampered = Buffer.from(OBJECT);
			tampered[100] = tampered[100]! ^ 0xff;
			res.writeHead(200, { "content-length": String(tampered.byteLength) });
			res.end(tampered);
			return;
		}
		if (!match || mode === "ignore") {
			res.writeHead(200, {
				"content-length": String(OBJECT.byteLength),
				etag: '"object-v1"',
				"x-goog-generation": "1",
			});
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
		if (mode === "unreadable-range") {
			res.writeHead(206, { "content-length": "1", "content-range": `bytes */${OBJECT.byteLength}` });
			res.end(OBJECT.subarray(start, start + 1));
			return;
		}
		if (mode === "inverted-range") {
			res.writeHead(206, { "content-length": "0", "content-range": `bytes ${start}-${start - 1}/${start}` });
			res.end();
			return;
		}
		const end = Math.min(Number(match[2]), OBJECT.byteLength - 1);
		if (mode === "unknown-size" || mode === "short-end" || mode === "late-start") {
			const from = mode === "late-start" ? start + 1 : start;
			const to = mode === "short-end" ? end - 1 : end;
			const size = mode === "unknown-size" ? "*" : String(OBJECT.byteLength);
			res.writeHead(206, {
				"content-length": String(to - from + 1),
				"content-range": `bytes ${from}-${to}/${size}`,
			});
			res.end(OBJECT.subarray(from, to + 1));
			return;
		}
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

function storeOptions(
	backend: Backend,
	endpoint: string,
	cacheDir?: string,
): Parameters<typeof openSnapshotObjectStore>[0] {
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
		...(cacheDir === undefined ? {} : { cacheDir, cacheMaxBytes: 0 }),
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

			it("reads a whole object when asked for no range, and remembers it as checked under the version it was sent", async () => {
				const { store } = await setup();
				assert.deepEqual(Buffer.from((await store.get(dataObjectKey(SHA))) ?? []), OBJECT);

				const server = await startRangeServer(backend);
				cleanups.push(server.close);
				const cacheDir = await mkdtemp(join(tmpdir(), "ranged-get-memo-"));
				cleanups.push(() => rm(cacheDir, { recursive: true, force: true }));
				const remembering = await openSnapshotObjectStore(storeOptions(backend, server.url, cacheDir));
				cleanups.push(() => remembering.close());
				assert.deepEqual(Buffer.from((await remembering.get(dataObjectKey(SHA))) ?? []), OBJECT);
				const records = (
					await readdir(join(cacheDir, "verified-memo"), { recursive: true, withFileTypes: true }).catch(() => [])
				).filter((entry) => entry.isFile());
				assert.equal(records.length, 1, "the version the answer named is remembered as checked");
			});

			it("refuses a whole object whose bytes don't match its content-addressed name", async () => {
				const { server, store } = await setup();
				server.setMode("tampered");
				const tampered = await rejection(store.get(dataObjectKey(SHA)));
				assert.equal(tampered.code, "corrupt");
			});

			it("accepts a 200 only for a range from byte 0 that covers the whole object, however it is sent", async () => {
				const { server, store } = await setup();
				const key = dataObjectKey(SHA);
				server.setMode("ignore");
				const exact = await store.get(key, { range: { start: 0, endInclusive: OBJECT.byteLength - 1 } });
				assert.deepEqual(Buffer.from(exact ?? []), OBJECT, "a range that ends at the last byte");

				const partial = await rejection(store.get(key, { range: { start: 0, endInclusive: 99 } }));
				assert.equal(partial.code, "corrupt");
				assert.equal(partial.retryable, false);
				assert.equal(partial.operation, "get");
				assert.match(partial.message, /asked for bytes 0-99 but got the whole object \(HTTP 200\)/u);
				assert.equal(
					partial.hint,
					"The storage service or a proxy ignored the Range header. Read the whole object instead, or bypass the proxy.",
				);

				const late = await rejection(store.get(key, { range: { start: 16, endInclusive: 9999 } }));
				assert.match(late.message, /asked for bytes 16-9999 but got the whole object \(HTTP 200\)/u);

				server.setMode("ignore-chunked");
				const chunked = await store.get(key, { range: { start: 0, endInclusive: 9999 } });
				assert.deepEqual(Buffer.from(chunked ?? []), OBJECT, "a 200 without Content-Length");
			});

			it("accepts a 206 only for exactly the requested bytes, even one byte or an object of unknown size", async () => {
				const { server, store } = await setup();
				const key = dataObjectKey(SHA);
				const one = await store.get(key, { range: { start: 16, endInclusive: 16 } });
				assert.deepEqual(Buffer.from(one ?? []), OBJECT.subarray(16, 17));

				server.setMode("unknown-size");
				const unknown = await store.get(key, { range: { start: 16, endInclusive: 47 } });
				assert.deepEqual(Buffer.from(unknown ?? []), OBJECT.subarray(16, 48));

				for (const mode of ["short-end", "late-start"] as const) {
					server.setMode(mode);
					const other = await rejection(store.get(key, { range: { start: 16, endInclusive: 47 } }));
					assert.equal(other.code, "corrupt", mode);
					assert.match(other.message, /asked for bytes 16-47 but got a partial response for other bytes/u, mode);
					assert.equal(
						other.hint,
						"The response was discarded. A proxy may be rewriting Range or Content-Range headers.",
						mode,
					);
				}

				server.setMode("unreadable-range");
				const unreadable = await rejection(store.get(key, { range: { start: 16, endInclusive: 47 } }));
				assert.match(unreadable.message, /but got a partial response with an unreadable Content-Range/u);
			});

			it("says how many bytes a body that runs long was allowed, and that the read can be retried", async () => {
				const { server, store } = await setup();
				server.setMode("long");
				const long = await rejection(store.get(dataObjectKey(SHA), { range: { start: 16, endInclusive: 47 } }));
				assert.equal(long.retryable, true);
				assert.equal(long.operation, "get");
				assert.match(long.message, /for bytes 16-47 returned more than 32 bytes \(expected 32\)/u);
				assert.equal(long.hint, "The response was discarded. Retry the read.");

				server.setMode("ignore-chunked");
				const chunked = await rejection(store.get(dataObjectKey(SHA), { range: { start: 0, endInclusive: 99 } }));
				assert.match(chunked.message, /returned more than 100 bytes \(expected at most 100\)/u);
			});
		});
	}

	describe("checking and reading a ranged answer", () => {
		const range = { start: 16, endInclusive: 47 };
		const answer = (
			status: number,
			headers: Record<string, string>,
			body: ReadableStream<Uint8Array> | null = null,
		) => ({
			status,
			headers: new Headers(headers),
			body,
		});
		const chunks = (...parts: number[][]) =>
			new ReadableStream<Uint8Array>({
				start(controller) {
					for (const part of parts) controller.enqueue(new Uint8Array(part));
					controller.close();
				},
			});
		const corruptWith = (pattern: RegExp) => (error: unknown) =>
			error instanceof SnapshotStoreError && error.code === "corrupt" && pattern.test(error.message);

		it("reads a Content-Range only when the whole header is one byte range", () => {
			for (const header of ["xbytes 16-47/4096", "bytes 16-47/4096 trailing", "bytes 16-47/4096/8192"]) {
				assert.throws(
					() => checkRangedResponse(answer(206, { "content-range": header }), range, "s3://b/p", "k"),
					corruptWith(/a partial response with an unreadable Content-Range/u),
					header,
				);
			}
			assert.equal(
				checkRangedResponse(answer(206, { "content-range": "bytes 016-047/04096" }), range, "s3://b/p", "k"),
				32,
				"leading zeros are still digits",
			);
			assert.equal(
				checkRangedResponse(
					answer(206, { "content-range": "bytes 1-9/10" }),
					{ start: 1, endInclusive: 9 },
					"s3://b/p",
					"k",
				),
				9,
			);
		});

		it("refuses any status other than 200 and 206, even with a Content-Range for the requested bytes", () => {
			assert.throws(
				() => checkRangedResponse(answer(203, { "content-range": "bytes 16-47/4096" }), range, "s3://b/p", "k"),
				corruptWith(/asked for bytes 16-47 but got HTTP 203 \(corrupt\)/u),
			);
		});

		it("refuses a 200 with a Content-Range when there is no body to cancel, and returns a 200's length", () => {
			assert.throws(
				() =>
					checkRangedResponse(
						answer(200, { "content-range": "bytes 0-9/4096" }),
						{ start: 0, endInclusive: 9 },
						"s3://b/p",
						"k",
					),
				corruptWith(/HTTP 200 with a Content-Range/u),
			);
			assert.equal(
				checkRangedResponse(
					answer(200, { "content-length": "4096" }),
					{ start: 0, endInclusive: 9999 },
					"s3://b/p",
					"k",
				),
				4096,
			);
		});

		it("joins a body read in pieces in order, without a signal, and lets go of the stream", async () => {
			const body = chunks([1, 2], [3], [4, 5, 6]);
			const bytes = await readRangedBody(body, 6, { start: 0, endInclusive: 5 }, "s3://b/p", "k");
			assert.deepEqual([...bytes], [1, 2, 3, 4, 5, 6]);
			assert.equal(body.locked, false);
		});

		it("returns no bytes for an answer without a body, and limits an unknown length to the range", async () => {
			assert.deepEqual([...(await readRangedBody(null, 0, range, "s3://b/p", "k"))], []);
			await assert.rejects(
				readRangedBody(
					chunks(Array.from({ length: 20 }, (_, i) => i)),
					undefined,
					{ start: 10, endInclusive: 19 },
					"s3://b/p",
					"k",
				),
				corruptWith(/returned more than 10 bytes \(expected at most 10\)/u),
			);
		});
	});
});
