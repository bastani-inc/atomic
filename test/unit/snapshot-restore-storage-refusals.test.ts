import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	restoreSnapshot,
	SnapshotError,
	type SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (closers.length > 0) await closers.pop()?.();
});

/** An S3 endpoint that answers every request with `status` and the error document of `code`. */
async function s3Answering(status: number, code?: string): Promise<string> {
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		req.resume();
		req.on("end", () => {
			if (code === undefined) {
				res.writeHead(status);
				res.end();
				return;
			}
			res.writeHead(status, { "content-type": "application/xml" });
			res.end(`<Error><Code>${code}</Code><Message>unused</Message></Error>`);
		});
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
	return `http://127.0.0.1:${address.port}`;
}

/** A machine whose snapshots go to `endpoint`; with `hostCredential`, signed with a host session credential file. */
function machine(endpoint: string, env: Record<string, string>, hostCredential = false) {
	const root = mkdtempSync(join(tmpdir(), "snap-restore-refusals-"));
	closers.push(async () => rmSync(root, { recursive: true, force: true }));
	const credentialFile = join(root, "credential.json");
	writeFileSync(
		credentialFile,
		JSON.stringify({
			type: "aws-session",
			accessKeyId: "AKIAIOSFODNN7EXAMPLE",
			secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
			expiresAt: "2099-01-01T00:00:00Z",
		}),
	);
	const mountController: SnapshotMountController = {
		async createImage() {},
		async mount({ mountPoint }) {
			mkdirSync(mountPoint, { recursive: true });
		},
		async unmount() {},
		async isMounted() {
			return false;
		},
	};
	return {
		cwd: join(root, "work"),
		agentDir: join(root, "agent"),
		env,
		snapshots: {
			on: true,
			storage: "s3://refusing-bucket/prefix",
			s3: { endpoint, region: "us-east-1", forcePathStyle: true },
			tuning: { maxRetries: 0, retryBaseDelayMs: 1, retryMaxDelayMs: 2 },
			imageSizeBytes: 16 * 1024 * 1024,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			mountController,
			...(hostCredential ? { credentialFile } : {}),
		},
	};
}

const credentials = { AWS_ACCESS_KEY_ID: "testkey", AWS_SECRET_ACCESS_KEY: "testsecret", AWS_REGION: "us-east-1" };

describe("an explicit restore whose storage refuses it", () => {
	test("reports each refusal as the error it is, never as a restore that went on conversation-only", async () => {
		const cases: [string, () => Promise<string>, Record<string, string>, hostCredential?: boolean][] = [
			["access-denied", () => s3Answering(403, "AccessDenied"), credentials],
			["credentials-invalid", () => s3Answering(403, "InvalidAccessKeyId"), credentials],
			["storage-not-found", () => s3Answering(404, "NoSuchBucket"), credentials],
			["request-rejected", () => s3Answering(400, "InvalidRequest"), credentials],
			["throttled", () => s3Answering(503, "SlowDown"), credentials],
			["credentials-missing", () => s3Answering(200), {}],
			["credentials-expired", () => s3Answering(401), {}, true],
			[
				"unreachable",
				async () => {
					const url = await s3Answering(200);
					await closers.pop()?.();
					return url;
				},
				credentials,
			],
		];
		for (const [code, endpoint, env, hostCredential] of cases) {
			const outcome = await restoreSnapshot({ ...machine(await endpoint(), env, hostCredential), chain: "c1" }).then(
				(report) => report,
				(error: unknown) => error,
			);
			assert.ok(outcome instanceof SnapshotError, `${code}: ${JSON.stringify(outcome)}`);
			assert.equal(outcome.code, code);
		}
	});

	test("with snapshots on and no storage set, it goes on conversation-only, saying no files were restored and why", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-restore-no-storage-"));
		closers.push(async () => rmSync(root, { recursive: true, force: true }));
		const report = await restoreSnapshot({
			cwd: join(root, "work"),
			agentDir: join(root, "agent"),
			env: {},
			snapshots: { on: true },
		});
		assert.equal(report.status, "conversation-only");
		if (report.status !== "conversation-only") return;
		assert.equal(report.why, "no-storage");
		const error = report.error;
		assert.ok(error);
		assert.equal(error.code, "no-storage");
		assert.ok(
			error.message.startsWith(
				"Snapshots are turned on by the SDK option snapshots.on, but no snapshot storage is set, so no snapshots are being saved (no-storage).",
			),
			error.message,
		);
		assert.equal(report.message, `The conversation continues without restoring files. ${error.message}`);
	});
});
