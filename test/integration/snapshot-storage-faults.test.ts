/**
 * Fault-injection, resumed-multipart, credential-rotation, and TenantIsolation tests
 * against real local HTTP mock servers speaking Azure Blob, S3, and GCS wire protocols.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
	S3_MIN_MULTIPART_PART_BYTES,
	SnapshotConfigError,
	SnapshotStoreError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	AZURITE_ACCOUNT_NAME,
	azuriteCommitRawBlockList,
	azuritePutRawBlob,
	azuriteStageRawBlock,
	ensureAzuriteContainer,
	ensureMinioBucket,
	generateAzuriteContainerSas,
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

	it("Azure TenantIsolation & rotating host credentialFile: enforces prefix-scoped SAS, rotates once on 401/403 expiry, refuses wrong prefix with access-denied, and diagnoses sp=r vs sp=rcw", async () => {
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

		// 2. TenantIsolation: using tenant-a's unexpired SAS against tenant-b's prefix MUST fail immediately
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
		assert.equal(missingBucketProbe.errorCode, "not-found");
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

	it("Azure: classifies exhausted HTTP 503 as throttled (G2) and repairs corrupt CAS key via If-Match with zero DELETE calls (sp=rcw safe)", async () => {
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

	it("C1 + M1 + M4 (Azure): content-bound block IDs ignore stale blocks, dedupe verifies bytes (never forged MD5) via HEAD-first with zero re-upload, and M4 blocks silent redirect", async () => {
		// M4: Mismatched AZURE_STORAGE_CONNECTION_STRING AccountName is rejected cleanly!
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
			url: "az://devstoreaccount1/snapshots/c1",
			azure: { endpoint: srv.url },
			credential: { type: "azure-sas", sas: "sv=2025-01-05&sp=rcw&sig=OK", expiresAt: "2099-01-01T00:00:00Z" },
			tuning: { multipartThresholdBytes: 64 * 1024, multipartPartBytes: 7 * 16 * 1024 },
		});

		const bytes = new Uint8Array(20 * 16 * 1024);
		for (let i = 0; i < bytes.length; i += 31) bytes[i] = (i * 7) & 0xff;
		const sha = sha256Bytes(bytes);
		const key = dataObjectKey(sha);

		// C1(a): Pre-stage stale deterministic block ID `atomic-part-00000003` from another writer
		staged.set(Buffer.from("atomic-part-00000003", "utf8").toString("base64"), Buffer.alloc(6 * 16 * 1024, 0xaa));

		const first = await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
		assert.equal(first.created, true);
		assert.equal(getBlockListCalls, 0, "Azure multipart must never call getBlockList");
		const stored = blobs.get(`/snapshots/c1/${key}`);
		assert.ok(stored);
		assert.equal(sha256Bytes(new Uint8Array(stored.data)), sha);

		// M1: Second putIfAbsent (dedupe) hits HEAD first and uploads ZERO blocks!
		const callsBeforeDedupe = stageBlockCalls;
		const second = await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
		assert.equal(second.created, false);
		assert.equal(stageBlockCalls, callsBeforeDedupe, "M1 HEAD-first dedupe must upload zero blocks");

		// C1(b): Corrupt the stored bytes while keeping FORGED matching Content-MD5 and x-ms-meta-sha256!
		// Azure Put Block List doesn't validate Content-MD5; dedupe MUST verify bytes and repair via If-Match!
		blobs.set(`/snapshots/c1/${key}`, {
			data: Buffer.alloc(bytes.byteLength, 0xfe),
			etag: '"forged-md5-etag"',
			md5: createHash("md5").update(bytes).digest("base64"), // forged MD5 matching valid bytes!
			sha256: sha,
		});
		const repaired = await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
		assert.equal(repaired.created, true, "forged-MD5 corrupt blob must be caught via streaming SHA-256 and repaired");
		assert.equal(sha256Bytes(new Uint8Array(blobs.get(`/snapshots/c1/${key}`)!.data)), sha);
		await store.close();
	});

	it("H1 + M1 (S3): handles SSE-KMS & DSSE-KMS default buckets without kmsKeyId config and HEAD-first dedupes multipart blobs", async () => {
		const objects = new Map<string, { data: Buffer; etag: string; sha256?: string; sse: string }>();
		const parts = new Map<number, Buffer>();
		let uploadPartRequests = 0;

		const srv = await startHttpServer(async (req, res) => {
			const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
			const key = parsed.pathname;
			if (req.method === "POST" && parsed.searchParams.has("uploads")) {
				res.writeHead(200, {
					"content-type": "application/xml",
					"x-amz-server-side-encryption": "aws:kms",
					date: new Date().toUTCString(),
				});
				res.end("<InitiateMultipartUploadResult><UploadId>kms-up-1</UploadId></InitiateMultipartUploadResult>");
				return;
			}
			if (req.method === "PUT" && parsed.searchParams.get("uploadId") === "kms-up-1") {
				uploadPartRequests += 1;
				const partNum = Number(parsed.searchParams.get("partNumber"));
				parts.set(partNum, await readBody(req));
				// Non-MD5 KMS ETag (32 hex chars that do NOT equal MD5 of plaintext!)
				res.writeHead(200, {
					etag: `"${"1".repeat(31)}${partNum}"`,
					"x-amz-server-side-encryption": "aws:kms",
					date: new Date().toUTCString(),
				});
				res.end();
				return;
			}
			if (req.method === "POST" && parsed.searchParams.get("uploadId") === "kms-up-1") {
				await readBody(req);
				const full = Buffer.concat([...parts.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b));
				const etag = `"${"f".repeat(32)}-${parts.size}"`;
				objects.set(key, { data: full, etag, sha256: sha256Bytes(new Uint8Array(full)), sse: "aws:kms" });
				res.writeHead(200, {
					"content-type": "application/xml",
					"x-amz-server-side-encryption": "aws:kms",
					etag,
					date: new Date().toUTCString(),
				});
				res.end(`<CompleteMultipartUploadResult><ETag>${etag}</ETag></CompleteMultipartUploadResult>`);
				return;
			}
			if (req.method === "PUT") {
				const body = await readBody(req);
				// Server encrypts with aws:kms:dsse by bucket default -> ETag is NOT MD5 of plaintext!
				const etag = `"${"a".repeat(32)}"`;
				objects.set(key, {
					data: body,
					etag,
					sha256: String(req.headers["x-amz-meta-sha256"] ?? ""),
					sse: "aws:kms:dsse",
				});
				res.writeHead(200, {
					etag,
					"x-amz-server-side-encryption": "aws:kms:dsse",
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

		// Notice: NO kmsKeyId configured in options.s3! Bucket default SSE-KMS/DSSE-KMS must still succeed!
		const store = await openSnapshotObjectStore({
			url: "s3://kms-default-bucket/p1",
			s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" },
			tuning: {
				multipartThresholdBytes: S3_MIN_MULTIPART_PART_BYTES,
				multipartPartBytes: S3_MIN_MULTIPART_PART_BYTES,
			},
		});

		// 1. Single-shot put on DSSE-KMS default bucket
		const small = new TextEncoder().encode("sse-dsse-kms-default-bucket-payload");
		const smallSha = sha256Bytes(small);
		const smallRes = await store.putIfAbsent(dataObjectKey(smallSha), small, {
			sha256: smallSha,
			size: small.byteLength,
		});
		assert.equal(smallRes.created, true);

		// 2. Multipart put on SSE-KMS default bucket
		const large = new Uint8Array(S3_MIN_MULTIPART_PART_BYTES + 4096);
		for (let i = 0; i < large.length; i += 4096) large[i] = (i >>> 12) & 0xff;
		const largeSha = sha256Bytes(large);
		const largeKey = dataObjectKey(largeSha);
		const mpRes = await store.putIfAbsent(largeKey, large, { sha256: largeSha, size: large.byteLength });
		assert.equal(mpRes.created, true);
		assert.equal(uploadPartRequests, 2);

		// 3. M1: Second putIfAbsent hits HEAD first and uploads ZERO parts!
		const dedup = await store.putIfAbsent(largeKey, large, { sha256: largeSha, size: large.byteLength });
		assert.equal(dedup.created, false);
		assert.equal(uploadPartRequests, 2, "M1 HEAD-first dedupe must upload zero multipart parts");
		await store.close();
	});

	it("M3 (S3 presigned): sends checksum, streams filePath, retries 503, refreshes expired 401, verifies post-finalize, and enforces 5 GiB limit", async () => {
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

		// >5 GiB must fail immediately with a clear limit error
		await assert.rejects(
			() =>
				store.putIfAbsent(
					dataObjectKey("1".repeat(64)),
					{ filePath: srcFile, size: 6 * 1024 * 1024 * 1024 },
					{ sha256: "1".repeat(64), size: 6 * 1024 * 1024 * 1024 },
				),
			(err: unknown) => err instanceof SnapshotStoreError && /5 GiB/.test(err.summary),
		);
		await store.close();
	});

	it("M5 (GCS): handles HTTP 308 with missing Range header (no progress) and partial Range < chunkEnd on the same chunk", async () => {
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
				res.writeHead(200, { location: `${srv.url}/upload-session/m5`, date: new Date().toUTCString() });
				res.end();
				return;
			}
			if (req.method === "PUT" && parsed.pathname === "/upload-session/m5") {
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
						etag: '"m5-e1"',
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
			url: "gs://m5-bucket/p1",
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

	it("P1: retries mid-stream socket drops and stalled half-open sockets within idleTimeoutMs (never waiting on long requestTimeoutMs) + suggests NO_PROXY=169.254.169.254", async () => {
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
				const etag = `"p1-${count}"`;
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
			url: "az://devstoreaccount1/snapshots/p1-perf",
			azure: { endpoint: srv.url },
			credential: { type: "azure-sas", sas: "sv=2025-01-05&sp=rcw&sig=OK", expiresAt: "2099-01-01T00:00:00Z" },
			tuning: {
				requestTimeoutMs: 30_000, // Long overall deadline; P1 must NOT wait 30s!
				idleTimeoutMs: 250, // Fast idle/stall detector!
				maxRetries: 3,
				retryBaseDelayMs: 10,
				retryMaxDelayMs: 40,
			},
		});

		const durationsMs: number[] = [];
		for (let i = 0; i < 6; i++) {
			const data = new TextEncoder().encode(`p1-fast-retry-object-${i}`);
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
			url: "az://myaccount/mycontainer/p1",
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
			it("Azurite: multipart puts under faults + C1 stale uncommitted block & forged Content-MD5 repair under sp=rcw SAS (zero cloud SDKs)", async () => {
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

				// 3. Exact C1 repro: Writer A staged stale block #3 with 6u part size (same 44-byte block ID length);
				//    Writer B uploads with 7u part size -> content-bound block IDs never reuse Writer A's stale block,
				//    and a forged-MD5 Put Block List corrupt blob is caught by streaming SHA-256 and repaired via If-Match!
				const u = 64 * 1024;
				const c1Bytes = new Uint8Array(20 * u);
				for (let i = 0; i < c1Bytes.length; i += 193) c1Bytes[i] = (i * 23) & 0xff;
				const c1Sha = sha256Bytes(c1Bytes);
				const c1Key = dataObjectKey(c1Sha);
				const c1Blob = `rcw-faults/${c1Key}`;
				const staleSlice = c1Bytes.subarray(12 * u, 18 * u);
				const stalePart3Id = Buffer.from(
					`at-00000003-${createHash("md5").update(staleSlice).digest("hex")}`,
					"utf8",
				).toString("base64");
				await azuriteStageRawBlock(endpoint, containerName, c1Blob, stalePart3Id, staleSlice);

				const c1Store = await openSnapshotObjectStore({
					url: `az://${AZURITE_ACCOUNT_NAME}/${containerName}/rcw-faults`,
					azure: { endpoint: `${endpoint}/${AZURITE_ACCOUNT_NAME}` },
					credential: { type: "azure-sas", sas: rcwSas, expiresAt: expiresAt.toISOString() },
					tuning: { multipartThresholdBytes: 4 * u, multipartPartBytes: 7 * u },
				});
				const c1Put = await c1Store.putIfAbsent(c1Key, c1Bytes, { sha256: c1Sha, size: c1Bytes.byteLength });
				assert.equal(c1Put.created, true);
				assert.deepEqual(await c1Store.get(c1Key, { expectedSha256: c1Sha }), c1Bytes);

				// Forge a corrupt Put Block List blob with matching Content-MD5 and x-ms-meta-sha256!
				const forgedBlk = Buffer.from(`at-00000001-${"f".repeat(32)}`, "utf8").toString("base64");
				await azuriteStageRawBlock(
					endpoint,
					containerName,
					c1Blob,
					forgedBlk,
					new Uint8Array(c1Bytes.byteLength).fill(0x99),
				);
				await azuriteCommitRawBlockList(endpoint, containerName, c1Blob, [forgedBlk], {
					"x-ms-blob-content-md5": createHash("md5").update(c1Bytes).digest("base64"),
					"x-ms-meta-sha256": c1Sha,
				});
				const c1Repaired = await c1Store.putIfAbsent(c1Key, c1Bytes, { sha256: c1Sha, size: c1Bytes.byteLength });
				assert.equal(c1Repaired.created, true, "forged-MD5 Azure Put Block List must be repaired via If-Match");
				assert.deepEqual(await c1Store.get(c1Key, { expectedSha256: c1Sha }), c1Bytes);

				await c1Store.close();
				await proxiedStore.close();
			});
		}
	});
}
