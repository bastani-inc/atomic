/**
 * Stalled transfers against local Azure Blob, S3 and GCS mock servers, reached directly and through an HTTP forward
 * proxy, plus a proxy that never answers `CONNECT`. A server that stops sending a response body, or stops reading a
 * request body, costs one `snapshots.tuning.idleTimeoutMs`, not a whole `requestTimeoutMs`; the attempt is retried
 * and the retried transfer is verified. The last group runs the client in Bun, the runtime of the released binary.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import {
	dataObjectKey,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
	SnapshotStoreError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { bunExecutable } from "../helpers/runtime.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const STALL_CLIENT = join(ROOT, "test/fixtures/snapshot-storage-stall-client.ts");
const execFileAsync = promisify(execFile);

// On Windows, spawning a fresh Bun process per test under parallel integration shards can spend ~500-1000 ms on cold
// HTTP client setup before the mock server sees the request, so Windows uses 2 s (still 10x under REQUEST_TIMEOUT_MS).
const IDLE_MS = process.platform === "win32" ? 2000 : 1000;
const IDLE_TEXT = process.platform === "win32" ? "2 seconds" : "1 second";
const TIMER_TOLERANCE_MS = 50;
const REQUEST_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 60_000;

type Backend = "s3" | "azure" | "gcs";
type Route = "direct" | "proxy";
type StallKind = "get" | "list" | "meta" | "put";

interface Listening {
	readonly url: string;
	readonly close: () => Promise<void>;
}

async function listen(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
	onConnect?: (req: IncomingMessage) => void,
): Promise<Listening> {
	const server = createServer((req, res) => {
		req.on("error", () => {});
		res.on("error", () => {});
		handler(req, res);
	});
	const tunnels = new Set<Duplex>();
	if (onConnect) {
		server.on("connect", (req: IncomingMessage, socket: Duplex) => {
			socket.on("error", () => {});
			tunnels.add(socket);
			onConnect(req);
		});
	}
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
	return {
		url: `http://127.0.0.1:${addr.port}`,
		close: () =>
			new Promise<void>((resolve, reject) => {
				for (const socket of tunnels) socket.destroy();
				server.closeAllConnections();
				server.close((err) => (err ? reject(err) : resolve()));
			}),
	};
}

/** A plain HTTP forward proxy, like Squid without caching: absolute-form requests are piped to their origin. */
async function startForwardProxy(): Promise<Listening & { readonly forwarded: () => number }> {
	let forwarded = 0;
	const listening = await listen((req, res) => {
		forwarded += 1;
		const upstream = httpRequest(new URL(req.url ?? ""), { method: req.method, headers: req.headers }, (up) => {
			res.writeHead(up.statusCode ?? 502, up.headers);
			up.pipe(res);
		});
		upstream.on("error", () => res.destroy());
		res.on("close", () => upstream.destroy());
		req.pipe(upstream);
	});
	return { ...listening, forwarded: () => forwarded };
}

/**
 * One object server speaking just enough of each wire protocol for `head`, `get`, `getToFile`, S3 `listPage` and
 * single-request `putIfAbsent`. Objects are found by the SHA-256 at the end of their key. `stall[kind]` counts the
 * next requests of that kind to stall, after `skip[kind]` more are served normally: response bodies stop after half
 * their bytes with the connection left open, and uploads stop being read after their first chunk without a response.
 */
async function startObjectServer(backend: Backend) {
	const bodies = new Map<string, Buffer>();
	const stall: Record<StallKind, number> = { get: 0, list: 0, meta: 0, put: 0 };
	const skip: Record<StallKind, number> = { get: 0, list: 0, meta: 0, put: 0 };
	const seen: Record<StallKind, number> = { get: 0, list: 0, meta: 0, put: 0 };
	const stalledUploadBytes: number[] = [];
	/** For each response that stalled, how long it stayed open before the client gave it up, in milliseconds. */
	const stalledResponseMs: number[] = [];
	/**
	 * For each upload the server stopped reading, how long until the client's next upload arrived, in milliseconds: the
	 * client sends that retry only once it has given the stalled one up. (A server that has stopped reading a connection
	 * doesn't see its client close it.)
	 */
	const stalledUploadMs: number[] = [];
	let uploadStalledAt: number | undefined;
	/** For each body served slowly, how long it took from its headers to its last byte. */
	const slowResponseMs: number[] = [];
	let slowChunkGapMs: number | undefined;
	let stalledGetStatus: number | undefined;

	const md5 = (b: Buffer) => createHash("md5").update(b).digest();
	const takeStall = (kind: StallKind) => {
		seen[kind] += 1;
		if (skip[kind] > 0) {
			skip[kind] -= 1;
			return false;
		}
		if (stall[kind] === 0) return false;
		stall[kind] -= 1;
		return true;
	};

	const sendBody = (
		res: ServerResponse,
		status: number,
		headers: Record<string, string>,
		body: Buffer,
		stalls: boolean,
	) => {
		res.writeHead(status, { ...headers, "content-length": String(body.byteLength), date: new Date().toUTCString() });
		if (stalls) {
			const stalledAt = performance.now();
			res.on("close", () => stalledResponseMs.push(performance.now() - stalledAt));
			res.write(body.subarray(0, Math.floor(body.byteLength / 2)));
			return;
		}
		if (slowChunkGapMs === undefined) {
			res.end(body);
			return;
		}
		const piece = 16 * 1024;
		const startedAt = performance.now();
		res.on("finish", () => slowResponseMs.push(performance.now() - startedAt));
		let offset = 0;
		const next = () => {
			if (res.destroyed) return;
			res.write(body.subarray(offset, offset + piece));
			offset += piece;
			if (offset >= body.byteLength) res.end();
			else setTimeout(next, slowChunkGapMs);
		};
		next();
	};

	const objectHeaders = (body: Buffer, sha: string): Record<string, string> => {
		const lastModified = new Date(0).toUTCString();
		if (backend === "s3") {
			return { etag: `"${md5(body).toString("hex")}"`, "last-modified": lastModified, "x-amz-meta-sha256": sha };
		}
		if (backend === "azure") {
			return {
				etag: `"az-${sha.slice(0, 8)}"`,
				"content-md5": md5(body).toString("base64"),
				"last-modified": lastModified,
				"x-ms-meta-sha256": sha,
			};
		}
		return { "x-goog-generation": "1" };
	};

	const notFound = (res: ServerResponse) => {
		if (backend === "azure") res.writeHead(404, { "x-ms-error-code": "BlobNotFound" });
		else res.writeHead(404, { "content-type": "application/json" });
		res.end(backend === "gcs" ? JSON.stringify({ error: { code: 404, message: "Not Found" } }) : undefined);
	};

	const listing = (url: URL) => {
		const prefix = url.searchParams.get("prefix") ?? "";
		const contents = [...bodies.entries()]
			.map(
				([sha, body]) =>
					`<Contents><Key>${prefix}${sha}</Key><Size>${body.byteLength}</Size>` +
					`<LastModified>1970-01-01T00:00:00.000Z</LastModified><ETag>"${md5(body).toString("hex")}"</ETag></Contents>`,
			)
			.join("");
		return Buffer.from(
			`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
		);
	};

	const listening = await listen((req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const sha = /([0-9a-f]{64})$/u.exec(decodeURIComponent(url.pathname))?.[1];

		if (req.method === "PUT" && sha !== undefined) {
			if (uploadStalledAt !== undefined) {
				stalledUploadMs.push(performance.now() - uploadStalledAt);
				uploadStalledAt = undefined;
			}
			if (takeStall("put")) {
				req.once("data", (chunk: Buffer) => {
					stalledUploadBytes.push(chunk.byteLength);
					req.pause();
					uploadStalledAt = performance.now();
				});
				return;
			}
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => {
				const body = Buffer.concat(chunks);
				bodies.set(sha, body);
				res.writeHead(backend === "azure" ? 201 : 200, {
					...objectHeaders(body, sha),
					date: new Date().toUTCString(),
				});
				res.end();
			});
			return;
		}

		if (req.method === "GET" && backend === "s3" && url.searchParams.get("list-type") === "2") {
			sendBody(res, 200, { "content-type": "application/xml" }, listing(url), takeStall("list"));
			return;
		}

		const body = sha === undefined ? undefined : bodies.get(sha);
		const isGcsMetadata = backend === "gcs" && req.method === "GET" && url.searchParams.get("alt") !== "media";
		if (req.method === "HEAD" || isGcsMetadata) {
			if (body === undefined || sha === undefined) {
				notFound(res);
				return;
			}
			if (isGcsMetadata) {
				const meta = {
					name: sha,
					size: String(body.byteLength),
					etag: "gcs-1",
					generation: "1",
					metageneration: "1",
					md5Hash: md5(body).toString("base64"),
					updated: new Date(0).toISOString(),
					metadata: { sha256: sha },
				};
				sendBody(
					res,
					200,
					{ "content-type": "application/json" },
					Buffer.from(JSON.stringify(meta)),
					takeStall("meta"),
				);
				return;
			}
			res.writeHead(200, {
				...objectHeaders(body, sha),
				"content-length": String(body.byteLength),
				date: new Date().toUTCString(),
			});
			res.end();
			return;
		}

		if (req.method === "GET") {
			if (body === undefined || sha === undefined) {
				notFound(res);
				return;
			}
			const range = /^bytes=(\d+)-(\d+)$/u.exec(String(req.headers["x-ms-range"] ?? req.headers.range ?? ""));
			if (range) {
				const start = Number(range[1]);
				const end = Math.min(Number(range[2]), body.byteLength - 1);
				sendBody(
					res,
					206,
					{ ...objectHeaders(body, sha), "content-range": `bytes ${start}-${end}/${body.byteLength}` },
					body.subarray(start, end + 1),
					takeStall("get"),
				);
				return;
			}
			const stalls = takeStall("get");
			if (stalls && stalledGetStatus !== undefined) {
				const error = Buffer.from(
					"<Error><Code>ExpiredToken</Code><Message>The provided token has expired.</Message></Error>",
				);
				sendBody(res, stalledGetStatus, { "content-type": "application/xml" }, error, true);
				return;
			}
			sendBody(res, 200, objectHeaders(body, sha), body, stalls);
			return;
		}

		res.writeHead(404);
		res.end();
	});

	return {
		...listening,
		bodies,
		stall,
		skip,
		seen,
		stalledUploadBytes,
		stalledResponseMs,
		stalledUploadMs,
		slowResponseMs,
		serveSlowly: (gapMs: number) => {
			slowChunkGapMs = gapMs;
		},
		stallWithStatus: (status: number) => {
			stalledGetStatus = status;
		},
	};
}

type ObjectServer = Awaited<ReturnType<typeof startObjectServer>>;

type StoreOptions = Parameters<typeof openSnapshotObjectStore>[0];

function storeOptions(
	backend: Backend,
	serverUrl: string,
	proxyUrl: string | undefined,
	tuning: Record<string, number> = {},
): StoreOptions {
	const endpoint =
		backend === "s3"
			? { url: "s3://stall-bucket/p", s3: { endpoint: serverUrl, region: "us-east-1", forcePathStyle: true } }
			: backend === "azure"
				? {
						url: "az://devstoreaccount1/snapshots/p",
						azure: { endpoint: serverUrl },
						credential: {
							type: "azure-sas",
							sas: "sv=2025-01-05&sp=rcw&sig=OK",
							expiresAt: "2099-01-01T00:00:00Z",
						},
					}
				: {
						url: "gs://stall-bucket/p",
						gcs: { endpoint: serverUrl },
						credential: { type: "gcs-token", accessToken: "token", expiresAt: "2099-01-01T00:00:00Z" },
					};
	return {
		...endpoint,
		env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
		proxyUrl: proxyUrl ?? "none",
		tuning: {
			idleTimeoutMs: IDLE_MS,
			requestTimeoutMs: REQUEST_TIMEOUT_MS,
			maxRetries: 1,
			retryBaseDelayMs: 10,
			retryMaxDelayMs: 20,
			...tuning,
		},
	} as StoreOptions;
}

function payload(size: number, seed: number): Buffer {
	const out = Buffer.alloc(size);
	for (let i = 0; i < size; i += 4096) out.writeUInt32LE((i * 2654435761 + seed) >>> 0, i);
	return out;
}

/**
 * The `count` lifetimes recorded in `recorded` from index `from` on, once they are all in: how long each stalled
 * exchange stayed open on the server, in milliseconds. A close can reach the server just after the client's call
 * returns.
 */
async function lifetimes(recorded: readonly number[], from: number, count: number): Promise<number[]> {
	await vi.waitFor(() => assert.ok(recorded.length >= from + count, "the stalled exchanges were closed"), {
		timeout: REQUEST_TIMEOUT_MS,
		interval: 10,
	});
	return recorded.slice(from, from + count);
}

/**
 * Asserts that a call whose `attempts` attempts each waited on a CONNECT the proxy never answered spent at least
 * idleTimeoutMs on each and ended well before requestTimeoutMs (20 s) could have ended the first, the other way an
 * attempt could end. The whole call is timed here: Node's HTTP client opens the next CONNECT only once its own timer
 * has closed the previous one, about half a second after the store gave that attempt up, so the CONNECTs the proxy
 * sees don't line up with the store's attempts. The call writes no file and checks no hash, so a busy machine adds
 * little to it.
 */
function assertEachAttemptGivenUpAfterIdle(callMs: number, attempts: number): void {
	assert.ok(
		callMs >= attempts * IDLE_MS - TIMER_TOLERANCE_MS && callMs < REQUEST_TIMEOUT_MS / 2,
		`${attempts} attempts on unanswered CONNECTs took ${Math.round(callMs)} ms with idleTimeoutMs ${IDLE_MS} and requestTimeoutMs ${REQUEST_TIMEOUT_MS}`,
	);
}

/**
 * Asserts that each stalled exchange in `ms` was given up because nothing moved for idleTimeoutMs (at least that long
 * after the server saw it stall, allowing for timer quantization and request arrival latency), and not when
 * requestTimeoutMs (20 s) ran out, the other way it could end. Timed on the server, so a retry's transfer and a busy
 * machine's slower file and connection work don't count.
 */
function assertGivenUpAfterIdle(ms: readonly number[], what: string): void {
	for (const value of ms) {
		assert.ok(
			value >= IDLE_MS - TIMER_TOLERANCE_MS && value < REQUEST_TIMEOUT_MS / 2,
			`${what} stayed open ${Math.round(value)} ms with idleTimeoutMs ${IDLE_MS} and requestTimeoutMs ${REQUEST_TIMEOUT_MS}`,
		);
	}
}

describe("snapshot storage stalled transfers", () => {
	let tempDir: string;
	const cleanups: (() => Promise<void>)[] = [];

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-stall-"));
	});

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
		await rm(tempDir, { recursive: true, force: true });
	});

	async function setup(
		backend: Backend,
		route: Route,
		tuning: Record<string, number> = {},
	): Promise<{
		readonly server: ObjectServer;
		readonly store: SnapshotObjectStore;
		readonly options: StoreOptions;
		readonly proxied: () => number;
	}> {
		const server = await startObjectServer(backend);
		cleanups.push(server.close);
		const proxy = route === "proxy" ? await startForwardProxy() : undefined;
		if (proxy) cleanups.push(proxy.close);
		const options = storeOptions(backend, server.url, proxy?.url, tuning);
		const store = await openSnapshotObjectStore(options);
		cleanups.push(() => store.close());
		return { server, store, options, proxied: () => proxy?.forwarded() ?? 0 };
	}

	const matrix: [Backend, Route][] = [
		["s3", "direct"],
		["s3", "proxy"],
		["azure", "direct"],
		["azure", "proxy"],
		["gcs", "direct"],
		["gcs", "proxy"],
	];

	for (const [backend, route] of matrix) {
		it(`${backend} ${route}: a response body that stops halfway is retried after idleTimeoutMs and the read returns verified bytes`, {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			const { server, store, proxied } = await setup(backend, route);
			const body = payload(1024 * 1024, 1);
			const sha = sha256Bytes(body);
			server.bodies.set(sha, body);
			server.stall.get = 1;

			const value = await store.get(dataObjectKey(sha), { expectedSha256: sha });

			assert.ok(value !== undefined && Buffer.from(value).equals(body), "the retried read returns the stored bytes");
			assert.equal(server.seen.get, 2, "one stalled attempt, then one retry");
			assertGivenUpAfterIdle(await lifetimes(server.stalledResponseMs, 0, 1), "the stalled response");
			if (route === "proxy") assert.ok(proxied() >= 2, "requests went through the proxy");
		});
	}

	for (const [backend, route] of matrix.filter(([b]) => b !== "gcs")) {
		it(`${backend} ${route}: an upload the server stops reading is retried after idleTimeoutMs`, {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			const { server, store, proxied } = await setup(backend, route, { multipartThresholdBytes: 64 * 1024 * 1024 });
			const body = payload(16 * 1024 * 1024, 2);
			const sha = sha256Bytes(body);
			server.stall.put = 1;

			const value = await store.putIfAbsent(dataObjectKey(sha), body, { sha256: sha, size: body.byteLength });

			assert.equal(value.created, true);
			assert.equal(server.seen.put, 2, "one stalled upload, then one retry");
			assert.ok(server.stalledUploadBytes[0]! < body.byteLength, "the server stopped reading before the end");
			assert.ok(server.bodies.get(sha)?.equals(body), "the retried upload stored the whole payload");
			assertGivenUpAfterIdle(await lifetimes(server.stalledUploadMs, 0, 1), "the stalled upload");
			if (route === "proxy") assert.ok(proxied() >= 2, "requests went through the proxy");
		});
	}

	it("getToFile retries a stalled body on the streamed and ranged paths and leaves no partial file", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
		const { server, store } = await setup("s3", "proxy", {
			multipartThresholdBytes: 5 * 1024 * 1024,
			multipartPartBytes: 5 * 1024 * 1024,
		});
		for (const [name, size] of [
			["streamed", 1024 * 1024],
			["ranged", 11 * 1024 * 1024],
		] as const) {
			const body = payload(size, size);
			const sha = sha256Bytes(body);
			server.bodies.set(sha, body);
			server.stall.get = 1;
			const getsBefore = server.seen.get;
			const stalledBefore = server.stalledResponseMs.length;
			const dir = join(tempDir, name);
			const dest = join(dir, "object.bin");

			const value = await store.getToFile(dataObjectKey(sha), dest, { expectedSha256: sha });

			assert.equal(value, true, name);
			assert.ok((await readFile(dest)).equals(body), `${name}: the file holds the stored bytes`);
			assert.deepEqual(await readdir(dir), ["object.bin"], `${name}: no temporary file is left behind`);
			assert.ok(server.seen.get - getsBefore >= 2, `${name}: the stalled request was retried`);
			assertGivenUpAfterIdle(
				await lifetimes(server.stalledResponseMs, stalledBefore, 1),
				`${name}: the stalled response`,
			);
		}
	});

	it("a ranged getToFile without a hash that stalls or is canceled mid-download keeps the old file", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
		const { server, store } = await setup("s3", "proxy", {
			multipartThresholdBytes: 5 * 1024 * 1024,
			multipartPartBytes: 5 * 1024 * 1024,
			multipartConcurrency: 2,
			maxRetries: 0,
		});
		const body = payload(11 * 1024 * 1024, 7);
		const sha = sha256Bytes(body);
		server.bodies.set(sha, body);
		const dest = join(tempDir, "object.bin");
		await writeFile(dest, "previous contents");

		server.skip.get = 1;
		server.stall.get = 1;
		const stalled = await store.getToFile(dataObjectKey(sha), dest, { expectedSha256: null }).then(
			() => undefined,
			(err: unknown) => err,
		);
		assert.ok(stalled instanceof SnapshotStoreError, `expected SnapshotStoreError, got ${String(stalled)}`);
		assert.equal(stalled.code, "unreachable");
		assert.match(stalled.message, /snapshots\.tuning\.idleTimeoutMs/u);
		assert.equal(await readFile(dest, "utf8"), "previous contents");
		assert.deepEqual(await readdir(tempDir), ["object.bin"], "no temporary file is left behind");

		server.skip.get = 1;
		server.stall.get = 1;
		const controller = new AbortController();
		setTimeout(() => controller.abort(new Error("caller stopped")), IDLE_MS / 2);
		const canceled = await store
			.getToFile(dataObjectKey(sha), dest, { expectedSha256: null, signal: controller.signal })
			.then(
				() => undefined,
				(err: unknown) => err,
			);
		assert.ok(canceled instanceof SnapshotStoreError, `expected SnapshotStoreError, got ${String(canceled)}`);
		assert.equal(canceled.code, "aborted");
		assert.equal(await readFile(dest, "utf8"), "previous contents");
		assert.deepEqual(await readdir(tempDir), ["object.bin"], "no temporary file is left behind");
	});

	for (const backend of ["s3", "azure", "gcs"] as const) {
		it(`${backend}: an error response whose body stalls is retried instead of classified by its status alone`, {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			const { server, store } = await setup(backend, "proxy");
			const body = payload(64 * 1024, 8);
			const sha = sha256Bytes(body);
			server.bodies.set(sha, body);
			server.stallWithStatus(403);
			server.stall.get = 1;

			const value = await store.get(dataObjectKey(sha), { expectedSha256: sha });

			assert.ok(value !== undefined && Buffer.from(value).equals(body), "the retried read returns the stored bytes");
			assert.equal(server.seen.get, 2, "the 403 whose body stalled was retried");
			assertGivenUpAfterIdle(await lifetimes(server.stalledResponseMs, 0, 1), "the stalled error response");
		});
	}

	it("S3 XML listings and GCS JSON metadata that stall halfway are retried", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
		const s3 = await setup("s3", "proxy");
		const listed = payload(4096, 3);
		const listedSha = sha256Bytes(listed);
		s3.server.bodies.set(listedSha, listed);
		s3.server.stall.list = 1;
		const page = await s3.store.listPage("data/");
		assert.equal(s3.server.seen.list, 2);
		assert.ok(page.objects.some((o) => o.key.endsWith(listedSha)));
		assertGivenUpAfterIdle(await lifetimes(s3.server.stalledResponseMs, 0, 1), "the stalled listing");

		const gcs = await setup("gcs", "proxy");
		const body = payload(4096, 4);
		const sha = sha256Bytes(body);
		gcs.server.bodies.set(sha, body);
		gcs.server.stall.meta = 1;
		const meta = await gcs.store.head(dataObjectKey(sha));
		assert.equal(gcs.server.seen.meta, 2);
		assert.equal(meta?.size, body.byteLength);
		assertGivenUpAfterIdle(await lifetimes(gcs.server.stalledResponseMs, 0, 1), "the stalled metadata");
	});

	for (const route of ["direct", "proxy"] as const) {
		it(`${route}: a slow body whose gaps stay under idleTimeoutMs is read in one attempt`, {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			const { server, store } = await setup("s3", route);
			const body = payload(14 * 16 * 1024, 5);
			const sha = sha256Bytes(body);
			server.bodies.set(sha, body);
			server.serveSlowly(IDLE_MS / 4);

			const value = await store.get(dataObjectKey(sha), { expectedSha256: sha });

			assert.ok(value !== undefined && Buffer.from(value).equals(body));
			assert.equal(server.seen.get, 1, "the slow body was never abandoned");
			const [slowMs] = await lifetimes(server.slowResponseMs, 0, 1);
			assert.ok(slowMs! > 3 * IDLE_MS, `the body took ${Math.round(slowMs!)} ms, longer than several idle periods`);
		});
	}

	for (const backend of ["s3", "azure", "gcs"] as const) {
		it(`${backend}: a body that stalls on every attempt fails with a retryable unreachable error naming idleTimeoutMs`, {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			const { server, store } = await setup(backend, "proxy");
			const body = payload(256 * 1024, 6);
			const sha = sha256Bytes(body);
			server.bodies.set(sha, body);
			server.stall.get = 2;

			const error = await store.get(dataObjectKey(sha), { expectedSha256: sha }).then(
				() => undefined,
				(err: unknown) => err,
			);

			assert.ok(error instanceof SnapshotStoreError, `expected SnapshotStoreError, got ${String(error)}`);
			assert.equal(error.code, "unreachable");
			assert.equal(error.retryable, true);
			assert.ok(error.message.includes(`sent and received nothing for ${IDLE_TEXT}`), error.message);
			assert.match(error.message, /snapshots\.tuning\.idleTimeoutMs/u);
			assert.equal(server.seen.get, 2);
			assertGivenUpAfterIdle(await lifetimes(server.stalledResponseMs, 0, 2), "each stalled response");
		});
	}

	it("a proxy that never answers CONNECT for an https endpoint costs idleTimeoutMs per attempt", {
		timeout: TEST_TIMEOUT_MS,
	}, async () => {
		let connects = 0;
		const silentProxy = await listen(
			(_req, res) => res.destroy(),
			() => {
				connects += 1;
			},
		);
		cleanups.push(silentProxy.close);
		const store = await openSnapshotObjectStore({
			url: "s3://stall-bucket/p",
			s3: { endpoint: "https://127.0.0.1:8443", region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
			proxyUrl: silentProxy.url,
			tuning: {
				idleTimeoutMs: IDLE_MS,
				requestTimeoutMs: REQUEST_TIMEOUT_MS,
				maxRetries: 1,
				retryBaseDelayMs: 10,
				retryMaxDelayMs: 20,
			},
		});
		cleanups.push(() => store.close());

		const startedAt = performance.now();
		const error = await store.head(dataObjectKey("0".repeat(64))).then(
			() => undefined,
			(err: unknown) => err,
		);
		const callMs = performance.now() - startedAt;

		assert.ok(error instanceof SnapshotStoreError, `expected SnapshotStoreError, got ${String(error)}`);
		assert.equal(error.code, "unreachable");
		assert.equal(error.retryable, true);
		assert.match(error.message, /snapshots\.tuning\.idleTimeoutMs/u);
		assert.equal(connects, 2, "one CONNECT per attempt");
		assertEachAttemptGivenUpAfterIdle(callMs, 2);
	});

	describe("in the Bun runtime of the released binary", () => {
		interface BunOutcome {
			readonly ok: boolean;
			readonly ms: number;
			readonly runtime: string;
			readonly sha256?: string | null;
			readonly created?: boolean;
			readonly code?: string;
			readonly retryable?: boolean;
			readonly message?: string;
		}

		async function runInBun(
			request: {
				readonly store: StoreOptions;
				readonly op: "get" | "put" | "head";
				readonly sha?: string;
				readonly size?: number;
			},
			proxyEnv: NodeJS.ProcessEnv = {},
		): Promise<BunOutcome> {
			const env = { ...process.env };
			for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
				delete env[name];
			}
			Object.assign(env, proxyEnv);
			const { stdout } = await execFileAsync(bunExecutable(), [STALL_CLIENT, JSON.stringify(request)], {
				cwd: ROOT,
				env,
				timeout: TEST_TIMEOUT_MS,
			});
			const outcome = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as BunOutcome;
			assert.equal(outcome.runtime, "bun");
			return outcome;
		}

		for (const route of ["direct", "proxy"] as const) {
			it(`${route}: a response body that stops halfway is retried after idleTimeoutMs`, {
				timeout: TEST_TIMEOUT_MS,
			}, async () => {
				const { server, options, proxied } = await setup("s3", route);
				const body = payload(1024 * 1024, 11);
				const sha = sha256Bytes(body);
				server.bodies.set(sha, body);
				server.stall.get = 1;

				const outcome = await runInBun({ store: options, op: "get", sha });

				assert.equal(outcome.ok, true, outcome.message);
				assert.equal(outcome.sha256, sha);
				assert.equal(server.seen.get, 2, "one stalled attempt, then one retry");
				assertGivenUpAfterIdle(await lifetimes(server.stalledResponseMs, 0, 1), "the stalled response");
				if (route === "proxy") assert.ok(proxied() >= 2, "requests went through the configured proxy");
			});
		}

		it("connects directly when the store resolves no proxy, even with HTTP_PROXY in the environment", {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			const { server } = await setup("s3", "direct");
			const environmentProxy = await startForwardProxy();
			cleanups.push(environmentProxy.close);
			const body = payload(4096, 15);
			const sha = sha256Bytes(body);
			server.bodies.set(sha, body);

			const outcome = await runInBun(
				{ store: storeOptions("s3", server.url, undefined), op: "get", sha },
				{ HTTP_PROXY: environmentProxy.url, http_proxy: environmentProxy.url },
			);

			assert.equal(outcome.ok, true, outcome.message);
			assert.equal(environmentProxy.forwarded(), 0, "the environment proxy was not used");
		});

		it("an upload the server stops reading is retried after idleTimeoutMs", {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			const { server, options, proxied } = await setup("azure", "proxy", {
				multipartThresholdBytes: 64 * 1024 * 1024,
			});
			server.stall.put = 1;

			const outcome = await runInBun({ store: options, op: "put", size: 16 * 1024 * 1024 });

			assert.equal(outcome.ok, true, outcome.message);
			assert.equal(outcome.created, true);
			assert.equal(server.seen.put, 2, "one stalled upload, then one retry");
			assert.equal(sha256Bytes(server.bodies.get(outcome.sha256 ?? "") ?? Buffer.alloc(0)), outcome.sha256);
			assertGivenUpAfterIdle(await lifetimes(server.stalledUploadMs, 0, 1), "the stalled upload");
			assert.ok(proxied() >= 2, "requests went through the configured proxy");
		});

		it("a slow body whose gaps stay under idleTimeoutMs is read in one attempt", {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			const { server, options } = await setup("s3", "proxy");
			const body = payload(14 * 16 * 1024, 12);
			const sha = sha256Bytes(body);
			server.bodies.set(sha, body);
			server.serveSlowly(IDLE_MS / 4);

			const outcome = await runInBun({ store: options, op: "get", sha });

			assert.equal(outcome.ok, true, outcome.message);
			assert.equal(server.seen.get, 1);
			const [slowMs] = await lifetimes(server.slowResponseMs, 0, 1);
			assert.ok(slowMs! > 3 * IDLE_MS, `the body took ${Math.round(slowMs!)} ms, longer than several idle periods`);
		});

		it("an error response whose body stalls is retried", { timeout: TEST_TIMEOUT_MS }, async () => {
			const { server, options } = await setup("s3", "proxy");
			const body = payload(64 * 1024, 13);
			const sha = sha256Bytes(body);
			server.bodies.set(sha, body);
			server.stallWithStatus(403);
			server.stall.get = 1;

			const outcome = await runInBun({ store: options, op: "get", sha });

			assert.equal(outcome.ok, true, outcome.message);
			assert.equal(server.seen.get, 2);
			assertGivenUpAfterIdle(await lifetimes(server.stalledResponseMs, 0, 1), "the stalled error response");
		});

		it("a proxy that never answers CONNECT for an https endpoint costs idleTimeoutMs per attempt", {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			let connects = 0;
			const silentProxy = await listen(
				(_req, res) => res.destroy(),
				() => {
					connects += 1;
				},
			);
			cleanups.push(silentProxy.close);

			const outcome = await runInBun({
				store: storeOptions("s3", "https://127.0.0.1:8443", silentProxy.url),
				op: "head",
			});

			assert.equal(outcome.ok, false);
			assert.equal(outcome.code, "unreachable");
			assert.equal(outcome.retryable, true);
			assert.match(outcome.message ?? "", /snapshots\.tuning\.idleTimeoutMs/u);
			assert.equal(connects, 2, "one CONNECT per attempt");
			assertEachAttemptGivenUpAfterIdle(outcome.ms, 2);
		});

		it("a body that stalls on every attempt fails with a retryable error naming idleTimeoutMs", {
			timeout: TEST_TIMEOUT_MS,
		}, async () => {
			const { server, options } = await setup("gcs", "proxy");
			const body = payload(256 * 1024, 14);
			const sha = sha256Bytes(body);
			server.bodies.set(sha, body);
			server.stall.get = 2;

			const outcome = await runInBun({ store: options, op: "get", sha });

			assert.equal(outcome.ok, false);
			assert.equal(outcome.code, "unreachable");
			assert.equal(outcome.retryable, true);
			assert.match(outcome.message ?? "", /snapshots\.tuning\.idleTimeoutMs/u);
			assert.equal(server.seen.get, 2);
			assertGivenUpAfterIdle(await lifetimes(server.stalledResponseMs, 0, 2), "each stalled response");
		});
	});
});
