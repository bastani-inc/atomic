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
 * GETs get the same answer as whole ones.
 */
type Lie = "none" | "head" | "content-length" | "endless";

async function objectServer(
	body: Buffer,
	lie: Lie,
): Promise<{ readonly url: string; readonly gets: () => number; readonly setLie: (next: Lie) => void }> {
	let gets = 0;
	let current = lie;
	const extra = Buffer.alloc(64 * 1024, 0x5a);
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		req.resume();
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
		if (current === "content-length") {
			res.writeHead(200, { etag: '"v1"', "content-length": String(body.length + extra.length) });
			res.end(Buffer.concat([body, extra]));
			return;
		}
		if (current === "endless") {
			res.writeHead(200, { etag: '"v1"' });
			res.write(body);
			const timer = setInterval(() => res.write(extra), 5);
			res.on("close", () => clearInterval(timer));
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
		setLie: (next) => {
			current = next;
		},
	};
}

const fastRetries = { maxRetries: 0, retryBaseDelayMs: 5, retryMaxDelayMs: 10, requestTimeoutMs: 20_000 };

const services: readonly {
	readonly name: string;
	readonly open: (endpoint: string, ranged: boolean) => Promise<SnapshotObjectStore>;
}[] = [
	{
		name: "S3",
		open: (endpoint) =>
			openSnapshotObjectStore({
				url: "s3://limit-bucket/prefix",
				s3: { endpoint, region: "us-east-1", forcePathStyle: true },
				env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
				tuning: { ...fastRetries, multipartThresholdBytes: 64 * 1024 * 1024 },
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
				tuning: ranged
					? { ...fastRetries, multipartThresholdBytes: 1024, multipartPartBytes: 1024 }
					: { ...fastRetries, multipartThresholdBytes: 64 * 1024 * 1024 },
			}),
	},
	{
		name: "Google Cloud Storage",
		open: (endpoint) =>
			openSnapshotObjectStore({
				url: "gs://limit-bucket/prefix",
				gcs: { endpoint },
				credential: { type: "gcs-token", accessToken: "token", expiresAt: "2099-01-01T00:00:00Z" },
				tuning: { ...fastRetries, multipartThresholdBytes: 64 * 1024 * 1024 },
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

			await assert.rejects(read(), isSizeRefusal(key, body.length), "a larger HEAD");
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
});
