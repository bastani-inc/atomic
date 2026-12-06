import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	openSnapshotObjectStore,
	resolveSnapshotStorageConfig,
	toOpenSnapshotBaseStoreOptions,
	toOpenSnapshotObjectStoreOptions,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

async function installFakeAzureIdentity(agentDir: string, token: string): Promise<void> {
	const packageDir = join(agentDir, "npm", "node_modules", "@azure", "identity");
	await mkdir(packageDir, { recursive: true });
	await writeFile(join(packageDir, "package.json"), JSON.stringify({ name: "@azure/identity", main: "index.js" }));
	await writeFile(
		join(packageDir, "index.js"),
		`class DefaultAzureCredential {
	async getToken() {
		return { token: ${JSON.stringify(token)}, expiresOnTimestamp: Date.now() + 3_600_000 };
	}
}
module.exports = { DefaultAzureCredential };
`,
	);
}

async function startBlobServer(seenAuthorization: string[]): Promise<{ server: Server; url: string }> {
	const server = createServer((req, res) => {
		seenAuthorization.push(String(req.headers.authorization ?? ""));
		res.writeHead(404, { "x-ms-error-code": "BlobNotFound" });
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address === "object");
	return { server, url: `http://127.0.0.1:${address.port}` };
}

describe("an SDK caller's agentDir reaches snapshot storage sign-in", () => {
	let tempDir: string;
	let server: Server | undefined;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-agentdir-"));
	});

	afterEach(async () => {
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
		server = undefined;
		await rm(tempDir, { recursive: true, force: true });
	});

	for (const which of ["storage", "baseStorage"] as const) {
		it(`signs in to Azure ${which} with the @azure/identity installed under the caller's agentDir, without ATOMIC_CODING_AGENT_DIR`, async () => {
			const agentDir = join(tempDir, "agent");
			const token = `token-${randomUUID()}`;
			await installFakeAzureIdentity(agentDir, token);
			const seenAuthorization: string[] = [];
			const blob = await startBlobServer(seenAuthorization);
			server = blob.server;

			const azureUrl = "az://myacct/snapshots";
			const config = resolveSnapshotStorageConfig({
				sdk:
					which === "storage"
						? { on: true, storage: azureUrl, azure: { endpoint: blob.url } }
						: {
								on: true,
								storage: pathToFileURL(join(tempDir, "store")).href,
								baseStorage: azureUrl,
								azure: { endpoint: blob.url },
							},
				env: {},
				agentDir,
				cwd: tempDir,
			});
			const options =
				which === "storage"
					? toOpenSnapshotObjectStoreOptions(config, {})
					: toOpenSnapshotBaseStoreOptions(config, {});
			assert.ok(options);
			const store = await openSnapshotObjectStore(options);
			try {
				assert.equal(await store.head("bases/.atomic-preflight"), undefined);
			} finally {
				await store.close();
			}
			assert.deepEqual(seenAuthorization, [`Bearer ${token}`]);
		});
	}
});
