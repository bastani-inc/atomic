import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import {
	dataObjectKey,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

const EXPIRES_AT = "2099-01-01T00:00:00Z";

/**
 * An object service on loopback that serves `objects` by path, as HEAD and GET, and records the requests and counts
 * the connections it accepts.
 */
async function objectService(objects: ReadonlyMap<string, Buffer>) {
	let connections = 0;
	let requests: string[] = [];
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://service");
		requests.push(req.method ?? "");
		const body = objects.get(decodeURIComponent(url.pathname));
		if (body === undefined) {
			res.writeHead(404);
			res.end();
			return;
		}
		res.writeHead(200, {
			"content-length": String(body.byteLength),
			etag: '"0x1"',
			"last-modified": new Date(0).toUTCString(),
		});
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
		/** The methods of the requests, and the connections opened, since the last call. */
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
	readonly open: (endpoint: string) => Promise<SnapshotObjectStore>;
}[] = [
	{
		name: "Azure Blob Storage",
		path: (key) => `/cont/team/${key}`,
		open: (endpoint) =>
			openSnapshotObjectStore({
				url: "az://acct1/cont/team",
				azure: { endpoint },
				credential: { type: "azure-sas", sas: "sv=2025-01-05&sp=r&sig=OK", expiresAt: EXPIRES_AT },
			}),
	},
	{
		name: "S3",
		path: (key) => `/bucket-1/team/${key}`,
		open: (endpoint) =>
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
			}),
	},
	{
		name: "Google Cloud Storage",
		path: (key) => `/storage/v1/b/bucket-1/o/team/${key}`,
		open: (endpoint) =>
			openSnapshotObjectStore({
				url: "gs://bucket-1/team",
				gcs: { endpoint },
				credential: { type: "gcs-token", accessToken: "token", expiresAt: EXPIRES_AT },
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

describe("snapshot storage downloads of objects whose size the caller knows", () => {
	for (const { name, path, open } of STORES) {
		it(`read a small object with one GET and keep their connection (${name})`, async () => {
			const { objects, keys } = smallObjects(50, path);
			const service = await objectService(objects);
			const store = await open(service.endpoint);
			cleanups.push(() => store.close());
			const dir = mkdtempSync(join(tmpdir(), "atomic-known-size-"));
			cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

			for (const [i, key] of keys.entries()) {
				const bytes = objects.get(path(key))!;
				assert.equal(
					await store.getToFile(key, join(dir, `chunk-${i}`), { sizeBytes: bytes.byteLength, sync: false }),
					true,
				);
				assert.ok(readFileSync(join(dir, `chunk-${i}`)).equals(bytes));
			}
			const { connections, requests } = service.take();
			assert.deepEqual(new Set(requests), new Set(["GET"]));
			assert.equal(requests.length, 50);
			assert.ok(connections <= 2, `${connections} connections for 50 downloads`);

			// A missing object is still missing, with that one GET.
			const missing = dataObjectKey("0".repeat(64));
			assert.equal(await store.getToFile(missing, join(dir, "missing"), { sizeBytes: 5, sync: false }), false);
			assert.deepEqual(service.take().requests, ["GET"]);
		});
	}

	for (const { name, path, open } of STORES.slice(0, 2)) {
		it(`still ask for the size first when the caller doesn't know it (${name})`, async () => {
			const { objects, keys } = smallObjects(1, path);
			const service = await objectService(objects);
			const store = await open(service.endpoint);
			cleanups.push(() => store.close());
			const dir = mkdtempSync(join(tmpdir(), "atomic-unknown-size-"));
			cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
			assert.equal(await store.getToFile(keys[0]!, join(dir, "chunk"), { sync: false }), true);
			assert.deepEqual(service.take().requests, ["HEAD", "GET"]);
		});
	}

	it("never read with one bare GET a size that isn't a whole number of bytes", async () => {
		const { name, path } = STORES[0]!;
		const { objects, keys } = smallObjects(1, path);
		const service = await objectService(objects);
		const store = await openSnapshotObjectStore({
			url: "az://acct1/cont/team",
			azure: { endpoint: service.endpoint },
			credential: { type: "azure-sas", sas: "sv=2025-01-05&sp=r&sig=OK", expiresAt: EXPIRES_AT },
			// One part at a time: any size the caller gives would be read with one GET.
			tuning: { multipartConcurrency: 1 },
		});
		cleanups.push(() => store.close());
		const dir = mkdtempSync(join(tmpdir(), "atomic-bad-size-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		for (const sizeBytes of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
			await assert.rejects(
				store.getToFile(keys[0]!, join(dir, "chunk"), { sizeBytes, sync: false }),
				(error: unknown) => error instanceof Error,
				`${name}: ${sizeBytes}`,
			);
			// Refused before any request, or after a HEAD whose size can't match: never a GET it can't hold to that size.
			assert.ok(!service.take().requests.includes("GET"), String(sizeBytes));
		}
	});
});
