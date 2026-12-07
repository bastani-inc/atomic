import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, test } from "vitest";
import {
	dataObjectKey,
	openSnapshotObjectStore,
	SnapshotStoreError,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

const servers: Server[] = [];

afterEach(async () => {
	while (servers.length > 0) {
		const srv = servers.pop()!;
		await new Promise<void>((resolve) => srv.close(() => resolve()));
	}
});

async function startXmlCopyServer(initialSha: string) {
	const responses: string[] = [];
	const etag = '"v1"';
	const checksum = Buffer.from(initialSha, "hex").toString("base64");
	const server = createServer((req, res) => {
		req.resume();
		if (req.method === "HEAD") {
			res.writeHead(200, {
				"content-length": "4",
				etag,
				"x-amz-checksum-sha256": checksum,
				"x-amz-meta-sha256": initialSha,
			});
			res.end();
			return;
		}
		if (req.method === "PUT" && req.headers["x-amz-copy-source"]) {
			const body = responses.shift() ?? '<CopyObjectResult><ETag>"v2"</ETag></CopyObjectResult>';
			res.writeHead(200, { "content-type": "application/xml" });
			res.end(body);
			return;
		}
		res.writeHead(404);
		res.end();
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const { port } = server.address() as AddressInfo;
	return { url: `http://127.0.0.1:${port}`, responses };
}

describe("S3 HTTP 200 XML classification", () => {
	test("accepts valid XML prologs, comments, and namespaced elements, and classifies errors", async () => {
		const sha = createHash("sha256").update("data").digest("hex");
		const key = dataObjectKey(sha);
		const srv = await startXmlCopyServer(sha);
		const store = await openSnapshotObjectStore({
			url: "s3://xml-bucket/p",
			s3: { endpoint: `${srv.url}///`, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
			tuning: { maxRetries: 0 },
		});
		try {
			srv.responses.push(
				'<?xml version="1.0" encoding="UTF-8"?>\n<!-- c1 --> <!-- c2 --> <CopyObjectResult><ETag>"v2"</ETag></CopyObjectResult>',
			);
			assert.equal(await store.touch(key, { expectedSha256: sha }), true);

			srv.responses.push(
				'  <!-- note --> <s3:CopyObjectResult xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/"><ETag>"v3"</ETag></s3:CopyObjectResult>',
			);
			assert.equal(await store.touch(key, { expectedSha256: sha }), true);

			srv.responses.push('<?xml version="1.0"?><s3:Error><s3:Code attr="1">SlowDown</s3:Code></s3:Error>');
			await assert.rejects(
				() => store.touch(key, { expectedSha256: sha }),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "throttled",
			);

			srv.responses.push("<?xml unclosed><CopyObjectResult/>");
			await assert.rejects(
				() => store.touch(key, { expectedSha256: sha }),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "unreachable" &&
					(err.cause as Error | undefined)?.message === "Copy answered HTTP 200 without a CopyObjectResult",
			);

			srv.responses.push("<!-- a -->garbage<!-- b --><CopyObjectResult/>");
			await assert.rejects(
				() => store.touch(key, { expectedSha256: sha }),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "unreachable" &&
					(err.cause as Error | undefined)?.message === "Copy answered HTTP 200 without a CopyObjectResult",
			);
		} finally {
			await store.close();
		}
	});

	test("handles adversarial repeated XML comments and unclosed Code tags in linear time", async () => {
		const sha = createHash("sha256").update("data").digest("hex");
		const key = dataObjectKey(sha);
		const srv = await startXmlCopyServer(sha);
		const store = await openSnapshotObjectStore({
			url: "s3://xml-bucket/p",
			s3: { endpoint: srv.url, region: "us-east-1", forcePathStyle: true },
			env: { AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test" },
			tuning: { maxRetries: 0 },
		});
		try {
			srv.responses.push('<CopyObjectResult><ETag>"warm"</ETag></CopyObjectResult>');
			assert.equal(await store.touch(key, { expectedSha256: sha }), true);

			srv.responses.push(`<!--${"--><!--".repeat(28)}`);
			const t1 = performance.now();
			await assert.rejects(
				() => store.touch(key, { expectedSha256: sha }),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "unreachable" &&
					(err.cause as Error | undefined)?.message === "Copy answered HTTP 200 without a CopyObjectResult",
			);
			const d1 = performance.now() - t1;
			assert.ok(d1 < 500, `Expected linear-time XML prolog scan, took ${d1.toFixed(1)} ms`);

			srv.responses.push(`<!--${"--><!--".repeat(10_000)}`);
			const t1Large = performance.now();
			await assert.rejects(
				() => store.touch(key, { expectedSha256: sha }),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "unreachable" &&
					(err.cause as Error | undefined)?.message === "Copy answered HTTP 200 without a CopyObjectResult",
			);
			const d1Large = performance.now() - t1Large;
			assert.ok(d1Large < 500, `Expected linear-time XML prolog scan on large input, took ${d1Large.toFixed(1)} ms`);

			srv.responses.push(`<Error>${"<Code>".repeat(40_000)}`);
			const t2 = performance.now();
			await assert.rejects(
				() => store.touch(key, { expectedSha256: sha }),
				(err: unknown) =>
					err instanceof SnapshotStoreError &&
					err.code === "unreachable" &&
					(err.cause as Error | undefined)?.message === "Copy answered HTTP 200 with error InternalError",
			);
			const d2 = performance.now() - t2;
			assert.ok(d2 < 500, `Expected linear-time XML tag extraction, took ${d2.toFixed(1)} ms`);
		} finally {
			await store.close();
		}
	});
});
