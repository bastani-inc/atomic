/**
 * Error classification for S3, Azure Blob Storage, and Google Cloud Storage answers: a refused request is never
 * retried as an outage, and a missing bucket or container is never read as a missing chain head.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { inspect } from "node:util";
import { afterEach, describe, it } from "vitest";
import {
	dataObjectKey,
	openSnapshotObjectStore,
	S3_MIN_MULTIPART_PART_BYTES,
	SnapshotStoreError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

async function startHttpServer(
	handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ readonly url: string; readonly close: () => Promise<void>; readonly requests: string[] }> {
	const requests: string[] = [];
	const server: Server = createServer((req, res) => {
		requests.push(`${req.method} ${req.url}`);
		void Promise.resolve(handler(req, res)).catch((err) => {
			if (!res.headersSent) {
				res.statusCode = 500;
				res.end(String(err));
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
	return {
		url: `http://127.0.0.1:${addr.port}`,
		requests,
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.closeAllConnections?.();
				server.close((err) => (err ? reject(err) : resolve()));
			}),
	};
}

async function drain(req: IncomingMessage): Promise<void> {
	for await (const _chunk of req) {
		// discard
	}
}

const fastRetries = { maxRetries: 2, retryBaseDelayMs: 5, retryMaxDelayMs: 20 };

function isStoreError(code: string, retryable: boolean) {
	return (err: unknown) => err instanceof SnapshotStoreError && err.code === code && err.retryable === retryable;
}

/** Everything an error shows a caller, hidden fields and causes included. */
function shown(err: unknown): string {
	return inspect(err, { depth: 8, showHidden: true });
}

/** The rejection of `run`, which must reject. */
async function rejection(run: () => Promise<unknown>): Promise<unknown> {
	return run().then(
		() => assert.fail("expected a rejection"),
		(err: unknown) => err,
	);
}

/**
 * A server that refuses every HEAD with a bodiless 403 (with `headCode` as Azure's error-code header, if any) and
 * answers the GET that explains it with `onGet`.
 */
function refusedHeadServer(
	onGet: (req: IncomingMessage, res: ServerResponse) => void,
	headCode?: string,
): ReturnType<typeof startHttpServer> {
	return startHttpServer(async (req, res) => {
		await drain(req);
		if (req.method === "HEAD") {
			res.writeHead(403, headCode === undefined ? {} : { "x-ms-error-code": headCode });
			res.end();
			return;
		}
		onGet(req, res);
	});
}

/** A GET answer that sends its headers and the start of a large body, then stalls; `closed` settles when it ends. */
function stalledBody(): {
	readonly onGet: (req: IncomingMessage, res: ServerResponse) => void;
	readonly closed: Promise<void>;
} {
	let ended!: () => void;
	const closed = new Promise<void>((resolve) => {
		ended = resolve;
	});
	return {
		closed,
		onGet: (_req, res) => {
			res.on("close", ended);
			res.writeHead(200, { "content-length": String(64 * 1024 * 1024) });
			res.write(Buffer.alloc(64 * 1024));
		},
	};
}

describe("snapshot storage error classification", () => {
	const closers: (() => Promise<void>)[] = [];
	afterEach(async () => {
		while (closers.length > 0) await closers.pop()?.();
	});

	describe("S3", () => {
		const openS3 = (endpoint: string) =>
			openSnapshotObjectStore({
				url: "s3://classified-bucket/prefix",
				s3: { endpoint, region: "us-east-1", forcePathStyle: true },
				env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
				tuning: {
					...fastRetries,
					multipartThresholdBytes: S3_MIN_MULTIPART_PART_BYTES,
					multipartPartBytes: S3_MIN_MULTIPART_PART_BYTES,
				},
			});

		it("reports an InvalidPart answer to CompleteMultipartUpload once, as a rejected request", async () => {
			let completes = 0;
			const srv = await startHttpServer(async (req, res) => {
				const url = new URL(req.url ?? "/", "http://127.0.0.1");
				const chunks: Buffer[] = [];
				for await (const chunk of req) chunks.push(chunk as Buffer);
				const body = Buffer.concat(chunks);
				if (req.method === "POST" && url.searchParams.has("uploads")) {
					res.writeHead(200, { "content-type": "application/xml" });
					res.end("<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>");
				} else if (req.method === "PUT" && url.searchParams.has("uploadId")) {
					res.writeHead(200, { etag: `"${createHash("md5").update(body).digest("hex")}"` });
					res.end();
				} else if (req.method === "POST" && url.searchParams.has("uploadId")) {
					completes += 1;
					res.writeHead(400, { "content-type": "application/xml" });
					res.end(
						"<Error><Code>InvalidPart</Code><Message>One or more of the specified parts could not be found.</Message></Error>",
					);
				} else {
					res.writeHead(404, { "content-type": "application/xml" });
					res.end("<Error><Code>NoSuchKey</Code></Error>");
				}
			});
			closers.push(srv.close);
			const store = await openS3(srv.url);
			const payload = new Uint8Array(S3_MIN_MULTIPART_PART_BYTES + 1024).fill(7);
			const sha = sha256Bytes(payload);

			await assert.rejects(
				() => store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength }),
				(err: unknown) =>
					isStoreError("request-rejected", false)(err) && /InvalidPart/u.test((err as Error).message),
			);
			assert.equal(completes, 1, "a rejected request isn't retried");
			await store.close();
		});

		it("checks the stored object when a retried CompleteMultipartUpload answers HTTP 200 with a NoSuchUpload error", async () => {
			const parts = new Map<number, Buffer>();
			const objects = new Map<string, { data: Buffer; etag: string; sha256: string }>();
			let completes = 0;
			const srv = await startHttpServer(async (req, res) => {
				const url = new URL(req.url ?? "/", "http://127.0.0.1");
				const chunks: Buffer[] = [];
				for await (const chunk of req) chunks.push(chunk as Buffer);
				const body = Buffer.concat(chunks);
				if (req.method === "POST" && url.searchParams.has("uploads")) {
					res.writeHead(200, { "content-type": "application/xml" });
					res.end("<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>");
				} else if (req.method === "PUT" && url.searchParams.has("uploadId")) {
					parts.set(Number(url.searchParams.get("partNumber")), body);
					res.writeHead(200, { etag: `"${createHash("md5").update(body).digest("hex")}"` });
					res.end();
				} else if (req.method === "POST" && url.searchParams.has("uploadId")) {
					completes += 1;
					if (completes > 1) {
						// The first answer was lost after the upload completed, so the upload no longer exists.
						res.writeHead(200, { "content-type": "application/xml" });
						res.end(
							"<Error><Code>NoSuchUpload</Code><Message>The specified upload does not exist.</Message></Error>",
						);
						return;
					}
					const sorted = [...parts.entries()].sort(([a], [b]) => a - b);
					const data = Buffer.concat(sorted.map(([, part]) => part));
					const composite = createHash("md5");
					for (const [, part] of sorted) composite.update(createHash("md5").update(part).digest());
					objects.set(url.pathname, {
						data,
						etag: `"${composite.digest("hex")}-${sorted.length}"`,
						sha256: createHash("sha256").update(data).digest("hex"),
					});
					res.writeHead(200, { "content-type": "application/xml", "content-length": "500" });
					res.write("<CompleteMultipartUploadResult>");
					setTimeout(() => req.socket.destroy(), 10);
				} else if (req.method === "HEAD" || req.method === "GET") {
					const object = objects.get(url.pathname);
					if (object === undefined) {
						res.writeHead(404);
						res.end();
						return;
					}
					res.writeHead(200, {
						"content-length": String(object.data.byteLength),
						etag: object.etag,
						"last-modified": new Date().toUTCString(),
						"x-amz-meta-sha256": object.sha256,
					});
					res.end(req.method === "GET" ? object.data : undefined);
				} else {
					res.writeHead(404);
					res.end();
				}
			});
			closers.push(srv.close);
			const store = await openS3(srv.url);
			const payload = new Uint8Array(S3_MIN_MULTIPART_PART_BYTES + 1024).fill(9);
			const sha = sha256Bytes(payload);

			const put = await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });

			assert.equal(put.created, true);
			assert.equal(completes, 2, "the lost answer is retried once");
			assert.deepEqual(await store.get(dataObjectKey(sha), { expectedSha256: sha }), payload);
			await store.close();
		});

		it("classifies each CompleteMultipartUpload error document like the same error sent with its HTTP status", async () => {
			const documentedStatus: Readonly<Record<string, number>> = {
				ConditionalRequestConflict: 409,
				EntityTooSmall: 400,
				InternalError: 500,
				InvalidPart: 400,
				InvalidPartOrder: 400,
				InvalidRequest: 400,
				MalformedXML: 400,
				NoSuchUpload: 404,
				PreconditionFailed: 412,
				SlowDown: 503,
			};
			const outcome = async (errorCode: string, status: number) => {
				const srv = await startHttpServer(async (req, res) => {
					const url = new URL(req.url ?? "/", "http://127.0.0.1");
					const chunks: Buffer[] = [];
					for await (const chunk of req) chunks.push(chunk as Buffer);
					if (req.method === "POST" && url.searchParams.has("uploads")) {
						res.writeHead(200, { "content-type": "application/xml" });
						res.end("<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>");
					} else if (req.method === "PUT" && url.searchParams.has("uploadId")) {
						res.writeHead(200, {
							etag: `"${createHash("md5").update(Buffer.concat(chunks)).digest("hex")}"`,
						});
						res.end();
					} else if (req.method === "POST" && url.searchParams.has("uploadId")) {
						res.writeHead(status, { "content-type": "application/xml" });
						res.end(`<Error><Code>${errorCode}</Code></Error>`);
					} else {
						res.writeHead(404);
						res.end();
					}
				});
				const store = await openS3(srv.url);
				const payload = new Uint8Array(S3_MIN_MULTIPART_PART_BYTES + 1024).fill(3);
				const sha = sha256Bytes(payload);
				try {
					await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
					return "created";
				} catch (err) {
					return err instanceof SnapshotStoreError ? `${err.code} retryable=${err.retryable}` : String(err);
				} finally {
					await store.close();
					await srv.close();
				}
			};

			for (const [errorCode, status] of Object.entries(documentedStatus)) {
				assert.equal(
					await outcome(errorCode, 200),
					await outcome(errorCode, status),
					`${errorCode} in an HTTP 200 body is classified as HTTP ${status} ${errorCode}`,
				);
			}
		});

		it("reports HTTP 501 as a rejected request without retrying it", async () => {
			const srv = await startHttpServer(async (req, res) => {
				await drain(req);
				res.writeHead(501, { "content-type": "application/xml" });
				res.end(
					"<Error><Code>NotImplemented</Code><Message>A header you provided implies functionality that is not implemented.</Message></Error>",
				);
			});
			closers.push(srv.close);
			const store = await openS3(srv.url);

			await assert.rejects(() => store.get("manifests/a.json"), isStoreError("request-rejected", false));
			assert.equal(srv.requests.length, 1);
			await store.close();
		});

		it("reports a missing bucket as storage-not-found, never as a missing chain head", async () => {
			const srv = await startHttpServer(async (req, res) => {
				await drain(req);
				res.writeHead(404, { "content-type": "application/xml" });
				res.end("<Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist</Message></Error>");
			});
			closers.push(srv.close);
			const store = await openS3(srv.url);

			await assert.rejects(() => store.getHead("chain-a"), isStoreError("storage-not-found", false));
			await store.close();
		});
		it("retries an S3 RequestTimeout answer instead of reporting it as refused", async () => {
			const srv = await startHttpServer(async (req, res) => {
				await drain(req);
				res.writeHead(400, { "content-type": "application/xml" });
				res.end(
					"<Error><Code>RequestTimeout</Code><Message>Your socket connection was not read from.</Message></Error>",
				);
			});
			closers.push(srv.close);
			const store = await openS3(srv.url);
			await assert.rejects(() => store.get("manifests/a.json"), isStoreError("unreachable", true));
			assert.equal(srv.requests.length, 3, "the first attempt and two retries");
			await store.close();
		});

		it("keeps the service's own text out of a refusal and its cause", async () => {
			const canary = "CANARYsecretText";
			for (const code of ["InvalidRequest", "CanaryCode"]) {
				const srv = await startHttpServer(async (req, res) => {
					await drain(req);
					res.writeHead(400, { "content-type": "application/xml" });
					res.end(`<Error><Code>${code}</Code><Message>${canary}</Message></Error>`);
				});
				closers.push(srv.close);
				const store = await openS3(srv.url);
				await assert.rejects(
					() => store.get("manifests/a.json"),
					(err: unknown) => {
						const text = `${String(err)} ${String((err as { cause?: unknown }).cause)}`;
						return (
							isStoreError("request-rejected", false)(err) &&
							!text.includes(canary) &&
							!text.includes("CanaryCode") &&
							(code !== "InvalidRequest" || text.includes("InvalidRequest"))
						);
					},
				);
				await store.close();
			}
		});

		it("explains a refused HEAD with a ranged GET, so a wrong secret reads as invalid credentials", async () => {
			const srv = await startHttpServer(async (req, res) => {
				await drain(req);
				if (req.method === "HEAD") {
					res.writeHead(403);
					res.end();
					return;
				}
				res.writeHead(403, { "content-type": "application/xml" });
				res.end(
					"<Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match.</Message></Error>",
				);
			});
			closers.push(srv.close);
			const store = await openS3(srv.url);
			await assert.rejects(() => store.head("manifests/a.json"), isStoreError("credentials-invalid", false));
			assert.deepEqual(
				srv.requests.map((r) => r.split(" ")[0]),
				["HEAD", "GET"],
			);
			await store.close();
		});

		it("explains a refused HEAD with one GET only, releases a GET that succeeds, and keeps a cancellation", async () => {
			const busy = await refusedHeadServer((_req, res) => {
				res.writeHead(503, { "content-type": "application/xml" });
				res.end("<Error><Code>ServiceUnavailable</Code></Error>");
			});
			closers.push(busy.close);
			const busyStore = await openS3(busy.url);
			await assert.rejects(() => busyStore.head("manifests/a.json"), isStoreError("access-denied", false));
			assert.deepEqual(
				busy.requests.map((r) => r.split(" ")[0]),
				["HEAD", "GET"],
				"the explaining GET is sent once, not retried",
			);
			await busyStore.close();

			const body = stalledBody();
			const open = await refusedHeadServer(body.onGet);
			closers.push(open.close);
			const openStore = await openS3(open.url);
			await assert.rejects(() => openStore.head("manifests/a.json"), isStoreError("access-denied", false));
			await body.closed;
			await openStore.close();

			const controller = new AbortController();
			const slow = await refusedHeadServer(() => controller.abort());
			closers.push(slow.close);
			const slowStore = await openS3(slow.url);
			const aborted = await rejection(() => slowStore.head("manifests/a.json", { signal: controller.signal }));
			assert.ok(aborted instanceof SnapshotStoreError && aborted.code === "aborted", shown(aborted));
			await slowStore.close();
		});

		it("names the endpoint it couldn't reach and where it came from, in plain words", async () => {
			const srv = await startHttpServer(() => undefined);
			const closedUrl = srv.url;
			await srv.close();
			const store = await openSnapshotObjectStore({
				url: "s3://classified-bucket/prefix",
				env: {
					AWS_ACCESS_KEY_ID: "testkey",
					AWS_SECRET_ACCESS_KEY: "testsecret",
					AWS_REGION: "us-east-1",
					AWS_ENDPOINT_URL_S3: closedUrl,
				},
				s3: { forcePathStyle: true },
				tuning: fastRetries,
			});
			await assert.rejects(
				() => store.get("manifests/a.json"),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "unreachable" &&
					err.summary.startsWith(`Couldn't reach ${closedUrl} (from AWS_ENDPOINT_URL_S3) while reading`),
			);
			await store.close();
		});
	});

	describe("an endpoint that fails or doesn't answer is named, with what Atomic was doing", () => {
		const fail500 = async (req: IncomingMessage, res: ServerResponse) => {
			await drain(req);
			res.writeHead(500, { "content-type": "application/xml" });
			res.end("<Error><Code>InternalError</Code></Error>");
		};
		const stores = {
			S3: (endpoint: string, tuning: object = fastRetries) =>
				openSnapshotObjectStore({
					url: "s3://classified-bucket/prefix",
					s3: { endpoint, region: "us-east-1", forcePathStyle: true },
					env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
					tuning,
				}),
			Azure: (endpoint: string, tuning: object = fastRetries) =>
				openSnapshotObjectStore({
					url: "az://devstoreaccount1/snapshots/prefix",
					azure: { endpoint },
					credential: {
						type: "azure-sas",
						sas: "sv=2025-01-05&se=2099-01-01T00%3A00%3A00Z&sp=rcw&sig=OK",
						expiresAt: "2099-01-01T00:00:00Z",
					},
					tuning,
				}),
			GCS: (endpoint: string, tuning: object = fastRetries) =>
				openSnapshotObjectStore({
					url: "gs://classified-bucket/prefix",
					gcs: { endpoint },
					credential: { type: "gcs-token", accessToken: "tok", expiresAt: "2099-01-01T00:00:00Z" },
					tuning,
				}),
		};
		const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

		for (const [cloud, open] of Object.entries(stores)) {
			it(`${cloud}: a server error, a request that runs too long and a stalled request`, async () => {
				const srv = await startHttpServer(fail500);
				closers.push(srv.close);
				const failing = await open(srv.url);
				const target = `reading "manifests/a.json" under ${failing.url}`;
				const origin = `${escapeRegExp(srv.url)}(?: \\(from [^)]+\\))?`;
				await assert.rejects(
					() => failing.get("manifests/a.json"),
					(err: unknown) =>
						err instanceof SnapshotStoreError &&
						err.code === "unreachable" &&
						new RegExp(`^${origin} answered HTTP 500 while ${escapeRegExp(target)}$`, "u").test(err.summary),
				);
				await failing.close();

				const silent = await startHttpServer(() => undefined);
				closers.push(silent.close);
				const slow = await open(silent.url, { maxRetries: 0, requestTimeoutMs: 100, idleTimeoutMs: 10_000 });
				await assert.rejects(
					() => slow.get("manifests/a.json"),
					(err: unknown) =>
						err instanceof SnapshotStoreError &&
						err.code === "unreachable" &&
						new RegExp(
							`^${escapeRegExp(silent.url)}(?: \\(from [^)]+\\))? took longer than 100 ms ${escapeRegExp(target.replace(failing.url, slow.url))}$`,
							"u",
						).test(err.summary),
				);
				await slow.close();
				const stalled = await open(silent.url, { maxRetries: 0, requestTimeoutMs: 10_000, idleTimeoutMs: 100 });
				await assert.rejects(
					() => stalled.get("manifests/a.json"),
					(err: unknown) =>
						err instanceof SnapshotStoreError &&
						err.code === "unreachable" &&
						new RegExp(
							`^${escapeRegExp(silent.url)}(?: \\(from [^)]+\\))? sent and received nothing for 100 ms while ${escapeRegExp(target.replace(failing.url, stalled.url))}$`,
							"u",
						).test(err.summary),
				);
				await stalled.close();
			});
		}
	});

	describe("storage that is full or over its quota", () => {
		const canary = "CANARYserviceText";
		const stores = {
			S3: {
				open: (endpoint: string) =>
					openSnapshotObjectStore({
						url: "s3://classified-bucket/prefix",
						s3: { endpoint, region: "us-east-1", forcePathStyle: true },
						env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
						tuning: fastRetries,
					}),
				full: (res: ServerResponse, status: number, code: string) => {
					res.writeHead(status, { "content-type": "application/xml" });
					res.end(`<Error><Code>${code}</Code><Message>${canary}</Message></Error>`);
				},
			},
			Azure: {
				open: (endpoint: string) =>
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
				full: (res: ServerResponse, status: number, code: string) => {
					res.writeHead(status, { "content-type": "application/xml", "x-ms-error-code": code });
					res.end(
						`<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${canary}</Message></Error>`,
					);
				},
			},
			GCS: {
				open: (endpoint: string) =>
					openSnapshotObjectStore({
						url: "gs://classified-bucket/prefix",
						gcs: { endpoint },
						credential: { type: "gcs-token", accessToken: "tok", expiresAt: "2099-01-01T00:00:00Z" },
						tuning: fastRetries,
					}),
				full: (res: ServerResponse, status: number, _code: string) => {
					res.writeHead(status, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { code: status, message: canary, errors: [{ message: canary }] } }));
				},
			},
		};

		/**
		 * A store with no copy of the object yet, whose every write is answered `status` with `code`. Resolves to the
		 * error the upload rejected with and how many writes the store sent.
		 */
		async function failedUpload(
			cloud: keyof typeof stores,
			status: number,
			code: string,
		): Promise<{ readonly error: unknown; readonly writes: number; readonly url: string }> {
			const { open, full } = stores[cloud];
			let writes = 0;
			const srv = await startHttpServer(async (req, res) => {
				await drain(req);
				if (req.method === "HEAD" || req.method === "GET") {
					res.writeHead(404, { "x-ms-error-code": "BlobNotFound", "content-type": "application/json" });
					res.end(
						req.method === "HEAD"
							? undefined
							: JSON.stringify({ error: { code: 404, message: "No such object" } }),
					);
					return;
				}
				writes++;
				full(res, status, code);
			});
			closers.push(srv.close);
			const store = await open(srv.url);
			const payload = new Uint8Array(4096).fill(3);
			const sha = sha256Bytes(payload);
			const error = await rejection(() =>
				store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength }),
			);
			await store.close();
			return { error, writes, url: store.url };
		}

		for (const cloud of Object.keys(stores) as (keyof typeof stores)[]) {
			it(`${cloud}: an HTTP 507 answer is no-space, sent once, naming the storage and what to do`, async () => {
				const { error, writes, url } = await failedUpload(cloud, 507, "InsufficientStorage");
				assert.ok(isStoreError("no-space", false)(error), shown(error));
				assert.equal(writes, 1, "storage that is full isn't asked again");
				const { summary, hint } = error as SnapshotStoreError;
				assert.ok(summary.includes(url), summary);
				assert.match(summary, /HTTP 507/u);
				assert.match(hint, /free space in that storage or raise its quota/iu);
				assert.doesNotMatch(hint, /retries automatically/iu);
				assert.ok(!shown(error).includes(canary), "the service's own text stays out");
			});
		}

		it("S3: MinIO's and Ceph's storage-full and quota answers are no-space, sent once, with the service's code", async () => {
			for (const [status, code] of [
				[507, "XMinioStorageFull"],
				[400, "XMinioAdminBucketQuotaExceeded"],
				[507, "InsufficientCapacity"],
				[403, "QuotaExceeded"],
			] as const) {
				const { error, writes } = await failedUpload("S3", status, code);
				assert.ok(isStoreError("no-space", false)(error), `${code}: ${shown(error)}`);
				assert.equal(writes, 1, code);
				assert.match((error as SnapshotStoreError).summary, new RegExp(`HTTP ${status} ${code}`, "u"));
			}
		});
	});

	describe("Azure Blob Storage", () => {
		const openAzure = (endpoint: string, sas = "sv=2025-01-05&se=2099-01-01T00%3A00%3A00Z&sp=rcw&sig=OK") =>
			openSnapshotObjectStore({
				url: "az://devstoreaccount1/snapshots/prefix",
				azure: { endpoint },
				credential: { type: "azure-sas", sas, expiresAt: "2099-01-01T00:00:00Z" },
				tuning: fastRetries,
			});

		const answer =
			(status: number, code: string, message: string) => async (req: IncomingMessage, res: ServerResponse) => {
				await drain(req);
				res.writeHead(status, { "content-type": "application/xml", "x-ms-error-code": code });
				res.end(
					`<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`,
				);
			};

		it("reports a missing container as storage-not-found and a missing blob as no head", async () => {
			const missingContainer = await startHttpServer(
				answer(404, "ContainerNotFound", "The specified container does not exist."),
			);
			closers.push(missingContainer.close);
			const store = await openAzure(missingContainer.url);
			await assert.rejects(() => store.getHead("chain-a"), isStoreError("storage-not-found", false));
			await store.close();

			const missingBlob = await startHttpServer(answer(404, "BlobNotFound", "The specified blob does not exist."));
			closers.push(missingBlob.close);
			const blobStore = await openAzure(missingBlob.url);
			assert.equal(await blobStore.getHead("chain-a"), undefined);
			await blobStore.close();
		});

		it("retries an HTTP 408 answer instead of reporting it as refused", async () => {
			const srv = await startHttpServer(answer(408, "RequestTimeout", "The request timed out."));
			closers.push(srv.close);
			const store = await openAzure(srv.url);
			await assert.rejects(() => store.get("manifests/a.json"), isStoreError("unreachable", true));
			assert.equal(srv.requests.length, 3, "the first attempt and two retries");
			await store.close();
		});

		it("names the account's network rules when its firewall refuses the request", async () => {
			const srv = await startHttpServer(
				answer(403, "AuthorizationFailure", "This request is not authorized to perform this operation."),
			);
			closers.push(srv.close);
			const store = await openAzure(srv.url);
			await assert.rejects(
				() => store.get("manifests/a.json"),
				(err: unknown) =>
					isStoreError("access-denied", false)(err) &&
					/firewall/u.test((err as SnapshotStoreError).hint) &&
					!/Storage Blob Data Contributor/u.test((err as SnapshotStoreError).hint),
			);
			await store.close();
		});

		it("says what it was doing when access is denied, not the name of an internal operation", async () => {
			const srv = await startHttpServer(answer(403, "AuthorizationPermissionMismatch", "Not permitted."));
			closers.push(srv.close);
			const store = await openAzure(srv.url);
			assert.ok(store.writeProbe);
			await assert.rejects(
				() => store.writeProbe!(new TextEncoder().encode("probe")),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "access-denied" &&
					/ while writing the test object ".atomic-probe" under az:\/\/devstoreaccount1\/snapshots\/prefix \(access-denied\)/u.test(
						err.message,
					) &&
					!/writeProbe/u.test(err.message),
			);
			await store.close();
		});

		it("reports a tampered SAS as invalid and a SAS past its own expiry as expired", async () => {
			const tampered = await startHttpServer(
				answer(
					403,
					"AuthenticationFailed",
					"Server failed to authenticate the request. Signature did not match. String to sign used was x.",
				),
			);
			closers.push(tampered.close);
			const tamperedStore = await openAzure(tampered.url);
			await assert.rejects(() => tamperedStore.get("manifests/a.json"), isStoreError("credentials-invalid", false));
			await tamperedStore.close();

			const expired = await startHttpServer(
				answer(
					403,
					"AuthenticationFailed",
					"Signature not valid in the specified time frame: Start [x] - Expiry [y] - Current [z]",
				),
			);
			closers.push(expired.close);
			const expiredStore = await openAzure(expired.url);
			await assert.rejects(
				() => expiredStore.get("manifests/a.json"),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "credentials-expired",
			);
			await expiredStore.close();
		});

		it("keeps Azure's own text out of an invalid-SAS error and its cause", async () => {
			const canary = "CANARYsasDetail";
			const srv = await startHttpServer(answer(403, "AuthenticationFailed", `Signature did not match. ${canary}`));
			closers.push(srv.close);
			const store = await openAzure(srv.url);
			await assert.rejects(
				() => store.get("manifests/a.json"),
				(err: unknown) =>
					isStoreError("credentials-invalid", false)(err) &&
					!`${String(err)} ${String((err as { cause?: unknown }).cause)}`.includes(canary),
			);
			await store.close();
		});

		it("sends a malformed SAS only once, even when Azure's answer mentions the signed expiry", async () => {
			const srv = await startHttpServer(
				answer(403, "AuthenticationFailed", "Signature fields not well formed: the signed expiry time is missing."),
			);
			closers.push(srv.close);
			const store = await openAzure(srv.url);
			await assert.rejects(() => store.get("manifests/a.json"), isStoreError("credentials-invalid", false));
			assert.equal(srv.requests.length, 1);
			await store.close();
		});

		it("reads Azure's AuthenticationErrorDetail, and explains a bodiless HEAD refusal with a ranged GET", async () => {
			const srv = await startHttpServer(async (req, res) => {
				await drain(req);
				if (req.method === "HEAD") {
					res.writeHead(403, { "x-ms-error-code": "AuthenticationFailed" });
					res.end();
					return;
				}
				res.writeHead(403, { "content-type": "application/xml", "x-ms-error-code": "AuthenticationFailed" });
				res.end(
					'<?xml version="1.0" encoding="utf-8"?><Error><Code>AuthenticationFailed</Code><Message>Server failed to authenticate the request. Make sure the value of Authorization header is formed correctly including the signature.</Message><AuthenticationErrorDetail>Signature did not match. String to sign used was rcw.</AuthenticationErrorDetail></Error>',
				);
			});
			closers.push(srv.close);
			const store = await openAzure(srv.url);
			const refusal = await store.head("manifests/a.json").then(
				() => assert.fail("head should be refused"),
				(err: unknown) => err,
			);
			assert.ok(isStoreError("credentials-invalid", false)(refusal));
			const shown = `${(refusal as Error).message} ${String(((refusal as Error).cause as Error | undefined)?.message)}`;
			assert.doesNotMatch(shown, /String to sign|Server failed to authenticate/u, "Azure's own text stays out");
			assert.deepEqual(
				srv.requests.map((r) => r.split(" ")[0]),
				["HEAD", "GET"],
				"one HEAD, one ranged GET, and no refreshed resend",
			);
			await store.close();
		});

		it("keeps Azure's authentication detail out of a refusal and an expiry, and their causes", async () => {
			const detailed = (code: string, message: string, detail: string) =>
				startHttpServer(async (req, res) => {
					await drain(req);
					res.writeHead(403, { "content-type": "application/xml", "x-ms-error-code": code });
					res.end(
						`<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${message}</Message><AuthenticationErrorDetail>${detail}</AuthenticationErrorDetail></Error>`,
					);
				});
			const refused = await detailed(
				"AuthorizationPermissionMismatch",
				"This request is not authorized to perform this operation using this permission.",
				"CanaryDetail-1",
			);
			closers.push(refused.close);
			const refusedStore = await openAzure(refused.url);
			const refusal = await rejection(() => refusedStore.get("manifests/a.json"));
			assert.ok(isStoreError("access-denied", false)(refusal), shown(refusal));
			assert.doesNotMatch(shown(refusal), /CanaryDetail/u);
			await refusedStore.close();

			const expired = await detailed(
				"AuthenticationFailed",
				"Server failed to authenticate the request.",
				"Signature not valid in the specified time frame: Start [x] - Expiry [y] - Current [z] CanaryDetail-2",
			);
			closers.push(expired.close);
			const expiredStore = await openAzure(expired.url);
			const expiry = await rejection(() => expiredStore.get("manifests/a.json"));
			assert.ok(expiry instanceof SnapshotStoreError && expiry.code === "credentials-expired", shown(expiry));
			assert.doesNotMatch(shown(expiry), /CanaryDetail/u);
			await expiredStore.close();

			const noMessage = await startHttpServer(async (req, res) => {
				await drain(req);
				res.writeHead(403, {
					"content-type": "application/xml",
					"x-ms-error-code": "AuthorizationPermissionMismatch",
				});
				res.end(
					"<Error><Code>AuthorizationPermissionMismatch</Code><AuthenticationErrorDetail>CanaryDetail-3</AuthenticationErrorDetail></Error>",
				);
			});
			closers.push(noMessage.close);
			const noMessageStore = await openAzure(noMessage.url);
			const bare = await rejection(() => noMessageStore.get("manifests/a.json"));
			assert.doesNotMatch(shown(bare), /CanaryDetail/u, "an error document without a Message isn't quoted");
			await noMessageStore.close();
		});

		it("explains only an ambiguous refused HEAD, with one GET that it releases, and keeps a cancellation", async () => {
			const firewall = await refusedHeadServer(
				() => assert.fail("a named refusal isn't probed"),
				"AuthorizationFailure",
			);
			closers.push(firewall.close);
			const firewallStore = await openAzure(firewall.url);
			const network = await rejection(() => firewallStore.head("manifests/a.json"));
			assert.ok(isStoreError("access-denied", false)(network));
			assert.match((network as SnapshotStoreError).hint, /network rules/u, "the firewall diagnosis stands");
			assert.deepEqual(
				firewall.requests.map((r) => r.split(" ")[0]),
				["HEAD"],
			);
			await firewallStore.close();

			const busy = await refusedHeadServer((_req, res) => {
				res.writeHead(503, { "x-ms-error-code": "ServerBusy" });
				res.end();
			}, "AuthenticationFailed");
			closers.push(busy.close);
			const busyStore = await openAzure(busy.url);
			await rejection(() => busyStore.head("manifests/a.json"));
			assert.deepEqual(
				busy.requests.map((r) => r.split(" ")[0]),
				["HEAD", "GET"],
				"the explaining GET is sent once, not retried",
			);
			await busyStore.close();

			const body = stalledBody();
			const open = await refusedHeadServer(body.onGet, "AuthenticationFailed");
			closers.push(open.close);
			const openStore = await openAzure(open.url);
			await rejection(() => openStore.head("manifests/a.json"));
			await body.closed;
			await openStore.close();

			const controller = new AbortController();
			const slow = await refusedHeadServer(() => controller.abort(), "AuthenticationFailed");
			closers.push(slow.close);
			const slowStore = await openAzure(slow.url);
			const aborted = await rejection(() => slowStore.head("manifests/a.json", { signal: controller.signal }));
			assert.ok(aborted instanceof SnapshotStoreError && aborted.code === "aborted", shown(aborted));
			await slowStore.close();
		});

		it("refuses a SAS without a signature before sending any request", async () => {
			const srv = await startHttpServer(answer(500, "InternalError", "unused"));
			closers.push(srv.close);
			for (const sas of ["garbage", "sv=2025-01-05&sr=d"]) {
				const store = await openAzure(srv.url, sas);
				await assert.rejects(() => store.get("manifests/a.json"), isStoreError("credentials-invalid", false));
				await store.close();
			}
			assert.equal(srv.requests.length, 0);
		});

		it("treats a SAS whose own expiry has passed as expired, whatever the credential file says", async () => {
			const srv = await startHttpServer(answer(500, "InternalError", "unused"));
			closers.push(srv.close);
			const store = await openAzure(srv.url, "sv=2025-01-05&se=2020-01-01T00%3A00%3A00Z&sp=rcw&sig=OK");
			await assert.rejects(
				() => store.get("manifests/a.json"),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "credentials-expired",
			);
			await store.close();
		});
	});

	describe("Google Cloud Storage", () => {
		const openGcs = (endpoint: string) =>
			openSnapshotObjectStore({
				url: "gs://classified-bucket/prefix",
				gcs: { endpoint },
				credential: { type: "gcs-token", accessToken: "tok", expiresAt: "2099-01-01T00:00:00Z" },
				tuning: fastRetries,
			});

		const answer = (status: number, message: string) => async (req: IncomingMessage, res: ServerResponse) => {
			await drain(req);
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { code: status, message, errors: [{ message, reason: "x" }] } }));
		};

		it("retries an HTTP 408 answer instead of reporting it as refused", async () => {
			const srv = await startHttpServer(answer(408, "Request Timeout"));
			closers.push(srv.close);
			const store = await openGcs(srv.url);
			await assert.rejects(() => store.get("manifests/a.json"), isStoreError("unreachable", true));
			assert.equal(srv.requests.length, 3, "the first attempt and two retries");
			await store.close();
		});

		it("reports a missing bucket as storage-not-found and a malformed request as rejected", async () => {
			const missing = await startHttpServer(answer(404, "The specified bucket does not exist."));
			closers.push(missing.close);
			const store = await openGcs(missing.url);
			await assert.rejects(() => store.getHead("chain-a"), isStoreError("storage-not-found", false));
			await store.close();

			const missingObject = await startHttpServer(
				answer(404, "No such object: classified-bucket/prefix/heads/chain-a.json - no such bucket"),
			);
			closers.push(missingObject.close);
			const objectStore = await openGcs(missingObject.url);
			assert.equal(await objectStore.getHead("chain-a"), undefined, "a missing object stays a missing object");
			await objectStore.close();

			const invalid = await startHttpServer(answer(400, "Invalid argument."));
			closers.push(invalid.close);
			const invalidStore = await openGcs(invalid.url);
			await assert.rejects(() => invalidStore.get("manifests/a.json"), isStoreError("request-rejected", false));
			assert.equal(invalid.requests.length, 1);
			await invalidStore.close();
		});
	});
});
