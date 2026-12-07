/**
 * Error classification for S3, Azure Blob Storage, and Google Cloud Storage answers: a refused request is never
 * retried as an outage, and a missing bucket or container is never read as a missing chain head.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, it, vi } from "vitest";
import {
	describeSnapshotStorageOperation,
	refusalCause,
	snapshotEndpointOrigin,
} from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import {
	dataObjectKey,
	loadOptionalCloudAuthPackage,
	openSnapshotObjectStore,
	S3_MIN_MULTIPART_PART_BYTES,
	type SnapshotCredential,
	SnapshotStoreError,
	sha256Bytes,
	validateHostCredential,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

/** The parts of a storage error a caller reads: its code, status, retry advice, words, and the cause behind them. */
function described(err: unknown) {
	assert.ok(err instanceof SnapshotStoreError, shown(err));
	const cause = err.cause as { message?: string; statusCode?: number; errorCode?: string } | undefined;
	return {
		code: err.code,
		retryable: err.retryable,
		statusCode: err.statusCode,
		operation: err.operation,
		summary: err.summary,
		hint: err.hint,
		cause: { message: cause?.message, statusCode: cause?.statusCode, errorCode: cause?.errorCode },
	};
}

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

/** The error `run` throws, which it must. */
function rejectionOf(run: () => unknown): unknown {
	try {
		run();
	} catch (err) {
		return err;
	}
	return assert.fail("expected an error");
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
					return err instanceof SnapshotStoreError
						? `${err.code} retryable=${err.retryable} status=${err.statusCode}`
						: String(err);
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

		it("explains a refused HEAD whose GET says this machine's clock is off, and only that rejection", async () => {
			for (const [status, code, expected] of [
				[403, "RequestTimeTooSkewed", "request-rejected"],
				[400, "InvalidRequest", "access-denied"],
			] as const) {
				const srv = await refusedHeadServer((_req, res) => {
					res.writeHead(status, { "content-type": "application/xml" });
					res.end(`<Error><Code>${code}</Code><Message>unused</Message></Error>`);
				});
				closers.push(srv.close);
				const store = await openS3(srv.url);
				const refusal = await rejection(() => store.head("manifests/a.json"));
				assert.ok(isStoreError(expected, false)(refusal), shown(refusal));
				if (expected === "request-rejected") {
					assert.match(
						(refusal as Error).message,
						/because this machine's clock is too far from the storage server's \(RequestTimeTooSkewed\)/u,
					);
				}
				await store.close();
			}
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

		const s3Target = '"manifests/a.json" under s3://classified-bucket/prefix';
		const s3Answer = (status: number, code: string) => async (req: IncomingMessage, res: ServerResponse) => {
			await drain(req);
			res.writeHead(status, { "content-type": "application/xml" });
			res.end(`<Error><Code>${code}</Code><Message>unused</Message></Error>`);
		};
		const s3Bodiless = (status: number) => async (req: IncomingMessage, res: ServerResponse) => {
			await drain(req);
			res.writeHead(status);
			res.end();
		};

		it("says what each refusal means, what to do, and which answer caused it", async () => {
			const cases: [string, ReturnType<typeof s3Answer>, Partial<ReturnType<typeof described>>][] = [
				[
					"a request timeout",
					s3Answer(400, "RequestTimeout"),
					{
						code: "unreachable",
						retryable: true,
						statusCode: 400,
						summary: `S3 timed out waiting for the request body while reading ${s3Target}`,
						hint: "Check the network if this keeps happening. Atomic gave up after 3 tries, waiting between them; the last one failed too.",
						cause: {
							message: "S3 answered HTTP 400 RequestTimeout",
							statusCode: 400,
							errorCode: "RequestTimeout",
						},
					},
				],
				[
					"a malformed request with a code Atomic names",
					s3Answer(400, "InvalidRequest"),
					{
						code: "request-rejected",
						retryable: false,
						statusCode: 400,
						summary: `S3 refused the request with HTTP 400 InvalidRequest while reading ${s3Target}`,
						hint: "Retrying the same request won't help. Check the storage URL and settings, or report this answer if they are correct.",
						cause: {
							message: "S3 answered HTTP 400 InvalidRequest",
							statusCode: 400,
							errorCode: "InvalidRequest",
						},
					},
				],
				[
					"a refused request with a code Atomic doesn't name",
					s3Answer(499, "CanaryCode"),
					{
						code: "request-rejected",
						statusCode: 499,
						summary: `S3 refused the request with HTTP 499 while reading ${s3Target}`,
						cause: { message: "S3 answered HTTP 499", statusCode: 499, errorCode: undefined },
					},
				],
				[
					"a request the service doesn't implement",
					s3Answer(501, "NotImplemented"),
					{
						code: "request-rejected",
						retryable: false,
						statusCode: 501,
						summary: `S3 refused the request with HTTP 501 NotImplemented while reading ${s3Target}`,
						hint: "The service or S3-compatible server does not implement this request; retrying won't help.",
					},
				],
				[
					"credentials the service doesn't know",
					s3Answer(403, "InvalidAccessKeyId"),
					{
						code: "credentials-invalid",
						retryable: false,
						summary: `S3 rejected the credentials while reading ${s3Target} (InvalidAccessKeyId)`,
					},
				],
				[
					"an HTTP 401 without a code",
					s3Bodiless(401),
					{
						code: "credentials-invalid",
						summary: `S3 rejected the credentials while reading ${s3Target} (InvalidCredentials)`,
					},
				],
				[
					"a refusal with a code",
					s3Answer(403, "AccessDenied"),
					{
						code: "access-denied",
						retryable: false,
						summary: `S3 access denied while reading ${s3Target} (AccessDenied)`,
					},
				],
				[
					"a refusal without a code",
					s3Bodiless(403),
					{ code: "access-denied", summary: `S3 access denied while reading ${s3Target} (AccessDenied)` },
				],
				[
					"a request signed too far from the server's clock",
					s3Answer(403, "RequestTimeTooSkewed"),
					{
						code: "request-rejected",
						retryable: false,
						statusCode: 403,
						summary: `S3 refused the request while reading ${s3Target} because this machine's clock is too far from the storage server's (RequestTimeTooSkewed)`,
						hint: "Set this machine's clock right or turn on its time sync (NTP), then run the command again.",
						cause: {
							message: "S3 answered HTTP 403 RequestTimeTooSkewed",
							statusCode: 403,
							errorCode: "RequestTimeTooSkewed",
						},
					},
				],
				[
					"a failed precondition",
					s3Answer(412, "PreconditionFailed"),
					{
						code: "precondition-failed",
						retryable: false,
						summary: `Precondition failed while reading ${s3Target}`,
					},
				],
				[
					"an upload the service found corrupted",
					s3Answer(400, "BadDigest"),
					{
						code: "corrupt",
						retryable: true,
						summary: `S3 rejected a request while reading ${s3Target} due to checksum mismatch (BadDigest)`,
					},
				],
			];
			for (const [what, onRequest, expected] of cases) {
				const srv = await startHttpServer(onRequest);
				closers.push(srv.close);
				const store = await openS3(srv.url);
				const refusal = described(await rejection(() => store.get("manifests/a.json")));
				for (const [field, value] of Object.entries(expected)) {
					assert.deepEqual(refusal[field as keyof typeof refusal], value, `${what}: ${field}`);
				}
				await store.close();
			}
		});

		it("says a host credential expired when S3 refuses it as unauthorized or expired, naming the answer's code", async () => {
			const openWithHostCredential = (endpoint: string) =>
				openSnapshotObjectStore({
					url: "s3://classified-bucket/prefix",
					s3: { endpoint, region: "us-east-1", forcePathStyle: true },
					credential: {
						type: "aws-session",
						accessKeyId: "AKIAIOSFODNN7EXAMPLE",
						secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
						expiresAt: "2099-01-01T00:00:00Z",
					},
					tuning: fastRetries,
				});
			for (const [onRequest, code] of [
				[s3Bodiless(401), "Unauthorized"],
				[s3Answer(403, "ExpiredToken"), "ExpiredToken"],
			] as const) {
				const srv = await startHttpServer(onRequest);
				closers.push(srv.close);
				const store = await openWithHostCredential(srv.url);
				const expired = described(await rejection(() => store.get("manifests/a.json")));
				assert.equal(expired.code, "credentials-expired", code);
				assert.equal(expired.retryable, true, code);
				assert.equal(expired.summary, `S3 host credentials expired while reading ${s3Target} (${code})`);
				await store.close();
			}
		});

		it("names a missing bucket, the way to create it, and the answer that said so", async () => {
			const srv = await startHttpServer(s3Answer(404, "NoSuchBucket"));
			closers.push(srv.close);
			const store = await openS3(srv.url);
			const missing = described(await rejection(() => store.get("manifests/a.json")));
			assert.deepEqual(missing, {
				code: "storage-not-found",
				retryable: false,
				statusCode: 404,
				operation: "get",
				summary: 'S3 bucket "classified-bucket" does not exist (or is not visible to these credentials)',
				hint: 'Check the bucket name, region, and endpoint in the storage URL, or create bucket "classified-bucket".',
				cause: { message: "S3 answered HTTP 404 NoSuchBucket", statusCode: 404, errorCode: "NoSuchBucket" },
			});
			await store.close();
		});

		it("retries a 5xx answer as an outage, and doesn't report a 3xx answer as a refused request", async () => {
			const outage = await startHttpServer(s3Answer(500, "InternalError"));
			closers.push(outage.close);
			const outageStore = await openS3(outage.url);
			await assert.rejects(() => outageStore.get("manifests/a.json"), isStoreError("unreachable", true));
			assert.equal(outage.requests.length, 3, "the first attempt and two retries");
			await outageStore.close();

			const choices = await startHttpServer(s3Answer(300, "MultipleChoices"));
			closers.push(choices.close);
			const choicesStore = await openS3(choices.url);
			const answered = await rejection(() => choicesStore.get("manifests/a.json"));
			assert.ok(answered instanceof SnapshotStoreError && answered.code !== "request-rejected", shown(answered));
			await choicesStore.close();
		});

		it("retries an HTTP 408 as a request timeout", async () => {
			const srv = await startHttpServer(async (req, res) => {
				await drain(req);
				res.writeHead(408);
				res.end();
			});
			closers.push(srv.close);
			const store = await openS3(srv.url);
			const timedOut = described(await rejection(() => store.get("manifests/a.json")));
			assert.equal(timedOut.code, "unreachable");
			assert.equal(timedOut.retryable, true);
			assert.equal(timedOut.summary, `S3 timed out waiting for the request body while reading ${s3Target}`);
			assert.equal(srv.requests.length, 3, "the first attempt and two retries");
			await store.close();
		});

		it("names s3.endpoint as an unreachable endpoint's source, and skips it when blank", async () => {
			const srv = await startHttpServer(() => undefined);
			const closedUrl = srv.url;
			await srv.close();
			const unreachable = async (endpoint: string, env: Record<string, string> = {}) => {
				const store = await openSnapshotObjectStore({
					url: "s3://classified-bucket/prefix",
					env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", ...env },
					s3: { endpoint, forcePathStyle: true },
					tuning: fastRetries,
				});
				try {
					return described(await rejection(() => store.get("manifests/a.json"))).summary;
				} finally {
					await store.close();
				}
			};
			const fromSetting = await unreachable(` ${closedUrl} `);
			assert.ok(fromSetting.startsWith(`Couldn't reach ${closedUrl} (from s3.endpoint) while`), fromSetting);
			const blankSetting = await unreachable("   ", { AWS_ENDPOINT_URL_S3: closedUrl });
			assert.ok(
				blankSetting.startsWith(`Couldn't reach ${closedUrl} (from AWS_ENDPOINT_URL_S3) while`),
				blankSetting,
			);
		});

		it("reads a chain head that exists", async () => {
			const headJson = JSON.stringify({ chainId: "chain-a", generation: 4 });
			const srv = await startHttpServer(async (req, res) => {
				await drain(req);
				const headers = {
					"content-type": "application/json",
					"content-length": String(headJson.length),
					etag: '"head-v4"',
					"last-modified": new Date().toUTCString(),
				};
				res.writeHead(200, headers);
				res.end(req.method === "HEAD" ? undefined : headJson);
			});
			closers.push(srv.close);
			const store = await openS3(srv.url);
			const state = await store.getHead("chain-a");
			assert.equal(state?.head.generation, 4);
			await store.close();
		});

		it("uploads again without a checksum header when the server refuses that header", async () => {
			const objects = new Map<string, Buffer>();
			const withChecksum: boolean[] = [];
			const srv = await startHttpServer(async (req, res) => {
				const chunks: Buffer[] = [];
				for await (const chunk of req) chunks.push(chunk as Buffer);
				const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
				if (req.method === "PUT") {
					withChecksum.push(req.headers["x-amz-checksum-sha256"] !== undefined);
					if (req.headers["x-amz-checksum-sha256"] !== undefined) {
						res.writeHead(400, { "content-type": "application/xml" });
						res.end(
							"<Error><Code>InvalidRequest</Code><Message>The x-amz-checksum-sha256 header is not supported.</Message></Error>",
						);
						return;
					}
					const body = Buffer.concat(chunks);
					objects.set(path, body);
					res.writeHead(200, { etag: `"${createHash("md5").update(body).digest("hex")}"` });
					res.end();
					return;
				}
				const body = objects.get(path);
				if (body === undefined) {
					res.writeHead(404, req.method === "HEAD" ? {} : { "content-type": "application/xml" });
					res.end(req.method === "HEAD" ? undefined : "<Error><Code>NoSuchKey</Code></Error>");
					return;
				}
				res.writeHead(200, {
					"content-length": String(body.byteLength),
					etag: `"${createHash("md5").update(body).digest("hex")}"`,
					"last-modified": new Date().toUTCString(),
				});
				res.end(req.method === "HEAD" ? undefined : body);
			});
			closers.push(srv.close);
			const store = await openS3(srv.url);
			const payload = Buffer.from("a small snapshot object");
			const sha = sha256Bytes(payload);
			const put = await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
			assert.equal(put.created, true);
			assert.deepEqual(withChecksum, [true, false]);
			await store.close();
		});

		it("names the setting an unreachable endpoint came from, ignoring blank ones, or the region without one", async () => {
			const srv = await startHttpServer(() => undefined);
			const closedUrl = srv.url;
			await srv.close();
			const unreachable = async (env: Record<string, string>, extra: Record<string, unknown> = {}) => {
				const store = await openSnapshotObjectStore({
					url: "s3://classified-bucket/prefix",
					env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", ...env },
					s3: { forcePathStyle: true },
					tuning: fastRetries,
					...extra,
				});
				try {
					return described(await rejection(() => store.get("manifests/a.json")));
				} finally {
					await store.close();
				}
			};

			const fromGeneral = await unreachable({ AWS_ENDPOINT_URL_S3: "   ", AWS_ENDPOINT_URL: ` ${closedUrl} ` });
			assert.equal(fromGeneral.code, "unreachable");
			assert.ok(
				fromGeneral.summary.startsWith(
					`Couldn't reach ${closedUrl} (from AWS_ENDPOINT_URL) while reading ${s3Target}: `,
				),
				fromGeneral.summary,
			);
			assert.equal(
				fromGeneral.hint,
				"Check that the endpoint and region are right and reachable from this machine, including proxy settings and network rules. Atomic gave up after 3 tries, waiting between them; the last one failed too.",
			);

			const fromS3 = await unreachable({
				AWS_ENDPOINT_URL_S3: ` ${closedUrl} `,
				AWS_ENDPOINT_URL: "http://127.0.0.1:9",
			});
			assert.ok(
				fromS3.summary.startsWith(`Couldn't reach ${closedUrl} (from AWS_ENDPOINT_URL_S3) while`),
				fromS3.summary,
			);

			const noEndpoint = await unreachable({ AWS_REGION: "eu-west-3" }, { proxyUrl: closedUrl });
			assert.equal(noEndpoint.code, "unreachable");
			assert.ok(
				noEndpoint.summary.startsWith(`Couldn't reach S3 in region eu-west-3 while reading ${s3Target}: `),
				noEndpoint.summary,
			);
		});

		it("reports a chain head as missing when its HEAD says so, and gives up the explaining GET when cancelled", async () => {
			const headJson = JSON.stringify({ chainId: "chain-a", generation: 1 });
			const raced = await startHttpServer(async (req, res) => {
				await drain(req);
				if (req.method === "HEAD") {
					res.writeHead(404);
					res.end();
					return;
				}
				res.writeHead(200, { "content-type": "application/json", "content-length": String(headJson.length) });
				res.end(headJson);
			});
			closers.push(raced.close);
			const racedStore = await openS3(raced.url);
			assert.equal(await racedStore.getHead("chain-a"), undefined);
			assert.deepEqual(
				raced.requests.map((r) => r.split(" ")[0]),
				["HEAD", "GET"],
			);
			await racedStore.close();

			const controller = new AbortController();
			const slow = await startHttpServer(async (req, res) => {
				await drain(req);
				if (req.method === "HEAD") {
					res.writeHead(404);
					res.end();
					return;
				}
				controller.abort();
			});
			closers.push(slow.close);
			const slowStore = await openS3(slow.url);
			const aborted = await rejection(() => slowStore.getHead("chain-a", { signal: controller.signal }));
			assert.ok(aborted instanceof SnapshotStoreError && aborted.code === "aborted", shown(aborted));
			await slowStore.close();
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
							`^${escapeRegExp(silent.url)}(?: \\(from [^)]+\\))? took longer than 100 milliseconds ${escapeRegExp(target.replace(failing.url, slow.url))}$`,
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
							`^${escapeRegExp(silent.url)}(?: \\(from [^)]+\\))? sent and received nothing for 100 milliseconds while ${escapeRegExp(target.replace(failing.url, stalled.url))}$`,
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

		it("says this machine's clock is off when Azure's AuthenticationErrorDetail says the request date is too old, on a GET and a refused HEAD", async () => {
			const skewed =
				'<?xml version="1.0" encoding="utf-8"?><Error><Code>AuthenticationFailed</Code><Message>Server failed to authenticate the request. Make sure the value of Authorization header is formed correctly including the signature.</Message><AuthenticationErrorDetail>Request date header too old: \'Mon, 07 Dec 2026 12:00:00 GMT\'</AuthenticationErrorDetail></Error>';
			const srv = await refusedHeadServer((_req, res) => {
				res.writeHead(403, { "content-type": "application/xml", "x-ms-error-code": "AuthenticationFailed" });
				res.end(skewed);
			}, "AuthenticationFailed");
			closers.push(srv.close);
			const store = await openAzure(srv.url);
			const expected = {
				code: "request-rejected",
				retryable: false,
				statusCode: 403,
				summary: `Azure Blob Storage refused the request while reading ${target} because this machine's clock is too far from the storage server's (AuthenticationFailed)`,
				hint: "Set this machine's clock right or turn on its time sync (NTP), then run the command again.",
				cause: {
					message: "Azure Blob Storage answered HTTP 403 AuthenticationFailed",
					statusCode: 403,
					errorCode: "AuthenticationFailed",
				},
			};
			const read = described(await rejection(() => store.get("manifests/a.json")));
			for (const [field, value] of Object.entries(expected)) {
				assert.deepEqual(read[field as keyof typeof read], value, `get: ${field}`);
			}
			const head = await rejection(() => store.head("manifests/a.json"));
			assert.ok(isStoreError("request-rejected", false)(head), shown(head));
			assert.doesNotMatch(
				shown(head),
				/Request date header|Server failed to authenticate/u,
				"Azure's own text stays out",
			);
			await store.close();
		});

		it("doesn't take another authentication refusal that only mentions the request date for this machine's clock", async () => {
			const srv = await startHttpServer(async (req, res) => {
				await drain(req);
				res.writeHead(403, { "content-type": "application/xml", "x-ms-error-code": "AuthenticationFailed" });
				res.end(
					'<?xml version="1.0" encoding="utf-8"?><Error><Code>AuthenticationFailed</Code><Message>Server failed to authenticate the request.</Message><AuthenticationErrorDetail>Signature did not match. String to sign used was GET Request date header too old x-ms-date.</AuthenticationErrorDetail></Error>',
				);
			});
			closers.push(srv.close);
			const store = await openAzure(srv.url);
			const refusal = await rejection(() => store.get("manifests/a.json"));
			assert.ok(isStoreError("credentials-invalid", false)(refusal), shown(refusal));
			assert.doesNotMatch(shown(refusal), /clock/u);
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

		const target = '"manifests/a.json" under az://devstoreaccount1/snapshots/prefix';

		it("says what each refusal means, what to do, and which answer caused it", async () => {
			const cases: [string, ReturnType<typeof answer>, Partial<ReturnType<typeof described>>][] = [
				[
					"a tampered SAS",
					answer(403, "AuthenticationFailed", "Signature did not match. String to sign used was x."),
					{
						code: "credentials-invalid",
						retryable: false,
						statusCode: 403,
						summary: `Azure rejected the host-supplied SAS as invalid while reading ${target}`,
						hint: "The SAS signature or fields are wrong, so refreshing the same SAS won't help; mint a new SAS for this prefix.",
						cause: {
							message: "Azure Blob Storage answered HTTP 403 AuthenticationFailed",
							statusCode: 403,
							errorCode: "AuthenticationFailed",
						},
					},
				],
				[
					"the account's firewall",
					answer(403, "AuthorizationFailure", "This request is not authorized to perform this operation."),
					{
						code: "access-denied",
						retryable: false,
						statusCode: 403,
						summary: `Azure storage account "devstoreaccount1" refused this machine's network (AuthorizationFailure) while reading ${target}`,
						cause: {
							message: "Azure Blob Storage answered HTTP 403 AuthorizationFailure",
							statusCode: 403,
							errorCode: "AuthorizationFailure",
						},
					},
				],
				[
					"a request timeout",
					answer(408, "RequestTimeout", "The request timed out."),
					{
						code: "unreachable",
						retryable: true,
						statusCode: 408,
						summary: `Azure Blob Storage timed out waiting for the request while reading ${target}`,
						hint: "Check the network if this keeps happening. Atomic gave up after 3 tries, waiting between them; the last one failed too.",
						cause: {
							message: "Azure Blob Storage answered HTTP 408 RequestTimeout",
							statusCode: 408,
							errorCode: "RequestTimeout",
						},
					},
				],
				[
					"a malformed request with a code Atomic names",
					answer(400, "InvalidQueryParameterValue", "Value for one of the query parameters is not valid."),
					{
						code: "request-rejected",
						retryable: false,
						statusCode: 400,
						summary: `Azure Blob Storage refused the request with HTTP 400 InvalidQueryParameterValue while reading ${target}`,
						hint: "Retrying the same request won't help. Check the storage URL and settings, or report this answer if they are correct.",
						cause: {
							message: "Azure Blob Storage answered HTTP 400 InvalidQueryParameterValue",
							statusCode: 400,
							errorCode: "InvalidQueryParameterValue",
						},
					},
				],
				[
					"a refused request with a code Atomic doesn't name",
					answer(499, "CanaryCode", "unused"),
					{
						code: "request-rejected",
						retryable: false,
						statusCode: 499,
						summary: `Azure Blob Storage refused the request with HTTP 499 while reading ${target}`,
						cause: { message: "Azure Blob Storage answered HTTP 499", statusCode: 499, errorCode: undefined },
					},
				],
				[
					"a request the service doesn't implement",
					answer(501, "NotImplemented", "unused"),
					{
						code: "request-rejected",
						retryable: false,
						statusCode: 501,
						summary: `Azure Blob Storage refused the request with HTTP 501 NotImplemented while reading ${target}`,
						hint: "The service does not implement this request; retrying won't help.",
					},
				],
			];
			for (const [what, onRequest, expected] of cases) {
				const srv = await startHttpServer(onRequest);
				closers.push(srv.close);
				const store = await openAzure(srv.url);
				const refusal = described(await rejection(() => store.get("manifests/a.json")));
				for (const [field, value] of Object.entries(expected)) {
					assert.deepEqual(refusal[field as keyof typeof refusal], value, `${what}: ${field}`);
				}
				await store.close();
			}
		});

		it("names a missing container, the way to create it, and the answer that said so", async () => {
			const srv = await startHttpServer(answer(404, "ContainerNotFound", "The specified container does not exist."));
			closers.push(srv.close);
			const store = await openAzure(srv.url);
			const missing = described(await rejection(() => store.getHead("chain-a")));
			assert.equal(missing.code, "storage-not-found");
			assert.equal(
				missing.hint,
				'Check the account and container names in the storage URL, or create container "snapshots" in storage account "devstoreaccount1".',
			);
			assert.deepEqual(missing.cause, {
				message: "Azure Blob Storage answered HTTP 404 ContainerNotFound",
				statusCode: 404,
				errorCode: "ContainerNotFound",
			});
			await store.close();
		});

		it("says which refusal a 403 is from its code, and never reads that code on another status as a firewall", async () => {
			const permissions = await startHttpServer(
				answer(403, "AuthorizationPermissionMismatch", "This request is not authorized to perform this operation."),
			);
			closers.push(permissions.close);
			const permissionsStore = await openAzure(permissions.url);
			const refused = described(await rejection(() => permissionsStore.get("manifests/a.json")));
			assert.equal(refused.code, "access-denied");
			assert.equal(refused.summary, `The snapshot credential was refused while reading ${target}`);
			assert.equal(
				refused.hint,
				"The credential is not expired, so check that its prefix scope and permissions match snapshots.storage.",
			);
			await permissionsStore.close();

			const notAFirewall = await startHttpServer(answer(400, "AuthorizationFailure", "unused"));
			closers.push(notAFirewall.close);
			const notAFirewallStore = await openAzure(notAFirewall.url);
			await assert.rejects(() => notAFirewallStore.get("manifests/a.json"), isStoreError("request-rejected", false));
			await notAFirewallStore.close();
		});

		it("says which refusals are about the credential, and names a corrupted upload and a stale block list", async () => {
			const openWithKey = (endpoint: string) =>
				openSnapshotObjectStore({
					url: "az://devstoreaccount1/snapshots/prefix",
					azure: { endpoint },
					env: {
						AZURE_STORAGE_CONNECTION_STRING: `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${Buffer.from("not a real key").toString("base64")};BlobEndpoint=${endpoint}`,
					},
					tuning: fastRetries,
				});
			const bodiless = (status: number) => async (req: IncomingMessage, res: ServerResponse) => {
				await drain(req);
				res.writeHead(status);
				res.end();
			};
			const cases: [
				string,
				(req: IncomingMessage, res: ServerResponse) => Promise<void>,
				typeof openAzure,
				Partial<ReturnType<typeof described>>,
			][] = [
				[
					"an expired host SAS",
					answer(401, "NoAuthenticationInformation", "unused"),
					openAzure,
					{
						code: "credentials-expired",
						retryable: true,
						summary: `Azure authentication failed while reading ${target}`,
					},
				],
				[
					"a refusal of the account key with a code",
					answer(403, "AuthorizationPermissionMismatch", "unused"),
					openWithKey,
					{
						code: "access-denied",
						summary: `Azure access denied while reading ${target} (AuthorizationPermissionMismatch)`,
					},
				],
				[
					"a refusal of the account key without a code",
					bodiless(403),
					openWithKey,
					{ code: "access-denied", summary: `Azure access denied while reading ${target} (AuthorizationFailure)` },
				],
				[
					"a failed condition",
					answer(412, "ConditionNotMet", "unused"),
					openAzure,
					{
						code: "precondition-failed",
						retryable: false,
						summary: `Precondition failed while reading ${target}`,
					},
				],
				[
					"an upload the service found corrupted",
					answer(400, "Md5Mismatch", "unused"),
					openAzure,
					{
						code: "corrupt",
						retryable: true,
						summary: `Azure rejected a request while reading ${target} due to Content-MD5 mismatch`,
					},
				],
				[
					"a block list left by another writer",
					answer(400, "InvalidBlockList", "unused"),
					openAzure,
					{
						code: "corrupt",
						retryable: false,
						summary: `Azure rejected a request while reading ${target} (InvalidBlockList: incompatible uncommitted block list)`,
					},
				],
			];
			for (const [what, onRequest, open, expected] of cases) {
				const srv = await startHttpServer(onRequest);
				closers.push(srv.close);
				const store = await open(srv.url);
				const refusal = described(await rejection(() => store.get("manifests/a.json")));
				for (const [field, value] of Object.entries(expected)) {
					assert.deepEqual(refusal[field as keyof typeof refusal], value, `${what}: ${field}`);
				}
				await store.close();
			}
		});

		it("never reports a signature refusal as a bad host SAS when no host credential is in use", async () => {
			const srv = await startHttpServer(answer(403, "AuthenticationFailed", "Signature did not match."));
			closers.push(srv.close);
			const store = await openSnapshotObjectStore({
				url: "az://devstoreaccount1/snapshots/prefix",
				azure: { endpoint: srv.url },
				env: {
					AZURE_STORAGE_CONNECTION_STRING: `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${Buffer.from("not a real key").toString("base64")};BlobEndpoint=${srv.url}`,
				},
				tuning: fastRetries,
			});
			await assert.rejects(() => store.get("manifests/a.json"), isStoreError("access-denied", false));
			await store.close();
		});

		it("treats a 401 as an expired SAS, and another code's signature text as a refusal, never as a bad SAS", async () => {
			const unauthorized = await startHttpServer(answer(401, "AuthenticationFailed", "Signature did not match."));
			closers.push(unauthorized.close);
			const unauthorizedStore = await openAzure(unauthorized.url);
			const expired = await rejection(() => unauthorizedStore.get("manifests/a.json"));
			assert.ok(expired instanceof SnapshotStoreError && expired.code === "credentials-expired", shown(expired));
			await unauthorizedStore.close();

			const mismatch = await startHttpServer(
				answer(403, "AuthorizationPermissionMismatch", "Signature did not match the permission it needs."),
			);
			closers.push(mismatch.close);
			const mismatchStore = await openAzure(mismatch.url);
			await assert.rejects(() => mismatchStore.get("manifests/a.json"), isStoreError("access-denied", false));
			await mismatchStore.close();
		});

		it("retries a 5xx answer as an outage, and doesn't report a 3xx answer as a refused request", async () => {
			const outage = await startHttpServer(answer(500, "InternalError", "unused"));
			closers.push(outage.close);
			const outageStore = await openAzure(outage.url);
			await assert.rejects(() => outageStore.get("manifests/a.json"), isStoreError("unreachable", true));
			assert.equal(outage.requests.length, 3, "the first attempt and two retries");
			await outageStore.close();

			const choices = await startHttpServer(answer(300, "MultipleChoices", "unused"));
			closers.push(choices.close);
			const choicesStore = await openAzure(choices.url);
			const answered = await rejection(() => choicesStore.get("manifests/a.json"));
			assert.ok(answered instanceof SnapshotStoreError && answered.code !== "request-rejected", shown(answered));
			await choicesStore.close();
		});

		it("names the endpoint it couldn't reach and what to check", async () => {
			const srv = await startHttpServer(() => undefined);
			const closedUrl = srv.url;
			await srv.close();
			const store = await openAzure(closedUrl);
			const unreachable = described(await rejection(() => store.get("manifests/a.json")));
			assert.equal(unreachable.code, "unreachable");
			assert.ok(
				unreachable.summary.startsWith(`Couldn't reach ${closedUrl} while reading ${target}: `),
				unreachable.summary,
			);
			assert.equal(
				unreachable.hint,
				"Check that the endpoint is right and reachable from this machine, including proxy settings and the storage account's network rules. Atomic gave up after 3 tries, waiting between them; the last one failed too.",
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

		const target = '"manifests/a.json" under gs://classified-bucket/prefix';

		it("says what each refusal means, what to do, and which answer caused it", async () => {
			const cases: [string, ReturnType<typeof answer>, Partial<ReturnType<typeof described>>][] = [
				[
					"a request timeout",
					answer(408, "Request Timeout"),
					{
						code: "unreachable",
						retryable: true,
						statusCode: 408,
						summary: `GCS timed out waiting for the request while reading ${target}`,
						hint: "Check the network if this keeps happening. Atomic gave up after 3 tries, waiting between them; the last one failed too.",
						cause: { message: "GCS answered HTTP 408", statusCode: 408, errorCode: undefined },
					},
				],
				[
					"a malformed request",
					answer(400, "Invalid argument."),
					{
						code: "request-rejected",
						retryable: false,
						statusCode: 400,
						summary: `GCS refused the request with HTTP 400 while reading ${target}`,
						hint: "Retrying the same request won't help. Check the storage URL and settings, or report this answer if they are correct.",
						cause: { message: "GCS answered HTTP 400", statusCode: 400, errorCode: undefined },
					},
				],
				[
					"a request the service doesn't implement",
					answer(501, "Not Implemented"),
					{
						code: "request-rejected",
						retryable: false,
						statusCode: 501,
						summary: `GCS refused the request with HTTP 501 while reading ${target}`,
						hint: "The service or emulator does not implement this request; retrying won't help.",
						cause: { message: "GCS answered HTTP 501", statusCode: 501, errorCode: undefined },
					},
				],
			];
			for (const [what, onRequest, expected] of cases) {
				const srv = await startHttpServer(onRequest);
				closers.push(srv.close);
				const store = await openGcs(srv.url);
				const refusal = described(await rejection(() => store.get("manifests/a.json")));
				for (const [field, value] of Object.entries(expected)) {
					assert.deepEqual(refusal[field as keyof typeof refusal], value, `${what}: ${field}`);
				}
				await store.close();
			}
		});

		it("reads a missing bucket with or without the final period and around stray spaces", async () => {
			for (const message of ["The specified bucket does not exist", "  Bucket not found  "]) {
				const srv = await startHttpServer(answer(404, message));
				closers.push(srv.close);
				const store = await openGcs(srv.url);
				await assert.rejects(() => store.getHead("chain-a"), isStoreError("storage-not-found", false), message);
				await store.close();
			}
		});

		it("reads only a 404 whose whole message names the bucket as a missing bucket", async () => {
			for (const message of ["The object's bucket not found", "Bucket not found: or so the cache says"]) {
				const srv = await startHttpServer(answer(404, message));
				closers.push(srv.close);
				const store = await openGcs(srv.url);
				assert.equal(await store.getHead("chain-a"), undefined, message);
				await store.close();
			}
			const malformed = await startHttpServer(answer(400, "Bucket not found"));
			closers.push(malformed.close);
			const malformedStore = await openGcs(malformed.url);
			await assert.rejects(() => malformedStore.get("manifests/a.json"), isStoreError("request-rejected", false));
			await malformedStore.close();
		});

		it("names a missing bucket, the way to create it, and the answer that said so", async () => {
			const srv = await startHttpServer(answer(404, "The specified bucket does not exist."));
			closers.push(srv.close);
			const store = await openGcs(srv.url);
			const missing = described(await rejection(() => store.get("manifests/a.json")));
			assert.deepEqual(missing, {
				code: "storage-not-found",
				retryable: false,
				statusCode: 404,
				operation: "get",
				summary: 'GCS bucket "classified-bucket" does not exist (or is not visible to these credentials)',
				hint: 'Check the bucket name in the storage URL, or create bucket "classified-bucket".',
				cause: { message: "GCS answered HTTP 404", statusCode: 404, errorCode: undefined },
			});
			await store.close();
		});

		it("says which refusals are about the credential, and that an object changed under a read", async () => {
			const openAnonymous = (endpoint: string) =>
				openSnapshotObjectStore({ url: "gs://classified-bucket/prefix", gcs: { endpoint }, tuning: fastRetries });
			const cases: [string, ReturnType<typeof answer>, typeof openGcs, Partial<ReturnType<typeof described>>][] = [
				[
					"an expired host credential",
					answer(401, "Invalid Credentials"),
					openGcs,
					{
						code: "credentials-expired",
						retryable: true,
						summary: `GCS authentication failed while reading ${target}`,
					},
				],
				[
					"a refusal of an unexpired host credential",
					answer(403, "Forbidden"),
					openGcs,
					{
						code: "access-denied",
						retryable: false,
						summary: `The snapshot credential was refused while reading ${target}`,
					},
				],
				[
					"a refusal without a host credential",
					answer(403, "Forbidden"),
					openAnonymous,
					{ code: "access-denied", retryable: false, summary: `GCS access denied while reading ${target}` },
				],
				[
					"a failed precondition",
					answer(412, "Precondition Failed"),
					openGcs,
					{
						code: "precondition-failed",
						retryable: false,
						summary: `Precondition failed while reading ${target}`,
					},
				],
			];
			for (const [what, onRequest, open, expected] of cases) {
				const srv = await startHttpServer(onRequest);
				closers.push(srv.close);
				const store = await open(srv.url);
				const refusal = described(await rejection(() => store.get("manifests/a.json")));
				for (const [field, value] of Object.entries(expected)) {
					assert.deepEqual(refusal[field as keyof typeof refusal], value, `${what}: ${field}`);
				}
				await store.close();
			}
		});

		it("retries a 5xx answer as an outage, and doesn't report a 3xx answer as a refused request", async () => {
			const outage = await startHttpServer(answer(500, "Internal error"));
			closers.push(outage.close);
			const outageStore = await openGcs(outage.url);
			await assert.rejects(() => outageStore.get("manifests/a.json"), isStoreError("unreachable", true));
			assert.equal(outage.requests.length, 3, "the first attempt and two retries");
			await outageStore.close();

			const choices = await startHttpServer(answer(300, "Multiple Choices"));
			closers.push(choices.close);
			const choicesStore = await openGcs(choices.url);
			const answered = await rejection(() => choicesStore.get("manifests/a.json"));
			assert.ok(answered instanceof SnapshotStoreError && answered.code !== "request-rejected", shown(answered));
			await choicesStore.close();
		});

		it("names the endpoint it couldn't reach and what to check", async () => {
			const srv = await startHttpServer(() => undefined);
			const closedUrl = srv.url;
			await srv.close();
			const store = await openGcs(closedUrl);
			const unreachable = described(await rejection(() => store.get("manifests/a.json")));
			assert.equal(unreachable.code, "unreachable");
			assert.ok(
				unreachable.summary.startsWith(`Couldn't reach ${closedUrl} while reading ${target}: `),
				unreachable.summary,
			);
			assert.equal(
				unreachable.hint,
				"Check that the endpoint is right and reachable from this machine, including proxy settings and network rules. Atomic gave up after 3 tries, waiting between them; the last one failed too.",
			);
			await store.close();
		});
	});

	describe("credentials and messages every service shares", () => {
		it("refuses a SAS without a signature with what is wrong and an example of a usable one", () => {
			const refusal = described(
				rejectionOf(() =>
					validateHostCredential({ type: "azure-sas", sas: "sv=2025-01-05&sr=d" }, "azure", "az://acct/c/p"),
				),
			);
			assert.equal(refusal.code, "credentials-invalid");
			assert.equal(
				refusal.summary,
				'Host snapshot credential (azure-sas) holds no usable SAS: it has no "sig" parameter',
			);
			assert.equal(
				refusal.hint,
				'Write the whole SAS query string that Azure returned, with its sig parameter, for example "sv=...&se=...&sr=...&sp=...&sig=...".',
			);
		});

		it("keeps the earlier of a SAS's own expiry and the credential file's", () => {
			const fileFirst = validateHostCredential(
				{
					type: "azure-sas",
					sas: "sv=2025-01-05&se=2099-01-01T00%3A00%3A00Z&sig=OK",
					expiresAt: "2030-01-01T00:00:00Z",
				},
				"azure",
				"az://acct/c/p",
			);
			assert.equal(fileFirst.expiresAtMs, Date.parse("2030-01-01T00:00:00Z"));
			assert.equal((fileFirst.credential as { expiresAt?: string }).expiresAt, "2030-01-01T00:00:00.000Z");

			const sasFirst = validateHostCredential(
				{
					type: "azure-sas",
					sas: "sv=2025-01-05&se=2030-01-01T00%3A00%3A00Z&sig=OK",
					expiresAt: "2099-01-01T00:00:00Z",
				},
				"azure",
				"az://acct/c/p",
			);
			assert.equal(sasFirst.expiresAtMs, Date.parse("2030-01-01T00:00:00Z"));
		});

		it("says a sign-in package that is installed but fails to load must be reinstalled, naming the command", async () => {
			const dir = await mkdtemp(join(tmpdir(), "atomic-sign-in-"));
			try {
				const pkg = join(dir, "node_modules", "@azure", "identity");
				await mkdir(pkg, { recursive: true });
				await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "@azure/identity", main: "index.js" }));
				await writeFile(join(pkg, "index.js"), 'throw new Error("broken install");');
				const refusal = described(
					await rejection(() => loadOptionalCloudAuthPackage("azure", "az://acct/c/p", [dir])),
				);
				assert.equal(refusal.code, "credentials-missing");
				assert.equal(
					refusal.summary,
					"The Azure sign-in package @azure/identity is installed but failed to load (broken install)",
				);
				assert.equal(
					refusal.hint,
					"Reinstall it with `atomic install npm:@azure/identity@4.14.1` (or `npm install @azure/identity@4.14.1` in an SDK project). See https://docs.bastani.ai/worktree-snapshots/cloud-storage",
				);
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		});

		it("builds a refusal's cause from the status and a known code only, and names unknown operations and endpoints plainly", () => {
			assert.equal(refusalCause("S3", undefined, undefined).message, "S3 answered HTTP error");
			assert.equal(refusalCause("S3", 400, "CanaryCode").message, "S3 answered HTTP 400");
			assert.equal(refusalCause("S3", 400, "InvalidRequest").message, "S3 answered HTTP 400 InvalidRequest");
			assert.equal(describeSnapshotStorageOperation("someFutureOperation"), "accessing storage");
			assert.equal(snapshotEndpointOrigin("not a url"), "the configured endpoint");
			assert.equal(snapshotEndpointOrigin("https://user:pw@example.test:8443/a?b=c"), "https://example.test:8443");
		});

		it("names every storage operation in plain words in its messages", () => {
			const words: Readonly<Record<string, string>> = {
				writeProbe: "writing the test object",
				readProbe: "reading the test object",
				get: "reading",
				getRange: "reading",
				getToFile: "reading",
				head: "checking",
				putIfAbsent: "uploading",
				putConditional: "uploading",
				createMultipartUpload: "uploading",
				uploadPart: "uploading",
				completeMultipartUpload: "uploading",
				listParts: "uploading",
				stageBlock: "uploading",
				commitBlockList: "uploading",
				createResumableUpload: "uploading",
				list: "listing",
				listPage: "listing",
				delete: "deleting",
				deleteMany: "deleting",
				touch: "re-stamping",
				getHead: "reading the chain head",
				compareAndSwapHead: "updating the chain head",
				collectGarbage: "collecting garbage",
				publishSnapshot: "saving a snapshot",
			};
			for (const [operation, phrase] of Object.entries(words)) {
				assert.equal(describeSnapshotStorageOperation(operation), phrase, operation);
			}
		});

		it("shows each service code that names why a request was refused, and no other", () => {
			const named = [
				"AuthenticationFailed",
				"AuthorizationFailure",
				"AuthorizationPermissionMismatch",
				"ContainerNotFound",
				"NoSuchBucket",
				"RequestTimeout",
				"BadRequest",
				"EntityTooLarge",
				"EntityTooSmall",
				"FeatureVersionMismatch",
				"InvalidArgument",
				"InvalidBlobTier",
				"InvalidBucketName",
				"InvalidHeaderValue",
				"InvalidInput",
				"InvalidObjectState",
				"InvalidPart",
				"InvalidPartOrder",
				"InvalidQueryParameterValue",
				"InvalidRange",
				"InvalidRequest",
				"InvalidResourceName",
				"InvalidUri",
				"KeyTooLongError",
				"MalformedXML",
				"MethodNotAllowed",
				"MissingContentLength",
				"MissingRequiredHeader",
				"NotImplemented",
				"OutOfRangeInput",
				"UnsupportedHeader",
				"UnsupportedHttpVerb",
				"UnsupportedQueryParameter",
			];
			for (const code of named) {
				const cause = refusalCause("Azure Blob Storage", 400, code) as Error & { errorCode?: string };
				assert.equal(cause.message, `Azure Blob Storage answered HTTP 400 ${code}`, code);
				assert.equal(cause.errorCode, code);
			}
			for (const code of ["", "InternalError", "authenticationfailed", "CanaryCode"]) {
				const cause = refusalCause("S3", 400, code) as Error & { errorCode?: string };
				assert.equal(cause.message, "S3 answered HTTP 400", code);
				assert.equal(cause.errorCode, undefined, code);
			}
		});
	});
});

describe("a refusal for this machine's clock while a host credential expires", () => {
	it.each(["S3", "Azure"] as const)(
		"%s's clock refusal stands, with the credential read once, though the credential's expiry passed during the request",
		async (service) => {
			const azure = service === "Azure";
			const expiresAt = "2030-01-01T00:00:00Z";
			const expiry = Date.parse(expiresAt);
			let now = expiry - 10 * 60_000;
			let requests = 0;
			const srv = await startHttpServer(async (req, res) => {
				await drain(req);
				requests += 1;
				now = expiry + 1;
				res.writeHead(
					403,
					azure
						? { "x-ms-error-code": "AuthenticationFailed", "content-type": "application/xml" }
						: { "content-type": "application/xml" },
				);
				res.end(
					azure
						? "<Error><Code>AuthenticationFailed</Code><Message>Server failed to authenticate the request.</Message><AuthenticationErrorDetail>Request date header too old</AuthenticationErrorDetail></Error>"
						: "<Error><Code>RequestTimeTooSkewed</Code><Message>The difference between the request time and the current time is too large.</Message></Error>",
				);
			});
			const credential = vi.fn(
				async (): Promise<SnapshotCredential> =>
					azure
						? { type: "azure-sas", sas: "sv=2025-01-05&se=2030-01-01T00%3A00%3A00Z&sp=rcw&sig=OK", expiresAt }
						: { type: "aws-session", accessKeyId: "testkey", secretAccessKey: "testsecret", expiresAt },
			);
			let refusal: unknown;
			const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
			try {
				const store = azure
					? await openSnapshotObjectStore({
							url: "az://devstoreaccount1/snapshots/prefix",
							azure: { endpoint: srv.url },
							credential,
						})
					: await openSnapshotObjectStore({
							url: "s3://classified-bucket/prefix",
							s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
							credential,
						});
				try {
					refusal = await rejection(() => store.get("manifests/a.json"));
				} finally {
					await store.close();
				}
			} finally {
				// The clock is global: it goes back even when opening or closing the store fails.
				clock.mockRestore();
				await srv.close();
			}
			assert.ok(isStoreError("request-rejected", false)(refusal), shown(refusal));
			assert.match(
				(refusal as SnapshotStoreError).summary,
				/this machine's clock is too far from the storage server's/u,
			);
			assert.equal(requests, 1);
			assert.equal(credential.mock.calls.length, 1);
		},
	);
	it("still rereads a host SAS on an Azure 401 whose detail mentions the request date, which is not a clock refusal", async () => {
		let requests = 0;
		const srv = await startHttpServer(async (req, res) => {
			await drain(req);
			requests += 1;
			if (requests === 1) {
				res.writeHead(401, { "x-ms-error-code": "AuthenticationFailed", "content-type": "application/xml" });
				res.end(
					"<Error><Code>AuthenticationFailed</Code><Message>Server failed to authenticate the request.</Message><AuthenticationErrorDetail>Request date header too old</AuthenticationErrorDetail></Error>",
				);
				return;
			}
			res.writeHead(200);
			res.end("ok");
		});
		const credential = vi.fn(
			async (): Promise<SnapshotCredential> => ({
				type: "azure-sas",
				sas: "sv=2025-01-05&se=2099-01-01T00%3A00%3A00Z&sp=rcw&sig=OK",
				expiresAt: "2099-01-01T00:00:00Z",
			}),
		);
		try {
			const store = await openSnapshotObjectStore({
				url: "az://devstoreaccount1/snapshots/prefix",
				azure: { endpoint: srv.url },
				credential,
			});
			try {
				assert.equal(new TextDecoder().decode(await store.get("manifests/a.json")), "ok");
			} finally {
				await store.close();
			}
		} finally {
			await srv.close();
		}
		assert.equal(requests, 2);
		assert.equal(credential.mock.calls.length, 2);
	});
});
