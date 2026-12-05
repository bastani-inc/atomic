/**
 * Fault-injection, resumed-multipart, credential-rotation, and tenant-isolation tests
 * against real local HTTP mock servers speaking Azure Blob, S3, and GCS wire protocols.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm, unlink, writeFile } from "node:fs/promises";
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
	verifyFileIntegrity,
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
			url: "az://devstoreaccount1/snapshots/c1",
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
		const stored = blobs.get(`/snapshots/c1/${key}`);
		assert.ok(stored);
		assert.equal(sha256Bytes(new Uint8Array(stored.data)), sha);

		// Second putIfAbsent (dedupe) hits HEAD first and uploads zero blocks.
		const callsBeforeDedupe = stageBlockCalls;
		const second = await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
		assert.equal(second.created, false);
		assert.equal(stageBlockCalls, callsBeforeDedupe, "HEAD-first dedupe must upload zero blocks");

		// Corrupt the stored bytes while keeping forged matching Content-MD5 and x-ms-meta-sha256.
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

	it("S3: handles SSE-KMS and DSSE-KMS default buckets without kmsKeyId config and HEAD-first dedupes multipart blobs", async () => {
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

		// 3. Second putIfAbsent hits HEAD first and uploads zero parts.
		const dedup = await store.putIfAbsent(largeKey, large, { sha256: largeSha, size: large.byteLength });
		assert.equal(dedup.created, false);
		assert.equal(uploadPartRequests, 2, "HEAD-first dedupe must upload zero multipart parts");
		await store.close();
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
				requestTimeoutMs: 30_000, // Long overall deadline; stall detection must not wait 30s.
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

	it("S3 multipart: makes zero ListParts calls on healthy uploads and calls O(1) ListParts only after ambiguous UploadPart failure", async () => {
		const objects = new Map<string, { data: Buffer; etag: string; sha256?: string }>();
		const uploads = new Map<string, Map<number, { data: Buffer; etag: string }>>();
		let listPartsCalls = 0;
		let uploadPart2Calls = 0;
		let denyListParts403 = false;
		let dropAfterPersistingPart2 = false;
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
							`<Part><PartNumber>${n}</PartNumber><ETag>${p.etag}</ETag><Size>${p.data.byteLength}</Size></Part>`,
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
				await readBody(req);
				const parts = uploads.get(uploadId) ?? new Map();
				const sorted = [...parts.entries()].sort(([a], [b]) => a - b);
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
			url: "s3://n1-bucket/prefix",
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

		const cacheDir = join(tempDir, "n2-cache");
		const blob50 = Buffer.alloc(50 * 1024 * 1024, 0x51);
		blob50[0] = 0x77;
		const sha50 = sha256Bytes(blob50);
		const key50 = dataObjectKey(sha50);

		const openAz = () =>
			openSnapshotObjectStore({
				url: "az://acct/cont/n2",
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
		const fullKeyPath = `/acct/cont/n2/${key50}`;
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
			url: "s3://n2-bucket/cold",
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
			url: "az://acct/cont/n3",
			azure: { endpoint: `${server.url}/acct` },
			credential: { type: "azure-sas", sas: "sv=2023-11-03&sp=rcw&sig=test" },
			tuning: { multipartThresholdBytes: 64 * 1024, multipartPartBytes: 64 * 1024 },
		});

		// 1. Replayable { filePath } above multipartThresholdBytes (<= 5000 MiB): falls back to single Put Blob!
		const payload = Buffer.alloc(200 * 1024, 0x2a);
		const sha = sha256Bytes(payload);
		const filePath = join(tempDir, "n3-fallback.bin");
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
			url: "s3://n4-bucket/presigned-stream",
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
				const id = `r1-up-${uploads.size + 1}`;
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
			url: "s3://r1-bucket/terminated",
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

				// 4. Leftover uncommitted block with a different 12-byte ID length on live Azurite:
				//    causes Put Block to return HTTP 400 InvalidBlobOrBlock; fallback to single Put Blob clears the
				//    uncommitted list under sp=rcw SAS (zero DELETE!) and succeeds; > 5000 MiB reports `corrupt`.
				const n3Bytes = new Uint8Array(10 * u);
				for (let i = 0; i < n3Bytes.length; i += 173) n3Bytes[i] = (i * 29) & 0xff;
				const n3Sha = sha256Bytes(n3Bytes);
				const n3Key = dataObjectKey(n3Sha);
				const n3Blob = `rcw-faults/${n3Key}`;
				const legacyShortId = Buffer.from("legacy-id-12", "utf8").toString("base64");
				await azuriteStageRawBlock(endpoint, containerName, n3Blob, legacyShortId, new Uint8Array(1024).fill(0xaa));
				const n3Put = await c1Store.putIfAbsent(n3Key, n3Bytes, { sha256: n3Sha, size: n3Bytes.byteLength });
				assert.equal(n3Put.created, true, "fallback to single Put Blob must clear incompatible uncommitted blocks");
				assert.deepEqual(await c1Store.get(n3Key, { expectedSha256: n3Sha }), n3Bytes);

				const n3OverKey = dataObjectKey("d".repeat(64));
				await azuriteStageRawBlock(
					endpoint,
					containerName,
					`rcw-faults/${n3OverKey}`,
					legacyShortId,
					new Uint8Array(1024).fill(0xbb),
				);
				async function* n3OverStream(): AsyncIterable<Uint8Array> {
					yield new Uint8Array(7 * u).fill(0x22);
				}
				await assert.rejects(
					() =>
						c1Store.putIfAbsent(
							n3OverKey,
							{ stream: n3OverStream(), size: 5000 * 1024 * 1024 + 4096 },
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

				await c1Store.close();
				await proxiedStore.close();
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
