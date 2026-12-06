/**
 * A bucket or container that doesn't exist is unusable storage, on every provider and surface: nothing is saved, the
 * report names the bucket or container, and it is never read as a missing chain head that a host would answer by
 * starting a new chain.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	type SnapshotSdkOptions,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

// These tests don't mount anything: the mount check that `on` and `status --check` run reports ok.
vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.ts", () => ({
	checkSnapshotMounting: async ({ imageDir }: { readonly imageDir: string }) => ({
		ok: true,
		ms: 1,
		message: `Made, mounted and detached a test disk image in "${imageDir}".`,
	}),
}));

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (closers.length > 0) await closers.pop()!();
	removeSnapshotSandboxes();
});

async function startMissingStorage(
	answer: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ readonly url: string; readonly requests: string[] }> {
	const requests: string[] = [];
	const server: Server = createServer((req, res) => {
		requests.push(`${req.method} ${req.url}`);
		req.resume();
		req.on("end", () => answer(req, res));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("expected a TCP address");
	closers.push(
		() =>
			new Promise<void>((resolve, reject) => {
				server.closeAllConnections?.();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	);
	return { url: `http://127.0.0.1:${address.port}`, requests };
}

const fastRetries = { maxRetries: 1, retryBaseDelayMs: 5, retryMaxDelayMs: 10 };

interface Provider {
	readonly name: string;
	/** What the report must name so the person knows what to create. */
	readonly missing: RegExp;
	readonly answer: (req: IncomingMessage, res: ServerResponse) => void;
	/** Settings for the storage URL and endpoint, as settings.json holds them. */
	readonly settings: (endpoint: string) => Record<string, unknown>;
	/** A credential file's contents (`ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`). */
	readonly credential: Record<string, unknown>;
}

const PROVIDERS: readonly Provider[] = [
	{
		name: "Amazon S3 (NoSuchBucket)",
		missing: /missing-bucket/,
		answer: (_req, res) => {
			res.writeHead(404, { "content-type": "application/xml" });
			res.end("<Error><Code>NoSuchBucket</Code><Message>The specified bucket does not exist</Message></Error>");
		},
		settings: (endpoint) => ({
			storage: "s3://missing-bucket/atomic",
			s3: { endpoint, region: "us-east-1", forcePathStyle: true },
		}),
		credential: {
			type: "aws-session",
			accessKeyId: "AKIAIOSFODNN7EXAMPLE",
			secretAccessKey: "example-secret",
			expiresAt: "2099-01-01T00:00:00Z",
		},
	},
	{
		name: "Azure Blob Storage (ContainerNotFound)",
		missing: /missing-container/,
		answer: (_req, res) => {
			res.writeHead(404, { "content-type": "application/xml", "x-ms-error-code": "ContainerNotFound" });
			res.end(
				'<?xml version="1.0" encoding="utf-8"?><Error><Code>ContainerNotFound</Code><Message>The specified container does not exist.</Message></Error>',
			);
		},
		settings: (endpoint) => ({ storage: "az://devstoreaccount1/missing-container/atomic", azure: { endpoint } }),
		credential: {
			type: "azure-sas",
			sas: "sv=2025-01-05&se=2099-01-01T00%3A00%3A00Z&sp=rcw&sig=OK",
			expiresAt: "2099-01-01T00:00:00Z",
		},
	},
	{
		name: "Google Cloud Storage (bucket does not exist)",
		missing: /missing-bucket/,
		answer: (_req, res) => {
			const message = "The specified bucket does not exist.";
			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { code: 404, message, errors: [{ message, reason: "notFound" }] } }));
		},
		settings: (endpoint) => ({ storage: "gs://missing-bucket/atomic", gcs: { endpoint } }),
		credential: { type: "gcs-token", accessToken: "token", expiresAt: "2099-01-01T00:00:00Z" },
	},
];

function credentialFile(sandbox: SnapshotSandbox, provider: Provider): string {
	const path = join(sandbox.root, "credential.json");
	writeFileSync(path, JSON.stringify(provider.credential), { mode: 0o600 });
	return path;
}

/** A worktree that saved generation 1 to a local store, so its next save expects a chain head to exist. */
async function savedWorktree(sandbox: SnapshotSandbox) {
	const mock = createMockMount();
	const local = { ...snapshotSettings(sandbox, mock.controller), compression: "none" } as SnapshotSdkOptions;
	const common = { agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE_BYTES, snapshots: local, ...common });
	const cwd = sandbox.mount("a");
	const init = await initSnapshotWorktree({
		cwd,
		baseId: prepared.base.baseId,
		chain: "kept",
		snapshots: local,
		...common,
	});
	writeImageBlock(init.imagePath, BLOCK * 3, 0x21);
	const first = await saveSnapshot({ cwd, chain: "kept", snapshots: local, ...common });
	assert.equal(first.saved, true, first.saved ? "" : first.error.message);
	writeImageBlock(init.imagePath, BLOCK * 4, 0x22);
	return { cwd, local, mock };
}

describe("a missing bucket or container is unusable storage, never a missing chain head", () => {
	for (const provider of PROVIDERS) {
		describe(provider.name, () => {
			test("atomic snapshots status --check reports it as the storage setting to fix, with nothing active", async () => {
				const sandbox = createSnapshotSandbox("atomic-missing-storage-status-");
				const storage = await startMissingStorage(provider.answer);
				writeFileSync(
					join(sandbox.agentDir, "settings.json"),
					JSON.stringify({ snapshots: { on: true, ...provider.settings(storage.url), tuning: fastRetries } }),
				);
				const out: string[] = [];
				const code = await runSnapshotsCommand(["status", "--check", "--json"], {
					cwd: sandbox.root,
					agentDir: sandbox.agentDir,
					env: { ATOMIC_SNAPSHOTS_CREDENTIAL_FILE: credentialFile(sandbox, provider) },
					stdout: (line) => out.push(line),
					stderr: () => {},
				});
				const report = JSON.parse(out.join("\n")) as {
					on: boolean;
					active: boolean;
					configError: { code: string; message: string } | null;
				};
				assert.equal(code, 1);
				assert.equal(report.on, true);
				assert.equal(report.active, false);
				assert.equal(report.configError?.code, "storage-not-found", JSON.stringify(report));
				assert.match(report.configError?.message ?? "", provider.missing);
				assert.ok(storage.requests.length > 0, "the check asked the store");
			});

			test("a save from a worktree with saved generations stops with storage-not-found, not a chain conflict", async () => {
				const sandbox = createSnapshotSandbox("atomic-missing-storage-save-");
				const { cwd, local } = await savedWorktree(sandbox);
				const storage = await startMissingStorage(provider.answer);
				const settings = provider.settings(storage.url);
				const missing = {
					...local,
					...settings,
					credential: provider.credential,
					tuning: fastRetries,
				} as SnapshotSdkOptions;

				const saved = await saveSnapshot({
					cwd,
					chain: "kept",
					snapshots: missing,
					agentDir: sandbox.agentDir,
					env: {},
				});

				assert.equal(saved.saved, false);
				if (saved.saved) return;
				assert.equal(saved.error.code, "storage-not-found", saved.error.message);
				assert.notEqual(saved.error.code, "chain-conflict");
				assert.doesNotMatch(saved.error.message, /new chain/i);
				assert.match(saved.error.message, provider.missing);
				assert.equal(
					storage.requests.some((request) => request.startsWith("PUT")),
					false,
					"nothing is uploaded to the missing storage",
				);
			});
		});
	}
});
