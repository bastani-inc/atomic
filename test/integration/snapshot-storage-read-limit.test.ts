/**
 * A read that names the object's size, as a manifest records it, is refused as damaged when the store reports or sends
 * another size: by its HEAD, by the GET's Content-Length, or by a body that runs on past that size. The refusal comes
 * before more than that many bytes are read, and leaves no file behind. An object of the right size downloads as before.
 */
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	openSnapshotObjectStore,
	type SnapshotObjectStore,
	SnapshotStoreError,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import { dataObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
});

/**
 * How the server lies about the one object it holds: `head` reports it larger, `content-length` sends it with a larger
 * Content-Length and that many bytes, and `endless` sends it without a Content-Length and never stops after it. Ranged
 * GETs get the same answer as whole ones, except under `range-endless`, which answers one with the right
 * Content-Range and then never stops, `range-ignored`, which answers it with the whole object, and `range-total`,
 * which answers it with the right bytes of a longer object. `partial` answers a GET without a range with the object's
 * bytes as part of a longer one (HTTP 206). `error-endless` answers every GET with an error whose body never ends.
 */
type Lie =
	| "none"
	| "head"
	| "content-length"
	| "endless"
	| "range-endless"
	| "range-ignored"
	| "range-total"
	| "partial"
	| "error-endless";

async function objectServer(
	body: Buffer,
	lie: Lie,
): Promise<{
	readonly url: string;
	readonly gets: () => number;
	readonly requests: () => number;
	readonly setLie: (next: Lie) => void;
}> {
	let gets = 0;
	let requests = 0;
	let current = lie;
	const extra = Buffer.alloc(64 * 1024, 0x5a);
	const endless = (res: ServerResponse) => {
		const timer = setInterval(() => res.write(extra), 5);
		res.on("close", () => clearInterval(timer));
	};
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		req.resume();
		requests += 1;
		const url = new URL(req.url ?? "/", "http://localhost");
		const reportedSize = current === "head" ? body.length + 1 : body.length;
		// GCS reads an object's metadata with a GET of its JSON resource, and its bytes with `alt=media`.
		if (url.pathname.startsWith("/storage/v1/") && url.searchParams.get("alt") !== "media") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ name: "object", size: String(reportedSize), generation: "1", metageneration: "1" }));
			return;
		}
		if (req.method === "HEAD") {
			res.writeHead(200, { etag: '"v1"', "content-length": String(reportedSize) });
			res.end();
			return;
		}
		gets += 1;
		if (current === "error-endless") {
			res.writeHead(503, { "content-type": "application/xml" });
			res.write("<Error><Code>ServerBusy</Code>");
			endless(res);
			return;
		}
		const range = /^bytes=(\d+)-(\d+)$/u.exec(String(req.headers["x-ms-range"] ?? req.headers.range ?? ""));
		if (range !== null && current === "range-endless") {
			const start = Number(range[1]);
			const end = Math.min(Number(range[2]), body.length - 1);
			res.writeHead(206, { etag: '"v1"', "content-range": `bytes ${start}-${end}/${body.length}` });
			res.write(body.subarray(start, end + 1));
			endless(res);
			return;
		}
		if (range !== null && current === "range-total") {
			const start = Number(range[1]);
			const end = Math.min(Number(range[2]), body.length - 1);
			res.writeHead(206, {
				etag: '"v1"',
				"content-length": String(end - start + 1),
				"content-range": `bytes ${start}-${end}/${body.length + 100}`,
			});
			res.end(body.subarray(start, end + 1));
			return;
		}
		if (range === null && current === "partial") {
			res.writeHead(206, {
				etag: '"v1"',
				"content-length": String(body.length),
				"content-range": `bytes 0-${body.length - 1}/${body.length + 100}`,
			});
			res.end(body);
			return;
		}
		if (current === "range-ignored") {
			res.writeHead(200, { etag: '"v1"', "content-length": String(body.length) });
			res.end(body);
			return;
		}
		if (current === "content-length") {
			res.writeHead(200, { etag: '"v1"', "content-length": String(body.length + extra.length) });
			res.end(Buffer.concat([body, extra]));
			return;
		}
		if (current === "endless") {
			res.writeHead(200, { etag: '"v1"' });
			res.write(body);
			endless(res);
			return;
		}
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
	return {
		url: `http://127.0.0.1:${address.port}`,
		gets: () => gets,
		requests: () => requests,
		setLie: (next) => {
			current = next;
		},
	};
}

const fastRetries = { maxRetries: 0, retryBaseDelayMs: 5, retryMaxDelayMs: 10, requestTimeoutMs: 20_000 };

/**
 * A store asks for the size of an object larger than 1 KiB with a HEAD first, to read it in ranges, when `ranged`
 * (`partBytes` sets the range's size where the store allows one that small); otherwise it reads it with one GET.
 */
function tuningFor(ranged: boolean, partBytes?: number) {
	return ranged
		? {
				...fastRetries,
				multipartThresholdBytes: 1024,
				...(partBytes !== undefined ? { multipartPartBytes: partBytes } : {}),
			}
		: { ...fastRetries, multipartThresholdBytes: 64 * 1024 * 1024 };
}

const services: readonly {
	readonly name: string;
	readonly open: (endpoint: string, ranged: boolean) => Promise<SnapshotObjectStore>;
}[] = [
	{
		name: "S3",
		open: (endpoint, ranged) =>
			openSnapshotObjectStore({
				url: "s3://limit-bucket/prefix",
				s3: { endpoint, region: "us-east-1", forcePathStyle: true },
				env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
				tuning: tuningFor(ranged),
			}),
	},
	{
		name: "Azure Blob Storage",
		open: (endpoint, ranged) =>
			openSnapshotObjectStore({
				url: "az://devstoreaccount1/snapshots/prefix",
				azure: { endpoint },
				credential: {
					type: "azure-sas",
					sas: "sv=2025-01-05&se=2099-01-01T00%3A00%3A00Z&sp=rcw&sig=OK",
					expiresAt: "2099-01-01T00:00:00Z",
				},
				tuning: tuningFor(ranged, 1024),
			}),
	},
	{
		name: "Google Cloud Storage",
		open: (endpoint, ranged) =>
			openSnapshotObjectStore({
				url: "gs://limit-bucket/prefix",
				gcs: { endpoint },
				credential: { type: "gcs-token", accessToken: "token", expiresAt: "2099-01-01T00:00:00Z" },
				tuning: tuningFor(ranged),
			}),
	},
];

function isSizeRefusal(key: string, expected: number) {
	return (error: unknown): boolean =>
		error instanceof SnapshotStoreError &&
		error.code === "corrupt" &&
		error.retryable === false &&
		error.message.includes(`Size mismatch for snapshot object "${key}": expected ${expected} bytes`);
}

describe("a read that names the object's size", () => {
	const body = Buffer.alloc(3 * 1024, 7);
	const sha = sha256Bytes(body);
	const key = dataObjectKey(sha);

	for (const service of services) {
		test(`${service.name}: refuses a larger HEAD, Content-Length or body, keeps nothing, and reads the right size`, async () => {
			const dir = await mkdtemp(join(tmpdir(), "atomic-read-limit-"));
			closers.push(() => rm(dir, { recursive: true, force: true }));
			const server = await objectServer(body, "head");
			const store = await service.open(server.url, false);
			closers.push(() => store.close());
			const dest = join(dir, "object");
			const read = () => store.getToFile(key, dest, { expectedSha256: sha, sizeBytes: body.length });

			// A HEAD comes first only for an object read in ranges.
			const inRanges = await service.open(server.url, true);
			closers.push(() => inRanges.close());
			await assert.rejects(
				inRanges.getToFile(key, dest, { expectedSha256: sha, sizeBytes: body.length }),
				isSizeRefusal(key, body.length),
				"a larger HEAD",
			);
			assert.equal(server.gets(), 0, "nothing is downloaded once the HEAD gives another size");

			for (const lie of ["content-length", "endless"] as const) {
				server.setLie(lie);
				await assert.rejects(read(), isSizeRefusal(key, body.length), lie);
				assert.deepEqual(await readdir(dir), [], `${lie}: no file is left behind`);
				await assert.rejects(
					store.get(key, { expectedSha256: sha, sizeBytes: body.length }),
					isSizeRefusal(key, body.length),
					`${lie}: a whole-object get`,
				);
			}

			// A small object is read with one GET, which checks the size itself: the HEAD isn't asked.
			server.setLie("head");
			assert.equal(await read(), true);
			assert.deepEqual(await readFile(dest), body);

			server.setLie("none");
			assert.equal(await read(), true);
			assert.deepEqual(await readFile(dest), body);
			assert.deepEqual(await store.get(key, { expectedSha256: sha, sizeBytes: body.length }), new Uint8Array(body));
		});
	}

	test("Azure Blob Storage: a download in ranges stops reading an answer that runs on past the object's size", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atomic-read-limit-"));
		closers.push(() => rm(dir, { recursive: true, force: true }));
		const server = await objectServer(body, "endless");
		const store = await services[1]!.open(server.url, true);
		closers.push(() => store.close());
		const dest = join(dir, "object");

		await assert.rejects(
			store.getToFile(key, dest, { expectedSha256: sha, sizeBytes: body.length }),
			isSizeRefusal(key, body.length),
		);
		assert.deepEqual(await readdir(dir), [], "no file is left behind");
	});

	test("Azure Blob Storage: a download in ranges stops reading a part that runs on past its range", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atomic-read-limit-"));
		closers.push(() => rm(dir, { recursive: true, force: true }));
		const server = await objectServer(body, "range-endless");
		const store = await services[1]!.open(server.url, true);
		closers.push(() => store.close());

		await assert.rejects(
			store.getToFile(key, join(dir, "object"), { expectedSha256: sha, sizeBytes: body.length }),
			(error: unknown) =>
				error instanceof SnapshotStoreError &&
				error.code === "corrupt" &&
				/returned more than 1024 bytes/u.test(error.message),
		);
		assert.deepEqual(await readdir(dir), [], "no file is left behind");
	});

	test("Azure Blob Storage: a download in ranges refuses parts of an object of another size", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atomic-read-limit-"));
		closers.push(() => rm(dir, { recursive: true, force: true }));
		const server = await objectServer(body, "range-total");
		const store = await services[1]!.open(server.url, true);
		closers.push(() => store.close());

		await assert.rejects(
			store.getToFile(key, join(dir, "object"), { expectedSha256: sha, sizeBytes: body.length }),
			(error: unknown) =>
				error instanceof SnapshotStoreError &&
				error.code === "corrupt" &&
				error.message.includes(`a partial response of an object of ${body.length + 100} bytes, not ${body.length}`),
		);
		assert.deepEqual(await readdir(dir), [], "no file is left behind");
	});

	test("Azure Blob Storage: a download in ranges the service answers whole reads the object in one streamed GET", async () => {
		const dir = await mkdtemp(join(tmpdir(), "atomic-read-limit-"));
		closers.push(() => rm(dir, { recursive: true, force: true }));
		const server = await objectServer(body, "range-ignored");
		const store = await services[1]!.open(server.url, true);
		closers.push(() => store.close());
		const dest = join(dir, "object");

		assert.equal(await store.getToFile(key, dest, { expectedSha256: sha, sizeBytes: body.length }), true);
		assert.deepEqual(await readFile(dest), body);
	});

	for (const service of services) {
		test(`${service.name}: reads only the start of an error's body, and asks for nothing with a size that isn't a count of bytes`, async () => {
			const dir = await mkdtemp(join(tmpdir(), "atomic-read-limit-"));
			closers.push(() => rm(dir, { recursive: true, force: true }));
			const server = await objectServer(body, "error-endless");
			const store = await service.open(server.url, false);
			closers.push(() => store.close());
			const dest = join(dir, "object");

			await assert.rejects(store.getToFile(key, dest, { expectedSha256: sha, sizeBytes: body.length }));
			await assert.rejects(store.get(key, { expectedSha256: sha, sizeBytes: body.length }));
			assert.deepEqual(await readdir(dir), [], "no file is left behind");

			// The object's bytes as the start of a longer object pass its size and checksum, but aren't the whole object.
			server.setLie("partial");
			const isPartial = (error: unknown) =>
				error instanceof SnapshotStoreError && error.code === "corrupt" && error.message.includes("(HTTP 206)");
			await assert.rejects(store.getToFile(key, dest, { expectedSha256: sha, sizeBytes: body.length }), isPartial);
			await assert.rejects(store.get(key, { expectedSha256: sha }), isPartial);
			assert.deepEqual(await readdir(dir), [], "no file is left behind");

			server.setLie("endless");
			const before = server.requests();
			for (const sizeBytes of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
				const isRefusal = (error: unknown) =>
					error instanceof SnapshotStoreError &&
					error.code === "corrupt" &&
					error.message.includes("whole number of bytes");
				await assert.rejects(
					store.getToFile(key, dest, { expectedSha256: sha, sizeBytes }),
					isRefusal,
					String(sizeBytes),
				);
				await assert.rejects(store.get(key, { expectedSha256: sha, sizeBytes }), isRefusal, String(sizeBytes));
			}
			assert.equal(server.requests(), before, "nothing is asked of the service");
		});
	}
});
