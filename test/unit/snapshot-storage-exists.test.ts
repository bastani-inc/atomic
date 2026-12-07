import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import {
	dataObjectKey,
	objectStored,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

const EXPIRES_AT = "2099-01-01T00:00:00Z";

/**
 * An object service on loopback that serves `objects` by path, whole or a byte range of them, records each request's
 * method and Range header, and counts the connections it accepts. An object can be taken away while it runs.
 */
async function objectService(
	objects: Map<string, Buffer>,
	/** How it answers a Range: as a store does, refusing it (416), or ignoring it (200 with the whole object). */
	ranges: "take" | "refuse" | "ignore" = "take",
) {
	let connections = 0;
	let requests: string[] = [];
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://service");
		const range = req.headers.range ?? req.headers["x-ms-range"];
		requests.push(`${req.method}${range !== undefined ? ` ${String(range)}` : ""}`);
		if (range !== undefined && ranges === "refuse") {
			res.writeHead(416, { "x-ms-error-code": "InvalidRange" });
			res.end();
			return;
		}
		const body = objects.get(decodeURIComponent(url.pathname));
		if (body === undefined) {
			res.writeHead(404, { "x-ms-error-code": "BlobNotFound" });
			res.end();
			return;
		}
		// GCS reads an object's metadata with a GET of its JSON resource, and its bytes with `alt=media`.
		if (url.pathname.startsWith("/storage/v1/") && url.searchParams.get("alt") !== "media") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({ name: "object", size: String(body.byteLength), generation: "1", metageneration: "1" }),
			);
			return;
		}
		const ranged = ranges === "ignore" ? null : /^bytes=(\d+)-(\d+)$/u.exec(String(range ?? ""));
		if (ranged !== null) {
			const start = Number(ranged[1]);
			const end = Math.min(Number(ranged[2]), body.byteLength - 1);
			res.writeHead(206, {
				"content-length": String(end - start + 1),
				"content-range": `bytes ${start}-${end}/${body.byteLength}`,
				etag: '"0x1"',
			});
			res.end(body.subarray(start, end + 1));
			return;
		}
		res.writeHead(200, { "content-length": String(body.byteLength), etag: '"0x1"' });
		res.end(req.method === "HEAD" ? undefined : body);
	});
	server.on("connection", () => {
		connections += 1;
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(
		() =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	);
	const address = server.address();
	assert.ok(address !== null && typeof address === "object");
	return {
		endpoint: `http://127.0.0.1:${address.port}`,
		/** The requests, as method and Range, and the connections opened, since the last call. */
		take: () => {
			const taken = { connections, requests };
			connections = 0;
			requests = [];
			return taken;
		},
	};
}

const STORES: readonly {
	readonly name: string;
	/** Where the service keeps `key`. */
	readonly path: (key: string) => string;
	readonly open: (endpoint: string, cacheDir?: string) => Promise<SnapshotObjectStore>;
}[] = [
	{
		name: "Azure Blob Storage",
		path: (key) => `/cont/team/${key}`,
		open: (endpoint, cacheDir) =>
			openSnapshotObjectStore({
				url: "az://acct1/cont/team",
				azure: { endpoint },
				credential: { type: "azure-sas", sas: "sv=2025-01-05&sp=r&sig=OK", expiresAt: EXPIRES_AT },
				...(cacheDir !== undefined ? { cacheDir } : {}),
			}),
	},
	{
		name: "S3",
		path: (key) => `/bucket-1/team/${key}`,
		open: (endpoint, cacheDir) =>
			openSnapshotObjectStore({
				url: "s3://bucket-1/team",
				s3: { endpoint, region: "us-east-1", forcePathStyle: true },
				credential: {
					type: "aws-session",
					accessKeyId: "AKIAIOSFODNN7EXAMPLE",
					secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
					sessionToken: "session",
					expiresAt: EXPIRES_AT,
				},
				...(cacheDir !== undefined ? { cacheDir } : {}),
			}),
	},
	{
		name: "Google Cloud Storage",
		path: (key) => `/storage/v1/b/bucket-1/o/team/${key}`,
		open: (endpoint, cacheDir) =>
			openSnapshotObjectStore({
				url: "gs://bucket-1/team",
				gcs: { endpoint },
				credential: { type: "gcs-token", accessToken: "token", expiresAt: EXPIRES_AT },
				...(cacheDir !== undefined ? { cacheDir } : {}),
			}),
	},
];

/** `count` small objects as a store keeps them by key, and where the service keeps each. */
function smallObjects(count: number, path: (key: string) => string) {
	const objects = new Map<string, Buffer>();
	const keys: string[] = [];
	for (let i = 0; i < count; i++) {
		const bytes = Buffer.from(`chunk ${i}`);
		const key = dataObjectKey(createHash("sha256").update(bytes).digest("hex"));
		keys.push(key);
		objects.set(path(key), bytes);
	}
	return { objects, keys };
}

describe("asking snapshot storage whether an object is stored", () => {
	for (const { name, path, open } of STORES) {
		it(`reads one byte of it, over connections it keeps (${name})`, async () => {
			const { objects, keys } = smallObjects(50, path);
			const service = await objectService(objects);
			const store = await open(service.endpoint);
			cleanups.push(() => store.close());
			for (const key of keys) assert.equal(await objectStored(store, key), true);
			const { connections, requests } = service.take();
			assert.deepEqual(new Set(requests), new Set(["GET bytes=0-0"]));
			assert.equal(requests.length, 50);
			assert.ok(connections <= 2, `${connections} connections for 50 questions`);

			assert.equal(await objectStored(store, dataObjectKey("0".repeat(64))), false);
			assert.deepEqual(service.take().requests, ["GET bytes=0-0"]);
		});

		it(`asks the storage, not its local cache, which still holds a deleted object (${name})`, async () => {
			const { objects, keys } = smallObjects(1, path);
			const service = await objectService(objects);
			const cacheDir = mkdtempSync(join(tmpdir(), "atomic-exists-cache-"));
			cleanups.push(() => rmSync(cacheDir, { recursive: true, force: true }));
			const store = await open(service.endpoint, cacheDir);
			cleanups.push(() => store.close());
			const key = keys[0]!;
			// Read once, so the cache keeps a copy, then deleted from the storage behind its back.
			assert.ok((await store.get(key)) !== undefined);
			objects.delete(path(key));
			service.take();
			assert.equal(await objectStored(store, key), false);
			assert.deepEqual(service.take().requests, ["GET bytes=0-0"]);
		});
	}

	it("under client-side encryption, asks for the name the object is stored under", async () => {
		const objects = new Map<string, Buffer>();
		const service = await objectService(objects);
		const store = await openSnapshotObjectStore({
			url: "az://acct1/cont/team",
			azure: { endpoint: service.endpoint },
			credential: { type: "azure-sas", sas: "sv=2025-01-05&sp=r&sig=OK", expiresAt: EXPIRES_AT },
			encryption: { mode: "aes-256-gcm", key: new Uint8Array(32).fill(1) },
		});
		cleanups.push(() => store.close());
		const key = dataObjectKey(createHash("sha256").update("chunk").digest("hex"));
		const stored = store.storedObjectKey?.(key);
		assert.ok(stored !== undefined && stored !== key, String(stored));
		assert.equal(await objectStored(store, key), false);
		objects.set(`/cont/team/${stored}`, Buffer.from("an envelope"));
		assert.equal(await objectStored(store, key), true);
		assert.deepEqual(service.take().requests, ["GET bytes=0-0", "GET bytes=0-0"]);
	});

	it("asks the HEAD when the first byte's range is refused, which says nothing about the object", async () => {
		const { name, path, open } = STORES[0]!;
		const { objects, keys } = smallObjects(1, path);
		// Something on the way that refuses every range (HTTP 416), for an object that is there and one that isn't.
		const service = await objectService(objects, "refuse");
		const store = await open(service.endpoint);
		cleanups.push(() => store.close());
		assert.equal(await objectStored(store, keys[0]!), true, name);
		assert.equal(await objectStored(store, dataObjectKey("0".repeat(64))), false, name);
		assert.deepEqual(service.take().requests, ["GET bytes=0-0", "HEAD", "GET bytes=0-0", "HEAD"]);
	});

	it("asks the HEAD when an answer ignores the range, without reading the object", async () => {
		const { path, open } = STORES[0]!;
		const present = dataObjectKey("1".repeat(64));
		const objects = new Map([[path(present), Buffer.alloc(64 * 1024, 7)]]);
		const service = await objectService(objects, "ignore");
		const store = await open(service.endpoint);
		cleanups.push(() => store.close());
		assert.equal(await objectStored(store, present), true);
		assert.equal(await objectStored(store, dataObjectKey("0".repeat(64))), false);
		// The missing one's 404 is an answer: no HEAD after it.
		assert.deepEqual(service.take().requests, ["GET bytes=0-0", "HEAD", "GET bytes=0-0"]);
	});
});
