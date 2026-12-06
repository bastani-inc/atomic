/**
 * Fault-injection, resumed-multipart, credential-rotation, and tenant-isolation tests
 * against real local HTTP mock servers speaking Azure Blob, S3, and GCS wire protocols.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import {
	createServer,
	request as httpRequest,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	dataObjectKey,
	manifestObjectKey,
	openSnapshotObjectStore,
	probeSnapshotStorage,
	publishSnapshot,
	S3_MIN_MULTIPART_PART_BYTES,
	SnapshotConfigError,
	SnapshotStoreError,
	sha256Bytes,
	verifyFileIntegrity,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	AZURITE_ACCOUNT_NAME,
	azuriteCommitRawBlockList,
	azuritePutRawBlob,
	azuriteStageRawBlock,
	enableMinioBucketKmsDefault,
	ensureAzuriteContainer,
	ensureMinioBucket,
	generateAzuriteContainerSas,
	presignMinioRequestForTest,
} from "../helpers/snapshot-emulator-admin.js";

async function readBody(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

async function startHttpServer(
	handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
	const server: Server = createServer((req, res) => {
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
		close: () =>
			new Promise<void>((resolve, reject) => {
				server.closeAllConnections?.();
				server.close((err) => (err ? reject(err) : resolve()));
			}),
	};
}

interface KmsChecksumS3Object {
	data: Buffer;
	etag: string;
	sha256: string;
	checksumSha256?: string;
}

interface KmsChecksumS3Server {
	readonly url: string;
	readonly close: () => Promise<void>;
	readonly objects: Map<string, KmsChecksumS3Object>;
	readonly counts: {
		creates: number;
		createsWithChecksum: number;
		uploadParts: number;
		partsWithChecksum: number;
		singlePuts: number;
		singlePutsWithoutChecksum: number;
		gets: number;
	};
}

interface KmsChecksumS3Options {
	/** Whether UploadPart echoes `x-amz-checksum-sha256` in its response. */
	readonly echoPartChecksum: boolean;
	/** A value UploadPart echoes in place of the part's real checksum. */
	readonly echoedPartChecksumOverride?: string;
	/** `unsupported`: UploadPart answers a checksum header with HTTP 400 saying the header is not supported. */
	readonly partChecksumHeader?: "validate" | "unsupported";
	/**
	 * `invalid`: a single-part PUT answers a checksum header with HTTP 400 InvalidRequest; `bad-digest`: with BadDigest
	 * whose message also says "unsupported".
	 */
	readonly singlePutChecksumHeader?: "validate" | "invalid" | "bad-digest" | "not-implemented-mismatch";
	/** Whether GET responses leave out the ETag header. */
	readonly omitGetEtag?: boolean;
	/** Runs when CompleteMultipartUpload arrives; a returned string is sent as the HTTP 200 body instead. */
	readonly onComplete?: (path: string) => string | undefined;
}

function compositeSha256(data: Uint8Array, partBytes: number): string {
	const composite = createHash("sha256");
	let parts = 0;
	for (let offset = 0; offset < data.byteLength; offset += partBytes) {
		composite.update(
			createHash("sha256")
				.update(data.subarray(offset, offset + partBytes))
				.digest(),
		);
		parts += 1;
	}
	return `${composite.digest("base64")}-${parts}`;
}

/** S3 mock with an SSE-KMS bucket default that validates SHA-256 checksums like AWS. */
async function startKmsChecksumS3Server(options: KmsChecksumS3Options): Promise<KmsChecksumS3Server> {
	const objects = new Map<string, KmsChecksumS3Object>();
	const uploads = new Map<
		string,
		{ checksum: boolean; parts: Map<number, { data: Buffer; checksumSha256?: string }> }
	>();
	const counts = {
		creates: 0,
		createsWithChecksum: 0,
		uploadParts: 0,
		partsWithChecksum: 0,
		singlePuts: 0,
		singlePutsWithoutChecksum: 0,
		gets: 0,
	};
	let seq = 0;
	const kmsEtag = (seed: string) => `"${createHash("md5").update(`kms-${seed}-${++seq}`).digest("hex")}"`;
	const xmlError = (res: ServerResponse, status: number, code: string, message: string) => {
		res.writeHead(status, { "content-type": "application/xml" });
		res.end(`<Error><Code>${code}</Code><Message>${message}</Message></Error>`);
	};

	const srv = await startHttpServer(async (req, res) => {
		const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
		const path = parsed.pathname;
		const uploadId = parsed.searchParams.get("uploadId");
		const kmsHeaders = { "x-amz-server-side-encryption": "aws:kms", date: new Date().toUTCString() };
		const sentChecksum = req.headers["x-amz-checksum-sha256"];
		if (req.method === "POST" && parsed.searchParams.has("uploads")) {
			await readBody(req);
			const checksum = req.headers["x-amz-checksum-algorithm"] === "SHA256";
			counts.creates += 1;
			if (checksum) counts.createsWithChecksum += 1;
			const id = `kms-checksum-up-${++seq}`;
			uploads.set(id, { checksum, parts: new Map() });
			res.writeHead(200, { "content-type": "application/xml", ...kmsHeaders });
			res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
			return;
		}
		if (req.method === "PUT" && uploadId !== null) {
			counts.uploadParts += 1;
			const body = await readBody(req);
			const upload = uploads.get(uploadId);
			if (!upload) return xmlError(res, 404, "NoSuchUpload", "The specified upload does not exist.");
			if (typeof sentChecksum === "string") {
				counts.partsWithChecksum += 1;
				if (options.partChecksumHeader === "unsupported") {
					return xmlError(res, 400, "InvalidArgument", "The x-amz-checksum-sha256 header is not supported.");
				}
			} else if (upload.checksum) {
				return xmlError(
					res,
					400,
					"InvalidRequest",
					"Checksum Type mismatch occurred, expected checksum Type: sha256, actual checksum Type: null",
				);
			}
			const actual = createHash("sha256").update(body).digest("base64");
			if (typeof sentChecksum === "string" && sentChecksum !== actual) {
				return xmlError(res, 400, "BadDigest", "The SHA256 you specified did not match the calculated checksum.");
			}
			const partNumber = Number(parsed.searchParams.get("partNumber"));
			const checksumSha256 = typeof sentChecksum === "string" ? actual : undefined;
			upload.parts.set(partNumber, { data: body, checksumSha256 });
			res.writeHead(200, {
				etag: kmsEtag(`part-${partNumber}`),
				...(checksumSha256 && options.echoPartChecksum
					? { "x-amz-checksum-sha256": options.echoedPartChecksumOverride ?? checksumSha256 }
					: {}),
				...kmsHeaders,
			});
			res.end();
			return;
		}
		if (req.method === "POST" && uploadId !== null) {
			const completeXml = (await readBody(req)).toString("utf8");
			const upload = uploads.get(uploadId);
			if (!upload) return xmlError(res, 404, "NoSuchUpload", "The specified upload does not exist.");
			const replacement = options.onComplete?.(path);
			if (replacement !== undefined) {
				res.writeHead(200, { "content-type": "application/xml", ...kmsHeaders });
				res.end(replacement);
				return;
			}
			const sorted = [...upload.parts.entries()].sort((a, b) => a[0] - b[0]);
			for (const [partNumber, part] of sorted) {
				if (part.checksumSha256 === undefined) continue;
				const listed = completeXml.match(
					new RegExp(`<PartNumber>${partNumber}</PartNumber>.*?<ChecksumSHA256>([^<]*)</ChecksumSHA256>`, "u"),
				)?.[1];
				if (listed !== part.checksumSha256) {
					return xmlError(
						res,
						400,
						"InvalidPart",
						`The complete request must include the checksum for each part. It was missing for part ${partNumber}.`,
					);
				}
			}
			const data = Buffer.concat(sorted.map(([, part]) => part.data));
			const composite = createHash("sha256");
			for (const [, part] of sorted) composite.update(Buffer.from(part.checksumSha256 ?? "", "base64"));
			const checksumSha256 = sorted.every(([, part]) => part.checksumSha256 !== undefined)
				? `${composite.digest("base64")}-${sorted.length}`
				: undefined;
			const etag = kmsEtag(`object-${uploadId}`).replace(/"$/u, `-${sorted.length}"`);
			objects.set(path, { data, etag, sha256: sha256Bytes(new Uint8Array(data)), checksumSha256 });
			uploads.delete(uploadId);
			res.writeHead(200, { "content-type": "application/xml", etag, ...kmsHeaders });
			res.end(
				`<CompleteMultipartUploadResult><ETag>${etag}</ETag>${checksumSha256 ? `<ChecksumSHA256>${checksumSha256}</ChecksumSHA256>` : ""}</CompleteMultipartUploadResult>`,
			);
			return;
		}
		if (req.method === "DELETE" && uploadId !== null) {
			uploads.delete(uploadId);
			res.writeHead(204);
			res.end();
			return;
		}
		if (req.method === "PUT") {
			counts.singlePuts += 1;
			const body = await readBody(req);
			if (typeof sentChecksum !== "string") {
				counts.singlePutsWithoutChecksum += 1;
			} else if (options.singlePutChecksumHeader === "invalid") {
				return xmlError(res, 400, "InvalidRequest", "Value for x-amz-checksum-sha256 header is invalid.");
			} else if (options.singlePutChecksumHeader === "bad-digest") {
				return xmlError(res, 400, "BadDigest", "The checksum you sent is unsupported for this content.");
			} else if (options.singlePutChecksumHeader === "not-implemented-mismatch") {
				return xmlError(
					res,
					501,
					"NotImplemented",
					"The x-amz-checksum-sha256 you sent does not match the payload.",
				);
			}
			const etag = kmsEtag("single");
			objects.set(path, {
				data: body,
				etag,
				sha256: String(req.headers["x-amz-meta-sha256"] ?? ""),
				...(typeof sentChecksum === "string"
					? { checksumSha256: createHash("sha256").update(body).digest("base64") }
					: {}),
			});
			res.writeHead(200, { etag, ...kmsHeaders });
			res.end();
			return;
		}
		if (req.method === "HEAD" || req.method === "GET") {
			const obj = objects.get(path);
			if (!obj) {
				res.writeHead(404, { "content-type": "application/xml" });
				res.end(req.method === "GET" ? "<Error><Code>NoSuchKey</Code></Error>" : undefined);
				return;
			}
			res.writeHead(200, {
				"content-length": String(obj.data.byteLength),
				...(req.method === "GET" && options.omitGetEtag ? {} : { etag: obj.etag }),
				"x-amz-meta-sha256": obj.sha256,
				...(obj.checksumSha256 ? { "x-amz-checksum-sha256": obj.checksumSha256 } : {}),
				"last-modified": new Date().toUTCString(),
				...kmsHeaders,
			});
			if (req.method === "GET") {
				counts.gets += 1;
				res.end(obj.data);
			} else {
				res.end();
			}
			return;
		}
		res.writeHead(404);
		res.end();
	});
	return { ...srv, objects, counts };
}

interface CopyS3Object {
	data: Buffer;
	etag: string;
	sha256: string;
	size: number;
	/** The base64 SHA-256 checksum HEAD reports, as S3 does for an object uploaded with one. */
	checksum?: string;
	/** Which answers carry the ETag header: both (the default), only GET, or neither. */
	etagOn?: "both" | "get" | "none";
}

/** A copy answered with HTTP 200 and this body instead of being made, or `embedded-error` for an `InternalError`. */
type CopyAnswer = "embedded-error" | { readonly body: string };

/**
 * Mock S3 for `touch`: PUT stores an object under `If-None-Match` and `If-Match`, a PUT with `x-amz-copy-source` copies
 * one under `x-amz-copy-source-if-match`, and HEAD and GET read one. Path-style keys, no signature checks.
 */
async function startCopyS3Server(): Promise<{
	readonly url: string;
	readonly close: () => Promise<void>;
	readonly objects: Map<string, CopyS3Object>;
	/** Each copy request's headers and how it was answered. */
	readonly copies: Record<string, string | undefined>[];
	/** Changes applied to the source object just before the next copy requests are evaluated, one per copy. */
	readonly beforeNextCopy: ((object: CopyS3Object) => CopyS3Object)[];
	/** Changes applied to the object just before the next GET requests are answered, one per GET. */
	readonly beforeNextGet: ((object: CopyS3Object) => CopyS3Object)[];
	/** Answers for the next copy requests, one per copy, instead of making them. */
	readonly copyAnswers: CopyAnswer[];
	/** Where a made copy's answer names the new ETag: its `<CopyObjectResult>` (the default) or only an ETag header. */
	readonly copyResult: { etagIn: "body" | "header" };
	/** GET requests answered so far. */
	readonly gets: () => number;
	/** Controllers the mock aborts when the next copy requests arrive, one per copy; it then waits for the client to close. */
	readonly abortNextCopy: AbortController[];
	/** Resolves once every copy request the mock is handling has been answered or dropped. */
	readonly settled: () => Promise<void>;
	readonly etagFor: (bytes: Uint8Array) => string;
}> {
	const objects = new Map<string, CopyS3Object>();
	const copies: Record<string, string | undefined>[] = [];
	const beforeNextCopy: ((object: CopyS3Object) => CopyS3Object)[] = [];
	const beforeNextGet: ((object: CopyS3Object) => CopyS3Object)[] = [];
	const copyAnswers: CopyAnswer[] = [];
	const copyResult: { etagIn: "body" | "header" } = { etagIn: "body" };
	const abortNextCopy: AbortController[] = [];
	const inFlight = new Set<Promise<void>>();
	let getCount = 0;
	const etagFor = (bytes: Uint8Array) => `"${createHash("md5").update(bytes).digest("hex")}"`;
	let copySeq = 0;
	const srv = await startHttpServer(async (req, res) => {
		const key = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
		if (req.method === "GET") getCount += 1;
		const getChange = req.method === "GET" ? beforeNextGet.shift() : undefined;
		const stored = objects.get(key);
		if (getChange && stored) objects.set(key, getChange(stored));
		const existing = objects.get(key);
		if (req.method === "PUT") {
			const body = await readBody(req);
			const copySource = req.headers["x-amz-copy-source"];
			if (typeof copySource === "string") {
				const sourceKey = decodeURIComponent(copySource);
				let settle: () => void = () => {};
				const handled = new Promise<void>((resolve) => {
					settle = resolve;
				});
				inFlight.add(handled);
				try {
					const change = beforeNextCopy.shift();
					const current = objects.get(sourceKey);
					if (change && current) objects.set(sourceKey, change(current));
					const source = objects.get(sourceKey);
					const copy: Record<string, string | undefined> = {
						"x-amz-copy-source": copySource,
						"x-amz-copy-source-if-match": req.headers["x-amz-copy-source-if-match"] as string | undefined,
						"x-amz-metadata-directive": req.headers["x-amz-metadata-directive"] as string | undefined,
						"x-amz-meta-sha256": req.headers["x-amz-meta-sha256"] as string | undefined,
					};
					copies.push(copy);
					const abort = abortNextCopy.shift();
					if (abort !== undefined) {
						// The client drops a cancelled request; a client that doesn't gets its copy after two seconds.
						const dropped = new Promise<boolean>((resolve) => {
							req.socket.once("close", () => resolve(true));
							setTimeout(() => resolve(false), 2_000);
						});
						abort.abort();
						if (await dropped) {
							copy.answer = "dropped by the client";
							return;
						}
					}
					const answer = copyAnswers.shift();
					if (answer !== undefined) {
						copy.answer = answer === "embedded-error" ? "embedded-error" : "answered";
						res.writeHead(200, { "content-type": "application/xml" });
						res.end(
							answer === "embedded-error"
								? '<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>InternalError</Code><Message>We encountered an internal error. Please try again.</Message></Error>'
								: answer.body,
						);
						return;
					}
					const ifMatch = req.headers["x-amz-copy-source-if-match"];
					if (!source || (ifMatch !== undefined && source.etag !== ifMatch)) {
						copy.answer = "precondition-failed";
						res.writeHead(412, { "content-type": "application/xml" });
						res.end("<Error><Code>PreconditionFailed</Code></Error>");
						return;
					}
					copySeq += 1;
					const etag = `"copy-${copySeq}"`;
					const sha256 = req.headers["x-amz-meta-sha256"];
					objects.set(key, { ...source, etag, sha256: typeof sha256 === "string" ? sha256 : source.sha256 });
					copy.answer = "copied";
					if (copyResult.etagIn === "header") {
						res.writeHead(200, { "content-type": "application/xml", etag });
						res.end("<CopyObjectResult><LastModified>2026-12-06T00:00:00.000Z</LastModified></CopyObjectResult>");
					} else {
						res.writeHead(200, { "content-type": "application/xml" });
						res.end(`<CopyObjectResult><ETag>${etag}</ETag></CopyObjectResult>`);
					}
					return;
				} finally {
					inFlight.delete(handled);
					settle();
				}
			}
			const ifMatch = req.headers["if-match"];
			if (
				(req.headers["if-none-match"] === "*" && existing) ||
				(ifMatch !== undefined && existing?.etag !== ifMatch)
			) {
				res.writeHead(412, { "content-type": "application/xml" });
				res.end("<Error><Code>PreconditionFailed</Code></Error>");
				return;
			}
			const sha256 = String(req.headers["x-amz-meta-sha256"] ?? "");
			objects.set(key, { data: body, etag: etagFor(body), sha256, size: body.byteLength });
			res.writeHead(200, { etag: etagFor(body), date: new Date().toUTCString() });
			res.end();
			return;
		}
		if (!existing) {
			res.writeHead(404);
			res.end();
			return;
		}
		const etagOn = existing.etagOn ?? "both";
		res.writeHead(200, {
			"content-length": String(existing.size),
			...(etagOn === "both" || (etagOn === "get" && req.method === "GET") ? { etag: existing.etag } : {}),
			...(existing.sha256 !== "" ? { "x-amz-meta-sha256": existing.sha256 } : {}),
			...(existing.checksum !== undefined ? { "x-amz-checksum-sha256": existing.checksum } : {}),
			"last-modified": new Date().toUTCString(),
			date: new Date().toUTCString(),
		});
		res.end(req.method === "GET" ? existing.data : undefined);
	});
	return {
		...srv,
		objects,
		copies,
		beforeNextCopy,
		beforeNextGet,
		copyAnswers,
		copyResult,
		gets: () => getCount,
		abortNextCopy,
		settled: async () => {
			await Promise.all([...inFlight]);
		},
		etagFor,
	};
}

const TOUCH_CREDENTIAL_TYPES = ["aws-presigned", "aws-session"] as const;

/** A store on the `startCopyS3Server` mock, signing with a presign callback or with SigV4 keys. */
function openTouchStore(
	serverUrl: string,
	credentialType: (typeof TOUCH_CREDENTIAL_TYPES)[number],
	maxRetries = 0,
): ReturnType<typeof openSnapshotObjectStore> {
	return openSnapshotObjectStore({
		url: "s3://presign-bucket/touch-tenant",
		...(credentialType === "aws-presigned"
			? {
					credential: {
						type: "aws-presigned" as const,
						presign: async (r: { readonly bucket: string; readonly key: string }) =>
							`${serverUrl}/${r.bucket}/${r.key}?X-Amz-Signature=ok`,
					},
				}
			: {
					s3: { endpoint: serverUrl, region: "us-east-1", forcePathStyle: true },
					env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
				}),
		tuning: { maxRetries, retryBaseDelayMs: 1, retryMaxDelayMs: 2 },
	});
}

/** Puts an object straight into the mock, as another writer would, and returns its key. */
function seedTouchObject(
	srv: { readonly objects: Map<string, CopyS3Object> },
	text: string,
	object: Partial<CopyS3Object> = {},
): { readonly key: string; readonly sha: string } {
	const bytes = Buffer.from(text);
	const sha = sha256Bytes(bytes);
	const key = dataObjectKey(sha);
	srv.objects.set(`/presign-bucket/touch-tenant/${key}`, {
		data: bytes,
		etag: '"seeded"',
		sha256: sha,
		size: bytes.byteLength,
		...object,
	});
	return { key, sha };
}

describe("Snapshot storage fault injection, resumed multipart, credential rotation, and tenant isolation", () => {
	let tempDir: string;
	const serversToClose: (() => Promise<void>)[] = [];

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-faults-"));
	});

	afterEach(async () => {
		while (serversToClose.length > 0) {
			await serversToClose.pop()!().catch(() => {});
		}
		await rm(tempDir, { recursive: true, force: true });
	});

	it("Azure: retries 429 (with Retry-After), 503, dropped socket mid-block-upload, and resumes staged blocks without re-uploading block 1", async () => {
		const staged = new Map<string, Buffer>();
		const stageAttempts = new Map<string, number>();
		const committed = new Map<string, { body: Buffer; etag: string; metadata: Record<string, string> }>();
		let commitCalls = 0;

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			const comp = parsed.searchParams.get("comp");
			const blockId = parsed.searchParams.get("blockid");
			const key = parsed.pathname;

			if (req.method === "GET" && comp === "blocklist") {
				res.writeHead(404, { "x-ms-error-code": "BlobNotFound" });
				res.end();
				return;
			}
			if (req.method === "PUT" && comp === "block" && blockId) {
				const attempt = (stageAttempts.get(blockId) ?? 0) + 1;
				stageAttempts.set(blockId, attempt);
				const decodedId = Buffer.from(blockId, "base64").toString("utf8");

				// Inject 429 on first attempt of part 1, dropped TCP connection mid-upload on part 2, 503 on part 3!
				if (decodedId.startsWith("at-00000001-") && attempt === 1) {
					await readBody(req);
					res.writeHead(429, { "retry-after": "0" });
					res.end("throttled");
					return;
				}
				if (decodedId.startsWith("at-00000002-") && attempt === 1) {
					// Destroy socket immediately mid-upload!
					req.socket.destroy();
					return;
				}
				if (decodedId.startsWith("at-00000003-") && attempt === 1) {
					await readBody(req);
					res.writeHead(503);
					res.end("service unavailable");
					return;
				}
				const buf = await readBody(req);
				staged.set(blockId, buf);
				res.writeHead(201, { etag: `"blk-${blockId}"`, date: new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "PUT" && comp === "blocklist") {
				commitCalls += 1;
				const xml = (await readBody(req)).toString("utf8");
				const ids = [...xml.matchAll(/<Latest>([^<]+)<\/Latest>/gu)].map((m) => m[1]!);
				const parts = ids.map((id) => {
					const b = staged.get(id);
					if (!b) throw new Error(`Missing staged block ${id}`);
					return b;
				});
				if (req.headers["if-none-match"] === "*" && committed.has(key)) {
					res.writeHead(412, { "x-ms-error-code": "BlobAlreadyExists" });
					res.end();
					return;
				}
				const full = Buffer.concat(parts);
				const meta: Record<string, string> = {};
				for (const [h, v] of Object.entries(req.headers)) {
					if (h.startsWith("x-ms-meta-") && typeof v === "string") meta[h.slice("x-ms-meta-".length)] = v;
				}
				committed.set(key, { body: full, etag: `"etag-committed"`, metadata: meta });
				res.writeHead(201, { etag: `"etag-committed"`, date: new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "GET" || req.method === "HEAD") {
				const item = committed.get(key);
				if (!item) {
					res.writeHead(404, { "x-ms-error-code": "BlobNotFound" });
					res.end();
					return;
				}
				const metaHeaders: Record<string, string> = {};
				for (const [k, v] of Object.entries(item.metadata)) metaHeaders[`x-ms-meta-${k}`] = v;
				res.writeHead(200, {
					"content-length": String(item.body.byteLength),
					"content-md5": createHash("md5").update(item.body).digest("base64"),
					etag: item.etag,
					date: new Date().toUTCString(),
					...metaHeaders,
				});
				if (req.method === "GET") res.end(item.body);
				else res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		const credFile = join(tempDir, "azure-sas.json");
		await writeFile(
			credFile,
			JSON.stringify({
				type: "azure-sas",
				sas: "sv=2025-01-05&sr=d&sdd=1&sp=rcw&sig=VALID_SAS_TOKEN",
				expiresAt: "2099-01-01T00:00:00Z",
			}),
		);

		const store = await openSnapshotObjectStore({
			url: "az://myacct/snapshots/doc1",
			azure: { endpoint: srv.url },
			credentialFile: credFile,
			tuning: {
				multipartThresholdBytes: 100,
				multipartPartBytes: 100,
				maxRetries: 4,
				retryBaseDelayMs: 5,
				retryMaxDelayMs: 25,
			},
		});

		const payload = new Uint8Array(250);
		for (let i = 0; i < payload.length; i++) payload[i] = (i * 13) & 0xff;
		const hash = sha256Bytes(payload);
		const key = dataObjectKey(hash);

		const res = await store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength });
		assert.equal(res.created, true);
		assert.equal(res.bytes, 250);
		assert.equal(commitCalls, 1);

		// Every block ID must be content-bound (at-0000000N-<md5hex32>) and each part retried cleanly without re-uploading part 1!
		const attemptsByPart = new Map<string, number>();
		for (const [b64Id, count] of stageAttempts.entries()) {
			const decoded = Buffer.from(b64Id, "base64").toString("utf8");
			assert.match(decoded, /^at-\d{8}-[0-9a-f]{32}$/u, `expected content-bound block ID, got ${decoded}`);
			attemptsByPart.set(decoded.slice(0, 11), count);
		}
		assert.equal(attemptsByPart.get("at-00000001"), 2);
		assert.equal(attemptsByPart.get("at-00000002"), 2);
		assert.equal(attemptsByPart.get("at-00000003"), 2);

		const roundTrip = await store.get(key, { expectedSha256: hash });
		assert.deepEqual(roundTrip, payload);
		await store.close();
	});

	it("Azure tenant isolation & rotating host credentialFile: enforces prefix-scoped SAS, rotates once on 401/403 expiry, refuses wrong prefix with access-denied, and diagnoses sp=r vs sp=rcw", async () => {
		const storeMap = new Map<string, Buffer>();
		const credFile = join(tempDir, "rotating-sas.json");
		let expiredRejectedOnce = false;

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			const sig = parsed.searchParams.get("sig");
			const scopePrefix = parsed.searchParams.get("scope");

			if (sig === "EXPIRED_SIG") {
				expiredRejectedOnce = true;
				// Host rotates the file atomically right as the old SAS expires!
				await writeFile(
					credFile,
					JSON.stringify({
						type: "azure-sas",
						sas: "sv=2025-01-05&sr=d&sdd=1&sp=rcw&scope=tenant-a&sig=FRESH_SIG_FOR_TENANT_A",
						expiresAt: "2099-01-01T00:00:00Z",
					}),
				);
				res.writeHead(401, { "x-ms-error-code": "AuthenticationFailed" });
				res.end("Signature expired");
				return;
			}
			// Enforce prefix isolation on the SAS scope (Azure returns AuthenticationFailed on scope mismatch too!)
			if (scopePrefix && !parsed.pathname.startsWith(`/snapshots/${scopePrefix}/`)) {
				res.writeHead(403, { "x-ms-error-code": "AuthenticationFailed" });
				res.end("Server failed to authenticate the request: scope mismatch");
				return;
			}
			// Read-only SAS denies PUT
			if (parsed.searchParams.get("sp") === "r" && req.method === "PUT") {
				res.writeHead(403, { "x-ms-error-code": "AuthorizationPermissionMismatch" });
				res.end("Write permission missing");
				return;
			}
			if (req.method === "PUT") {
				const body = await readBody(req);
				storeMap.set(parsed.pathname, body);
				res.writeHead(201, { etag: `"e1"`, date: new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "GET" || req.method === "HEAD") {
				const body = storeMap.get(parsed.pathname);
				if (!body) {
					res.writeHead(404, { "x-ms-error-code": "BlobNotFound" });
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-length": String(body.byteLength),
					"content-md5": createHash("md5").update(body).digest("base64"),
					"x-ms-meta-sha256": sha256Bytes(new Uint8Array(body)),
					etag: `"e1"`,
					date: new Date().toUTCString(),
				});
				if (req.method === "GET") res.end(body);
				else res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		// 1. Start with EXPIRED_SIG -> server rejects with 403 AuthenticationFailed, host rotates file, client retries once and succeeds!
		await writeFile(
			credFile,
			JSON.stringify({
				type: "azure-sas",
				sas: "sv=2025-01-05&sr=d&sdd=1&sp=rcw&scope=tenant-a&sig=EXPIRED_SIG",
				expiresAt: "2099-01-01T00:00:00Z",
			}),
		);
		const tenantA = await openSnapshotObjectStore({
			url: "az://myacct/snapshots/tenant-a",
			azure: { endpoint: srv.url },
			credentialFile: credFile,
		});
		const data = new TextEncoder().encode("tenant-a-data");
		const hash = sha256Bytes(data);
		const res = await tenantA.putIfAbsent(dataObjectKey(hash), data, { sha256: hash, size: data.byteLength });
		assert.equal(res.created, true);
		assert.equal(expiredRejectedOnce, true);

		// 2. Tenant isolation: using tenant-a's unexpired SAS against tenant-b's prefix MUST fail immediately
		// with access-denied (NOT credentials-expired!), and NEVER leak the SAS!
		const tenantBWithTenantASas = await openSnapshotObjectStore({
			url: "az://myacct/snapshots/tenant-b",
			azure: { endpoint: srv.url },
			credentialFile: credFile,
			cacheDir: join(tempDir, "cache-b"),
		});
		await assert.rejects(
			() => tenantBWithTenantASas.putIfAbsent(dataObjectKey(hash), data, { sha256: hash, size: data.byteLength }),
			(err: unknown) => {
				assert.ok(err instanceof SnapshotStoreError);
				assert.equal(err.code, "access-denied");
				assert.equal(err.retryable, false);
				assert.match(err.hint, /not expired/i);
				assert.doesNotMatch(err.message, /FRESH_SIG_FOR_TENANT_A/);
				return true;
			},
		);

		// 2b. Cached cloud store probeSnapshotStorage writes ONE fixed `.atomic-probe` key (never `.probe/<uuid>`)
		const cachedTenantA = await openSnapshotObjectStore({
			url: "az://myacct/snapshots/tenant-a",
			azure: { endpoint: srv.url },
			credentialFile: credFile,
			cacheDir: join(tempDir, "cache-a"),
		});
		const probeOk = await probeSnapshotStorage(cachedTenantA);
		assert.equal(probeOk.ok, true, probeOk.message);
		assert.ok(storeMap.has("/snapshots/tenant-a/.atomic-probe"));
		assert.equal(
			[...storeMap.keys()].some((k) => k.includes("/.probe/")),
			false,
			"probeSnapshotStorage must use fixed .atomic-probe, never .probe/<uuid>",
		);

		// 3. Read-only SAS on tenant-a: probeSnapshotStorage diagnoses "can read, can't write" plainly!
		await writeFile(
			credFile,
			JSON.stringify({
				type: "azure-sas",
				sas: "sv=2025-01-05&sr=d&sdd=1&sp=r&scope=tenant-a&sig=READ_ONLY_SAS",
				expiresAt: "2099-01-01T00:00:00Z",
			}),
		);
		const roStore = await openSnapshotObjectStore({
			url: "az://myacct/snapshots/tenant-a",
			azure: { endpoint: srv.url },
			credentialFile: credFile,
		});
		storeMap.set("/snapshots/tenant-a/.atomic-probe", Buffer.from("existing"));
		const probe = await probeSnapshotStorage(roStore);
		assert.equal(probe.ok, false);
		assert.equal(probe.canRead, true);
		assert.equal(probe.canWrite, false);
		assert.match(probe.message, /can read, can't write/);
		assert.doesNotMatch(probe.message, /READ_ONLY_SAS/);

		// 4. Empty / invalid JSON credential file -> credentials-invalid; missing file -> credentials-missing
		await writeFile(credFile, "   ");
		const invalidStore = await openSnapshotObjectStore({
			url: "az://myacct/snapshots/tenant-a",
			azure: { endpoint: srv.url },
			credentialFile: credFile,
		});
		await assert.rejects(
			() => invalidStore.head(dataObjectKey(hash)),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "credentials-invalid" && !err.retryable,
		);
		await rm(credFile);
		const missingStore = await openSnapshotObjectStore({
			url: "az://myacct/snapshots/tenant-a",
			azure: { endpoint: srv.url },
			credentialFile: credFile,
		});
		await assert.rejects(
			() => missingStore.head(dataObjectKey(hash)),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "credentials-missing" && !err.retryable,
		);
	});

	it("S3: resumes multipart after mid-upload socket drop via ListParts without re-uploading part 1, and enforces IfMatchLastModifiedTime 412 on conditional delete", async () => {
		const parts = new Map<number, { body: Buffer; etag: string }>();
		const uploadPartCalls = new Map<number, number>();
		let listPartsCalls = 0;
		const objects = new Map<string, { body: Buffer; etag: string; lastModified: Date }>();
		let deleteSawLastModifiedHeader = false;

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			const key = parsed.pathname;

			if (req.method === "POST" && parsed.searchParams.has("uploads")) {
				res.writeHead(200, { "content-type": "application/xml", date: new Date().toUTCString() });
				res.end(
					`<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>b</Bucket><Key>${key}</Key><UploadId>up-123</UploadId></InitiateMultipartUploadResult>`,
				);
				return;
			}
			if (req.method === "GET" && parsed.searchParams.get("uploadId") === "up-123") {
				listPartsCalls += 1;
				const partsXml = [...parts.entries()]
					.map(
						([num, p]) =>
							`<Part><PartNumber>${num}</PartNumber><ETag>${p.etag}</ETag><Size>${p.body.byteLength}</Size></Part>`,
					)
					.join("");
				res.writeHead(200, { "content-type": "application/xml", date: new Date().toUTCString() });
				res.end(
					`<?xml version="1.0" encoding="UTF-8"?><ListPartsResult><Bucket>b</Bucket><Key>${key}</Key><UploadId>up-123</UploadId>${partsXml}</ListPartsResult>`,
				);
				return;
			}
			if (req.method === "PUT" && parsed.searchParams.get("uploadId") === "up-123") {
				const partNum = Number(parsed.searchParams.get("partNumber"));
				const attempt = (uploadPartCalls.get(partNum) ?? 0) + 1;
				uploadPartCalls.set(partNum, attempt);
				// Drop connection on part 2 attempt 1; return 503 on part 3 attempt 1
				if (partNum === 2 && attempt === 1) {
					req.socket.destroy();
					return;
				}
				if (partNum === 3 && attempt === 1) {
					await readBody(req);
					res.writeHead(503);
					res.end("ServiceUnavailable");
					return;
				}
				const buf = await readBody(req);
				const etag = `"part-etag-${partNum}"`;
				parts.set(partNum, { body: buf, etag });
				res.writeHead(200, { etag, date: new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "POST" && parsed.searchParams.get("uploadId") === "up-123") {
				await readBody(req);
				const full = Buffer.concat([...parts.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p.body));
				objects.set(key, { body: full, etag: `"mp-final"`, lastModified: new Date("2026-12-05T12:00:10Z") });
				res.writeHead(200, { "content-type": "application/xml", date: new Date().toUTCString() });
				res.end(
					`<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><ETag>"mp-final"</ETag></CompleteMultipartUploadResult>`,
				);
				return;
			}
			if (req.method === "DELETE") {
				const lmt = req.headers["x-amz-if-match-last-modified-time"];
				if (lmt !== undefined) {
					deleteSawLastModifiedHeader = true;
					res.writeHead(412);
					res.end("<Error><Code>PreconditionFailed</Code></Error>");
					return;
				}
				objects.delete(key);
				res.writeHead(204);
				res.end();
				return;
			}
			if (req.method === "GET" || req.method === "HEAD") {
				const item = objects.get(key);
				if (!item) {
					res.writeHead(404);
					res.end("<Error><Code>NoSuchKey</Code></Error>");
					return;
				}
				res.writeHead(200, {
					"content-length": String(item.body.byteLength),
					etag: item.etag,
					"last-modified": item.lastModified.toUTCString(),
					date: new Date().toUTCString(),
				});
				if (req.method === "GET") res.end(item.body);
				else res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		const store = await openSnapshotObjectStore({
			url: "s3://test-bucket/p1",
			s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
			credential: {
				type: "aws-session",
				accessKeyId: "AKIAIOSFODNN7EXAMPLE",
				secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
				sessionToken: "session-tok",
				expiresAt: "2099-01-01T00:00:00Z",
			},
			tuning: {
				multipartThresholdBytes: S3_MIN_MULTIPART_PART_BYTES,
				multipartPartBytes: S3_MIN_MULTIPART_PART_BYTES,
				maxRetries: 4,
				retryBaseDelayMs: 5,
				retryMaxDelayMs: 25,
			},
		});

		const payload = new Uint8Array(S3_MIN_MULTIPART_PART_BYTES * 2 + 1024);
		for (let i = 0; i < payload.length; i += 4093) payload[i] = (i * 29) & 0xff;
		const hash = sha256Bytes(payload);
		const key = dataObjectKey(hash);

		const res = await store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength });
		assert.equal(res.created, true);
		assert.equal(uploadPartCalls.get(1), 1); // Part 1 NEVER re-uploaded!
		assert.equal(uploadPartCalls.get(2), 2); // Part 2 recovered after socket drop!
		assert.equal(uploadPartCalls.get(3), 2); // Part 3 recovered after 503!
		assert.ok(listPartsCalls >= 1);
		assert.deepEqual(await store.get(key, { expectedSha256: hash }), payload);

		// Conditional delete with stale IfMatchLastModifiedTime -> 412 -> skippedPrecondition!
		const del = await store.deleteMany([
			{ key, ifMatchEtag: '"mp-final"', ifUnmodifiedSince: new Date("2026-12-05T12:00:00Z") },
		]);
		assert.equal(deleteSawLastModifiedHeader, true);
		assert.deepEqual(del.skippedPrecondition, [key]);
		assert.deepEqual(del.deleted, []);
		await store.close();
	});

	it("GCS: resumes multipart upload via 308 Resume Incomplete offset probe after mid-upload drop and respects ifMetagenerationMatch 412 on delete", async () => {
		const chunkSize = 256 * 1024;
		const totalSize = chunkSize * 2 + 1234;
		let received = Buffer.alloc(0);
		let chunk2Dropped = false;
		let probeCount = 0;
		let deleteSawMetageneration = false;
		let storedObject: Buffer | undefined;

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			// 1. Initiate resumable upload
			if (req.method === "POST" && parsed.searchParams.get("uploadType") === "resumable") {
				await readBody(req);
				res.writeHead(200, {
					location: `${srv.url}/upload-session/sess-1`,
					date: new Date().toUTCString(),
				});
				res.end();
				return;
			}
			// 2. Resumable session PUT
			if (req.method === "PUT" && parsed.pathname === "/upload-session/sess-1") {
				const range = req.headers["content-range"] ?? "";
				if (range.startsWith("bytes */")) {
					probeCount += 1;
					res.writeHead(308, {
						range: `bytes=0-${received.byteLength - 1}`,
						date: new Date().toUTCString(),
					});
					res.end();
					return;
				}
				const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(String(range));
				assert.ok(match, `unexpected content-range: ${range}`);
				const start = Number(match[1]);
				const end = Number(match[2]);
				const total = Number(match[3]);
				// Drop TCP socket on chunk 2's first attempt!
				if (start === chunkSize && !chunk2Dropped) {
					chunk2Dropped = true;
					req.socket.destroy();
					return;
				}
				const buf = await readBody(req);
				assert.equal(start, received.byteLength);
				received = Buffer.concat([received, buf]);
				if (end + 1 < total) {
					res.writeHead(308, {
						range: `bytes=0-${end}`,
						date: new Date().toUTCString(),
					});
					res.end();
				} else {
					storedObject = received;
					const md5Hash = createHash("md5").update(received).digest("base64");
					res.writeHead(200, { "content-type": "application/json", date: new Date().toUTCString() });
					res.end(
						JSON.stringify({
							etag: '"gcs-e1"',
							generation: "100",
							metageneration: "1",
							size: String(received.byteLength),
							md5Hash,
							metadata: { sha256: sha256Bytes(new Uint8Array(received)) },
						}),
					);
				}
				return;
			}
			// 3. Conditional DELETE checking ifMetagenerationMatch
			if (req.method === "DELETE") {
				if (
					parsed.searchParams.get("ifGenerationMatch") === "100" &&
					parsed.searchParams.get("ifMetagenerationMatch") === "1"
				) {
					deleteSawMetageneration = true;
					res.writeHead(412, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { code: 412, message: "Precondition Failed" } }));
					return;
				}
				res.writeHead(204);
				res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		const store = await openSnapshotObjectStore({
			url: "gs://test-bucket/p1",
			gcs: { endpoint: srv.url },
			credential: {
				type: "gcs-token",
				accessToken: "downscoped-gcs-token",
				expiresAt: "2099-01-01T00:00:00Z",
			},
			tuning: {
				multipartThresholdBytes: chunkSize,
				multipartPartBytes: chunkSize,
				maxRetries: 4,
				retryBaseDelayMs: 5,
				retryMaxDelayMs: 25,
			},
		});

		const payload = new Uint8Array(totalSize);
		for (let i = 0; i < payload.length; i += 512) payload[i] = (i >>> 9) & 0xff;
		const hash = sha256Bytes(payload);
		const key = dataObjectKey(hash);

		const res = await store.putIfAbsent(key, payload, { sha256: hash, size: totalSize });
		assert.equal(res.created, true);
		assert.equal(res.generation, "100");
		assert.equal(res.metageneration, "1");
		assert.equal(chunk2Dropped, true);
		assert.ok(probeCount >= 1, "expected 308 Resume Incomplete offset probe after socket drop");
		assert.deepEqual(new Uint8Array(storedObject!), payload);

		// Conditional delete with stale metageneration -> 412 -> skippedPrecondition!
		const del = await store.deleteMany([{ key, ifGenerationMatch: "100", ifMetagenerationMatch: "1" }]);
		assert.equal(deleteSawMetageneration, true);
		assert.deepEqual(del.skippedPrecondition, [key]);
		assert.deepEqual(del.deleted, []);
		await store.close();
	});

	it("S3: maps SignatureDoesNotMatch to credentials-invalid and reports missing bucket with canRead=false, canWrite=false", async () => {
		let mode: "bad-sig" | "no-bucket" = "bad-sig";
		const srv = await startHttpServer(async (_req, res) => {
			if (mode === "bad-sig") {
				res.writeHead(403, { "content-type": "application/xml" });
				res.end("<Error><Code>SignatureDoesNotMatch</Code><Message>Bad signature</Message></Error>");
				return;
			}
			res.writeHead(404, { "content-type": "application/xml" });
			res.end("<Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist</Message></Error>");
		});
		serversToClose.push(srv.close);

		const store = await openSnapshotObjectStore({
			url: "s3://nobucket/p1",
			s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
			credential: {
				type: "aws-session",
				accessKeyId: "AKIAIOSFODNN7EXAMPLE",
				secretAccessKey: "wrong-secret",
				expiresAt: "2099-01-01T00:00:00Z",
			},
			cacheDir: join(tempDir, "cache-s3-err"),
		});

		const badSigProbe = await probeSnapshotStorage(store);
		assert.equal(badSigProbe.ok, false);
		assert.equal(badSigProbe.canRead, false);
		assert.equal(badSigProbe.canWrite, false);
		assert.equal(badSigProbe.errorCode, "credentials-invalid");

		mode = "no-bucket";
		const missingBucketProbe = await probeSnapshotStorage(store);
		assert.equal(missingBucketProbe.ok, false);
		assert.equal(missingBucketProbe.canRead, false);
		assert.equal(missingBucketProbe.canWrite, false);
		assert.equal(missingBucketProbe.errorCode, "storage-not-found");
		assert.match(missingBucketProbe.message, /does not exist/);
		await store.close();
	});

	it("GCS: never prematurely finalizes on fault retry (uses bytes */* probe + x-goog-hash) and conditionally repairs corrupt CAS keys with zero DELETE calls", async () => {
		const chunkSize = 256 * 1024;
		const totalSize = chunkSize * 3; // 768 KiB = 3 resumable chunks
		let sessionSeq = 0;
		let deleteCalls = 0;
		let probeRequestsSawWildcardTotal = 0;
		let finalChunkSawGoogHash = false;
		let injected503 = false;
		let injected429 = false;
		let injectedReset = false;
		let injected500 = false;

		interface MockSession {
			readonly objectName: string;
			readonly ifGenerationMatch: string;
			readonly sha256Meta?: string;
			buf: Buffer;
		}
		const sessions = new Map<string, MockSession>();
		const objects = new Map<
			string,
			{ data: Buffer; generation: number; md5Hash: string; sha256Meta?: string; etag: string }
		>();

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			if (req.method === "DELETE") {
				deleteCalls += 1;
				res.writeHead(403, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { code: 403, message: "Delete forbidden on VM credential" } }));
				return;
			}
			// Initiate resumable upload
			if (req.method === "POST" && parsed.searchParams.get("uploadType") === "resumable") {
				const rawBody = await readBody(req);
				const meta =
					rawBody.length > 0 ? (JSON.parse(rawBody.toString("utf8")) as { metadata?: { sha256?: string } }) : {};
				const objectName = parsed.searchParams.get("name") ?? "";
				const ifGen = parsed.searchParams.get("ifGenerationMatch") ?? "";
				const existing = objects.get(objectName);
				if (ifGen === "0" && existing !== undefined) {
					res.writeHead(412, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { code: 412, message: "Precondition Failed" } }));
					return;
				}
				if (ifGen !== "" && ifGen !== "0" && String(existing?.generation ?? "") !== ifGen) {
					res.writeHead(412, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { code: 412, message: "Precondition Failed" } }));
					return;
				}
				sessionSeq += 1;
				const id = `sess-${sessionSeq}`;
				sessions.set(id, {
					objectName,
					ifGenerationMatch: ifGen,
					sha256Meta: meta.metadata?.sha256,
					buf: Buffer.alloc(0),
				});
				res.writeHead(200, {
					location: `${srv.url}/upload-session/${id}`,
					date: new Date().toUTCString(),
				});
				res.end();
				return;
			}
			// Resumable upload chunk / status probe (emulates fake-gcs-server's premature-finalize trap on `bytes */<N>`!)
			if (req.method === "PUT" && parsed.pathname.startsWith("/upload-session/")) {
				const id = parsed.pathname.slice("/upload-session/".length);
				const sess = sessions.get(id);
				if (!sess) {
					res.writeHead(404);
					res.end();
					return;
				}
				const range = String(req.headers["content-range"] ?? "");
				if (range.startsWith("bytes */")) {
					if (range === "bytes */*") {
						probeRequestsSawWildcardTotal += 1;
						res.writeHead(308, {
							...(sess.buf.byteLength > 0 ? { range: `bytes=0-${sess.buf.byteLength - 1}` } : {}),
							date: new Date().toUTCString(),
						});
						res.end();
						return;
					}
					// Exact fake-gcs-server trap: sending a concrete total size on a 0-byte probe finalizes partial bytes!
					const existing = objects.get(sess.objectName);
					const nextGen = (existing?.generation ?? 0) + 1;
					const md5Hash = createHash("md5").update(sess.buf).digest("base64");
					objects.set(sess.objectName, {
						data: sess.buf,
						generation: nextGen,
						md5Hash,
						sha256Meta: sess.sha256Meta,
						etag: `"g-${nextGen}"`,
					});
					res.writeHead(200, { "content-type": "application/json", date: new Date().toUTCString() });
					res.end(
						JSON.stringify({
							etag: `"g-${nextGen}"`,
							generation: String(nextGen),
							metageneration: "1",
							size: String(sess.buf.byteLength),
							md5Hash,
							metadata: sess.sha256Meta ? { sha256: sess.sha256Meta } : undefined,
						}),
					);
					return;
				}

				const match = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(range);
				assert.ok(match, `unexpected content-range: ${range}`);
				const start = Number(match[1]);
				const end = Number(match[2]);
				const total = Number(match[3]);

				// Inject fault mix (503+Retry-After on chunk 2, 429 on chunk 2 retry, socket reset on chunk 3, 500 on chunk 3 retry)
				if (start === chunkSize && !injected503) {
					injected503 = true;
					await readBody(req);
					res.writeHead(503, { "retry-after": "0" });
					res.end("Service Unavailable");
					return;
				}
				if (start === chunkSize && !injected429) {
					injected429 = true;
					await readBody(req);
					res.writeHead(429, { "retry-after": "0" });
					res.end("Too Many Requests");
					return;
				}
				if (start === chunkSize * 2 && !injectedReset) {
					injectedReset = true;
					req.socket.destroy();
					return;
				}
				if (start === chunkSize * 2 && !injected500) {
					injected500 = true;
					await readBody(req);
					res.writeHead(500);
					res.end("Internal Server Error");
					return;
				}

				const body = await readBody(req);
				assert.equal(start, sess.buf.byteLength);
				sess.buf = Buffer.concat([sess.buf, body]);
				if (end + 1 < total) {
					res.writeHead(308, { range: `bytes=0-${end}`, date: new Date().toUTCString() });
					res.end();
					return;
				}
				const googHash = String(req.headers["x-goog-hash"] ?? "");
				if (googHash.includes("crc32c=") && googHash.includes("md5=")) {
					finalChunkSawGoogHash = true;
				}
				const existing = objects.get(sess.objectName);
				if (sess.ifGenerationMatch === "0" && existing !== undefined) {
					res.writeHead(412, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { code: 412, message: "Precondition Failed" } }));
					return;
				}
				if (
					sess.ifGenerationMatch !== "" &&
					sess.ifGenerationMatch !== "0" &&
					String(existing?.generation ?? "") !== sess.ifGenerationMatch
				) {
					res.writeHead(412, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { code: 412, message: "Precondition Failed" } }));
					return;
				}
				const nextGen = (existing?.generation ?? 0) + 1;
				const md5Hash = createHash("md5").update(sess.buf).digest("base64");
				objects.set(sess.objectName, {
					data: sess.buf,
					generation: nextGen,
					md5Hash,
					sha256Meta: sess.sha256Meta,
					etag: `"g-${nextGen}"`,
				});
				res.writeHead(200, { "content-type": "application/json", date: new Date().toUTCString() });
				res.end(
					JSON.stringify({
						etag: `"g-${nextGen}"`,
						generation: String(nextGen),
						metageneration: "1",
						size: String(sess.buf.byteLength),
						md5Hash,
						metadata: sess.sha256Meta ? { sha256: sess.sha256Meta } : undefined,
					}),
				);
				return;
			}
			// GET object metadata / media
			if (req.method === "GET" && parsed.pathname.includes("/o/")) {
				const encoded = parsed.pathname.split("/o/")[1] ?? "";
				const objectName = decodeURIComponent(encoded);
				const obj = objects.get(objectName);
				if (!obj) {
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: { code: 404, message: "Not Found" } }));
					return;
				}
				if (parsed.searchParams.get("alt") === "media") {
					res.writeHead(200, { "content-length": String(obj.data.byteLength), date: new Date().toUTCString() });
					res.end(obj.data);
					return;
				}
				res.writeHead(200, { "content-type": "application/json", date: new Date().toUTCString() });
				res.end(
					JSON.stringify({
						name: objectName,
						size: String(obj.data.byteLength),
						etag: obj.etag,
						generation: String(obj.generation),
						metageneration: "1",
						md5Hash: obj.md5Hash,
						updated: new Date().toISOString(),
						metadata: obj.sha256Meta ? { sha256: obj.sha256Meta } : undefined,
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		const store = await openSnapshotObjectStore({
			url: "gs://test-bucket/p1",
			gcs: { endpoint: srv.url },
			credential: {
				type: "gcs-token",
				accessToken: "downscoped-gcs-token",
				expiresAt: "2099-01-01T00:00:00Z",
			},
			tuning: {
				multipartThresholdBytes: chunkSize,
				multipartPartBytes: chunkSize,
				maxRetries: 6,
				retryBaseDelayMs: 5,
				retryMaxDelayMs: 25,
			},
		});

		const payload = new Uint8Array(totalSize);
		for (let i = 0; i < payload.length; i += 64) payload[i] = (i >>> 6) & 0xff;
		const hash = sha256Bytes(payload);
		const key = dataObjectKey(hash);

		// 1. Multipart upload under 503/429/500/reset must NOT finalize partial object; must send bytes */* and x-goog-hash!
		const putRes = await store.putIfAbsent(key, payload, { sha256: hash, size: totalSize });
		assert.equal(putRes.created, true);
		assert.equal(probeRequestsSawWildcardTotal >= 1, true, "status probe must use Content-Range: bytes */*");
		assert.equal(finalChunkSawGoogHash, true, "final chunk must send x-goog-hash crc32c+md5");
		assert.equal(deleteCalls, 0, "hot path must NEVER issue DELETE");
		const stored = objects.get(`p1/${key}`);
		assert.ok(stored);
		assert.equal(stored.data.byteLength, totalSize);
		assert.equal(sha256Bytes(new Uint8Array(stored.data)), hash);

		// 2. Corrupt CAS object already sitting at the key (even with matching sha256 metadata & same size!)
		//    putIfAbsent MUST NOT trust existence/metadata; MUST conditionally overwrite with ifGenerationMatch (zero DELETE)!
		const corruptBytes = new Uint8Array(totalSize);
		corruptBytes.fill(0xaa);
		objects.set(`p1/${key}`, {
			data: Buffer.from(corruptBytes),
			generation: 77,
			md5Hash: createHash("md5").update(corruptBytes).digest("base64"),
			sha256Meta: hash, // spoofed/stale metadata matching key!
			etag: '"g-77"',
		});

		const repaired = await store.putIfAbsent(key, payload, { sha256: hash, size: totalSize });
		assert.equal(repaired.created, true, "corrupt CAS object must be conditionally repaired, never treated as saved");
		assert.equal(deleteCalls, 0, "repair must use conditional overwrite (ifGenerationMatch), never DELETE");
		const readBack = await store.get(key, { expectedSha256: hash });
		assert.deepEqual(readBack, payload);
		await store.close();
	});

	it("Azure: classifies exhausted HTTP 503 as throttled and repairs corrupt content-addressed key via If-Match with zero DELETE calls (sp=rcw safe)", async () => {
		let always503 = true;
		let deleteCalls = 0;
		let sawIfMatchRepair = false;
		let sawCommitMd5 = false;
		const blobs = new Map<string, { data: Buffer; etag: string; md5?: string; sha256?: string }>();
		const staged = new Map<string, Buffer>();

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			if (req.method === "DELETE") {
				deleteCalls += 1;
				res.writeHead(403, { "x-ms-error-code": "AuthorizationPermissionMismatch" });
				res.end("sp=rcw has no delete permission");
				return;
			}
			if (always503) {
				await readBody(req);
				res.writeHead(503, { "x-ms-error-code": "ServerBusy", "retry-after": "0" });
				res.end("ServerBusy");
				return;
			}
			const blobKey = parsed.pathname;
			const comp = parsed.searchParams.get("comp");

			if (req.method === "PUT" && comp === "block") {
				const blockId = parsed.searchParams.get("blockid") ?? "";
				staged.set(blockId, await readBody(req));
				res.writeHead(201, { date: new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "PUT" && comp === "blocklist") {
				const xml = (await readBody(req)).toString("utf8");
				const existing = blobs.get(blobKey);
				if (req.headers["if-none-match"] === "*" && existing) {
					res.writeHead(409, { "x-ms-error-code": "BlobAlreadyExists" });
					res.end();
					return;
				}
				if (req.headers["if-match"] && existing && req.headers["if-match"] !== existing.etag) {
					res.writeHead(412, { "x-ms-error-code": "ConditionNotMet" });
					res.end();
					return;
				}
				if (req.headers["if-match"] && existing && req.headers["if-match"] === existing.etag) {
					sawIfMatchRepair = true;
				}
				const ids = [...xml.matchAll(/<Latest>([^<]+)<\/Latest>/gu)].map((m) => m[1]!);
				const assembled = Buffer.concat(ids.map((id) => staged.get(id) ?? Buffer.alloc(0)));
				const md5Header = req.headers["x-ms-blob-content-md5"];
				if (typeof md5Header === "string" && md5Header.length > 0) sawCommitMd5 = true;
				const nextEtag = `"az-${Date.now()}-${Math.random()}"`;
				blobs.set(blobKey, {
					data: assembled,
					etag: nextEtag,
					md5: typeof md5Header === "string" ? md5Header : createHash("md5").update(assembled).digest("base64"),
					sha256: String(req.headers["x-ms-meta-sha256"] ?? ""),
				});
				res.writeHead(201, {
					etag: nextEtag,
					"last-modified": new Date().toUTCString(),
					date: new Date().toUTCString(),
				});
				res.end();
				return;
			}
			if (req.method === "PUT") {
				const body = await readBody(req);
				const existing = blobs.get(blobKey);
				if (req.headers["if-none-match"] === "*" && existing) {
					res.writeHead(409, { "x-ms-error-code": "BlobAlreadyExists" });
					res.end();
					return;
				}
				if (req.headers["if-match"] && existing) {
					if (req.headers["if-match"] !== existing.etag) {
						res.writeHead(412, { "x-ms-error-code": "ConditionNotMet" });
						res.end();
						return;
					}
					sawIfMatchRepair = true;
				}
				const nextEtag = `"az-${Date.now()}-${Math.random()}"`;
				blobs.set(blobKey, {
					data: body,
					etag: nextEtag,
					md5: createHash("md5").update(body).digest("base64"),
					sha256: String(req.headers["x-ms-meta-sha256"] ?? ""),
				});
				res.writeHead(201, {
					etag: nextEtag,
					"last-modified": new Date().toUTCString(),
					date: new Date().toUTCString(),
				});
				res.end();
				return;
			}
			if (req.method === "GET" && comp === "blocklist") {
				res.writeHead(200, { "content-type": "application/xml", date: new Date().toUTCString() });
				res.end('<?xml version="1.0" encoding="utf-8"?><BlockList><UncommittedBlocks /></BlockList>');
				return;
			}
			if (req.method === "HEAD" || req.method === "GET") {
				const existing = blobs.get(blobKey);
				if (!existing) {
					res.writeHead(404, { "x-ms-error-code": "BlobNotFound" });
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-length": String(existing.data.byteLength),
					etag: existing.etag,
					...(existing.md5 ? { "content-md5": existing.md5 } : {}),
					...(existing.sha256 ? { "x-ms-meta-sha256": existing.sha256 } : {}),
					"last-modified": new Date().toUTCString(),
					date: new Date().toUTCString(),
				});
				if (req.method === "GET") res.end(existing.data);
				else res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		const store = await openSnapshotObjectStore({
			url: "az://devstoreaccount1/snapshots/rcw-tenant",
			azure: { endpoint: srv.url },
			credential: {
				type: "azure-sas",
				sas: "sv=2025-01-05&sr=d&sdd=1&sp=rcw&sig=NO_DELETE_RIGHT",
				expiresAt: "2099-01-01T00:00:00Z",
			},
			tuning: {
				multipartThresholdBytes: 64 * 1024,
				multipartPartBytes: 64 * 1024,
				maxRetries: 1,
				retryBaseDelayMs: 5,
				retryMaxDelayMs: 10,
			},
		});

		const payload = new Uint8Array(160 * 1024);
		for (let i = 0; i < payload.length; i += 37) payload[i] = (i * 11) & 0xff;
		const hash = sha256Bytes(payload);
		const key = dataObjectKey(hash);

		// 1. Exhausted 503 ServerBusy must be classified `throttled` (not `unreachable`)!
		await assert.rejects(
			() => store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "throttled",
		);

		// 2. Seed a corrupt object at the CAS key (same size, stale sha256 metadata, WRONG Content-MD5!)
		always503 = false;
		const corrupt = new Uint8Array(payload.byteLength).fill(0x55);
		blobs.set(`/snapshots/rcw-tenant/${key}`, {
			data: Buffer.from(corrupt),
			etag: '"bad-corrupt-etag"',
			md5: createHash("md5").update(corrupt).digest("base64"),
			sha256: hash,
		});

		const repaired = await store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength });
		assert.equal(repaired.created, true, "corrupt Azure CAS key must be repaired via If-Match");
		assert.equal(sawIfMatchRepair, true, "repair must use conditional If-Match");
		assert.equal(sawCommitMd5, true, "multipart commitBlockList must send whole-blob Content-MD5");
		assert.equal(deleteCalls, 0, "sp=rcw hot path must NEVER call DELETE");
		assert.deepEqual(await store.get(key, { expectedSha256: hash }), payload);
		await store.close();
	});

	it("S3: classifies exhausted HTTP 503 as throttled and conditionally repairs corrupt CAS key via If-Match with zero DELETE calls", async () => {
		let always503 = true;
		let deleteCalls = 0;
		let sawIfMatchRepair = false;
		const objects = new Map<string, { data: Buffer; etag: string; sha256?: string }>();

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			if (req.method === "DELETE") {
				deleteCalls += 1;
				res.writeHead(403);
				res.end("<Error><Code>AccessDenied</Code></Error>");
				return;
			}
			if (always503) {
				await readBody(req);
				res.writeHead(503, { "retry-after": "0", "content-type": "application/xml" });
				res.end("<Error><Code>SlowDown</Code><Message>Reduce request rate</Message></Error>");
				return;
			}
			const objKey = parsed.pathname;
			if (req.method === "PUT") {
				const body = await readBody(req);
				const existing = objects.get(objKey);
				if (req.headers["if-none-match"] === "*" && existing) {
					res.writeHead(412, { "content-type": "application/xml" });
					res.end("<Error><Code>PreconditionFailed</Code></Error>");
					return;
				}
				if (req.headers["if-match"] && existing) {
					if (req.headers["if-match"] !== existing.etag) {
						res.writeHead(412, { "content-type": "application/xml" });
						res.end("<Error><Code>PreconditionFailed</Code></Error>");
						return;
					}
					sawIfMatchRepair = true;
				}
				const etag = `"${createHash("md5").update(body).digest("hex")}"`;
				objects.set(objKey, {
					data: body,
					etag,
					sha256: String(req.headers["x-amz-meta-sha256"] ?? ""),
				});
				res.writeHead(200, { etag, date: new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "HEAD" || req.method === "GET") {
				const existing = objects.get(objKey);
				if (!existing) {
					res.writeHead(404);
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-length": String(existing.data.byteLength),
					etag: existing.etag,
					...(existing.sha256 ? { "x-amz-meta-sha256": existing.sha256 } : {}),
					"last-modified": new Date().toUTCString(),
					date: new Date().toUTCString(),
				});
				if (req.method === "GET") res.end(existing.data);
				else res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		const store = await openSnapshotObjectStore({
			url: "s3://test-bucket/p1",
			s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
			credential: {
				type: "aws-session",
				accessKeyId: "AKIAIOSFODNN7EXAMPLE",
				secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
				expiresAt: "2099-01-01T00:00:00Z",
			},
			tuning: { maxRetries: 1, retryBaseDelayMs: 5, retryMaxDelayMs: 10 },
		});

		const payload = new TextEncoder().encode("valid-s3-cas-payload-for-repair");
		const hash = sha256Bytes(payload);
		const key = dataObjectKey(hash);

		// 1. Exhausted 503 maps to `throttled`
		await assert.rejects(
			() => store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "throttled",
		);

		// 2. Corrupt CAS object already exists (same size, stale sha256 metadata, wrong ETag/bytes)
		always503 = false;
		const corrupt = new Uint8Array(payload.byteLength).fill(0xee);
		objects.set(`/test-bucket/p1/${key}`, {
			data: Buffer.from(corrupt),
			etag: `"${createHash("md5").update(corrupt).digest("hex")}"`,
			sha256: hash,
		});

		const repaired = await store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength });
		assert.equal(repaired.created, true, "corrupt S3 CAS object must be conditionally repaired, never deduped");
		assert.equal(sawIfMatchRepair, true, "repair must use conditional If-Match");
		assert.equal(deleteCalls, 0, "hot path must NEVER issue DELETE");
		assert.deepEqual(await store.get(key, { expectedSha256: hash }), payload);
		await store.close();
	});

	for (const provider of ["azure", "s3"] as const) {
		it(`${provider === "azure" ? "Azure" : "S3"}: a ranged read of a content-addressed object completes while a save re-stamps it, and a read without a digest keeps its ETag pin`, async () => {
			const payload = Buffer.alloc(3 * S3_MIN_MULTIPART_PART_BYTES + 12_345);
			for (let i = 0; i < payload.length; i += 4093) payload[i] = (i * 7) & 0xff;
			const hash = sha256Bytes(payload);
			const key = dataObjectKey(hash);
			let etag = '"before-touch"';
			let rangedGets = 0;
			let refusedRanges = 0;
			let touchOnFirstRange = true;

			const srv = await startHttpServer(async (req, res) => {
				await readBody(req);
				if (!new URL(req.url ?? "/", "http://127.0.0.1").pathname.endsWith(key)) {
					res.writeHead(404);
					res.end();
					return;
				}
				const headers = { etag, "last-modified": new Date().toUTCString(), date: new Date().toUTCString() };
				if (req.method === "HEAD") {
					res.writeHead(200, { ...headers, "content-length": String(payload.byteLength) });
					res.end();
					return;
				}
				const ifMatch = req.headers["if-match"];
				if (ifMatch !== undefined && ifMatch !== etag) {
					refusedRanges += 1;
					res.writeHead(412, {
						...(provider === "azure" ? { "x-ms-error-code": "ConditionNotMet" } : {}),
						"content-type": "application/xml",
					});
					res.end(provider === "azure" ? "" : "<Error><Code>PreconditionFailed</Code></Error>");
					return;
				}
				const range = String(req.headers["x-ms-range"] ?? req.headers.range ?? "");
				const match = /^bytes=(\d+)-(\d+)$/u.exec(range);
				if (!match) {
					res.writeHead(200, { ...headers, "content-length": String(payload.byteLength) });
					res.end(payload);
					return;
				}
				const start = Number(match[1]);
				const end = Math.min(Number(match[2]), payload.byteLength - 1);
				rangedGets += 1;
				// A save on another machine re-stamps the object right after the first range is served.
				if (rangedGets === 1 && touchOnFirstRange) etag = '"after-touch"';
				res.writeHead(206, {
					...headers,
					"content-length": String(end - start + 1),
					"content-range": `bytes ${start}-${end}/${payload.byteLength}`,
				});
				res.end(payload.subarray(start, end + 1));
			});
			serversToClose.push(srv.close);

			const tuning = {
				multipartThresholdBytes: S3_MIN_MULTIPART_PART_BYTES,
				multipartPartBytes: S3_MIN_MULTIPART_PART_BYTES,
				multipartConcurrency: 2,
				maxRetries: 1,
				retryBaseDelayMs: 5,
				retryMaxDelayMs: 10,
			};
			// The verified-object memo lives in the cache folder: it may vouch only for a version every range came from.
			const memoEntries = async (cacheDir: string) =>
				(
					await readdir(join(cacheDir, "verified-memo"), { recursive: true, withFileTypes: true }).catch(() => [])
				).filter((entry) => entry.isFile()).length;
			const openStore = (cacheDir: string) =>
				provider === "azure"
					? openSnapshotObjectStore({
							url: "az://devstoreaccount1/snapshots/wake",
							azure: { endpoint: srv.url },
							credential: {
								type: "azure-sas",
								sas: "sv=2025-01-05&sr=c&sp=r&sig=READ",
								expiresAt: "2099-01-01T00:00:00Z",
							},
							tuning,
							cacheDir,
							cacheWriteThrough: false,
						})
					: openSnapshotObjectStore({
							url: "s3://test-bucket/wake",
							s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
							credential: {
								type: "aws-session",
								accessKeyId: "AKIAIOSFODNN7EXAMPLE",
								secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
								expiresAt: "2099-01-01T00:00:00Z",
							},
							tuning,
							cacheDir,
							cacheWriteThrough: false,
						});
			const cacheDir = join(tempDir, `${provider}-memo`);
			const store = await openStore(cacheDir);
			try {
				const dest = join(tempDir, `${provider}-base.bin`);
				assert.equal(await store.getToFile(key, dest, { expectedSha256: hash }), true);
				assert.ok(rangedGets >= 4, `expected a ranged read, saw ${rangedGets} ranged GETs`);
				assert.equal(refusedRanges, 0);
				assert.deepEqual(await readFile(dest), payload);
				assert.equal(await memoEntries(cacheDir), 0, "the memo vouched for the version the ranges didn't read");

				// When every range comes from the version the HEAD saw, that version is remembered as verified.
				touchOnFirstRange = false;
				rangedGets = 0;
				const controlDir = join(tempDir, `${provider}-memo-control`);
				const control = await openStore(controlDir);
				try {
					assert.equal(
						await control.getToFile(key, join(tempDir, `${provider}-again.bin`), { expectedSha256: hash }),
						true,
					);
				} finally {
					await control.close();
				}
				assert.ok(rangedGets >= 4);
				assert.equal(await memoEntries(controlDir), 1);

				touchOnFirstRange = true;
				etag = '"before-touch"';
				rangedGets = 0;
				await assert.rejects(
					store.getToFile(key, join(tempDir, `${provider}-unverified.bin`), { expectedSha256: null }),
					(error: unknown) => error instanceof SnapshotStoreError && error.code === "precondition-failed",
				);
				assert.ok(refusedRanges > 0);
			} finally {
				await store.close();
			}
		});
	}

	it("Local (file://): conditionally repairs corrupt CAS object atomically while still refusing conflicting manifests", async () => {
		const root = join(tempDir, "local-repair");
		const store = await openSnapshotObjectStore({ url: pathToFileURL(root).toString() });

		const payload = new TextEncoder().encode("valid-local-cas-payload-1234567890");
		const hash = sha256Bytes(payload);
		const key = dataObjectKey(hash);

		// Seed a corrupt truncated file at the content-addressed key
		const targetPath = join(root, ...key.split("/"));
		await mkdir(dirname(targetPath), { recursive: true });
		await writeFile(targetPath, new Uint8Array(payload.byteLength).fill(0xbb));

		const repaired = await store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength });
		assert.equal(repaired.created, true, "corrupt local CAS file must be conditionally repaired");
		assert.deepEqual(new Uint8Array(await readFile(targetPath)), payload);

		// Conflicting non-CAS manifest key must STILL reject with corrupt and preserve original bytes!
		const mKey = manifestObjectKey("immutable-manifest-1");
		const m1 = new TextEncoder().encode('{"version":2,"snap":"a"}');
		const m2 = new TextEncoder().encode('{"version":2,"snap":"b"}');
		assert.equal((await store.putIfAbsent(mKey, m1, { sha256: sha256Bytes(m1), size: m1.byteLength })).created, true);
		await assert.rejects(
			() => store.putIfAbsent(mKey, m2, { sha256: sha256Bytes(m2), size: m2.byteLength }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
		);
		assert.deepEqual(await store.get(mKey, { expectedSha256: sha256Bytes(m1) }), m1);
		await store.close();
	});

	it("Azure: content-bound block IDs ignore stale blocks, dedupe verifies bytes (never forged MD5) via HEAD-first with zero re-upload, and mismatched connection string is rejected", async () => {
		// Mismatched AZURE_STORAGE_CONNECTION_STRING AccountName is rejected cleanly.
		await assert.rejects(
			() =>
				openSnapshotObjectStore({
					url: "az://realprodacct/snapshots/p1",
					env: {
						AZURE_STORAGE_CONNECTION_STRING:
							"DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;",
					},
				}),
			(err: unknown) => err instanceof SnapshotConfigError && err.code === "invalid-setting",
		);

		let getBlockListCalls = 0;
		let stageBlockCalls = 0;
		const staged = new Map<string, Buffer>();
		const blobs = new Map<string, { data: Buffer; etag: string; md5?: string; sha256?: string }>();

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			const comp = parsed.searchParams.get("comp");
			const blobKey = parsed.pathname;

			if (req.method === "GET" && comp === "blocklist") {
				getBlockListCalls += 1;
				res.writeHead(403);
				res.end();
				return;
			}
			if (req.method === "PUT" && comp === "block") {
				stageBlockCalls += 1;
				const id = parsed.searchParams.get("blockid") ?? "";
				staged.set(id, await readBody(req));
				res.writeHead(201, { date: new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "PUT" && comp === "blocklist") {
				const xml = (await readBody(req)).toString("utf8");
				const existing = blobs.get(blobKey);
				if (req.headers["if-none-match"] === "*" && existing) {
					res.writeHead(409, { "x-ms-error-code": "BlobAlreadyExists" });
					res.end();
					return;
				}
				const ids = [...xml.matchAll(/<Latest>([^<]+)<\/Latest>/gu)].map((m) => m[1]!);
				const assembled = Buffer.concat(ids.map((id) => staged.get(id) ?? Buffer.alloc(0)));
				const etag = `"az-${Date.now()}-${Math.random()}"`;
				// Emulate real Azure Put Block List: stores client-declared Content-MD5 WITHOUT validating it!
				blobs.set(blobKey, {
					data: assembled,
					etag,
					md5:
						typeof req.headers["x-ms-blob-content-md5"] === "string"
							? req.headers["x-ms-blob-content-md5"]
							: undefined,
					sha256: String(req.headers["x-ms-meta-sha256"] ?? ""),
				});
				res.writeHead(201, { etag, "last-modified": new Date().toUTCString(), date: new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "HEAD" || req.method === "GET") {
				const existing = blobs.get(blobKey);
				if (!existing) {
					res.writeHead(404, { "x-ms-error-code": "BlobNotFound" });
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-length": String(existing.data.byteLength),
					etag: existing.etag,
					...(existing.md5 ? { "content-md5": existing.md5 } : {}),
					...(existing.sha256 ? { "x-ms-meta-sha256": existing.sha256 } : {}),
					"last-modified": new Date().toUTCString(),
					date: new Date().toUTCString(),
				});
				if (req.method === "GET") res.end(existing.data);
				else res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		const store = await openSnapshotObjectStore({
			url: "az://devstoreaccount1/snapshots/content-bound",
			azure: { endpoint: srv.url },
			credential: { type: "azure-sas", sas: "sv=2025-01-05&sp=rcw&sig=OK", expiresAt: "2099-01-01T00:00:00Z" },
			tuning: { multipartThresholdBytes: 64 * 1024, multipartPartBytes: 7 * 16 * 1024 },
		});

		const bytes = new Uint8Array(20 * 16 * 1024);
		for (let i = 0; i < bytes.length; i += 31) bytes[i] = (i * 7) & 0xff;
		const sha = sha256Bytes(bytes);
		const key = dataObjectKey(sha);

		// Pre-stage stale deterministic block ID `atomic-part-00000003` from another writer
		staged.set(Buffer.from("atomic-part-00000003", "utf8").toString("base64"), Buffer.alloc(6 * 16 * 1024, 0xaa));

		const first = await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
		assert.equal(first.created, true);
		assert.equal(getBlockListCalls, 0, "Azure multipart must never call getBlockList");
		const stored = blobs.get(`/snapshots/content-bound/${key}`);
		assert.ok(stored);
		assert.equal(sha256Bytes(new Uint8Array(stored.data)), sha);

		// Second putIfAbsent (dedupe) hits HEAD first and uploads zero blocks.
		const callsBeforeDedupe = stageBlockCalls;
		const second = await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
		assert.equal(second.created, false);
		assert.equal(stageBlockCalls, callsBeforeDedupe, "HEAD-first dedupe must upload zero blocks");

		// Corrupt the stored bytes while keeping forged matching Content-MD5 and x-ms-meta-sha256.
		// Azure Put Block List doesn't validate Content-MD5; dedupe MUST verify bytes and repair via If-Match!
		blobs.set(`/snapshots/content-bound/${key}`, {
			data: Buffer.alloc(bytes.byteLength, 0xfe),
			etag: '"forged-md5-etag"',
			md5: createHash("md5").update(bytes).digest("base64"), // forged MD5 matching valid bytes!
			sha256: sha,
		});
		const repaired = await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
		assert.equal(repaired.created, true, "forged-MD5 corrupt blob must be caught via streaming SHA-256 and repaired");
		assert.equal(sha256Bytes(new Uint8Array(blobs.get(`/snapshots/content-bound/${key}`)!.data)), sha);
		await store.close();
	});

	it("S3: handles SSE-KMS and DSSE-KMS default buckets without kmsKeyId config, verifies per-part x-amz-checksum-sha256 with 0 read-back bytes, and falls back to read-back when checksums are unsupported", async () => {
		const objects = new Map<
			string,
			{ data: Buffer; etag: string; sha256?: string; sse: string; checksumSha256?: string }
		>();
		const parts = new Map<string, Map<number, { data: Buffer; checksumSha256?: string }>>();
		let uploadPartRequests = 0;
		let getRequests = 0;
		let downloadedBytes = 0;
		let checksumAlgorithmSupported = true;
		let uploadSeq = 0;

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			const key = parsed.pathname;
			const uploadId = parsed.searchParams.get("uploadId");
			if (req.method === "POST" && parsed.searchParams.has("uploads")) {
				const requestedAlgo = req.headers["x-amz-checksum-algorithm"];
				if (requestedAlgo !== undefined && !checksumAlgorithmSupported) {
					res.writeHead(501, { "content-type": "application/xml" });
					res.end("<Error><Code>NotImplemented</Code><Message>Checksum algorithm not supported</Message></Error>");
					return;
				}
				const id = `kms-up-${++uploadSeq}`;
				parts.set(id, new Map());
				res.writeHead(200, {
					"content-type": "application/xml",
					"x-amz-server-side-encryption": "aws:kms",
					...(requestedAlgo ? { "x-amz-checksum-algorithm": String(requestedAlgo) } : {}),
					date: new Date().toUTCString(),
				});
				res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
				return;
			}
			if (req.method === "PUT" && uploadId !== null) {
				uploadPartRequests += 1;
				const partNum = Number(parsed.searchParams.get("partNumber"));
				const body = await readBody(req);
				const hdrChecksum = req.headers["x-amz-checksum-sha256"];
				let echoedChecksum: string | undefined;
				if (typeof hdrChecksum === "string") {
					const actual = createHash("sha256").update(body).digest("base64");
					if (actual !== hdrChecksum) {
						res.writeHead(400, { "content-type": "application/xml" });
						res.end(
							"<Error><Code>XAmzContentChecksumMismatch</Code><Message>The provided x-amz-checksum header does not match.</Message></Error>",
						);
						return;
					}
					echoedChecksum = actual;
				}
				parts.get(uploadId)?.set(partNum, { data: body, checksumSha256: echoedChecksum });
				// Non-MD5 KMS ETag (32 hex chars that do NOT equal MD5 of plaintext!)
				res.writeHead(200, {
					etag: `"${"1".repeat(31)}${partNum}"`,
					"x-amz-server-side-encryption": "aws:kms",
					...(echoedChecksum ? { "x-amz-checksum-sha256": echoedChecksum } : {}),
					date: new Date().toUTCString(),
				});
				res.end();
				return;
			}
			if (req.method === "POST" && uploadId !== null) {
				await readBody(req);
				const partMap = parts.get(uploadId) ?? new Map();
				const sorted = [...partMap.entries()].sort((a, b) => a[0] - b[0]);
				const full = Buffer.concat(sorted.map(([, p]) => p.data));
				const etag = `"${"f".repeat(32)}-${sorted.length}"`;
				let compositeChecksumSha256: string | undefined;
				if (sorted.length > 0 && sorted.every(([, p]) => p.checksumSha256 !== undefined)) {
					const comp = createHash("sha256");
					for (const [, p] of sorted) comp.update(Buffer.from(p.checksumSha256!, "base64"));
					compositeChecksumSha256 = `${comp.digest("base64")}-${sorted.length}`;
				}
				objects.set(key, {
					data: full,
					etag,
					sha256: sha256Bytes(new Uint8Array(full)),
					sse: "aws:kms",
					checksumSha256: compositeChecksumSha256,
				});
				res.writeHead(200, {
					"content-type": "application/xml",
					"x-amz-server-side-encryption": "aws:kms",
					...(compositeChecksumSha256 ? { "x-amz-checksum-sha256": compositeChecksumSha256 } : {}),
					etag,
					date: new Date().toUTCString(),
				});
				res.end(
					`<CompleteMultipartUploadResult><ETag>${etag}</ETag>${compositeChecksumSha256 ? `<ChecksumSHA256>${compositeChecksumSha256}</ChecksumSHA256>` : ""}</CompleteMultipartUploadResult>`,
				);
				return;
			}
			if (req.method === "PUT") {
				const body = await readBody(req);
				const hdrChecksum = req.headers["x-amz-checksum-sha256"];
				const echoedChecksum =
					typeof hdrChecksum === "string" && checksumAlgorithmSupported
						? createHash("sha256").update(body).digest("base64")
						: undefined;
				// Server encrypts with aws:kms:dsse by bucket default -> ETag is NOT MD5 of plaintext!
				const etag = `"${"a".repeat(32)}"`;
				objects.set(key, {
					data: body,
					etag,
					sha256: String(req.headers["x-amz-meta-sha256"] ?? ""),
					sse: "aws:kms:dsse",
					checksumSha256: echoedChecksum,
				});
				res.writeHead(200, {
					etag,
					"x-amz-server-side-encryption": "aws:kms:dsse",
					...(echoedChecksum ? { "x-amz-checksum-sha256": echoedChecksum } : {}),
					date: new Date().toUTCString(),
				});
				res.end();
				return;
			}
			if (req.method === "HEAD" || req.method === "GET") {
				const obj = objects.get(key);
				if (!obj) {
					res.writeHead(404);
					res.end("<Error><Code>NoSuchKey</Code></Error>");
					return;
				}
				res.writeHead(200, {
					"content-length": String(obj.data.byteLength),
					etag: obj.etag,
					"x-amz-server-side-encryption": obj.sse,
					...(obj.sha256 ? { "x-amz-meta-sha256": obj.sha256 } : {}),
					...(obj.checksumSha256 ? { "x-amz-checksum-sha256": obj.checksumSha256 } : {}),
					"last-modified": new Date().toUTCString(),
					date: new Date().toUTCString(),
				});
				if (req.method === "GET") {
					getRequests += 1;
					downloadedBytes += obj.data.byteLength;
					res.end(obj.data);
				} else {
					res.end();
				}
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		// Notice: NO kmsKeyId configured in options.s3! Bucket default SSE-KMS/DSSE-KMS must still succeed!
		const store = await openSnapshotObjectStore({
			url: "s3://kms-default-bucket/prefix",
			s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
			tuning: {
				multipartThresholdBytes: S3_MIN_MULTIPART_PART_BYTES,
				multipartPartBytes: S3_MIN_MULTIPART_PART_BYTES,
			},
		});

		// 1. Single-shot put on DSSE-KMS default bucket (server validates x-amz-checksum-sha256 -> 0 GET bytes!)
		const small = new TextEncoder().encode("sse-dsse-kms-default-bucket-payload");
		const smallSha = sha256Bytes(small);
		const smallRes = await store.putIfAbsent(dataObjectKey(smallSha), small, {
			sha256: smallSha,
			size: small.byteLength,
		});
		assert.equal(smallRes.created, true);
		assert.equal(downloadedBytes, 0);

		// 2. Multipart put on SSE-KMS default bucket with per-part x-amz-checksum-sha256 -> 0 read-back bytes!
		const large = new Uint8Array(S3_MIN_MULTIPART_PART_BYTES + 4096);
		for (let i = 0; i < large.length; i += 4096) large[i] = (i >>> 12) & 0xff;
		const largeSha = sha256Bytes(large);
		const largeKey = dataObjectKey(largeSha);
		const mpRes = await store.putIfAbsent(largeKey, large, { sha256: largeSha, size: large.byteLength });
		assert.equal(mpRes.created, true);
		assert.equal(uploadPartRequests, 2);
		assert.equal(getRequests, 0, "SSE-KMS multipart with server-validated SHA-256 checksums must download 0 bytes");
		assert.equal(downloadedBytes, 0);

		// 3. Second putIfAbsent hits HEAD first and uploads zero parts (and downloads 0 bytes).
		const dedup = await store.putIfAbsent(largeKey, large, { sha256: largeSha, size: large.byteLength });
		assert.equal(dedup.created, false);
		assert.equal(uploadPartRequests, 2, "HEAD-first dedupe must upload zero multipart parts");
		assert.equal(downloadedBytes, 0);
		await store.close();

		// 4. Fallback when an S3-compatible server does NOT support checksum headers (501 NotImplemented):
		//    must fall back to streaming SHA-256 read-back to prove SSE-KMS multipart integrity!
		checksumAlgorithmSupported = false;
		const noChecksumStore = await openSnapshotObjectStore({
			url: "s3://kms-default-bucket/no-checksum",
			s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
			tuning: {
				multipartThresholdBytes: S3_MIN_MULTIPART_PART_BYTES,
				multipartPartBytes: S3_MIN_MULTIPART_PART_BYTES,
			},
		});
		const fallbackPayload = new Uint8Array(S3_MIN_MULTIPART_PART_BYTES + 8192);
		for (let i = 0; i < fallbackPayload.length; i += 4096) fallbackPayload[i] = ((i >>> 12) + 7) & 0xff;
		const fallbackSha = sha256Bytes(fallbackPayload);
		const fbRes = await noChecksumStore.putIfAbsent(dataObjectKey(fallbackSha), fallbackPayload, {
			sha256: fallbackSha,
			size: fallbackPayload.byteLength,
		});
		assert.equal(fbRes.created, true);
		assert.equal(
			downloadedBytes,
			fallbackPayload.byteLength,
			"SSE-KMS server without checksum support must still verify via full streaming read-back",
		);
		await noChecksumStore.close();
	});

	it("S3: dedupes an SSE-KMS multipart object uploaded with another part size of the same part count by reading it back, never as corrupt", async () => {
		const srv = await startKmsChecksumS3Server({ echoPartChecksum: true });
		serversToClose.push(srv.close);

		const openWithPartBytes = (multipartPartBytes: number) =>
			openSnapshotObjectStore({
				url: "s3://part-size-bucket/prefix",
				s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
				env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
				tuning: { multipartThresholdBytes: S3_MIN_MULTIPART_PART_BYTES, multipartPartBytes },
			});

		// 9 MiB is 2 parts at 6 MiB (6 + 3) and 2 parts at 5 MiB (5 + 4): same part count, different composite checksum.
		const payload = new Uint8Array(9 * 1024 * 1024);
		for (let i = 0; i < payload.length; i += 4096) payload[i] = (i >>> 12) & 0xff;
		const sha = sha256Bytes(payload);
		const key = dataObjectKey(sha);

		const writer = await openWithPartBytes(6 * 1024 * 1024);
		const created = await writer.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength });
		assert.equal(created.created, true);
		assert.equal(srv.counts.uploadParts, 2);
		assert.equal(srv.counts.gets, 0, "the writer verifies its own upload from the composite checksum");
		await writer.close();

		const deduper = await openWithPartBytes(5 * 1024 * 1024);
		const deduped = await deduper.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength });
		assert.equal(deduped.created, false, "a valid object uploaded with another part size must be reused");
		assert.equal(srv.counts.uploadParts, 2, "dedupe must not re-upload or repair a valid object");
		assert.equal(srv.counts.gets, 1, "the composite checksum from another part size is checked by one read-back");
		await deduper.close();
	});

	it("S3: lists each part's SHA-256 checksum in CompleteMultipartUpload when the server validates part checksums without echoing them", async () => {
		const srv = await startKmsChecksumS3Server({ echoPartChecksum: false });
		serversToClose.push(srv.close);
		const store = await openSnapshotObjectStore({
			url: "s3://no-echo-bucket/prefix",
			s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
			tuning: {
				multipartThresholdBytes: S3_MIN_MULTIPART_PART_BYTES,
				multipartPartBytes: S3_MIN_MULTIPART_PART_BYTES,
			},
		});
		const payload = new Uint8Array(S3_MIN_MULTIPART_PART_BYTES + 4096);
		for (let i = 0; i < payload.length; i += 4096) payload[i] = ((i >>> 12) + 3) & 0xff;
		const sha = sha256Bytes(payload);
		const res = await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		assert.equal(res.created, true);
		assert.equal(srv.counts.uploadParts, 2);
		assert.equal(srv.counts.gets, 0, "the composite checksum verifies the commit without a read-back");
		await store.close();
	});

	const openKmsChecksumStore = (
		srv: KmsChecksumS3Server,
		prefix: string,
		multipartPartBytes = S3_MIN_MULTIPART_PART_BYTES,
	) =>
		openSnapshotObjectStore({
			url: `s3://kms-checksum-bucket/${prefix}`,
			s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
			tuning: {
				multipartThresholdBytes: S3_MIN_MULTIPART_PART_BYTES,
				multipartPartBytes,
				maxRetries: 2,
				retryBaseDelayMs: 5,
				retryMaxDelayMs: 20,
			},
		});

	const patternedPayload = (size: number, seed: number) => {
		const payload = new Uint8Array(size);
		for (let i = 0; i < payload.length; i += 4096) payload[i] = ((i >>> 12) + seed) & 0xff;
		return payload;
	};

	it("S3: never verifies a replaced object with the checksum that CompleteMultipartUpload reported for the upload it replaced", async () => {
		const replacementEtags: readonly ((completed: string) => string)[] = [
			() => '"0123456789abcdef0123456789abcdef"',
			(completed) => completed.toUpperCase(),
			(completed) => `W/${completed}`,
		];
		for (const [index, replacementEtag] of replacementEtags.entries()) {
			let replaced = false;
			const srv = await startKmsChecksumS3Server({ echoPartChecksum: true });
			serversToClose.push(srv.close);
			const store = await openKmsChecksumStore(srv, `replaced-${index}`);
			const payload = patternedPayload(S3_MIN_MULTIPART_PART_BYTES + 4096, 11 + index);
			const sha = sha256Bytes(payload);
			const key = dataObjectKey(sha);
			const path = `/kms-checksum-bucket/replaced-${index}/${key}`;
			const setObject = srv.objects.set.bind(srv.objects);
			srv.objects.set = (objectPath, obj) => {
				setObject(objectPath, obj);
				if (objectPath === path && !replaced) {
					replaced = true;
					// Another writer replaces the object right after this upload completes: same size and metadata,
					// different bytes, no checksum, and an ETag that differs only in case or strength, or entirely.
					setObject(objectPath, {
						data: Buffer.alloc(obj.data.byteLength, 0x5a),
						etag: replacementEtag(obj.etag),
						sha256: obj.sha256,
					});
				}
				return srv.objects;
			};

			const res = await store.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength });
			assert.equal(res.created, true);
			assert.ok(srv.counts.gets >= 1, `replacement ${index}: read back, not verified by the old checksum`);
			assert.equal(
				sha256Bytes(new Uint8Array(srv.objects.get(path)!.data)),
				sha,
				`replacement ${index}: payload kept`,
			);
			await store.close();
		}
	});

	it("S3: dedupe never accepts a composite checksum computed from a source that is not the expected bytes", async () => {
		const srv = await startKmsChecksumS3Server({ echoPartChecksum: true });
		serversToClose.push(srv.close);
		const store = await openKmsChecksumStore(srv, "stale-source");
		const expected = patternedPayload(S3_MIN_MULTIPART_PART_BYTES + 4096, 21);
		const sha = sha256Bytes(expected);
		const key = dataObjectKey(sha);
		const staleSource = patternedPayload(expected.byteLength, 22);
		// The stored object claims the expected SHA-256 in its metadata but holds the stale source bytes.
		srv.objects.set(`/kms-checksum-bucket/stale-source/${key}`, {
			data: Buffer.from(staleSource),
			etag: '"fedcba9876543210fedcba9876543210-2"',
			sha256: sha,
			checksumSha256: compositeSha256(staleSource, S3_MIN_MULTIPART_PART_BYTES),
		});

		await assert.rejects(
			() => store.putIfAbsent(key, staleSource, { sha256: sha, size: staleSource.byteLength }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
		);
		assert.equal(srv.counts.gets, 1, "the stored bytes are read back instead of trusting the composite checksum");
		await store.close();
	});

	it("S3: a CompleteMultipartUpload answered with HTTP 200 and a PreconditionFailed error dedupes the object that won", async () => {
		const errorBodies = [
			"<Error><Code>PreconditionFailed</Code><Message>At least one of the pre-conditions you specified did not hold</Message></Error>",
			'<?xml version="1.0" encoding="UTF-8"?>\n<Error xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Code>PreconditionFailed</Code><Message>At least one of the pre-conditions you specified did not hold</Message></Error>',
			'<s3:Error xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/"><s3:Code>PreconditionFailed</s3:Code><s3:Message>At least one of the pre-conditions you specified did not hold</s3:Message></s3:Error>',
		];
		for (const [index, errorBody] of errorBodies.entries()) {
			const payload = patternedPayload(9 * 1024 * 1024, 31 + index);
			const sha = sha256Bytes(payload);
			const key = dataObjectKey(sha);
			const path = `/kms-checksum-bucket/lost-create-${index}/${key}`;
			const srv = await startKmsChecksumS3Server({
				echoPartChecksum: true,
				onComplete: (completePath) => {
					if (completePath !== path || srv.objects.has(path)) return undefined;
					// Another writer created the same bytes with 6 MiB parts first.
					srv.objects.set(path, {
						data: Buffer.from(payload),
						etag: '"00112233445566778899aabbccddeeff-2"',
						sha256: sha,
						checksumSha256: compositeSha256(payload, 6 * 1024 * 1024),
					});
					return errorBody;
				},
			});
			serversToClose.push(srv.close);
			const store = await openKmsChecksumStore(srv, `lost-create-${index}`, 5 * 1024 * 1024);

			const res = await store.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength });
			assert.equal(res.created, false, `error body ${index}: the object that won the create is reused`);
			assert.equal(srv.counts.uploadParts, 2, `error body ${index}: no part is uploaded again`);
			assert.equal(srv.counts.gets, 1, `error body ${index}: the winner is checked by one read-back`);
			await store.close();
		}
	});

	it("S3: retries a CompleteMultipartUpload answered with HTTP 200 and no result document", async () => {
		let completes = 0;
		const srv = await startKmsChecksumS3Server({
			echoPartChecksum: true,
			onComplete: () => (++completes === 1 ? "" : undefined),
		});
		serversToClose.push(srv.close);
		const store = await openKmsChecksumStore(srv, "empty-complete");
		const payload = patternedPayload(S3_MIN_MULTIPART_PART_BYTES + 4096, 51);
		const sha = sha256Bytes(payload);

		const res = await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		assert.equal(res.created, true);
		assert.equal(completes, 2, "the empty answer is retried");
		assert.equal(srv.counts.uploadParts, 2, "the retry completes the same parts");
		await store.close();
	});

	it("S3: keeps text that a server sends out of checksum and completion errors", async () => {
		// A value shaped exactly like a base64 SHA-256 that isn't the part's checksum, and an undocumented error code.
		const digestShaped = Buffer.alloc(32, "CANARY").toString("base64");
		const unknownCode = "CanaryCode123";
		const echo = await startKmsChecksumS3Server({ echoPartChecksum: true, echoedPartChecksumOverride: digestShaped });
		serversToClose.push(echo.close);
		const payload = patternedPayload(S3_MIN_MULTIPART_PART_BYTES + 4096, 71);
		const sha = sha256Bytes(payload);
		const echoStore = await openKmsChecksumStore(echo, "echo-text");
		await assert.rejects(
			() => echoStore.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength }),
			(err: unknown) =>
				err instanceof SnapshotStoreError && err.code === "corrupt" && !String(err.message).includes(digestShaped),
		);
		await echoStore.close();

		const complete = await startKmsChecksumS3Server({
			echoPartChecksum: true,
			onComplete: () => `<Error><Code>${unknownCode}</Code><Message>${digestShaped}</Message></Error>`,
		});
		serversToClose.push(complete.close);
		const completeStore = await openKmsChecksumStore(complete, "complete-text");
		await assert.rejects(
			() => completeStore.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength }),
			(err: unknown) => {
				const text = `${String(err)} ${String((err as { cause?: unknown }).cause)}`;
				return err instanceof SnapshotStoreError && !text.includes(digestShaped) && !text.includes(unknownCode);
			},
		);
		await completeStore.close();
	});

	it("S3: restarts a multipart upload without checksums when a part rejects the checksum header that the upload accepted", async () => {
		const srv = await startKmsChecksumS3Server({ echoPartChecksum: true, partChecksumHeader: "unsupported" });
		serversToClose.push(srv.close);
		const payload = patternedPayload(S3_MIN_MULTIPART_PART_BYTES + 4096, 41);
		const sha = sha256Bytes(payload);

		const store = await openKmsChecksumStore(srv, "part-rejects-checksum");
		const res = await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		assert.equal(res.created, true);
		assert.equal(srv.counts.createsWithChecksum, 1);
		assert.equal(srv.counts.creates, 2, "the upload restarts once, without checksums");
		assert.equal(srv.counts.gets, 1, "an upload without checksums on an SSE-KMS bucket is verified by one read-back");
		await store.close();

		async function* once(): AsyncIterable<Uint8Array> {
			yield payload;
		}
		const streamStore = await openKmsChecksumStore(srv, "part-rejects-checksum-stream");
		await assert.rejects(
			() =>
				streamStore.putIfAbsent(
					dataObjectKey(sha),
					{ stream: once(), size: payload.byteLength },
					{
						sha256: sha,
						size: payload.byteLength,
					},
				),
			(err: unknown) =>
				err instanceof SnapshotStoreError &&
				err.code === "request-rejected" &&
				err.retryable &&
				/rejected them on a part/u.test(err.summary),
		);
		await streamStore.close();
	});

	it("S3: reports no ETag for a dedupe verified by a read-back that returned none", async () => {
		const srv = await startKmsChecksumS3Server({ echoPartChecksum: true, omitGetEtag: true });
		serversToClose.push(srv.close);
		const payload = patternedPayload(9 * 1024 * 1024, 61);
		const sha = sha256Bytes(payload);
		const key = dataObjectKey(sha);
		const writer = await openKmsChecksumStore(srv, "no-get-etag", 6 * 1024 * 1024);
		await writer.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength });
		await writer.close();

		const deduper = await openKmsChecksumStore(srv, "no-get-etag", 5 * 1024 * 1024);
		const deduped = await deduper.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength });
		assert.equal(deduped.created, false);
		assert.equal(srv.counts.gets, 1);
		assert.equal(deduped.etag, undefined, "the read-back verified a version it could not name");
		await deduper.close();
	});

	it("S3: keeps the checksum on when the server rejects it as invalid or as a digest mismatch rather than unsupported", async () => {
		for (const answer of ["invalid", "bad-digest", "not-implemented-mismatch"] as const) {
			const srv = await startKmsChecksumS3Server({ echoPartChecksum: true, singlePutChecksumHeader: answer });
			serversToClose.push(srv.close);
			const store = await openKmsChecksumStore(srv, `rejected-checksum-${answer}`);
			const payload = new TextEncoder().encode(`single-part payload whose checksum the server rejects: ${answer}`);
			const sha = sha256Bytes(payload);

			await assert.rejects(() =>
				store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength }),
			);
			assert.equal(srv.counts.singlePutsWithoutChecksum, 0, `${answer}: never repeated without the checksum`);
			await store.close();
		}
	});

	it("S3 presigned: sends checksum, streams filePath, retries 503, refreshes expired 401, verifies post-finalize, and enforces 5 GiB limit", async () => {
		const objects = new Map<string, { data: Buffer; etag: string; sha256?: string; checksumSha256?: string }>();
		let sawChecksumHeader = false;
		let rejectedExpiredOnce = false;
		let injected503Once = false;
		let presignGeneration = 1;

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			const key = parsed.pathname;
			const token = parsed.searchParams.get("tok");
			if (token === "expired" && !rejectedExpiredOnce) {
				rejectedExpiredOnce = true;
				await readBody(req);
				res.writeHead(401, { "content-type": "application/xml" });
				res.end("<Error><Code>ExpiredToken</Code><Message>Request has expired</Message></Error>");
				return;
			}
			if (req.method === "PUT" && !injected503Once) {
				injected503Once = true;
				await readBody(req);
				res.writeHead(503, { "retry-after": "0", "content-type": "application/xml" });
				res.end("<Error><Code>SlowDown</Code><Message>Slow down</Message></Error>");
				return;
			}
			if (req.method === "PUT") {
				const body = await readBody(req);
				const checksum = req.headers["x-amz-checksum-sha256"];
				if (typeof checksum === "string" && checksum.length > 0) sawChecksumHeader = true;
				const etag = `"${createHash("md5").update(body).digest("hex")}"`;
				objects.set(key, {
					data: body,
					etag,
					sha256: String(req.headers["x-amz-meta-sha256"] ?? ""),
					checksumSha256: typeof checksum === "string" ? checksum : undefined,
				});
				res.writeHead(200, {
					etag,
					...(typeof checksum === "string" ? { "x-amz-checksum-sha256": checksum } : {}),
					date: new Date().toUTCString(),
				});
				res.end();
				return;
			}
			if (req.method === "HEAD" || req.method === "GET") {
				const obj = objects.get(key);
				if (!obj) {
					res.writeHead(404);
					res.end("<Error><Code>NoSuchKey</Code></Error>");
					return;
				}
				res.writeHead(200, {
					"content-length": String(obj.data.byteLength),
					etag: obj.etag,
					...(obj.sha256 ? { "x-amz-meta-sha256": obj.sha256 } : {}),
					...(obj.checksumSha256 ? { "x-amz-checksum-sha256": obj.checksumSha256 } : {}),
					"last-modified": new Date().toUTCString(),
					date: new Date().toUTCString(),
				});
				if (req.method === "GET") res.end(obj.data);
				else res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		const store = await openSnapshotObjectStore({
			url: "s3://presign-bucket/p1",
			credential: async ({ forceRefresh } = {}) => {
				if (forceRefresh) presignGeneration += 1;
				const tok = presignGeneration === 1 ? "expired" : "fresh";
				return {
					type: "aws-presigned",
					expiresAt: "2099-01-01T00:00:00Z",
					presign: async (r) => `${srv.url}/${r.bucket}/${r.key}?tok=${tok}`,
				};
			},
			tuning: {
				multipartThresholdBytes: 64 * 1024,
				multipartPartBytes: S3_MIN_MULTIPART_PART_BYTES,
				maxRetries: 4,
				retryBaseDelayMs: 5,
				retryMaxDelayMs: 20,
			},
		});

		// Stream from filePath (> multipartThresholdBytes so streaming path runs without full heap buffer)
		const fileBytes = new Uint8Array(96 * 1024);
		for (let i = 0; i < fileBytes.length; i += 64) fileBytes[i] = (i >>> 6) & 0xff;
		const srcFile = join(tempDir, "presign-src.bin");
		await writeFile(srcFile, fileBytes);
		const sha = sha256Bytes(fileBytes);
		const key = dataObjectKey(sha);

		const putRes = await store.putIfAbsent(
			key,
			{ filePath: srcFile, size: fileBytes.byteLength },
			{ sha256: sha, size: fileBytes.byteLength },
		);
		assert.equal(putRes.created, true);
		assert.equal(sawChecksumHeader, true, "presigned PUT must send x-amz-checksum-sha256");
		assert.equal(rejectedExpiredOnce, true, "presigned client must refresh once on 401/expired signature");
		assert.equal(injected503Once, true, "presigned client must retry 503 via withSnapshotRetry");
		assert.deepEqual(await store.get(key, { expectedSha256: sha }), fileBytes);

		// >5 GiB must fail immediately with size-limit-exceeded (not invalid-key)
		await assert.rejects(
			() =>
				store.putIfAbsent(
					dataObjectKey("1".repeat(64)),
					{ filePath: srcFile, size: 6 * 1024 * 1024 * 1024 },
					{ sha256: "1".repeat(64), size: 6 * 1024 * 1024 * 1024 },
				),
			(err: unknown) =>
				err instanceof SnapshotStoreError && err.code === "size-limit-exceeded" && /5 GiB/.test(err.summary),
		);
		await store.close();
	});

	it("S3 presigned: writes the chain head through the callback with its If-None-Match or If-Match condition", async () => {
		const objects = new Map<string, { data: Buffer; etag: string }>();
		const headPuts: Record<string, string | undefined>[] = [];
		const srv = await startHttpServer(async (req, res) => {
			const key = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
			const existing = objects.get(key);
			if (req.method === "PUT") {
				const body = await readBody(req);
				const ifNoneMatch = req.headers["if-none-match"];
				const ifMatch = req.headers["if-match"];
				if (key.includes("/heads/")) headPuts.push({ "if-none-match": ifNoneMatch, "if-match": ifMatch });
				if ((ifNoneMatch === "*" && existing) || (ifMatch !== undefined && existing?.etag !== ifMatch)) {
					res.writeHead(412, { "content-type": "application/xml" });
					res.end(
						"<Error><Code>PreconditionFailed</Code><Message>At least one of the pre-conditions you specified did not hold</Message></Error>",
					);
					return;
				}
				const etag = `"${createHash("md5").update(body).digest("hex")}"`;
				objects.set(key, { data: body, etag });
				res.writeHead(200, { etag, date: new Date().toUTCString() });
				res.end();
				return;
			}
			if (!existing) {
				res.writeHead(404, { "content-type": "application/xml" });
				res.end(req.method === "GET" ? "<Error><Code>NoSuchKey</Code></Error>" : undefined);
				return;
			}
			res.writeHead(200, {
				"content-length": String(existing.data.byteLength),
				etag: existing.etag,
				"last-modified": new Date().toUTCString(),
				date: new Date().toUTCString(),
			});
			res.end(req.method === "GET" ? existing.data : undefined);
		});
		serversToClose.push(srv.close);

		const presigned: { method: string; key: string; headers: Record<string, string> }[] = [];
		const store = await openSnapshotObjectStore({
			url: "s3://presign-bucket/heads-tenant",
			credential: {
				type: "aws-presigned",
				presign: async (r) => {
					presigned.push({ method: r.method, key: r.key, headers: { ...r.headers } });
					return `${srv.url}/${r.bucket}/${r.key}?X-Amz-Signature=ok`;
				},
			},
			tuning: { maxRetries: 0 },
		});
		const head = (generation: number, writerId: string) => ({
			version: 1 as const,
			generation,
			writerId,
			snapshotId: `snap-${writerId}-${generation}`,
			manifestKey: `manifests/snap-${writerId}-${generation}.json`,
			manifestSha256: "a".repeat(64),
			baseFingerprint: "base",
			updatedAt: "2026-12-06T00:00:00.000Z",
		});

		const created = await store.compareAndSwapHead("chain", head(1, "w1"), { expectedHeadGeneration: 0 });
		const advanced = await store.compareAndSwapHead("chain", head(2, "w1"), {
			expectedHeadGeneration: 1,
			expectedEtag: created.etag,
		});
		await assert.rejects(
			() =>
				store.compareAndSwapHead("chain", head(2, "w2"), { expectedHeadGeneration: 1, expectedEtag: created.etag }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "chain-conflict",
		);
		assert.equal((await store.getHead("chain"))?.head.writerId, "w1");
		assert.equal((await store.getHead("chain"))?.etag, advanced.etag);

		const headPresigns = presigned.filter((p) => p.method === "PUT");
		assert.deepEqual(
			headPresigns.map((p) => [p.key, p.headers["if-none-match"], p.headers["if-match"]]),
			[
				["heads-tenant/heads/chain.json", "*", undefined],
				["heads-tenant/heads/chain.json", undefined, created.etag],
				["heads-tenant/heads/chain.json", undefined, created.etag],
			],
		);
		assert.deepEqual(headPuts, [
			{ "if-none-match": "*", "if-match": undefined },
			{ "if-none-match": undefined, "if-match": created.etag },
			{ "if-none-match": undefined, "if-match": created.etag },
		]);

		// A callback that edits the request it is given can't change the method or drop the condition.
		const editingStore = await openSnapshotObjectStore({
			url: "s3://presign-bucket/heads-tenant",
			credential: {
				type: "aws-presigned",
				presign: async (r) => {
					const edited = r as { method: string; headers?: Record<string, string> };
					edited.method = "DELETE";
					delete edited.headers?.["if-match"];
					delete edited.headers?.["if-none-match"];
					return `${srv.url}/${r.bucket}/${r.key}?X-Amz-Signature=ok`;
				},
			},
			tuning: { maxRetries: 0 },
		});
		await assert.rejects(
			() =>
				editingStore.compareAndSwapHead("chain", head(2, "w3"), {
					expectedHeadGeneration: 1,
					expectedEtag: created.etag,
				}),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "chain-conflict",
		);
		assert.deepEqual(headPuts.at(-1), { "if-none-match": undefined, "if-match": created.etag });
		assert.equal((await store.getHead("chain"))?.head.writerId, "w1");
		await editingStore.close();
		await store.close();
	});

	it("S3 presigned: a presign callback that throws ends the request at once, without retries or its own text", async () => {
		let serverRequests = 0;
		const srv = await startHttpServer(async (req, res) => {
			serverRequests += 1;
			await readBody(req);
			res.writeHead(500);
			res.end();
		});
		serversToClose.push(srv.close);
		const nextHead = {
			version: 1 as const,
			generation: 1,
			writerId: "w1",
			snapshotId: "snap-1",
			manifestKey: "manifests/snap-1.json",
			manifestSha256: "a".repeat(64),
			baseFingerprint: "base",
			updatedAt: "2026-12-06T00:00:00.000Z",
		};
		const casThrowing = async (thrown: unknown) => {
			let presignCalls = 0;
			const store = await openSnapshotObjectStore({
				url: "s3://presign-bucket/tenant-b",
				credential: {
					type: "aws-presigned",
					presign: async () => {
						presignCalls += 1;
						throw thrown;
					},
				},
				tuning: { maxRetries: 3, retryBaseDelayMs: 1, retryMaxDelayMs: 2 },
			});
			const error = await store.compareAndSwapHead("chain", nextHead, { expectedHeadGeneration: 0 }).then(
				() => assert.fail("compareAndSwapHead must fail when the presign callback throws"),
				(err: unknown) => err,
			);
			await store.close();
			return { error, presignCalls };
		};

		const secret = "sk-host-signer-4f9b2c1d8e7a";
		for (const thrown of [
			new Error(`host refused to presign outside tenant-a (signer key ${secret})`),
			new TypeError(`fetch failed: https://signer.internal/?token=${secret}`),
		]) {
			const { error, presignCalls } = await casThrowing(thrown);
			assert.ok(error instanceof SnapshotStoreError);
			assert.equal(error.code, "access-denied");
			assert.equal(error.retryable, false);
			assert.equal(error.operation, "compareAndSwapHead");
			assert.equal(error.key, "heads/chain.json");
			assert.equal(error.cause, undefined);
			assert.equal(error.message.includes(secret), false);
			assert.equal(presignCalls, 1, `presign must not be retried after throwing "${thrown.message}"`);
		}

		// A typed error from the callback reaches the caller as it is, even when it is retryable or wraps another.
		const retryable = new SnapshotStoreError({
			code: "unreachable",
			storageUrl: "s3://presign-bucket/tenant-b",
			summary: "Host signer is restarting",
			hint: "Retry later.",
			retryable: true,
		});
		const wrapping = new SnapshotStoreError({
			code: "credentials-expired",
			storageUrl: "s3://presign-bucket/tenant-b",
			summary: "Host signing key rotated",
			hint: "Refresh the credential.",
			retryable: true,
			cause: retryable,
		});
		// A typed refusal that shares a code with an S3 answer isn't handled as one: no head re-read after a
		// precondition failure, no second copy, and no "missing object" for a not-found.
		const refusal = (code: "precondition-failed" | "not-found") =>
			new SnapshotStoreError({
				code,
				storageUrl: "s3://presign-bucket/tenant-b",
				summary: `Host signer refused (${code})`,
				hint: "Ask the host.",
				retryable: false,
			});
		const preconditionRefusal = refusal("precondition-failed");
		for (const thrown of [retryable, wrapping, preconditionRefusal]) {
			const { error, presignCalls } = await casThrowing(thrown);
			assert.equal(error, thrown);
			assert.equal(presignCalls, 1, `presign must not be retried after throwing "${thrown.summary}"`);
		}
		assert.equal(serverRequests, 0);

		const copyServer = await startCopyS3Server();
		serversToClose.push(copyServer.close);
		const objectKey = dataObjectKey("e".repeat(64));
		copyServer.objects.set(`/presign-bucket/tenant-b/${objectKey}`, {
			data: Buffer.from("e"),
			etag: '"e1"',
			sha256: "e".repeat(64),
			size: 1,
		});
		for (const [refusedMethod, thrown, signedBeforeRefusal] of [
			["PUT", preconditionRefusal, ["HEAD", "PUT"]],
			["HEAD", refusal("not-found"), ["HEAD"]],
		] as const) {
			const signed: string[] = [];
			const store = await openSnapshotObjectStore({
				url: "s3://presign-bucket/tenant-b",
				credential: {
					type: "aws-presigned",
					presign: async (r) => {
						signed.push(r.method);
						if (r.method === refusedMethod) throw thrown;
						return `${copyServer.url}/${r.bucket}/${r.key}?X-Amz-Signature=ok`;
					},
				},
				tuning: { maxRetries: 3, retryBaseDelayMs: 1, retryMaxDelayMs: 2 },
			});
			await assert.rejects(
				() => store.touch(objectKey),
				(err: unknown) => err === thrown,
			);
			assert.deepEqual(signed, signedBeforeRefusal);
			await store.close();
		}
		assert.deepEqual(copyServer.copies, []);
	});

	it("S3 presigned: touch re-stamps through a presigned same-key copy and refuses objects too large for one copy", async () => {
		const srv = await startCopyS3Server();
		serversToClose.push(srv.close);
		const presignedPuts: Record<string, string>[] = [];
		const store = await openSnapshotObjectStore({
			url: "s3://presign-bucket/touch-tenant",
			credential: {
				type: "aws-presigned",
				presign: async (r) => {
					if (r.method === "PUT") presignedPuts.push({ ...r.headers });
					return `${srv.url}/${r.bucket}/${r.key}?X-Amz-Signature=ok`;
				},
			},
			tuning: { maxRetries: 0 },
		});
		const bytes = new TextEncoder().encode("touch me through a presigned copy");
		const sha = sha256Bytes(bytes);
		const key = dataObjectKey(sha);
		const fullKey = `/presign-bucket/touch-tenant/${key}`;
		await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
		const etagBefore = srv.objects.get(fullKey)?.etag;

		assert.equal(await store.touch(key, { expectedSha256: sha }), true);
		assert.notEqual(srv.objects.get(fullKey)?.etag, etagBefore);
		const expectedCopy = {
			"x-amz-copy-source": fullKey,
			"x-amz-copy-source-if-match": etagBefore,
			"x-amz-metadata-directive": "REPLACE",
			"x-amz-meta-sha256": sha,
		};
		assert.deepEqual(srv.copies, [{ ...expectedCopy, answer: "copied" }]);
		const copyPresign = presignedPuts.at(-1)!;
		assert.deepEqual(
			Object.fromEntries(Object.keys(expectedCopy).map((name) => [name, copyPresign[name]])),
			expectedCopy,
		);
		assert.match(copyPresign["x-amz-meta-touched_at"] ?? "", /^\d{4}-\d{2}-\d{2}T/u);

		const bigSha = "b".repeat(64);
		const bigKey = dataObjectKey(bigSha);
		srv.objects.set(`/presign-bucket/touch-tenant/${bigKey}`, {
			data: Buffer.alloc(0),
			etag: '"big"',
			sha256: bigSha,
			size: 5 * 1024 * 1024 * 1024,
		});
		await assert.rejects(
			() => store.touch(bigKey, { expectedSha256: bigSha }),
			(err: unknown) =>
				err instanceof SnapshotStoreError &&
				err.code === "size-limit-exceeded" &&
				err.operation === "touch" &&
				err.retryable === false &&
				err.summary ===
					`Touching "${bigKey}" (${5 * 1024 * 1024 * 1024} bytes) needs a multipart copy, which aws-presigned mode can't sign` &&
				/aws-session/.test(err.hint),
		);
		assert.equal(srv.copies.length, 1);
		await store.close();
	});

	it("S3: touch copies only the version it checked and counts only a completed copy", async () => {
		const srv = await startCopyS3Server();
		serversToClose.push(srv.close);
		const openStore = (credentialType: "aws-presigned" | "aws-session") =>
			openSnapshotObjectStore({
				url: "s3://presign-bucket/touch-tenant",
				...(credentialType === "aws-presigned"
					? {
							credential: {
								type: "aws-presigned" as const,
								presign: async (r: { readonly bucket: string; readonly key: string }) =>
									`${srv.url}/${r.bucket}/${r.key}?X-Amz-Signature=ok`,
							},
						}
					: {
							s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
							env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
						}),
				tuning: { maxRetries: 1, retryBaseDelayMs: 1, retryMaxDelayMs: 2 },
			});
		for (const credentialType of ["aws-presigned", "aws-session"] as const) {
			const store = await openStore(credentialType);
			const bytes = new TextEncoder().encode(`touch checks the version it copies (${credentialType})`);
			const sha = sha256Bytes(bytes);
			const key = dataObjectKey(sha);
			const fullKey = `/presign-bucket/touch-tenant/${key}`;
			await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });

			// Another writer touches the object between this touch's HEAD and its copy.
			srv.copies.length = 0;
			srv.beforeNextCopy.push((object) => ({ ...object, etag: '"touched-by-another-writer"' }));
			assert.equal(await store.touch(key, { expectedSha256: sha }), true, credentialType);
			assert.deepEqual(
				srv.copies.map((c) => [c["x-amz-copy-source-if-match"], c.answer]),
				[
					[srv.etagFor(bytes), "precondition-failed"],
					['"touched-by-another-writer"', "copied"],
				],
				credentialType,
			);

			// Other bytes replace the object between the HEAD and the copy, keeping its SHA-256 metadata: the
			// re-check reads the new version, refuses it, and nothing is copied without the checked ETag.
			srv.copies.length = 0;
			srv.beforeNextCopy.push((object) => ({
				...object,
				etag: '"replaced"',
				data: Buffer.alloc(object.size, 0x58),
			}));
			await assert.rejects(
				() => store.touch(key, { expectedSha256: sha }),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
				credentialType,
			);
			assert.deepEqual(
				srv.copies.map((c) => c.answer),
				["precondition-failed"],
				`${credentialType}: no copy without the checked version's ETag`,
			);
			srv.objects.set(fullKey, {
				data: Buffer.from(bytes),
				etag: srv.etagFor(bytes),
				sha256: sha,
				size: bytes.byteLength,
			});

			// An object this store never verified is read back; when the GET sees a newer version than the HEAD did,
			// the copy names the version the GET hashed.
			const otherBytes = new TextEncoder().encode(`written by another writer (${credentialType})`);
			const otherSha = sha256Bytes(otherBytes);
			const otherKey = dataObjectKey(otherSha);
			srv.objects.set(`/presign-bucket/touch-tenant/${otherKey}`, {
				data: Buffer.from(otherBytes),
				etag: '"seen-by-head"',
				sha256: otherSha,
				size: otherBytes.byteLength,
			});
			srv.copies.length = 0;
			srv.beforeNextGet.push((object) => ({ ...object, etag: '"seen-by-get"' }));
			assert.equal(await store.touch(otherKey, { expectedSha256: otherSha }), true, credentialType);
			assert.deepEqual(
				srv.copies.map((c) => [c["x-amz-copy-source-if-match"], c.answer]),
				[['"seen-by-get"', "copied"]],
				credentialType,
			);

			// HTTP 200 with an embedded error is a failed copy: retried, and never reported as a touch.
			srv.copies.length = 0;
			srv.copyAnswers.push("embedded-error");
			assert.equal(await store.touch(key, { expectedSha256: sha }), true, credentialType);
			assert.deepEqual(
				srv.copies.map((c) => c.answer),
				["embedded-error", "copied"],
				credentialType,
			);
			srv.copies.length = 0;
			srv.copyAnswers.push("embedded-error", "embedded-error");
			await assert.rejects(
				() => store.touch(key, { expectedSha256: sha }),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "unreachable",
				credentialType,
			);
			assert.deepEqual(
				srv.copies.map((c) => c.answer),
				["embedded-error", "embedded-error"],
				credentialType,
			);
			await store.close();
		}
	});

	it("S3: a multipart touch copies every part from the checked version and aborts when the object changes", async () => {
		const size = 5 * 1024 * 1024 * 1024;
		const sha = "d".repeat(64);
		const checksum = Buffer.from(sha, "hex").toString("base64");
		let etag = '"v1"';
		let uploads = 0;
		let changesLeft = 0;
		const partCopies: { uploadId: string; part: number; ifMatch: string | undefined; answer: number }[] = [];
		const completes: { uploadId: string; ifMatch: string | undefined }[] = [];
		const aborted: string[] = [];
		const srv = await startHttpServer(async (req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			await readBody(req);
			const uploadId = url.searchParams.get("uploadId") ?? "";
			if (req.method === "HEAD") {
				res.writeHead(200, {
					"content-length": String(size),
					etag,
					"x-amz-meta-sha256": sha,
					"x-amz-checksum-sha256": checksum,
					"last-modified": new Date().toUTCString(),
				});
				res.end();
				return;
			}
			if (req.method === "POST" && url.searchParams.has("uploads")) {
				uploads += 1;
				res.writeHead(200, { "content-type": "application/xml" });
				res.end(
					`<InitiateMultipartUploadResult><UploadId>upload-${uploads}</UploadId></InitiateMultipartUploadResult>`,
				);
				return;
			}
			if (req.method === "PUT" && url.searchParams.has("partNumber")) {
				const part = Number(url.searchParams.get("partNumber"));
				const ifMatch = req.headers["x-amz-copy-source-if-match"] as string | undefined;
				// Another writer replaces the object right after part 2 of each upload while changes are left.
				if (part === 3 && changesLeft > 0) {
					changesLeft -= 1;
					etag = `"v${Number(etag.slice(2, -1)) + 1}"`;
				}
				const answer = ifMatch === etag ? 200 : 412;
				partCopies.push({ uploadId, part, ifMatch, answer });
				if (answer === 412) {
					res.writeHead(412, { "content-type": "application/xml" });
					res.end("<Error><Code>PreconditionFailed</Code></Error>");
					return;
				}
				res.writeHead(200, { "content-type": "application/xml" });
				res.end(`<CopyPartResult><ETag>"part-${part}"</ETag></CopyPartResult>`);
				return;
			}
			if (req.method === "POST" && uploadId) {
				const ifMatch = req.headers["if-match"] as string | undefined;
				completes.push({ uploadId, ifMatch });
				res.writeHead(200, { "content-type": "application/xml" });
				res.end(`<CompleteMultipartUploadResult><ETag>"touched"</ETag></CompleteMultipartUploadResult>`);
				return;
			}
			if (req.method === "DELETE" && uploadId) {
				aborted.push(uploadId);
				res.writeHead(204);
				res.end();
				return;
			}
			res.writeHead(400);
			res.end();
		});
		serversToClose.push(srv.close);
		const store = await openSnapshotObjectStore({
			url: "s3://multipart-bucket/touch",
			s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
			tuning: { maxRetries: 0 },
		});
		const key = dataObjectKey(sha);

		// One change mid-copy: the first upload stops at part 3 and is aborted; the second copies all 10 parts of v2.
		changesLeft = 1;
		assert.equal(await store.touch(key, { expectedSha256: sha }), true);
		assert.deepEqual(aborted, ["upload-1"]);
		assert.deepEqual(
			partCopies.filter((c) => c.uploadId === "upload-1").map((c) => [c.part, c.ifMatch, c.answer]),
			[
				[1, '"v1"', 200],
				[2, '"v1"', 200],
				[3, '"v1"', 412],
			],
		);
		const secondUpload = partCopies.filter((c) => c.uploadId === "upload-2");
		assert.equal(secondUpload.length, 10);
		assert.ok(secondUpload.every((c) => c.ifMatch === '"v2"' && c.answer === 200));
		assert.deepEqual(completes, [{ uploadId: "upload-2", ifMatch: '"v2"' }]);

		// A change during both attempts: both uploads are aborted, nothing completes, and touch fails.
		partCopies.length = 0;
		completes.length = 0;
		aborted.length = 0;
		changesLeft = 2;
		await assert.rejects(
			() => store.touch(key, { expectedSha256: sha }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "precondition-failed",
		);
		assert.deepEqual(aborted, ["upload-3", "upload-4"]);
		assert.deepEqual(completes, []);
		await store.close();
	});

	it("S3: touch reads a copy answered with HTTP 200 and an error document as the error it names", async () => {
		const srv = await startCopyS3Server();
		serversToClose.push(srv.close);
		for (const credentialType of TOUCH_CREDENTIAL_TYPES) {
			const store = await openTouchStore(srv.url, credentialType);
			const { key, sha } = seedTouchObject(srv, `embedded copy errors (${credentialType})`);
			srv.objects.get(`/presign-bucket/touch-tenant/${key}`)!.checksum = Buffer.from(sha, "hex").toString("base64");
			const touchFails = async (body: string, expected: (err: SnapshotStoreError) => boolean) => {
				srv.copyAnswers.push({ body });
				await assert.rejects(
					() => store.touch(key, { expectedSha256: sha }),
					(err: unknown) => err instanceof SnapshotStoreError && err.operation === "touch" && expected(err),
					`${credentialType}: ${body}`,
				);
			};
			const causeMessage = (err: SnapshotStoreError) => (err.cause as Error | undefined)?.message;

			await touchFails(
				"<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>",
				(err) => err.code === "access-denied" && err.summary.includes("(AccessDenied)"),
			);
			await touchFails(
				"<Error><Code>SlowDown</Code></Error>",
				(err) => err.code === "throttled" && err.summary.includes("(SlowDown)"),
			);
			await touchFails(
				"<Error><Code>NotARealCode</Code></Error>",
				(err) =>
					err.code === "unreachable" && causeMessage(err) === "Copy answered HTTP 200 with error InternalError",
			);
			await touchFails(
				"<Error><Message>No code</Message></Error>",
				(err) =>
					err.code === "unreachable" && causeMessage(err) === "Copy answered HTTP 200 with error InternalError",
			);
			// A code outside an <Error> document doesn't count.
			await touchFails(
				"<CopyPartResult><Code>AccessDenied</Code></CopyPartResult>",
				(err) =>
					err.code === "unreachable" && causeMessage(err) === "Copy answered HTTP 200 without a CopyObjectResult",
			);
			await touchFails(
				"not an XML document",
				(err) =>
					err.code === "unreachable" && causeMessage(err) === "Copy answered HTTP 200 without a CopyObjectResult",
			);
			// A precondition failure is re-checked once, then reported.
			srv.copyAnswers.push({ body: "<Error><Code>PreconditionFailed</Code></Error>" });
			await touchFails(
				"<Error><Code>PreconditionFailed</Code></Error>",
				(err) => err.code === "precondition-failed",
			);
			// A missing object is untouched, not an error.
			srv.copyAnswers.push({ body: '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code></Error>' });
			assert.equal(await store.touch(key, { expectedSha256: sha }), false, credentialType);
			assert.equal(srv.objects.get(`/presign-bucket/touch-tenant/${key}`)?.etag, '"seeded"');
			await store.close();
		}
	});

	it("S3: touch stamps the recorded SHA-256, or none, and reports a missing object as untouched", async () => {
		const srv = await startCopyS3Server();
		serversToClose.push(srv.close);
		for (const credentialType of TOUCH_CREDENTIAL_TYPES) {
			const store = await openTouchStore(srv.url, credentialType);
			srv.copies.length = 0;
			const recorded = seedTouchObject(srv, `recorded sha (${credentialType})`);
			assert.equal(await store.touch(recorded.key), true);
			const unrecorded = seedTouchObject(srv, `no recorded sha (${credentialType})`, { sha256: "" });
			assert.equal(await store.touch(unrecorded.key), true);
			assert.equal(await store.touch(dataObjectKey("f".repeat(64))), false);
			assert.deepEqual(
				srv.copies.map((c) => [c["x-amz-copy-source-if-match"], c["x-amz-meta-sha256"], c.answer]),
				[
					['"seeded"', recorded.sha, "copied"],
					['"seeded"', undefined, "copied"],
				],
				credentialType,
			);
			await store.close();
		}
	});

	it("S3: touch moves the verified-object memo to the ETag in the copy's answer", async () => {
		const srv = await startCopyS3Server();
		serversToClose.push(srv.close);
		for (const credentialType of TOUCH_CREDENTIAL_TYPES) {
			for (const etagIn of ["body", "header"] as const) {
				srv.copyResult.etagIn = etagIn;
				const store = await openTouchStore(srv.url, credentialType);
				const bytes = new TextEncoder().encode(`memo follows the copy (${credentialType}, ${etagIn})`);
				const sha = sha256Bytes(bytes);
				const key = dataObjectKey(sha);
				await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
				const getsBefore = srv.gets();
				assert.equal(await store.touch(key, { expectedSha256: sha }), true);
				const deduped = await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
				assert.equal(deduped.created, false);
				assert.equal(srv.gets(), getsBefore, `${credentialType}, ETag in ${etagIn}: no read-back after a touch`);
				await store.close();
			}
			// With no SHA-256 expected or recorded, the memo follows too: the key names the digest.
			const store = await openTouchStore(srv.url, credentialType);
			const bytes = new TextEncoder().encode(`memo follows an unrecorded copy (${credentialType})`);
			const sha = sha256Bytes(bytes);
			const key = dataObjectKey(sha);
			await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
			srv.objects.get(`/presign-bucket/touch-tenant/${key}`)!.sha256 = "";
			const getsBefore = srv.gets();
			assert.equal(await store.touch(key), true);
			assert.equal((await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength })).created, false);
			assert.equal(srv.gets(), getsBefore, `${credentialType}: no read-back after a touch without metadata`);
			await store.close();
		}
		srv.copyResult.etagIn = "body";
	});

	it("S3: touch with an expected SHA-256 reads back an object that records none, then copies it", async () => {
		const srv = await startCopyS3Server();
		serversToClose.push(srv.close);
		for (const credentialType of TOUCH_CREDENTIAL_TYPES) {
			const store = await openTouchStore(srv.url, credentialType);
			srv.copies.length = 0;
			const { key, sha } = seedTouchObject(srv, `no recorded sha, one expected (${credentialType})`, { sha256: "" });
			const getsBefore = srv.gets();
			assert.equal(await store.touch(key, { expectedSha256: sha }), true, credentialType);
			assert.equal(srv.gets(), getsBefore + 1, `${credentialType}: one read-back`);
			assert.deepEqual(
				srv.copies.map((c) => [c["x-amz-copy-source-if-match"], c["x-amz-meta-sha256"], c.answer]),
				[['"seeded"', sha, "copied"]],
			);
			await store.close();
		}
	});

	it("S3: touch copies an object of 5 GiB minus one byte in one request, also with presigned credentials", async () => {
		const srv = await startCopyS3Server();
		serversToClose.push(srv.close);
		for (const credentialType of TOUCH_CREDENTIAL_TYPES) {
			const store = await openTouchStore(srv.url, credentialType);
			srv.copies.length = 0;
			const sha = "a".repeat(64);
			const key = dataObjectKey(sha);
			srv.objects.set(`/presign-bucket/touch-tenant/${key}`, {
				data: Buffer.alloc(0),
				etag: '"largest-single-copy"',
				sha256: sha,
				size: 5 * 1024 * 1024 * 1024 - 1,
				checksum: Buffer.from(sha, "hex").toString("base64"),
			});
			assert.equal(await store.touch(key, { expectedSha256: sha }), true, credentialType);
			assert.deepEqual(
				srv.copies.map((c) => [c["x-amz-copy-source-if-match"], c.answer]),
				[['"largest-single-copy"', "copied"]],
			);
			await store.close();
		}
	});

	it("S3: touch names the version its read-back hashed, and refuses to copy when S3 names none", async () => {
		const srv = await startCopyS3Server();
		serversToClose.push(srv.close);
		for (const credentialType of TOUCH_CREDENTIAL_TYPES) {
			const store = await openTouchStore(srv.url, credentialType);
			srv.copies.length = 0;
			// HEAD names no ETag; a matching server checksum alone doesn't name a version, so touch reads the object.
			const headless = seedTouchObject(srv, `etag on GET only (${credentialType})`, {
				etag: '"from-get"',
				etagOn: "get",
			});
			srv.objects.get(`/presign-bucket/touch-tenant/${headless.key}`)!.checksum = Buffer.from(
				headless.sha,
				"hex",
			).toString("base64");
			assert.equal(await store.touch(headless.key, { expectedSha256: headless.sha }), true);
			assert.deepEqual(
				srv.copies.map((c) => c["x-amz-copy-source-if-match"]),
				['"from-get"'],
			);

			const nameless = seedTouchObject(srv, `no etag anywhere (${credentialType})`, { etagOn: "none" });
			await assert.rejects(
				() => store.touch(nameless.key, { expectedSha256: nameless.sha }),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "request-rejected" &&
					err.operation === "touch" &&
					err.retryable === false &&
					err.summary ===
						`S3 answered for "${nameless.key}" without an ETag, so touch can't name the version it checked` &&
					err.hint === "Use an S3-compatible service that returns ETag headers on HEAD and GET.",
			);

			const mismatched = seedTouchObject(srv, `recorded sha differs (${credentialType})`, {
				sha256: "c".repeat(64),
			});
			await assert.rejects(
				() => store.touch(mismatched.key, { expectedSha256: mismatched.sha }),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "corrupt" &&
					err.summary ===
						`Checksum mismatch touching "${mismatched.key}": expected SHA-256 ${mismatched.sha}, metadata has ${"c".repeat(64)}`,
			);
			assert.equal(srv.copies.length, 1, `${credentialType}: no copy after a refusal`);
			await store.close();
		}
	});

	it("S3: a touch's signal stops its copy", async () => {
		const srv = await startCopyS3Server();
		serversToClose.push(srv.close);
		for (const credentialType of TOUCH_CREDENTIAL_TYPES) {
			const store = await openTouchStore(srv.url, credentialType);
			const { key, sha } = seedTouchObject(srv, `aborted copy (${credentialType})`);
			srv.objects.get(`/presign-bucket/touch-tenant/${key}`)!.checksum = Buffer.from(sha, "hex").toString("base64");
			const controller = new AbortController();
			srv.abortNextCopy.push(controller);
			await assert.rejects(
				() => store.touch(key, { expectedSha256: sha, signal: controller.signal }),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "aborted",
				credentialType,
			);
			await srv.settled();
			assert.equal(
				srv.copies.at(-1)?.answer,
				"dropped by the client",
				`${credentialType}: the copy request was cancelled`,
			);
			assert.equal(srv.objects.get(`/presign-bucket/touch-tenant/${key}`)?.etag, '"seeded"');
			await store.close();
		}
	});

	it("S3: a multipart touch sends exact ranges, the stamp, and a well-formed completion, and fails on a bad answer", async () => {
		const size = 5 * 1024 * 1024 * 1024 + 1;
		const sha = "e".repeat(64);
		const checksum = Buffer.from(sha, "hex").toString("base64");
		let initBody = "<InitiateMultipartUploadResult><UploadId>upload-1</UploadId></InitiateMultipartUploadResult>";
		let completeBody = '<CompleteMultipartUploadResult><ETag>"touched"</ETag></CompleteMultipartUploadResult>';
		const inits: Record<string, string | undefined>[] = [];
		let initStatus = 200;
		let partStatus = 200;
		let partWithoutEtag: number | undefined;
		const ranges: string[] = [];
		const completes: { contentType: string | undefined; body: string }[] = [];
		const aborted: string[] = [];
		const srv = await startHttpServer(async (req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const body = (await readBody(req)).toString();
			if (req.method === "HEAD") {
				res.writeHead(200, {
					"content-length": String(size),
					etag: '"v1"',
					"x-amz-meta-sha256": sha,
					"x-amz-checksum-sha256": checksum,
					"last-modified": new Date().toUTCString(),
				});
				res.end();
				return;
			}
			if (req.method === "POST" && url.searchParams.has("uploads")) {
				inits.push({
					query: url.search,
					"x-amz-meta-sha256": req.headers["x-amz-meta-sha256"] as string | undefined,
					"x-amz-meta-touched_at": req.headers["x-amz-meta-touched_at"] as string | undefined,
				});
				res.writeHead(initStatus, { "content-type": "application/xml" });
				res.end(initStatus === 200 ? initBody : "<Error><Code>AccessDenied</Code></Error>");
				return;
			}
			if (req.method === "PUT" && url.searchParams.has("partNumber")) {
				const part = Number(url.searchParams.get("partNumber"));
				ranges.push(String(req.headers["x-amz-copy-source-range"]));
				if (partStatus !== 200) {
					res.writeHead(partStatus, { "content-type": "application/xml" });
					res.end("<Error><Code>InternalError</Code></Error>");
					return;
				}
				// Part 2 names its ETag only in a header; `partWithoutEtag` names none.
				res.writeHead(200, { "content-type": "application/xml", ...(part === 2 ? { etag: '"p2"' } : {}) });
				res.end(
					part === 2 || part === partWithoutEtag
						? "<CopyPartResult></CopyPartResult>"
						: `<CopyPartResult><ETag>"p${part}"</ETag></CopyPartResult>`,
				);
				return;
			}
			if (req.method === "POST" && url.searchParams.has("uploadId")) {
				completes.push({ contentType: req.headers["content-type"], body });
				// As S3 does, a part listed without its ETag is refused.
				if (body.includes("<ETag></ETag>")) {
					res.writeHead(400, { "content-type": "application/xml" });
					res.end("<Error><Code>InvalidPart</Code></Error>");
					return;
				}
				res.writeHead(200, { "content-type": "application/xml" });
				res.end(completeBody);
				return;
			}
			if (req.method === "DELETE") {
				aborted.push(url.searchParams.get("uploadId") ?? "");
				res.writeHead(204);
				res.end();
				return;
			}
			res.writeHead(400);
			res.end();
		});
		serversToClose.push(srv.close);
		const store = await openTouchStore(srv.url, "aws-session");
		const key = dataObjectKey(sha);

		// No options: the recorded SHA-256 is stamped and the version from HEAD is copied.
		assert.equal(await store.touch(key), true);
		assert.equal(inits.length, 1);
		assert.equal(inits[0]!.query, "?uploads=");
		assert.equal(inits[0]!["x-amz-meta-sha256"], sha);
		assert.match(inits[0]!["x-amz-meta-touched_at"] ?? "", /^\d{4}-\d{2}-\d{2}T/u);
		assert.equal(ranges.length, 11);
		assert.deepEqual(
			[ranges[0], ranges[1], ranges[10]],
			["bytes=0-536870911", "bytes=536870912-1073741823", "bytes=5368709120-5368709120"],
		);
		assert.equal(completes.length, 1);
		assert.equal(completes[0]!.contentType, "application/xml");
		assert.ok(
			completes[0]!.body.startsWith(
				'<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>&quot;p1&quot;</ETag></Part><Part><PartNumber>2</PartNumber><ETag>&quot;p2&quot;</ETag></Part><Part><PartNumber>3</PartNumber><ETag>&quot;p3&quot;</ETag></Part>',
			),
			completes[0]!.body,
		);
		assert.ok(
			completes[0]!.body.endsWith(
				"<Part><PartNumber>11</PartNumber><ETag>&quot;p11&quot;</ETag></Part></CompleteMultipartUpload>",
			),
		);

		// A completion answered with HTTP 200 and an error document fails the touch and aborts the upload.
		completeBody = "<Error><Code>InternalError</Code></Error>";
		await assert.rejects(
			() => store.touch(key, { expectedSha256: sha }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "unreachable" && err.operation === "touch",
		);
		assert.deepEqual(aborted, ["upload-1"]);

		// An initiation answer without an upload ID is refused without copying anything.
		initBody = "<InitiateMultipartUploadResult></InitiateMultipartUploadResult>";
		ranges.length = 0;
		await assert.rejects(
			() => store.touch(key, { expectedSha256: sha }),
			(err: unknown) =>
				err instanceof SnapshotStoreError &&
				err.code === "unreachable" &&
				err.operation === "touch" &&
				err.retryable === false &&
				err.summary === `S3 multipart touch returned no UploadId for "${key}"` &&
				err.hint === "Check S3 multipart copy support.",
		);
		assert.equal(ranges.length, 0);

		// Refused requests along the way report the touch, not another operation.
		initStatus = 403;
		await assert.rejects(
			() => store.touch(key, { expectedSha256: sha }),
			(err: unknown) =>
				err instanceof SnapshotStoreError && err.code === "access-denied" && err.operation === "touch",
		);
		initStatus = 200;
		initBody = "<InitiateMultipartUploadResult><UploadId>upload-2</UploadId></InitiateMultipartUploadResult>";
		partStatus = 500;
		await assert.rejects(
			() => store.touch(key, { expectedSha256: sha }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "unreachable" && err.operation === "touch",
		);
		assert.deepEqual(aborted, ["upload-1", "upload-2"]);

		// A part copy that names no ETag can't be completed: the completion is refused and the upload aborted.
		partStatus = 200;
		partWithoutEtag = 3;
		completes.length = 0;
		initBody = "<InitiateMultipartUploadResult><UploadId>upload-3</UploadId></InitiateMultipartUploadResult>";
		await assert.rejects(
			() => store.touch(key, { expectedSha256: sha }),
			(err: unknown) => err instanceof SnapshotStoreError && err.operation === "touch",
		);
		assert.equal(completes.length, 1);
		assert.ok(completes[0]!.body.includes("<Part><PartNumber>3</PartNumber><ETag></ETag></Part>"));
		assert.deepEqual(aborted, ["upload-1", "upload-2", "upload-3"]);
		await store.close();
	});

	it("S3 presigned: a throwing presign callback's error names the request and the fix", async () => {
		const store = await openSnapshotObjectStore({
			url: "s3://presign-bucket/tenant-b",
			credential: {
				type: "aws-presigned",
				presign: async () => {
					throw new Error("refused");
				},
			},
		});
		const nextHead = {
			version: 1 as const,
			generation: 1,
			writerId: "w1",
			snapshotId: "snap-1",
			manifestKey: "manifests/snap-1.json",
			manifestSha256: "a".repeat(64),
			baseFingerprint: "base",
			updatedAt: "2026-12-06T00:00:00.000Z",
		};
		await assert.rejects(
			() => store.compareAndSwapHead("chain", nextHead, { expectedHeadGeneration: 0 }),
			(err: unknown) =>
				err instanceof SnapshotStoreError &&
				err.summary ===
					'The aws-presigned callback threw instead of signing PUT "tenant-b/heads/chain.json" in bucket "presign-bucket"' &&
				err.hint ===
					"Make the host's presign callback sign PUT, GET and HEAD requests, with the headers it is given, for every key under this storage URL. Atomic does not retry a request whose presign callback throws.",
		);
		// Checked before any request: a first head must have generation 1.
		await assert.rejects(
			() => store.compareAndSwapHead("chain", { ...nextHead, generation: 2 }, { expectedHeadGeneration: 0 }),
			(err: unknown) =>
				err instanceof SnapshotStoreError &&
				err.code === "chain-conflict" &&
				err.operation === "compareAndSwapHead",
		);
		await store.close();
	});

	it("S3 presigned: a callback that edits the headers it is given can't change a retried head write", async () => {
		let etag: string | undefined;
		let failNextPut = true;
		const wire: (string | undefined)[] = [];
		const srv = await startHttpServer(async (req, res) => {
			const body = await readBody(req);
			if (req.method === "PUT") {
				const ifMatch = req.headers["if-match"] as string | undefined;
				const ifNoneMatch = req.headers["if-none-match"] as string | undefined;
				wire.push(ifMatch ?? ifNoneMatch);
				if (failNextPut) {
					failNextPut = false;
					res.writeHead(503, { "content-type": "application/xml" });
					res.end("<Error><Code>SlowDown</Code></Error>");
					return;
				}
				if ((ifNoneMatch === "*" && etag !== undefined) || (ifMatch !== undefined && ifMatch !== etag)) {
					res.writeHead(412, { "content-type": "application/xml" });
					res.end("<Error><Code>PreconditionFailed</Code></Error>");
					return;
				}
				etag = `"${createHash("md5").update(body).digest("hex")}"`;
				res.writeHead(200, { etag });
				res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);
		const store = await openSnapshotObjectStore({
			url: "s3://presign-bucket/heads-tenant",
			credential: {
				type: "aws-presigned",
				presign: async (r) => {
					const edited = r as { headers?: Record<string, string> };
					delete edited.headers?.["if-none-match"];
					return `${srv.url}/${r.bucket}/${r.key}?X-Amz-Signature=ok`;
				},
			},
			tuning: { maxRetries: 1, retryBaseDelayMs: 1, retryMaxDelayMs: 2 },
		});
		const created = await store.compareAndSwapHead(
			"chain",
			{
				version: 1,
				generation: 1,
				writerId: "w1",
				snapshotId: "snap-1",
				manifestKey: "manifests/snap-1.json",
				manifestSha256: "a".repeat(64),
				baseFingerprint: "base",
				updatedAt: "2026-12-06T00:00:00.000Z",
			},
			{ expectedHeadGeneration: 0 },
		);
		assert.equal(created.etag, etag);
		assert.deepEqual(wire, ["*", "*"], "both attempts send If-None-Match: *");
		await store.close();
	});

	it("S3 presigned: putConditional replaces only the object that has the given ETag", async () => {
		const srv = await startCopyS3Server();
		serversToClose.push(srv.close);
		const store = await openTouchStore(srv.url, "aws-presigned");
		assert.ok(store.putConditional, "S3 stores support conditional overwrites");
		const good = Buffer.from("the bytes this key names");
		const sha = sha256Bytes(good);
		const key = dataObjectKey(sha);
		const path = `/presign-bucket/touch-tenant/${key}`;
		const corrupt = { data: Buffer.from("corrupt bytes"), etag: '"corrupt"', sha256: sha, size: 13 };
		srv.objects.set(path, corrupt);

		await assert.rejects(
			() => store.putConditional!(key, good, { sha256: sha, size: good.byteLength, ifMatchEtag: '"stale"' }),
			// The ETag no longer matches, and the object there fails verification: nothing is overwritten.
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
		);
		assert.deepEqual(srv.objects.get(path), corrupt, "a stale ETag changes nothing");

		const result = await store.putConditional(key, good, {
			sha256: sha,
			size: good.byteLength,
			ifMatchEtag: '"corrupt"',
		});
		assert.equal(result.created, true);
		assert.deepEqual(srv.objects.get(path)?.data, good);
		await store.close();
	});

	it("S3: a head write signed with SigV4 keys carries its condition and reports its own operation", async () => {
		const objects = new Map<string, { data: Buffer; etag: string }>();
		const wire: { method: string; condition: string | undefined; contentType: string | undefined }[] = [];
		let refuse = false;
		const srv = await startHttpServer(async (req, res) => {
			const key = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
			const body = await readBody(req);
			const existing = objects.get(key);
			if (req.method === "PUT") {
				const ifMatch = req.headers["if-match"] as string | undefined;
				const ifNoneMatch = req.headers["if-none-match"] as string | undefined;
				wire.push({ method: "PUT", condition: ifMatch ?? ifNoneMatch, contentType: req.headers["content-type"] });
				if (refuse) {
					res.writeHead(403, { "content-type": "application/xml" });
					res.end("<Error><Code>AccessDenied</Code></Error>");
					return;
				}
				if ((ifNoneMatch === "*" && existing) || (ifMatch !== undefined && existing?.etag !== ifMatch)) {
					res.writeHead(412, { "content-type": "application/xml" });
					res.end("<Error><Code>PreconditionFailed</Code></Error>");
					return;
				}
				const etag = `"${createHash("md5").update(body).digest("hex")}"`;
				objects.set(key, { data: body, etag });
				res.writeHead(200, { etag });
				res.end();
				return;
			}
			wire.push({ method: req.method ?? "", condition: undefined, contentType: undefined });
			if (!existing) {
				res.writeHead(404, { "content-type": "application/xml" });
				res.end(req.method === "GET" ? "<Error><Code>NoSuchKey</Code></Error>" : undefined);
				return;
			}
			res.writeHead(200, { "content-length": String(existing.data.byteLength), etag: existing.etag });
			res.end(req.method === "GET" ? existing.data : undefined);
		});
		serversToClose.push(srv.close);
		const store = await openSnapshotObjectStore({
			url: "s3://sigv4-bucket/heads-tenant",
			s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
			tuning: { maxRetries: 0 },
		});
		const head = (generation: number, writerId: string) => ({
			version: 1 as const,
			generation,
			writerId,
			snapshotId: `snap-${writerId}-${generation}`,
			manifestKey: `manifests/snap-${writerId}-${generation}.json`,
			manifestSha256: "a".repeat(64),
			baseFingerprint: "base",
			updatedAt: "2026-12-06T00:00:00.000Z",
		});
		const created = await store.compareAndSwapHead("chain", head(1, "w1"), { expectedHeadGeneration: 0 });
		await store.compareAndSwapHead("chain", head(2, "w1"), {
			expectedHeadGeneration: 1,
			expectedEtag: created.etag,
		});
		await assert.rejects(
			() =>
				store.compareAndSwapHead("chain", head(2, "w2"), { expectedHeadGeneration: 1, expectedEtag: created.etag }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "chain-conflict",
		);
		assert.equal((await store.getHead("chain"))?.head.writerId, "w1");
		assert.deepEqual(
			wire.filter((request) => request.method === "PUT"),
			[
				{ method: "PUT", condition: "*", contentType: "application/json" },
				{ method: "PUT", condition: created.etag, contentType: "application/json" },
				{ method: "PUT", condition: created.etag, contentType: "application/json" },
			],
		);
		refuse = true;
		await assert.rejects(
			() => store.compareAndSwapHead("other", head(1, "w1"), { expectedHeadGeneration: 0 }),
			(err: unknown) =>
				err instanceof SnapshotStoreError && err.code === "access-denied" && err.operation === "compareAndSwapHead",
		);
		await store.close();
	});

	it("S3 presigned: listing objects fails with a message that names aws-session as the fix", async () => {
		let presignCalls = 0;
		const store = await openSnapshotObjectStore({
			url: "s3://presign-bucket/list-tenant",
			credential: {
				type: "aws-presigned",
				presign: async () => {
					presignCalls += 1;
					return "http://127.0.0.1:9/unused";
				},
			},
		});
		await assert.rejects(
			() => store.listPage("manifests/"),
			(err: unknown) =>
				err instanceof SnapshotStoreError &&
				err.code === "credentials-missing" &&
				err.retryable === false &&
				err.operation === "list" &&
				err.summary.includes("list") &&
				/Use aws-session credentials/.test(err.hint) &&
				!/aws-presigned credentials for/.test(err.hint),
		);
		assert.equal(presignCalls, 0);
		await store.close();
	});

	it("GCS: handles HTTP 308 with missing Range header (no progress) and partial Range < chunkEnd on the same chunk", async () => {
		const chunkSize = 256 * 1024;
		const totalSize = chunkSize * 2;
		let received = Buffer.alloc(0);
		let sentEmpty308Once = false;
		let sentPartial308Once = false;
		let stored: Buffer | undefined;

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			if (req.method === "POST" && parsed.searchParams.get("uploadType") === "resumable") {
				await readBody(req);
				res.writeHead(200, { location: `${srv.url}/upload-session/resumable-308`, date: new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "PUT" && parsed.pathname === "/upload-session/resumable-308") {
				const range = String(req.headers["content-range"] ?? "");
				if (range === "bytes */*") {
					res.writeHead(308, {
						...(received.byteLength > 0 ? { range: `bytes=0-${received.byteLength - 1}` } : {}),
						date: new Date().toUTCString(),
					});
					res.end();
					return;
				}
				const m = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(range);
				assert.ok(m, `unexpected content-range: ${range}`);
				const start = Number(m[1]);
				const end = Number(m[2]);
				const total = Number(m[3]);
				const body = await readBody(req);

				// First attempt of chunk 1: return HTTP 308 with NO Range header (0 bytes persisted!)
				if (start === 0 && !sentEmpty308Once) {
					sentEmpty308Once = true;
					res.writeHead(308, { date: new Date().toUTCString() });
					res.end();
					return;
				}
				// Second attempt of chunk 1: persist only HALF of chunk 1 (128 KiB) and return partial Range!
				if (start === 0 && !sentPartial308Once) {
					sentPartial308Once = true;
					const half = body.subarray(0, chunkSize / 2);
					received = Buffer.concat([received, half]);
					res.writeHead(308, {
						range: `bytes=0-${received.byteLength - 1}`,
						date: new Date().toUTCString(),
					});
					res.end();
					return;
				}

				assert.equal(start, received.byteLength, `expected resume at ${received.byteLength}, got ${start}`);
				received = Buffer.concat([received, body]);
				if (end + 1 < total) {
					res.writeHead(308, { range: `bytes=0-${received.byteLength - 1}`, date: new Date().toUTCString() });
					res.end();
					return;
				}
				stored = received;
				res.writeHead(200, { "content-type": "application/json", date: new Date().toUTCString() });
				res.end(
					JSON.stringify({
						etag: '"gcs-308-e1"',
						generation: "10",
						metageneration: "1",
						size: String(received.byteLength),
						md5Hash: createHash("md5").update(received).digest("base64"),
						metadata: { sha256: sha256Bytes(new Uint8Array(received)) },
					}),
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		const store = await openSnapshotObjectStore({
			url: "gs://resumable-308-bucket/prefix",
			gcs: { endpoint: srv.url },
			credential: { type: "gcs-token", accessToken: "tok", expiresAt: "2099-01-01T00:00:00Z" },
			tuning: {
				multipartThresholdBytes: chunkSize,
				multipartPartBytes: chunkSize,
				maxRetries: 5,
				retryBaseDelayMs: 5,
				retryMaxDelayMs: 20,
			},
		});

		const payload = new Uint8Array(totalSize);
		for (let i = 0; i < payload.length; i += 97) payload[i] = (i * 13) & 0xff;
		const sha = sha256Bytes(payload);
		const res = await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: totalSize });
		assert.equal(res.created, true);
		assert.equal(sentEmpty308Once, true);
		assert.equal(sentPartial308Once, true);
		assert.ok(stored);
		assert.deepEqual(new Uint8Array(stored), payload);
		await store.close();
	});

	it("Azure: retries mid-stream socket drops and stalled half-open sockets within idleTimeoutMs and suggests NO_PROXY=169.254.169.254", async () => {
		const blobs = new Map<string, { data: Buffer; etag: string; sha256?: string }>();
		const attemptsByPath = new Map<string, number>();

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			const key = parsed.pathname;
			if (req.method === "PUT") {
				const count = (attemptsByPath.get(key) ?? 0) + 1;
				attemptsByPath.set(key, count);
				// First attempt of even objects: hard socket drop; first attempt of odd objects: silent half-open stall!
				if (count === 1) {
					const idx = attemptsByPath.size;
					if (idx % 2 === 0) {
						req.socket.destroy();
						return;
					}
					// Silent stall — never sends headers; idleTimeoutMs (250 ms) must break it fast (NOT 30s requestTimeoutMs)!
					await readBody(req).catch(() => {});
					return;
				}
				const body = await readBody(req);
				const etag = `"stall-${count}"`;
				blobs.set(key, { data: body, etag, sha256: String(req.headers["x-ms-meta-sha256"] ?? "") });
				res.writeHead(201, { etag, "last-modified": new Date().toUTCString(), date: new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "HEAD" || req.method === "GET") {
				const obj = blobs.get(key);
				if (!obj) {
					res.writeHead(404, { "x-ms-error-code": "BlobNotFound" });
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-length": String(obj.data.byteLength),
					etag: obj.etag,
					"content-md5": createHash("md5").update(obj.data).digest("base64"),
					...(obj.sha256 ? { "x-ms-meta-sha256": obj.sha256 } : {}),
					"last-modified": new Date().toUTCString(),
					date: new Date().toUTCString(),
				});
				if (req.method === "GET") res.end(obj.data);
				else res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);

		const store = await openSnapshotObjectStore({
			url: "az://devstoreaccount1/snapshots/stall-retry",
			azure: { endpoint: srv.url },
			credential: { type: "azure-sas", sas: "sv=2025-01-05&sp=rcw&sig=OK", expiresAt: "2099-01-01T00:00:00Z" },
			tuning: {
				requestTimeoutMs: 30_000, // Long overall deadline; stall detection must not wait 30s.
				idleTimeoutMs: 250, // Fast idle/stall detector!
				maxRetries: 3,
				retryBaseDelayMs: 10,
				retryMaxDelayMs: 40,
			},
		});

		const durationsMs: number[] = [];
		for (let i = 0; i < 6; i++) {
			const data = new TextEncoder().encode(`stall-retry-object-${i}`);
			const sha = sha256Bytes(data);
			const t0 = performance.now();
			const res = await store.putIfAbsent(dataObjectKey(sha), data, { sha256: sha, size: data.byteLength });
			durationsMs.push(performance.now() - t0);
			assert.equal(res.created, true);
		}
		durationsMs.sort((a, b) => a - b);
		const p95 = durationsMs[Math.min(durationsMs.length - 1, Math.ceil(durationsMs.length * 0.95) - 1)]!;
		assert.ok(p95 < 2500, `expected p95 < 2500 ms with idleTimeoutMs=250, got ${Math.round(p95)} ms`);
		await store.close();

		// Verify Azure Managed Identity credentials-missing suggests NO_PROXY=169.254.169.254 when HTTPS_PROXY is set
		const pkgRoot = join(tempDir, "az-id-proxy-test");
		const pkgDir = join(pkgRoot, "npm", "node_modules", "@azure", "identity");
		await mkdir(pkgDir, { recursive: true });
		await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name: "@azure/identity", main: "index.cjs" }));
		await writeFile(
			join(pkgDir, "index.cjs"),
			"exports.DefaultAzureCredential = class { async getToken() { return null; } };",
		);
		const proxiedAz = await openSnapshotObjectStore({
			url: "az://myaccount/mycontainer/imds-proxy",
			agentDir: pkgRoot,
			env: { HTTPS_PROXY: "http://127.0.0.1:8888" },
		});
		await assert.rejects(
			() => proxiedAz.head(dataObjectKey("0".repeat(64))),
			(err: unknown) =>
				err instanceof SnapshotStoreError &&
				err.code === "credentials-missing" &&
				err.hint.includes("NO_PROXY=169.254.169.254"),
		);
		await proxiedAz.close();
	});

	it("S3: decodes character references in listed ETags exactly once", async () => {
		const md5 = "0123456789abcdef0123456789abcdef";
		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			if (req.method === "GET" && parsed.searchParams.get("list-type") === "2") {
				res.writeHead(200, { "content-type": "application/xml", date: new Date().toUTCString() });
				res.end(
					`<ListBucketResult><IsTruncated>false</IsTruncated>` +
						`<Contents><Key>listed/data/a</Key><Size>1</Size><LastModified>2026-12-01T00:00:00.000Z</LastModified><ETag>&#34;${md5}&#34;</ETag></Contents>` +
						`<Contents><Key>listed/data/b</Key><Size>1</Size><LastModified>2026-12-01T00:00:00.000Z</LastModified><ETag>&#x22;${md5}&#x22;</ETag></Contents>` +
						`<Contents><Key>listed/data/c</Key><Size>1</Size><LastModified>2026-12-01T00:00:00.000Z</LastModified><ETag>&amp;quot;${md5}&amp;quot;</ETag></Contents>` +
						`</ListBucketResult>`,
				);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(srv.close);
		const store = await openSnapshotObjectStore({
			url: "s3://xml-refs-bucket/listed",
			s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
		});
		const page = await store.listPage("data/");
		assert.deepEqual(
			page.objects.map((o) => o.etag),
			[`"${md5}"`, `"${md5}"`, `&quot;${md5}&quot;`],
		);
		await store.close();
	});

	it("S3 multipart: makes zero ListParts calls on healthy uploads and calls O(1) ListParts only after ambiguous UploadPart failure", async () => {
		const objects = new Map<string, { data: Buffer; etag: string; sha256?: string }>();
		const uploads = new Map<string, Map<number, { data: Buffer; etag: string }>>();
		let listPartsCalls = 0;
		let uploadPart2Calls = 0;
		let denyListParts403 = false;
		let dropAfterPersistingPart2 = false;
		let listETagsAsNumericReferences = false;
		let lastListPartsQuery = "";

		const server = await startHttpServer(async (req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const key = url.pathname;
			const uploadId = url.searchParams.get("uploadId");
			const partNumber = url.searchParams.get("partNumber");

			if (req.method === "POST" && url.searchParams.has("uploads")) {
				await readBody(req);
				const id = `up-${uploads.size + 1}`;
				uploads.set(id, new Map());
				res.writeHead(200, { "content-type": "application/xml" });
				res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
				return;
			}
			if (req.method === "GET" && uploadId !== null) {
				listPartsCalls += 1;
				lastListPartsQuery = url.search;
				if (denyListParts403) {
					res.writeHead(403, { "content-type": "application/xml" });
					res.end("<Error><Code>AccessDenied</Code><Message>No ListMultipartUploadParts</Message></Error>");
					return;
				}
				const parts = uploads.get(uploadId) ?? new Map();
				const marker = Number(url.searchParams.get("part-number-marker") ?? "0");
				const maxParts = Number(url.searchParams.get("max-parts") ?? "1000");
				const matching = [...parts.entries()]
					.filter(([n]) => n > marker)
					.sort(([a], [b]) => a - b)
					.slice(0, maxParts);
				const partsXml = matching
					.map(
						([n, p]) =>
							`<Part><PartNumber>${n}</PartNumber><ETag>${listETagsAsNumericReferences ? p.etag.replaceAll('"', "&#34;") : p.etag}</ETag><Size>${p.data.byteLength}</Size></Part>`,
					)
					.join("");
				res.writeHead(200, { "content-type": "application/xml" });
				res.end(`<ListPartsResult>${partsXml}</ListPartsResult>`);
				return;
			}
			if (req.method === "PUT" && uploadId !== null && partNumber !== null) {
				const body = await readBody(req);
				const pNum = Number(partNumber);
				const etag = `"${createHash("md5").update(body).digest("hex")}"`;
				uploads.get(uploadId)?.set(pNum, { data: body, etag });
				if (pNum === 2) {
					uploadPart2Calls += 1;
					if (dropAfterPersistingPart2 && uploadPart2Calls === 1) {
						// Server persisted part 2, then the connection dropped before the response arrived!
						req.socket.destroy();
						return;
					}
				}
				res.writeHead(200, { etag });
				res.end();
				return;
			}
			if (req.method === "POST" && uploadId !== null) {
				const completeXml = (await readBody(req)).toString("utf8");
				const parts = uploads.get(uploadId) ?? new Map();
				const sorted = [...parts.entries()].sort(([a], [b]) => a - b);
				for (const [n, p] of sorted) {
					const listed = completeXml.match(
						new RegExp(`<PartNumber>${n}</PartNumber><ETag>([^<]*)</ETag>`, "u"),
					)?.[1];
					if (listed?.replaceAll("&quot;", '"') !== p.etag) {
						res.writeHead(400, { "content-type": "application/xml" });
						res.end(
							"<Error><Code>InvalidPart</Code><Message>One or more of the specified parts could not be found. The part may not have been uploaded, or the specified entity tag may not match the part's entity tag.</Message></Error>",
						);
						return;
					}
				}
				const full = Buffer.concat(sorted.map(([, p]) => p.data));
				const composite = createHash("md5");
				for (const [, p] of sorted) composite.update(createHash("md5").update(p.data).digest());
				const etag = `"${composite.digest("hex")}-${sorted.length}"`;
				const sha = createHash("sha256").update(full).digest("hex");
				objects.set(key, { data: full, etag, sha256: sha });
				res.writeHead(200, { "content-type": "application/xml", etag });
				res.end(`<CompleteMultipartUploadResult><ETag>${etag}</ETag></CompleteMultipartUploadResult>`);
				return;
			}
			if (req.method === "HEAD") {
				const obj = objects.get(key);
				if (!obj) {
					res.writeHead(404);
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-length": String(obj.data.byteLength),
					etag: obj.etag,
					"last-modified": new Date().toUTCString(),
					...(obj.sha256 ? { "x-amz-meta-sha256": obj.sha256 } : {}),
				});
				res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(server.close);

		const store = await openSnapshotObjectStore({
			url: "s3://list-parts-bucket/prefix",
			s3: { endpoint: server.url, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
			tuning: {
				multipartThresholdBytes: 5 * 1024 * 1024,
				multipartPartBytes: 5 * 1024 * 1024,
				maxRetries: 3,
				retryBaseDelayMs: 5,
				retryMaxDelayMs: 20,
			},
		});

		// 1. Healthy 4-part (16 MiB) upload under minimal policy denying ListParts: 0 ListParts calls!
		denyListParts403 = true;
		const healthy = Buffer.alloc(16 * 1024 * 1024, 0x33);
		healthy[0] = 1;
		const healthySha = sha256Bytes(healthy);
		const r1 = await store.putIfAbsent(dataObjectKey(healthySha), healthy, {
			sha256: healthySha,
			size: healthy.byteLength,
		});
		assert.equal(r1.created, true);
		assert.equal(listPartsCalls, 0, "healthy S3 multipart upload must make zero ListParts calls");

		// 2. Ambiguous drop on part 2 after persistence: retry calls O(1) ListParts once and skips re-uploading part 2!
		denyListParts403 = false;
		dropAfterPersistingPart2 = true;
		uploadPart2Calls = 0;
		const faulty = Buffer.alloc(16 * 1024 * 1024, 0x44);
		faulty[0] = 2;
		const faultySha = sha256Bytes(faulty);
		const r2 = await store.putIfAbsent(dataObjectKey(faultySha), faulty, {
			sha256: faultySha,
			size: faulty.byteLength,
		});
		assert.equal(r2.created, true);
		assert.equal(listPartsCalls, 1, "ListParts must run only once on ambiguous part failure");
		assert.match(lastListPartsQuery, /part-number-marker=1/);
		assert.match(lastListPartsQuery, /max-parts=1/);
		assert.equal(uploadPart2Calls, 1, "already-persisted part 2 must be adopted from ListParts without re-uploading");

		// 3. MinIO lists ETags with numeric character references (&#34;); the adopted ETag must complete the upload.
		listETagsAsNumericReferences = true;
		uploadPart2Calls = 0;
		const minioStyle = Buffer.alloc(16 * 1024 * 1024, 0x55);
		minioStyle[0] = 3;
		const minioStyleSha = sha256Bytes(minioStyle);
		const r3 = await store.putIfAbsent(dataObjectKey(minioStyleSha), minioStyle, {
			sha256: minioStyleSha,
			size: minioStyle.byteLength,
		});
		assert.equal(r3.created, true);
		assert.equal(uploadPart2Calls, 1, "the part listed with a numeric-reference ETag is adopted");
		await store.close();
	});

	it("verified-object memo avoids re-downloading unchanged 50 MiB blobs across restarts and touch(), catches tampered ETags, and confirms S3 composite ETags", async () => {
		// 1. Azure 50 MiB mock server counting downloaded GET bytes (no body retained in memory!)
		const azMeta = new Map<
			string,
			{ size: number; fillByte: number; stampByte: number; etag: string; sha256?: string }
		>();
		let azGetCalls = 0;
		let azGetBytes = 0;
		let azEtagSeq = 1;

		const azServer = await startHttpServer(async (req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const comp = url.searchParams.get("comp");
			const key = url.pathname;

			if (req.method === "PUT" && comp === "block") {
				await readBody(req);
				res.writeHead(201);
				res.end();
				return;
			}
			if (req.method === "PUT" && comp === "blocklist") {
				await readBody(req);
				const ifNone = req.headers["if-none-match"];
				if (ifNone === "*" && azMeta.has(key)) {
					res.writeHead(412);
					res.end();
					return;
				}
				const etag = `"az-etag-${++azEtagSeq}"`;
				const sha = String(req.headers["x-ms-meta-sha256"] ?? "");
				azMeta.set(key, { size: 50 * 1024 * 1024, fillByte: 0x51, stampByte: 0x77, etag, sha256: sha });
				res.writeHead(201, { etag, "last-modified": new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "PUT" && comp === "metadata") {
				const existing = azMeta.get(key);
				if (!existing) {
					res.writeHead(404);
					res.end();
					return;
				}
				const ifMatch = req.headers["if-match"];
				if (ifMatch !== undefined && ifMatch !== existing.etag) {
					res.writeHead(412);
					res.end();
					return;
				}
				existing.etag = `"az-etag-${++azEtagSeq}"`;
				res.writeHead(200, { etag: existing.etag, "last-modified": new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "HEAD") {
				const existing = azMeta.get(key);
				if (!existing) {
					res.writeHead(404);
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-length": String(existing.size),
					etag: existing.etag,
					"last-modified": new Date().toUTCString(),
					...(existing.sha256 ? { "x-ms-meta-sha256": existing.sha256 } : {}),
				});
				res.end();
				return;
			}
			if (req.method === "GET") {
				const existing = azMeta.get(key);
				if (!existing) {
					res.writeHead(404);
					res.end();
					return;
				}
				azGetCalls += 1;
				res.writeHead(200, {
					"content-length": String(existing.size),
					etag: existing.etag,
					"last-modified": new Date().toUTCString(),
				});
				const chunk = Buffer.alloc(1024 * 1024, existing.fillByte);
				let sent = 0;
				while (sent < existing.size) {
					const piece =
						sent === 0
							? (() => {
									const first = Buffer.from(chunk);
									first[0] = existing.stampByte;
									return first;
								})()
							: chunk;
					const len = Math.min(piece.byteLength, existing.size - sent);
					res.write(piece.subarray(0, len));
					sent += len;
					azGetBytes += len;
				}
				res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(azServer.close);

		const cacheDir = join(tempDir, "verified-memo-cache");
		const blob50 = Buffer.alloc(50 * 1024 * 1024, 0x51);
		blob50[0] = 0x77;
		const sha50 = sha256Bytes(blob50);
		const key50 = dataObjectKey(sha50);

		const openAz = () =>
			openSnapshotObjectStore({
				url: "az://acct/cont/verified-memo",
				azure: { endpoint: `${azServer.url}/acct` },
				credential: { type: "azure-sas", sas: "sv=2023-11-03&sp=rcw&sig=test" },
				cacheDir,
				cacheWriteThrough: false,
				tuning: { multipartThresholdBytes: 10 * 1024 * 1024, multipartPartBytes: 10 * 1024 * 1024 },
			});

		// Save 1: uploads 50 MiB and records verified memo on disk in cacheDir
		const s1 = await openAz();
		const r1 = await s1.putIfAbsent(key50, blob50, { sha256: sha50, size: blob50.byteLength });
		assert.equal(r1.created, true);
		assert.equal(azGetBytes, 0);
		await s1.close();

		// Save 2 (brand new store instance sharing cacheDir): HEAD matches persisted memo -> 0 bytes downloaded!
		const s2 = await openAz();
		const r2 = await s2.putIfAbsent(key50, blob50, { sha256: sha50, size: blob50.byteLength });
		assert.equal(r2.created, false);
		assert.equal(azGetCalls, 0, "second save of unchanged 50 MiB blob must not GET");
		assert.equal(azGetBytes, 0, "second save of unchanged 50 MiB blob must download 0 bytes");

		// Touch rotates ETag conditionally via If-Match and updates memo -> Save 3 still downloads 0 bytes!
		assert.equal(await s2.touch(key50, { expectedSha256: sha50 }), true);
		await s2.close();

		const s3 = await openAz();
		const r3 = await s3.putIfAbsent(key50, blob50, { sha256: sha50, size: blob50.byteLength });
		assert.equal(r3.created, false);
		assert.equal(azGetBytes, 0, "save after touch() must still download 0 bytes");

		// Tamper with stored blob (same 50 MiB size, same sha256 metadata, corrupted bytes + NEW ETag!)
		const fullKeyPath = `/acct/cont/verified-memo/${key50}`;
		const metaEntry = azMeta.get(fullKeyPath)!;
		metaEntry.fillByte = 0xee;
		metaEntry.etag = '"az-etag-tampered"';

		// Save 4 MUST notice ETag != memo, read back, detect corruption, and conditionally repair!
		const r4 = await s3.putIfAbsent(key50, blob50, { sha256: sha50, size: blob50.byteLength });
		assert.equal(r4.created, true, "tampered object with new ETag must trigger read-back and repair");
		assert.ok(azGetCalls >= 1 && azGetBytes >= 50 * 1024 * 1024);
		await s3.close();

		// 2. Cold S3 store (NO cacheDir, NO prior memo): non-KMS composite ETag confirms multipart blob with 0 GETs!
		const s3Payload = Buffer.alloc(12 * 1024 * 1024, 0x62);
		s3Payload[0] = 0x99;
		const s3Sha = sha256Bytes(s3Payload);
		const s3Key = dataObjectKey(s3Sha);
		const part1 = s3Payload.subarray(0, 6 * 1024 * 1024);
		const part2 = s3Payload.subarray(6 * 1024 * 1024);
		const compMd5 = createHash("md5")
			.update(createHash("md5").update(part1).digest())
			.update(createHash("md5").update(part2).digest())
			.digest("hex");
		const compositeEtag = `"${compMd5}-2"`;
		let s3GetCalls = 0;
		const s3Server = await startHttpServer(async (req, res) => {
			if (req.method === "HEAD") {
				res.writeHead(200, {
					"content-length": String(s3Payload.byteLength),
					etag: compositeEtag,
					"last-modified": new Date().toUTCString(),
					"x-amz-meta-sha256": s3Sha,
				});
				res.end();
				return;
			}
			if (req.method === "GET") {
				s3GetCalls += 1;
				res.writeHead(200, { "content-length": String(s3Payload.byteLength), etag: compositeEtag });
				res.end(s3Payload);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(s3Server.close);

		const coldS3 = await openSnapshotObjectStore({
			url: "s3://verified-memo-bucket/cold",
			s3: { endpoint: s3Server.url, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
			tuning: { multipartThresholdBytes: 6 * 1024 * 1024, multipartPartBytes: 6 * 1024 * 1024 },
		});
		const s3Dedup = await coldS3.putIfAbsent(s3Key, s3Payload, { sha256: s3Sha, size: s3Payload.byteLength });
		assert.equal(s3Dedup.created, false);
		assert.equal(s3GetCalls, 0, "cold S3 non-KMS dedupe must confirm composite ETag with 0 GETs");
		await coldS3.close();
	});

	it("Azure: 400 InvalidBlobOrBlock falls back to single Put Blob up to 5000 MiB and returns accurate corrupt error above limit", async () => {
		const blobs = new Map<string, { data: Buffer; etag: string; sha256?: string; md5?: string }>();
		let stageBlock400Count = 0;
		let singlePutCalls = 0;

		const server = await startHttpServer(async (req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const comp = url.searchParams.get("comp");
			const key = url.pathname;
			if (req.method === "PUT" && comp === "block") {
				await readBody(req);
				stageBlock400Count += 1;
				res.writeHead(400, {
					"content-type": "application/xml",
					"x-ms-error-code": "InvalidBlobOrBlock",
				});
				res.end(
					"<Error><Code>InvalidBlobOrBlock</Code><Message>The specified blob or block content is invalid.</Message></Error>",
				);
				return;
			}
			if (req.method === "PUT" && comp === null) {
				singlePutCalls += 1;
				const body = await readBody(req);
				const etag = `"single-${singlePutCalls}"`;
				blobs.set(key, {
					data: body,
					etag,
					sha256: String(req.headers["x-ms-meta-sha256"] ?? ""),
					md5: createHash("md5").update(body).digest("base64"),
				});
				res.writeHead(201, { etag, "last-modified": new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "HEAD") {
				const b = blobs.get(key);
				if (!b) {
					res.writeHead(404);
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-length": String(b.data.byteLength),
					etag: b.etag,
					"last-modified": new Date().toUTCString(),
					...(b.sha256 ? { "x-ms-meta-sha256": b.sha256 } : {}),
					...(b.md5 ? { "content-md5": b.md5 } : {}),
				});
				res.end();
				return;
			}
			if (req.method === "GET") {
				const b = blobs.get(key);
				if (!b) {
					res.writeHead(404);
					res.end();
					return;
				}
				res.writeHead(200, { "content-length": String(b.data.byteLength), etag: b.etag });
				res.end(b.data);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(server.close);

		const store = await openSnapshotObjectStore({
			url: "az://acct/cont/uncommitted-fallback",
			azure: { endpoint: `${server.url}/acct` },
			credential: { type: "azure-sas", sas: "sv=2023-11-03&sp=rcw&sig=test" },
			tuning: { multipartThresholdBytes: 64 * 1024, multipartPartBytes: 64 * 1024 },
		});

		// 1. Replayable { filePath } above multipartThresholdBytes (<= 5000 MiB): falls back to single Put Blob!
		const payload = Buffer.alloc(200 * 1024, 0x2a);
		const sha = sha256Bytes(payload);
		const filePath = join(tempDir, "uncommitted-fallback.bin");
		await writeFile(filePath, payload);
		const r = await store.putIfAbsent(
			dataObjectKey(sha),
			{ filePath, size: payload.byteLength },
			{
				sha256: sha,
				size: payload.byteLength,
			},
		);
		assert.equal(r.created, true);
		assert.ok(stageBlock400Count >= 1);
		assert.equal(singlePutCalls, 1);
		assert.deepEqual(await store.get(dataObjectKey(sha), { expectedSha256: sha }), new Uint8Array(payload));

		// 2. Object > 5000 MiB hitting 400 InvalidBlobOrBlock: returns accurate `corrupt` error (NOT `unreachable`!)
		const overLimitSize = 5000 * 1024 * 1024 + 4096;
		async function* overLimitStream(): AsyncIterable<Uint8Array> {
			yield new Uint8Array(64 * 1024).fill(0x11);
		}
		await assert.rejects(
			() =>
				store.putIfAbsent(
					dataObjectKey("c".repeat(64)),
					{ stream: overLimitStream(), size: overLimitSize },
					{
						sha256: "c".repeat(64),
						size: overLimitSize,
					},
				),
			(err: unknown) =>
				err instanceof SnapshotStoreError &&
				err.code === "corrupt" &&
				err.statusCode === 400 &&
				/5000 MiB/.test(err.summary) &&
				/7 days/.test(err.hint),
		);
		await store.close();
	});

	it("S3 presigned: streams large 64 MiB non-file AsyncIterable with bounded bytes in flight and aborts mismatched streams", async () => {
		const totalSize = 64 * 1024 * 1024;
		const chunkSize = 64 * 1024;
		const chunkCount = totalSize / chunkSize;
		const unitChunk = new Uint8Array(chunkSize).fill(0x5a);
		const preHash = createHash("sha256");
		for (let i = 0; i < chunkCount; i++) preHash.update(unitChunk);
		const expectedSha = preHash.digest("hex");
		const expectedShaB64 = Buffer.from(expectedSha, "hex").toString("base64");

		const stored = new Map<string, { size: number; sha256: string; etag: string; checksumSha256?: string }>();
		let receivedChecksumHeader: string | undefined;
		let serverReceivedBytes = 0;

		const server = await startHttpServer(async (req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const key = url.pathname;
			if (req.method === "PUT") {
				receivedChecksumHeader = String(req.headers["x-amz-checksum-sha256"] ?? "");
				const sha = createHash("sha256");
				const md5 = createHash("md5");
				let rxBytes = 0;
				try {
					for await (const c of req) {
						const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
						sha.update(buf);
						md5.update(buf);
						rxBytes += buf.byteLength;
						serverReceivedBytes = rxBytes;
					}
				} catch {
					return;
				}
				const declaredLen = Number(req.headers["content-length"] ?? -1);
				if (declaredLen >= 0 && rxBytes !== declaredLen) {
					res.writeHead(400);
					res.end();
					return;
				}
				const actualSha = sha.digest("hex");
				const etag = `"${md5.digest("hex")}"`;
				stored.set(key, {
					size: rxBytes,
					sha256: actualSha,
					etag,
					checksumSha256: Buffer.from(actualSha, "hex").toString("base64"),
				});
				res.writeHead(200, {
					etag,
					"x-amz-checksum-sha256": Buffer.from(actualSha, "hex").toString("base64"),
				});
				res.end();
				return;
			}
			if (req.method === "HEAD") {
				const meta = stored.get(key);
				if (!meta) {
					res.writeHead(404);
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-length": String(meta.size),
					etag: meta.etag,
					"last-modified": new Date().toUTCString(),
					"x-amz-meta-sha256": meta.sha256,
					...(meta.checksumSha256 ? { "x-amz-checksum-sha256": meta.checksumSha256 } : {}),
				});
				res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(server.close);

		const store = await openSnapshotObjectStore({
			url: "s3://presigned-stream-bucket/presigned-stream",
			s3: { endpoint: server.url, region: "us-east-1", forcePathStyle: true },
			credential: {
				type: "aws-presigned",
				presign: async (r) => `${server.url}/${r.bucket}/${r.key}?X-Amz-Signature=ok`,
			},
			tuning: { multipartThresholdBytes: 5 * 1024 * 1024, multipartPartBytes: 5 * 1024 * 1024 },
		});

		// 1. Stream a 64 MiB non-file AsyncIterable: the server receives bytes while the source is still
		//    producing, and the bytes produced but not yet received stay bounded. Counting those bytes, rather
		//    than process-wide ArrayBuffer memory, keeps the check independent of when the garbage collector runs.
		let peakInFlightBytes = 0;
		let yieldedBytes = 0;
		let serverSeenMidStream = 0;
		async function* bigStream(): AsyncIterable<Uint8Array> {
			for (let i = 0; i < chunkCount; i++) {
				if (i === Math.floor(chunkCount / 2)) {
					serverSeenMidStream = serverReceivedBytes;
				}
				peakInFlightBytes = Math.max(peakInFlightBytes, yieldedBytes - serverReceivedBytes);
				yieldedBytes += chunkSize;
				yield unitChunk;
			}
		}

		const put = await store.putIfAbsent(
			dataObjectKey(expectedSha),
			{ stream: bigStream(), size: totalSize },
			{
				sha256: expectedSha,
				size: totalSize,
			},
		);
		assert.equal(put.created, true);
		assert.equal(put.bytes, totalSize);
		assert.equal(yieldedBytes, totalSize);
		assert.equal(receivedChecksumHeader, expectedShaB64);
		assert.ok(
			serverSeenMidStream > 0,
			`expected streaming PUT (server must receive bytes before stream finishes; got ${serverSeenMidStream} at halfway)`,
		);
		assert.ok(
			peakInFlightBytes < 32 * 1024 * 1024,
			`expected at most 32 MiB produced but not yet received while streaming a 64 MiB source, saw ${Math.round(peakInFlightBytes / (1024 * 1024))} MiB`,
		);

		// 2. Non-file stream whose actual SHA-256 does not match options.sha256 must fail with `corrupt` and not commit!
		const badKey = dataObjectKey("e".repeat(64));
		async function* badStream(): AsyncIterable<Uint8Array> {
			for (let i = 0; i < 100; i++) yield new Uint8Array(chunkSize).fill(0x12);
		}
		await assert.rejects(
			() =>
				store.putIfAbsent(
					badKey,
					{ stream: badStream(), size: 100 * chunkSize },
					{ sha256: "e".repeat(64), size: 100 * chunkSize },
				),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
		);
		assert.equal(await store.head(badKey), undefined, "corrupt non-file stream must not leave committed object");
		await store.close();
	});

	it("S3: mid-response-body TCP drops (undici terminated) are classified as retryable SnapshotStoreError(unreachable) and retried cleanly", async () => {
		const objects = new Map<string, { data: Buffer; etag: string; sha256: string }>();
		const uploads = new Map<string, Map<number, Buffer>>();
		let completeCalls = 0;
		let getCalls = 0;
		let alwaysDropGet = false;

		const server = await startHttpServer(async (req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const key = url.pathname;
			const uploadId = url.searchParams.get("uploadId");
			const partNumber = url.searchParams.get("partNumber");

			if (req.method === "POST" && url.searchParams.has("uploads")) {
				await readBody(req);
				const id = `mid-drop-up-${uploads.size + 1}`;
				uploads.set(id, new Map());
				res.writeHead(200, { "content-type": "application/xml" });
				res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
				return;
			}
			if (req.method === "PUT" && uploadId !== null && partNumber !== null) {
				const body = await readBody(req);
				uploads.get(uploadId)?.set(Number(partNumber), body);
				const etag = `"${createHash("md5").update(body).digest("hex")}"`;
				res.writeHead(200, { etag });
				res.end();
				return;
			}
			if (req.method === "POST" && uploadId !== null) {
				await readBody(req);
				completeCalls += 1;
				const parts = uploads.get(uploadId);
				if (!parts) {
					res.writeHead(404, { "content-type": "application/xml" });
					res.end("<Error><Code>NoSuchUpload</Code><Message>Upload already completed</Message></Error>");
					return;
				}
				const sorted = [...parts.entries()].sort(([a], [b]) => a - b);
				const full = Buffer.concat(sorted.map(([, b]) => b));
				const composite = createHash("md5");
				for (const [, b] of sorted) composite.update(createHash("md5").update(b).digest());
				const etag = `"${composite.digest("hex")}-${sorted.length}"`;
				const sha = createHash("sha256").update(full).digest("hex");
				objects.set(key, { data: full, etag, sha256: sha });
				uploads.delete(uploadId);
				if (completeCalls === 1) {
					// Commit succeeded on server, then drop TCP mid-XML body (produces undici TypeError: terminated)!
					res.writeHead(200, { "content-type": "application/xml", "content-length": "500" });
					res.write("<CompleteMultipartUploadResult>");
					setTimeout(() => req.socket.destroy(), 10);
					return;
				}
				res.writeHead(200, { "content-type": "application/xml", etag });
				res.end(`<CompleteMultipartUploadResult><ETag>${etag}</ETag></CompleteMultipartUploadResult>`);
				return;
			}
			if (req.method === "HEAD") {
				const obj = objects.get(key);
				if (!obj) {
					res.writeHead(404);
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-length": String(obj.data.byteLength),
					etag: obj.etag,
					"last-modified": new Date().toUTCString(),
					"x-amz-meta-sha256": obj.sha256,
				});
				res.end();
				return;
			}
			if (req.method === "GET") {
				const obj = objects.get(key);
				if (!obj) {
					res.writeHead(404);
					res.end();
					return;
				}
				getCalls += 1;
				if (alwaysDropGet || getCalls === 1) {
					// Send HTTP 200 headers and partial body, then kill socket mid-body -> undici `terminated`!
					res.writeHead(200, { "content-length": String(obj.data.byteLength), etag: obj.etag });
					res.write(obj.data.subarray(0, 1024));
					setTimeout(() => req.socket.destroy(), 10);
					return;
				}
				res.writeHead(200, { "content-length": String(obj.data.byteLength), etag: obj.etag });
				res.end(obj.data);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(server.close);

		const store = await openSnapshotObjectStore({
			url: "s3://mid-body-drop-bucket/terminated",
			s3: { endpoint: server.url, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
			tuning: {
				multipartThresholdBytes: 5 * 1024 * 1024,
				multipartPartBytes: 5 * 1024 * 1024,
				maxRetries: 3,
				retryBaseDelayMs: 5,
				retryMaxDelayMs: 25,
			},
		});

		const payload = Buffer.alloc(6 * 1024 * 1024, 0x3b);
		const sha = sha256Bytes(payload);
		const key = dataObjectKey(sha);

		// 1. Mid-XML drop on CompleteMultipartUpload recovers cleanly via retry + headRaw/checkRawIntegrity!
		const putRes = await store.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength });
		assert.equal(putRes.created, true);
		assert.ok(completeCalls >= 2, "CompleteMultipartUpload must have retried after mid-XML terminated drop");

		// 2. Mid-body drop on GET is classified and retried automatically -> returns exact verified bytes!
		const got = await store.get(key, { expectedSha256: sha });
		assert.deepEqual(got, new Uint8Array(payload));
		assert.equal(getCalls, 2);

		// 3. Exhausted mid-body drops must throw typed SnapshotStoreError("unreachable", retryable: true), NEVER raw `terminated`!
		alwaysDropGet = true;
		await assert.rejects(
			() => store.get(key, { expectedSha256: sha }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "unreachable" && err.retryable === true,
		);
		await store.close();
	});

	it("parallel multipart uploads + parallel ranged getToFile respect concurrency, retry failed parts/ranges, and verify end-to-end SHA-256", async () => {
		const blobs = new Map<string, { data: Buffer; etag: string; sha256: string }>();
		const staged = new Map<string, Map<string, Buffer>>();
		let activeBlockPuts = 0;
		let peakBlockPuts = 0;
		let activeRangeGets = 0;
		let peakRangeGets = 0;
		let injectedPutFail = false;
		let injectedRangeFail = false;

		const server = await startHttpServer(async (req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const comp = url.searchParams.get("comp");
			const key = url.pathname;
			if (req.method === "PUT" && comp === "block") {
				activeBlockPuts += 1;
				if (activeBlockPuts > peakBlockPuts) peakBlockPuts = activeBlockPuts;
				try {
					const body = await readBody(req);
					await new Promise((r) => setTimeout(r, 20));
					const bid = url.searchParams.get("blockid") ?? "";
					if (!injectedPutFail && activeBlockPuts >= 2) {
						injectedPutFail = true;
						res.writeHead(503, { "retry-after": "0" });
						res.end("Transient block failure");
						return;
					}
					let map = staged.get(key);
					if (!map) {
						map = new Map();
						staged.set(key, map);
					}
					map.set(bid, body);
					res.writeHead(201);
					res.end();
				} finally {
					activeBlockPuts -= 1;
				}
				return;
			}
			if (req.method === "PUT" && comp === "blocklist") {
				const xml = (await readBody(req)).toString("utf8");
				const ids = [...xml.matchAll(/<Latest>([^<]+)<\/Latest>/gu)].map((m) => m[1]!);
				const map = staged.get(key) ?? new Map();
				const full = Buffer.concat(ids.map((id) => map.get(id)!));
				const sha = String(req.headers["x-ms-meta-sha256"] ?? "");
				const etag = '"par-etag-1"';
				blobs.set(key, { data: full, etag, sha256: sha });
				res.writeHead(201, { etag, "last-modified": new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "HEAD") {
				const b = blobs.get(key);
				if (!b) {
					res.writeHead(404);
					res.end();
					return;
				}
				res.writeHead(200, {
					"content-length": String(b.data.byteLength),
					etag: b.etag,
					"last-modified": new Date().toUTCString(),
					"x-ms-meta-sha256": b.sha256,
				});
				res.end();
				return;
			}
			if (req.method === "GET") {
				const b = blobs.get(key);
				if (!b) {
					res.writeHead(404);
					res.end();
					return;
				}
				const rangeHdr = String(req.headers.range ?? req.headers["x-ms-range"] ?? "");
				const m = /^bytes=(\d+)-(\d+)$/u.exec(rangeHdr);
				if (m) {
					activeRangeGets += 1;
					if (activeRangeGets > peakRangeGets) peakRangeGets = activeRangeGets;
					try {
						await new Promise((r) => setTimeout(r, 20));
						if (!injectedRangeFail && activeRangeGets >= 2) {
							injectedRangeFail = true;
							res.writeHead(503, { "retry-after": "0" });
							res.end("Transient range failure");
							return;
						}
						const start = Number(m[1]);
						const end = Math.min(Number(m[2]), b.data.byteLength - 1);
						const slice = b.data.subarray(start, end + 1);
						res.writeHead(206, {
							"content-length": String(slice.byteLength),
							"content-range": `bytes ${start}-${end}/${b.data.byteLength}`,
							etag: b.etag,
						});
						res.end(slice);
					} finally {
						activeRangeGets -= 1;
					}
					return;
				}
				res.writeHead(200, { "content-length": String(b.data.byteLength), etag: b.etag });
				res.end(b.data);
				return;
			}
			res.writeHead(404);
			res.end();
		});
		serversToClose.push(server.close);

		const store = await openSnapshotObjectStore({
			url: "az://acct/cont/parallel",
			azure: { endpoint: `${server.url}/acct` },
			credential: { type: "azure-sas", sas: "sv=2023-11-03&sp=rcw&sig=test" },
			tuning: {
				multipartThresholdBytes: 128 * 1024,
				multipartPartBytes: 128 * 1024,
				multipartConcurrency: 8,
				maxRetries: 4,
				retryBaseDelayMs: 5,
				retryMaxDelayMs: 25,
			},
		});

		const payload = Buffer.alloc(2 * 1024 * 1024 + 313, 0x6c);
		for (let i = 0; i < payload.length; i += 4093) payload[i] = (i * 31) & 0xff;
		const sha = sha256Bytes(payload);
		const key = dataObjectKey(sha);

		const put = await store.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength });
		assert.equal(put.created, true);
		assert.ok(peakBlockPuts >= 4 && peakBlockPuts <= 8, `expected parallel block upload 4..8, got ${peakBlockPuts}`);
		assert.equal(injectedPutFail, true, "injected part failure must have triggered and retried cleanly");

		const outPath = join(tempDir, "parallel-restored.bin");
		assert.equal(await store.getToFile(key, outPath, { expectedSha256: sha }), true);
		assert.ok(peakRangeGets >= 4 && peakRangeGets <= 8, `expected parallel range GET 4..8, got ${peakRangeGets}`);
		assert.equal(injectedRangeFail, true, "injected range download failure must have triggered and retried cleanly");
		assert.deepEqual(new Uint8Array(await readFile(outPath)), new Uint8Array(payload));
		await store.close();
	});
});

/**
 * Live-emulator fault-proxy suite: runs in CI (`storage-conformance`) and local Docker runs
 * when ATOMIC_TEST_GCS_EMULATOR_URL / ATOMIC_TEST_MINIO_URL / ATOMIC_TEST_AZURITE_URL are set.
 * Places an HTTP fault proxy (503 + Retry-After, 429, 500, and mid-upload TCP socket reset)
 * directly in front of each real emulator and verifies 0 corrupt objects across multipart puts.
 */
async function startFaultProxy(
	targetBaseUrl: string,
	shouldInject: (method: string, path: string, reqIndex: number) => "none" | "503" | "429" | "500" | "reset",
): Promise<{ readonly url: string; readonly close: () => Promise<void>; readonly injected: () => number }> {
	const target = new URL(targetBaseUrl);
	let reqIndex = 0;
	let injectedCount = 0;
	const srv = await startHttpServer(async (req, res) => {
		const idx = ++reqIndex;
		const method = req.method ?? "GET";
		const path = req.url ?? "/";
		const fault = shouldInject(method, path, idx);
		if (fault === "reset") {
			injectedCount += 1;
			req.socket.destroy();
			return;
		}
		if (fault === "503" || fault === "429" || fault === "500") {
			injectedCount += 1;
			await readBody(req);
			res.writeHead(Number(fault), { "retry-after": "0" });
			res.end(`Injected ${fault}`);
			return;
		}
		const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
		const fwdHeaders: Record<string, string | string[] | undefined> = { ...req.headers };
		delete fwdHeaders["transfer-encoding"];
		if (body !== undefined) fwdHeaders["content-length"] = String(body.byteLength);

		await new Promise<void>((resolve, reject) => {
			const upstream = httpRequest(
				{
					hostname: target.hostname,
					port: target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80,
					method,
					path,
					headers: fwdHeaders,
				},
				(upRes) => {
					const outHeaders = { ...upRes.headers };
					// Rewrite fake-gcs-server Location headers back through the fault proxy!
					if (typeof outHeaders.location === "string" && outHeaders.location.startsWith(targetBaseUrl)) {
						outHeaders.location = srv.url + outHeaders.location.slice(targetBaseUrl.length);
					}
					res.writeHead(upRes.statusCode ?? 502, outHeaders);
					upRes.pipe(res);
					upRes.on("end", () => resolve());
					upRes.on("error", reject);
				},
			);
			upstream.on("error", reject);
			if (body !== undefined && body.byteLength > 0) upstream.write(body);
			upstream.end();
		});
	});
	return { url: srv.url, close: srv.close, injected: () => injectedCount };
}

const liveGcsUrl = process.env.ATOMIC_TEST_GCS_EMULATOR_URL?.trim();
const liveMinioUrl = process.env.ATOMIC_TEST_MINIO_URL?.trim();
const liveAzuriteUrl = process.env.ATOMIC_TEST_AZURITE_URL?.trim();

if (liveGcsUrl || liveMinioUrl || liveAzuriteUrl) {
	describe("Live emulator multipart fault-proxy chaos verification", () => {
		const closers: (() => Promise<void>)[] = [];
		afterEach(async () => {
			while (closers.length > 0) await closers.pop()!().catch(() => {});
		});

		if (liveGcsUrl) {
			it("fake-gcs-server: multipart puts under 503/429/500/reset leave zero corrupt objects", async () => {
				const bucketName = `atomic-fault-${Date.now()}`;
				await fetch(`${liveGcsUrl.replace(/\/+$/u, "")}/storage/v1/b?project=local-emulator`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ name: bucketName }),
				});
				let putSeq = 0;
				const proxy = await startFaultProxy(liveGcsUrl.replace(/\/+$/u, ""), (method, path) => {
					if (method === "PUT" && path.includes("/upload/")) {
						putSeq += 1;
						if (putSeq === 2) return "503";
						if (putSeq === 5) return "429";
						if (putSeq === 8) return "reset";
						if (putSeq === 11) return "500";
					}
					return "none";
				});
				closers.push(proxy.close);

				const proxiedStore = await openSnapshotObjectStore({
					url: `gs://${bucketName}/faults`,
					gcs: { endpoint: proxy.url },
					env: { ...process.env, STORAGE_EMULATOR_HOST: proxy.url },
					tuning: {
						multipartThresholdBytes: 256 * 1024,
						multipartPartBytes: 256 * 1024,
						maxRetries: 6,
						retryBaseDelayMs: 10,
						retryMaxDelayMs: 50,
					},
				});
				const directStore = await openSnapshotObjectStore({
					url: `gs://${bucketName}/faults`,
					gcs: { endpoint: liveGcsUrl.replace(/\/+$/u, "") },
					env: { ...process.env, STORAGE_EMULATOR_HOST: liveGcsUrl.replace(/\/+$/u, "") },
				});

				for (let n = 0; n < 4; n++) {
					const bytes = new Uint8Array(768 * 1024 + n * 137);
					for (let i = 0; i < bytes.length; i += 257) bytes[i] = (i + n * 31) & 0xff;
					const sha = sha256Bytes(bytes);
					const key = dataObjectKey(sha);
					const res = await proxiedStore.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
					assert.equal(res.created, true);
					// Verify directly against fake-gcs-server (bypassing proxy!)
					const directBytes = await directStore.get(key, { expectedSha256: sha });
					assert.deepEqual(directBytes, bytes);
				}
				assert.ok(proxy.injected() >= 4, `expected >=4 injected faults, got ${proxy.injected()}`);
				await proxiedStore.close();
				await directStore.close();
			});
		}

		if (liveMinioUrl) {
			it("MinIO: multipart puts under 503/429/500/reset leave zero corrupt objects (zero cloud SDKs)", async () => {
				const bucketName = `atomic-fault-${Date.now()}`;
				const endpoint = liveMinioUrl.replace(/\/+$/u, "");
				await ensureMinioBucket(endpoint, bucketName);

				let partPutSeq = 0;
				const proxy = await startFaultProxy(endpoint, (method, path) => {
					if (method === "PUT" && path.includes("partNumber=")) {
						partPutSeq += 1;
						if (partPutSeq === 1) return "503";
						if (partPutSeq === 3) return "reset";
						if (partPutSeq === 5) return "429";
					}
					return "none";
				});
				closers.push(proxy.close);

				const baseEnv = {
					...process.env,
					AWS_ACCESS_KEY_ID: "minioadmin",
					AWS_SECRET_ACCESS_KEY: "minioadmin",
					AWS_REGION: "us-east-1",
				};
				const proxiedStore = await openSnapshotObjectStore({
					url: `s3://${bucketName}/faults`,
					s3: { endpoint: proxy.url, region: "us-east-1", forcePathStyle: true },
					env: baseEnv,
					tuning: {
						multipartThresholdBytes: 5 * 1024 * 1024,
						multipartPartBytes: 5 * 1024 * 1024,
						maxRetries: 6,
						retryBaseDelayMs: 10,
						retryMaxDelayMs: 50,
					},
				});
				const directStore = await openSnapshotObjectStore({
					url: `s3://${bucketName}/faults`,
					s3: { endpoint, region: "us-east-1", forcePathStyle: true },
					env: baseEnv,
				});

				for (let n = 0; n < 2; n++) {
					const bytes = new Uint8Array(6 * 1024 * 1024 + n * 1024);
					for (let i = 0; i < bytes.length; i += 4093) bytes[i] = (i + n * 17) & 0xff;
					const sha = sha256Bytes(bytes);
					const key = dataObjectKey(sha);
					const res = await proxiedStore.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
					assert.equal(res.created, true);
					const directBytes = await directStore.get(key, { expectedSha256: sha });
					assert.deepEqual(directBytes, bytes);
				}
				assert.ok(proxy.injected() >= 2);
				await proxiedStore.close();
				await directStore.close();
			});
		}

		if (liveAzuriteUrl) {
			it("Azurite: multipart puts under faults + stale uncommitted block & forged Content-MD5 repair under sp=rcw SAS (zero cloud SDKs)", async () => {
				const endpoint = liveAzuriteUrl.replace(/\/+$/u, "");
				const containerName = `atomicfault${Date.now()}`;
				await ensureAzuriteContainer(endpoint, containerName);

				// Generate a real least-privilege sp=rcw SAS token (NO delete, NO list!) natively with zero SDK!
				const expiresAt = new Date(Date.now() + 30 * 60_000);
				const rcwSas = generateAzuriteContainerSas({
					containerName,
					permissions: "rcw",
					expiresOn: expiresAt,
				});

				let blockPutSeq = 0;
				const proxy = await startFaultProxy(endpoint, (method, path) => {
					if (method === "PUT" && path.includes("comp=block") && !path.includes("comp=blocklist")) {
						blockPutSeq += 1;
						if (blockPutSeq === 2) return "503";
						if (blockPutSeq === 4) return "reset";
						if (blockPutSeq === 6) return "429";
					}
					return "none";
				});
				closers.push(proxy.close);

				const proxiedStore = await openSnapshotObjectStore({
					url: `az://${AZURITE_ACCOUNT_NAME}/${containerName}/rcw-faults`,
					azure: { endpoint: `${proxy.url}/${AZURITE_ACCOUNT_NAME}` },
					credential: { type: "azure-sas", sas: rcwSas, expiresAt: expiresAt.toISOString() },
					tuning: {
						multipartThresholdBytes: 256 * 1024,
						multipartPartBytes: 256 * 1024,
						maxRetries: 6,
						retryBaseDelayMs: 10,
						retryMaxDelayMs: 50,
					},
				});

				const bytes = new Uint8Array(768 * 1024 + 511);
				for (let i = 0; i < bytes.length; i += 257) bytes[i] = (i * 19) & 0xff;
				const sha = sha256Bytes(bytes);
				const key = dataObjectKey(sha);

				// 1. Multipart upload under faults using sp=rcw SAS
				const res = await proxiedStore.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
				assert.equal(res.created, true);
				assert.ok(proxy.injected() >= 2);
				assert.deepEqual(await proxiedStore.get(key, { expectedSha256: sha }), bytes);

				// 2. Corrupt the stored object directly via admin client (same size, stale sha256 metadata, wrong content!),
				//    then save again using ONLY the sp=rcw SAS (which has NO delete right!) -> must repair via If-Match!
				const corrupt = new Uint8Array(bytes.byteLength).fill(0xcd);
				await azuritePutRawBlob(endpoint, containerName, `rcw-faults/${key}`, corrupt, {
					"x-ms-meta-sha256": sha,
				});
				const repaired = await proxiedStore.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
				assert.equal(
					repaired.created,
					true,
					"sp=rcw SAS must repair corrupt CAS object via If-Match without delete",
				);
				assert.deepEqual(await proxiedStore.get(key, { expectedSha256: sha }), bytes);

				// 3. Stale uncommitted block from another writer with different part size (same 44-byte block ID length);
				//    Writer B uploads with 7u part size -> content-bound block IDs never reuse Writer A's stale block,
				//    and a forged-MD5 Put Block List corrupt blob is caught by streaming SHA-256 and repaired via If-Match!
				const u = 64 * 1024;
				const staleBlockBytes = new Uint8Array(20 * u);
				for (let i = 0; i < staleBlockBytes.length; i += 193) staleBlockBytes[i] = (i * 23) & 0xff;
				const staleBlockSha = sha256Bytes(staleBlockBytes);
				const staleBlockKey = dataObjectKey(staleBlockSha);
				const staleBlockBlob = `rcw-faults/${staleBlockKey}`;
				const staleSlice = staleBlockBytes.subarray(12 * u, 18 * u);
				const stalePart3Id = Buffer.from(
					`at-00000003-${createHash("md5").update(staleSlice).digest("hex")}`,
					"utf8",
				).toString("base64");
				await azuriteStageRawBlock(endpoint, containerName, staleBlockBlob, stalePart3Id, staleSlice);

				const staleBlockStore = await openSnapshotObjectStore({
					url: `az://${AZURITE_ACCOUNT_NAME}/${containerName}/rcw-faults`,
					azure: { endpoint: `${endpoint}/${AZURITE_ACCOUNT_NAME}` },
					credential: { type: "azure-sas", sas: rcwSas, expiresAt: expiresAt.toISOString() },
					tuning: { multipartThresholdBytes: 4 * u, multipartPartBytes: 7 * u },
				});
				const staleBlockPut = await staleBlockStore.putIfAbsent(staleBlockKey, staleBlockBytes, {
					sha256: staleBlockSha,
					size: staleBlockBytes.byteLength,
				});
				assert.equal(staleBlockPut.created, true);
				assert.deepEqual(
					await staleBlockStore.get(staleBlockKey, { expectedSha256: staleBlockSha }),
					staleBlockBytes,
				);

				// Forge a corrupt Put Block List blob with matching Content-MD5 and x-ms-meta-sha256!
				const forgedBlk = Buffer.from(`at-00000001-${"f".repeat(32)}`, "utf8").toString("base64");
				await azuriteStageRawBlock(
					endpoint,
					containerName,
					staleBlockBlob,
					forgedBlk,
					new Uint8Array(staleBlockBytes.byteLength).fill(0x99),
				);
				await azuriteCommitRawBlockList(endpoint, containerName, staleBlockBlob, [forgedBlk], {
					"x-ms-blob-content-md5": createHash("md5").update(staleBlockBytes).digest("base64"),
					"x-ms-meta-sha256": staleBlockSha,
				});
				const forgedRepaired = await staleBlockStore.putIfAbsent(staleBlockKey, staleBlockBytes, {
					sha256: staleBlockSha,
					size: staleBlockBytes.byteLength,
				});
				assert.equal(forgedRepaired.created, true, "forged-MD5 Azure Put Block List must be repaired via If-Match");
				assert.deepEqual(
					await staleBlockStore.get(staleBlockKey, { expectedSha256: staleBlockSha }),
					staleBlockBytes,
				);

				// 4. Leftover uncommitted block with a different 12-byte ID length on live Azurite:
				//    causes Put Block to return HTTP 400 InvalidBlobOrBlock; fallback to single Put Blob clears the
				//    uncommitted list under sp=rcw SAS (zero DELETE!) and succeeds; > 5000 MiB reports `corrupt`.
				const incompatBytes = new Uint8Array(10 * u);
				for (let i = 0; i < incompatBytes.length; i += 173) incompatBytes[i] = (i * 29) & 0xff;
				const incompatSha = sha256Bytes(incompatBytes);
				const incompatKey = dataObjectKey(incompatSha);
				const incompatBlob = `rcw-faults/${incompatKey}`;
				const legacyShortId = Buffer.from("legacy-id-12", "utf8").toString("base64");
				await azuriteStageRawBlock(
					endpoint,
					containerName,
					incompatBlob,
					legacyShortId,
					new Uint8Array(1024).fill(0xaa),
				);
				const incompatPut = await staleBlockStore.putIfAbsent(incompatKey, incompatBytes, {
					sha256: incompatSha,
					size: incompatBytes.byteLength,
				});
				assert.equal(
					incompatPut.created,
					true,
					"fallback to single Put Blob must clear incompatible uncommitted blocks",
				);
				assert.deepEqual(await staleBlockStore.get(incompatKey, { expectedSha256: incompatSha }), incompatBytes);

				const overLimitKey = dataObjectKey("d".repeat(64));
				await azuriteStageRawBlock(
					endpoint,
					containerName,
					`rcw-faults/${overLimitKey}`,
					legacyShortId,
					new Uint8Array(1024).fill(0xbb),
				);
				async function* overLimitStream(): AsyncIterable<Uint8Array> {
					yield new Uint8Array(7 * u).fill(0x22);
				}
				await assert.rejects(
					() =>
						staleBlockStore.putIfAbsent(
							overLimitKey,
							{ stream: overLimitStream(), size: 5000 * 1024 * 1024 + 4096 },
							{
								sha256: "d".repeat(64),
								size: 5000 * 1024 * 1024 + 4096,
							},
						),
					(err: unknown) =>
						err instanceof SnapshotStoreError &&
						err.code === "corrupt" &&
						err.statusCode === 400 &&
						/5000 MiB/.test(err.summary),
				);

				await staleBlockStore.close();
				await proxiedStore.close();
			});
		}

		const liveMinioKmsKeyId = process.env.ATOMIC_TEST_MINIO_KMS_KEY_ID?.trim();
		if (liveMinioUrl && liveMinioKmsKeyId) {
			it("MinIO SSE-KMS default bucket: per-part x-amz-checksum-sha256 verifies multipart upload and cold dedupe with 0 bytes downloaded", async () => {
				const endpoint = liveMinioUrl.replace(/\/+$/u, "");
				const bucket = `atomic-kms-default-${Date.now()}`;
				await ensureMinioBucket(endpoint, bucket);
				await enableMinioBucketKmsDefault(endpoint, bucket, liveMinioKmsKeyId);

				let getCalls = 0;
				let downloadedBytes = 0;
				let sawKmsSseOnHead = false;
				let sawCompositeSha256OnHead = false;
				const target = new URL(endpoint);
				const countingProxy = await startHttpServer(async (req, res) => {
					const method = req.method ?? "GET";
					const path = req.url ?? "/";
					const upReq = httpRequest(
						{
							hostname: target.hostname,
							port: Number(target.port || 80),
							method,
							path,
							headers: { ...req.headers },
						},
						(upRes) => {
							if (method === "HEAD" && upRes.statusCode === 200) {
								if (upRes.headers["x-amz-server-side-encryption"] === "aws:kms") sawKmsSseOnHead = true;
								if (typeof upRes.headers["x-amz-checksum-sha256"] === "string") sawCompositeSha256OnHead = true;
							}
							if (method === "GET") {
								getCalls += 1;
								upRes.on("data", (chunk: Buffer) => {
									downloadedBytes += chunk.byteLength;
								});
							}
							res.writeHead(upRes.statusCode ?? 502, upRes.headers);
							upRes.pipe(res);
						},
					);
					upReq.on("error", (err) => {
						if (!res.headersSent) res.writeHead(502);
						res.end(err.message);
					});
					req.pipe(upReq);
				});
				closers.push(countingProxy.close);

				const openKmsStore = () =>
					openSnapshotObjectStore({
						url: `s3://${bucket}/kms-checksum`,
						s3: { endpoint: countingProxy.url, region: "us-east-1", forcePathStyle: true },
						env: { AWS_ACCESS_KEY_ID: "minioadmin", AWS_SECRET_ACCESS_KEY: "minioadmin" },
						tuning: {
							multipartThresholdBytes: S3_MIN_MULTIPART_PART_BYTES,
							multipartPartBytes: S3_MIN_MULTIPART_PART_BYTES,
						},
					});

				const payload = Buffer.alloc(2 * S3_MIN_MULTIPART_PART_BYTES + 4096, 0x67);
				for (let i = 0; i < payload.length; i += 4096) payload[i] = (i >>> 12) & 0xff;
				const sha = sha256Bytes(payload);
				const key = dataObjectKey(sha);

				// 1. Multipart upload onto real MinIO SSE-KMS default bucket (no kmsKeyId in client config):
				//    must download 0 bytes because per-part x-amz-checksum-sha256 + composite ChecksumSHA256 proves integrity!
				const writer = await openKmsStore();
				const putRes = await writer.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength });
				assert.equal(putRes.created, true);
				assert.equal(sawKmsSseOnHead, true, "expected MinIO bucket default x-amz-server-side-encryption: aws:kms");
				assert.equal(sawCompositeSha256OnHead, true, "expected MinIO composite x-amz-checksum-sha256 on HEAD");
				assert.equal(getCalls, 0, "SSE-KMS multipart upload with per-part SHA-256 must perform 0 GETs");
				assert.equal(downloadedBytes, 0, "SSE-KMS multipart upload with per-part SHA-256 must download 0 bytes");
				await writer.close();

				// 2. Cold store (fresh instance, no cacheDir / no memo) deduping the 10 MiB SSE-KMS blob also downloads 0 bytes!
				const coldReader = await openKmsStore();
				const dedupRes = await coldReader.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength });
				assert.equal(dedupRes.created, false);
				assert.equal(getCalls, 0, "cold SSE-KMS dedupe must confirm composite x-amz-checksum-sha256 with 0 GETs");
				assert.equal(downloadedBytes, 0, "cold SSE-KMS dedupe must download 0 bytes");

				// 3. Explicit GET reads back exact verified plaintext bytes from KMS-encrypted bucket.
				const got = await coldReader.get(key, { expectedSha256: sha });
				assert.deepEqual(got, new Uint8Array(payload));
				assert.equal(downloadedBytes, payload.byteLength);
				await coldReader.close();
			});
		}

		if (liveMinioUrl) {
			it("MinIO aws-presigned: a host presigner scoped to one prefix saves twice and advances the chain head; a refused presign fails once", async () => {
				const endpoint = liveMinioUrl.replace(/\/+$/u, "");
				const bucket = `atomic-presigned-${Date.now()}`;
				await ensureMinioBucket(endpoint, bucket);

				const presignedMethods = new Set<string>();
				let refusedPresigns = 0;
				const openTenant = (tenant: string) =>
					openSnapshotObjectStore({
						url: `s3://${bucket}/${tenant}`,
						s3: { endpoint, region: "us-east-1", forcePathStyle: true },
						credential: {
							type: "aws-presigned",
							presign: async (request) => {
								if (!request.key.startsWith("tenant-a/")) {
									refusedPresigns += 1;
									throw new Error(`host refused to presign outside tenant-a: ${request.key}`);
								}
								presignedMethods.add(request.method);
								return presignMinioRequestForTest(endpoint, request, { expiresInSeconds: 300 });
							},
						},
						tuning: { maxRetries: 3, retryBaseDelayMs: 5, retryMaxDelayMs: 20 },
					});
				const store = await openTenant("tenant-a");
				const blob = new TextEncoder().encode("worktree file contents saved through presigned URLs\n");
				const blobSha = sha256Bytes(blob);
				const blobs = [{ sha256: blobSha, size: blob.byteLength, source: blob }];
				const manifest = (snapshotId: string) =>
					new TextEncoder().encode(JSON.stringify({ snapshotId, blobs: [dataObjectKey(blobSha)] }));

				const first = await publishSnapshot(store, {
					snapshotId: "snap-1",
					blobs,
					manifestBytes: manifest("snap-1"),
					chain: { chainId: "main", writerId: "w1", baseFingerprint: "base", expectedHeadGeneration: 0 },
				});
				assert.equal(first.uploadedBlobs, 1);
				assert.equal(first.headGeneration, 1);

				// The second save dedupes the blob, which touches it through a presigned same-key copy.
				const second = await publishSnapshot(store, {
					snapshotId: "snap-2",
					blobs,
					manifestBytes: manifest("snap-2"),
					chain: {
						chainId: "main",
						writerId: "w1",
						baseFingerprint: "base",
						expectedHeadGeneration: 1,
						expectedEtag: first.headEtag,
					},
				});
				assert.equal(second.dedupedBlobs, 1);
				assert.equal(second.headGeneration, 2);

				const staleHead = {
					version: 1 as const,
					generation: 2,
					writerId: "w2",
					snapshotId: "snap-stale",
					manifestKey: manifestObjectKey("snap-stale"),
					manifestSha256: blobSha,
					baseFingerprint: "base",
					updatedAt: "2026-12-06T00:00:00.000Z",
				};
				await assert.rejects(
					() =>
						store.compareAndSwapHead("main", staleHead, {
							expectedHeadGeneration: 1,
							expectedEtag: first.headEtag,
						}),
					(err: unknown) => err instanceof SnapshotStoreError && err.code === "chain-conflict",
				);
				await assert.rejects(
					() => store.compareAndSwapHead("main", { ...staleHead, generation: 1 }, { expectedHeadGeneration: 0 }),
					(err: unknown) => err instanceof SnapshotStoreError && err.code === "chain-conflict",
				);
				const current = await store.getHead("main");
				assert.equal(current?.head.snapshotId, "snap-2");
				assert.equal(current?.etag, second.headEtag);
				assert.deepEqual([...presignedMethods].sort(), ["GET", "HEAD", "PUT"]);
				assert.equal(refusedPresigns, 0);
				await store.close();

				const otherTenant = await openTenant("tenant-b");
				await assert.rejects(
					() =>
						otherTenant.compareAndSwapHead(
							"main",
							{ ...staleHead, generation: 1 },
							{ expectedHeadGeneration: 0 },
						),
					(err: unknown) =>
						err instanceof SnapshotStoreError && err.code === "access-denied" && err.retryable === false,
				);
				assert.equal(refusedPresigns, 1);
				await otherTenant.close();
			});
		}

		if (liveAzuriteUrl && liveMinioUrl && liveGcsUrl) {
			const ONE_GIB_EMULATOR_TIMEOUT_MS = 300_000;
			it(
				"1 GiB parallel transfer round-trip on Azurite, MinIO, and fake-gcs-server: verifies concurrency, bounded memory, part/range retry, and byte-exact SHA-256",
				async () => {
					const ONE_GIB = 1024 * 1024 * 1024;
					const workDir = await mkdtemp(join(tmpdir(), "atomic-1gib-"));
					closers.push(() => rm(workDir, { recursive: true, force: true }));
					const srcPath = join(workDir, "one-gib-source.bin");
					const outPath = join(workDir, "one-gib-restored.bin");

					// Generate a deterministic 1 GiB file on disk with O(1 MiB) RAM while hashing SHA-256.
					const chunk1M = Buffer.alloc(1024 * 1024, 0x42);
					const shaHash = createHash("sha256");
					const fh = await open(srcPath, "w", 0o600);
					try {
						for (let m = 0; m < 1024; m++) {
							chunk1M.writeUInt32BE(m, 0);
							chunk1M.writeUInt32BE(m ^ 0x5a5a5a5a, chunk1M.byteLength - 4);
							shaHash.update(chunk1M);
							let off = 0;
							while (off < chunk1M.byteLength) {
								const w = await fh.write(chunk1M, off, chunk1M.byteLength - off);
								off += w.bytesWritten;
							}
						}
					} finally {
						await fh.close();
					}
					const sha = shaHash.digest("hex");
					const key = dataObjectKey(sha);

					/** Streaming zero-buffer proxy that measures peak upload/download concurrency and injects 1 upload + 1 download fault. */
					const startStreamingProxy = async (
						targetBaseUrl: string,
						isUploadPart: (method: string, path: string) => boolean,
						isRangeDownload: (method: string, headers: IncomingMessage["headers"]) => boolean,
					) => {
						const target = new URL(targetBaseUrl);
						let activeUp = 0;
						let peakUp = 0;
						let activeDown = 0;
						let peakDown = 0;
						let upCount = 0;
						let downCount = 0;
						let injectedUp = false;
						let injectedDown = false;

						const srv = await startHttpServer(async (req, res) => {
							const method = req.method ?? "GET";
							const path = req.url ?? "/";
							const up = isUploadPart(method, path);
							const down = isRangeDownload(method, req.headers);

							if (up) {
								upCount += 1;
								activeUp += 1;
								if (activeUp > peakUp) peakUp = activeUp;
							}
							if (down) {
								downCount += 1;
								activeDown += 1;
								if (activeDown > peakDown) peakDown = activeDown;
							}

							const release = () => {
								if (up) activeUp -= 1;
								if (down) activeDown -= 1;
							};

							if (up && !injectedUp && upCount === 3) {
								injectedUp = true;
								req.resume();
								req.on("end", () => {
									release();
									res.writeHead(503, { "retry-after": "0" });
									res.end("Injected 503 on upload part");
								});
								return;
							}
							if (down && !injectedDown && downCount === 3) {
								injectedDown = true;
								req.resume();
								release();
								res.writeHead(503, { "retry-after": "0" });
								res.end("Injected 503 on download range");
								return;
							}

							const fwdHeaders: Record<string, string | string[] | undefined> = { ...req.headers };
							const upReq = httpRequest(
								{
									hostname: target.hostname,
									port: Number(target.port || (target.protocol === "https:" ? 443 : 80)),
									method,
									path,
									headers: fwdHeaders,
								},
								(upRes) => {
									const outHeaders: Record<string, string | string[] | undefined> = { ...upRes.headers };
									if (
										typeof outHeaders.location === "string" &&
										outHeaders.location.startsWith(targetBaseUrl)
									) {
										outHeaders.location = `${srv.url}${outHeaders.location.slice(targetBaseUrl.length)}`;
									}
									res.writeHead(upRes.statusCode ?? 502, outHeaders);
									upRes.pipe(res);
									res.on("finish", release);
									res.on("close", () => {
										upRes.destroy();
									});
								},
							);
							upReq.on("error", (err) => {
								release();
								if (!res.headersSent) res.writeHead(502);
								res.end(err.message);
							});
							req.pipe(upReq);
						});
						closers.push(srv.close);
						return {
							url: srv.url,
							stats: () => ({ peakUp, peakDown, injectedUp, injectedDown, upCount, downCount }),
						};
					};

					const runOneGibRoundTrip = async (
						label: string,
						openStore: (proxyUrl: string) => Promise<Awaited<ReturnType<typeof openSnapshotObjectStore>>>,
						targetUrl: string,
						isUploadPart: (method: string, path: string) => boolean,
						expectParallelUpload: boolean,
					) => {
						const proxy = await startStreamingProxy(
							targetUrl,
							isUploadPart,
							(method, headers) =>
								method === "GET" && (headers.range !== undefined || headers["x-ms-range"] !== undefined),
						);
						const store = await openStore(proxy.url);
						try {
							const baseRss = process.memoryUsage().rss;
							const putRes = await store.putIfAbsent(
								key,
								{ filePath: srcPath, size: ONE_GIB },
								{ sha256: sha, size: ONE_GIB },
							);
							const rssAfterPut = process.memoryUsage().rss;
							assert.equal(putRes.created, true, `${label}: 1 GiB putIfAbsent must create object`);
							assert.equal(putRes.bytes, ONE_GIB, `${label}: 1 GiB putIfAbsent byte count`);
							assert.ok(
								rssAfterPut - baseRss < 768 * 1024 * 1024,
								`${label}: 1 GiB upload RSS delta exceeded bound (${Math.round((rssAfterPut - baseRss) / (1024 * 1024))} MiB)`,
							);

							await unlink(outPath).catch(() => {});
							const found = await store.getToFile(key, outPath, { expectedSha256: sha, sync: false });
							assert.equal(found, true, `${label}: 1 GiB getToFile must succeed`);
							const verified = await verifyFileIntegrity(outPath, {
								expectedSha256: sha,
								storageUrl: store.url,
								key,
							});
							assert.equal(verified.bytes, ONE_GIB, `${label}: restored 1 GiB file size`);
							assert.equal(verified.sha256, sha, `${label}: restored 1 GiB SHA-256 byte-exact match`);

							const st = proxy.stats();
							if (expectParallelUpload) {
								assert.ok(
									st.peakUp >= 4 && st.peakUp <= 16,
									`${label}: expected parallel upload concurrency 4..16, got ${st.peakUp}`,
								);
							} else {
								assert.equal(st.peakUp, 1, `${label}: GCS resumable upload stays sequential`);
							}
							assert.ok(
								st.peakDown >= 4 && st.peakDown <= 16,
								`${label}: expected parallel download concurrency 4..16, got ${st.peakDown}`,
							);
							assert.equal(st.injectedUp, true, `${label}: injected upload part failure must have retried`);
							assert.equal(st.injectedDown, true, `${label}: injected download range failure must have retried`);
						} finally {
							// Clean up the 1 GiB object so emulator memory/disk stays bounded across all 3 backends!
							await store.deleteMany([key]).catch(() => {});
							await unlink(outPath).catch(() => {});
							await store.close();
						}
					};

					// 1. Azurite (16-way parallel Put Block + 16-way parallel ranged getToFile, adaptive 16 MiB parts)
					const azEndpoint = liveAzuriteUrl.replace(/\/+$/u, "");
					const azContainer = `atomic1gib${Date.now()}`;
					await ensureAzuriteContainer(azEndpoint, azContainer);
					const azConn = `DefaultEndpointsProtocol=http;AccountName=${AZURITE_ACCOUNT_NAME};AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==;BlobEndpoint=${azEndpoint}/${AZURITE_ACCOUNT_NAME};`;
					await runOneGibRoundTrip(
						"Azurite-1GiB",
						(proxyUrl) =>
							openSnapshotObjectStore({
								url: `az://${AZURITE_ACCOUNT_NAME}/${azContainer}/one-gib`,
								azure: { endpoint: `${proxyUrl}/${AZURITE_ACCOUNT_NAME}` },
								env: { AZURE_STORAGE_CONNECTION_STRING: azConn },
								tuning: { retryBaseDelayMs: 5, retryMaxDelayMs: 25 },
							}),
						azEndpoint,
						(method, path) => method === "PUT" && path.includes("comp=block") && !path.includes("comp=blocklist"),
						true,
					);

					// 2. MinIO (16-way parallel UploadPart + 16-way parallel ranged getToFile, adaptive 16 MiB parts)
					const minioEndpoint = liveMinioUrl.replace(/\/+$/u, "");
					const minioBucket = `atomic-1gib-${Date.now()}`;
					await ensureMinioBucket(minioEndpoint, minioBucket);
					await runOneGibRoundTrip(
						"MinIO-1GiB",
						(proxyUrl) =>
							openSnapshotObjectStore({
								url: `s3://${minioBucket}/one-gib`,
								s3: { endpoint: proxyUrl, region: "us-east-1", forcePathStyle: true },
								env: { AWS_ACCESS_KEY_ID: "minioadmin", AWS_SECRET_ACCESS_KEY: "minioadmin" },
								tuning: { retryBaseDelayMs: 5, retryMaxDelayMs: 25 },
							}),
						minioEndpoint,
						(method, path) => method === "PUT" && path.includes("partNumber="),
						true,
					);

					// 3. fake-gcs-server (adaptive 16 MiB sequential resumable upload + 16-way parallel ranged getToFile)
					const gcsEndpoint = liveGcsUrl.replace(/\/+$/u, "");
					const gcsBucket = `atomic-1gib-${Date.now()}`;
					await fetch(`${gcsEndpoint}/storage/v1/b`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ name: gcsBucket }),
					});
					await runOneGibRoundTrip(
						"fake-gcs-1GiB",
						(proxyUrl) =>
							openSnapshotObjectStore({
								url: `gs://${gcsBucket}/one-gib`,
								gcs: { endpoint: proxyUrl },
								env: { STORAGE_EMULATOR_HOST: proxyUrl },
								tuning: { retryBaseDelayMs: 5, retryMaxDelayMs: 25 },
							}),
						gcsEndpoint,
						(method, path) => method === "PUT" && path.includes("upload_id="),
						false,
					);
				},
				ONE_GIB_EMULATOR_TIMEOUT_MS,
			);
		}
	});
}
