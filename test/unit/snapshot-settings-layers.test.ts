import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { CONFIG_DIR_NAMES } from "../../packages/coding-agent/src/config.js";
import { resolveEffectiveSnapshotConfig } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { ProjectTrustStore } from "../../packages/coding-agent/src/core/trust-manager.ts";
import { createSnapshotSandbox, removeSnapshotSandboxes } from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

function setup() {
	const sandbox = createSnapshotSandbox("atomic-layers-");
	const cwd = sandbox.mount("work");
	return { sandbox, cwd, base: { cwd, agentDir: sandbox.agentDir, env: {} } };
}

describe("snapshot settings passed by the SDK, the command line and RPC", () => {
	test("every SDK setting reaches the resolved configuration", async () => {
		const { sandbox, base } = setup();
		const credential = { type: "azure-sas" as const, sas: "sv=2024&sig=abc", expiresAt: "2030-01-01T00:00:00.000Z" };
		const baseCredential = { type: "azure-sas" as const, sas: "sv=2024&sig=def" };
		const baseStorage = pathToFileURL(join(sandbox.root, "bases-store")).toString();
		const config = await resolveEffectiveSnapshotConfig({
			...base,
			sdk: {
				on: true,
				storage: sandbox.storeUrl,
				baseStorage,
				chain: "chain-sdk",
				imageSizeBytes: 64 * 1024 * 1024,
				maxDiffBytes: 1024 * 1024 * 1024,
				chunkSizeBytes: 16 * 4096,
				compression: "none",
				keepGenerations: 3,
				threads: 6,
				baseCacheDir: join(sandbox.root, "base-cache"),
				imageDir: join(sandbox.root, "image-dir"),
				mountHelper: "/run/atomic-helper.sock",
				cacheDir: join(sandbox.root, "read-cache"),
				cacheMaxBytes: 12345,
				credentialFile: join(sandbox.root, "cred.json"),
				credential,
				baseCredentialFile: join(sandbox.root, "base-cred.json"),
				baseCredential,
			},
		});
		assert.equal(config.on, true);
		assert.equal(config.onSource, "sdk");
		assert.equal(config.storageSource, "sdk");
		assert.ok(config.baseStorage);
		assert.equal(config.baseStorageSource, "sdk");
		assert.equal(config.chain, "chain-sdk");
		assert.equal(config.chainSource, "sdk");
		assert.equal(config.imageSizeBytes, 64 * 1024 * 1024);
		assert.equal(config.imageSizeBytesSource, "sdk");
		assert.equal(config.maxDiffBytes, 1024 * 1024 * 1024);
		assert.equal(config.maxDiffBytesSource, "sdk");
		assert.equal(config.chunkSizeBytes, 16 * 4096);
		assert.equal(config.chunkSizeBytesSource, "sdk");
		assert.equal(config.compression, "none");
		assert.equal(config.compressionSource, "sdk");
		assert.equal(config.keepGenerations, 3);
		assert.equal(config.keepGenerationsSource, "sdk");
		assert.equal(config.threads, 6);
		assert.equal(config.threadsSource, "sdk");
		assert.equal(config.baseCacheDir, join(sandbox.root, "base-cache"));
		assert.equal(config.imageDir, join(sandbox.root, "image-dir"));
		assert.equal(config.mountHelper, "/run/atomic-helper.sock");
		assert.equal(config.cacheDir, join(sandbox.root, "read-cache"));
		assert.equal(config.cacheMaxBytes, 12345);
		assert.equal(config.credentialFile, join(sandbox.root, "cred.json"));
		assert.equal(config.credentialFileSource, "sdk");
		assert.deepEqual(config.credential, credential);
		assert.deepEqual(config.credentialSummary, {
			type: "azure-sas",
			expiresAt: "2030-01-01T00:00:00.000Z",
			source: "sdk",
		});
		assert.equal(config.baseCredentialFile, join(sandbox.root, "base-cred.json"));
		assert.deepEqual(config.baseCredential, baseCredential);
	});

	test("RPC settings win over the SDK, which wins over the command line", async () => {
		const { sandbox, base } = setup();
		const config = await resolveEffectiveSnapshotConfig({
			...base,
			cli: { on: true, storage: sandbox.storeUrl, chain: "chain-cli", compression: "none" },
			sdk: { chain: "chain-sdk" },
			rpc: { chain: "chain-rpc" },
		});
		assert.equal(config.chain, "chain-rpc");
		assert.equal(config.chainSource, "rpc");
		assert.equal(config.compression, "none");
		assert.equal(config.compressionSource, "cli");
		assert.equal(config.storageSource, "cli");
		assert.equal(config.onSource, "cli");
	});

	test("an explicit chain argument overrides the SDK chain and works without other SDK settings", async () => {
		const { sandbox, base } = setup();
		const overridden = await resolveEffectiveSnapshotConfig({
			...base,
			sdk: { on: true, storage: sandbox.storeUrl, chain: "chain-sdk" },
			chainOverride: "chain-arg",
		});
		assert.equal(overridden.chain, "chain-arg");
		const alone = await resolveEffectiveSnapshotConfig({
			...base,
			cli: { on: true, storage: sandbox.storeUrl },
			chainOverride: "chain-arg",
		});
		assert.equal(alone.chain, "chain-arg");
		assert.equal(alone.storageSource, "cli");
	});

	test("an RPC credential is reported as coming from RPC", async () => {
		const { sandbox, base } = setup();
		const config = await resolveEffectiveSnapshotConfig({
			...base,
			sdk: { on: true, storage: sandbox.storeUrl },
			rpc: { credential: { type: "azure-sas", sas: "sv=1&sig=x" } },
		});
		assert.deepEqual(config.credentialSummary, { type: "azure-sas", source: "rpc" });
	});

	test("snapshots.threads is unset unless a setting names it, and refuses anything but a whole number of 1 or more", async () => {
		const { sandbox, base } = setup();
		const unset = await resolveEffectiveSnapshotConfig({ ...base, sdk: { on: true, storage: sandbox.storeUrl } });
		assert.equal(unset.threads, undefined);
		assert.equal(unset.threadsSource, "default");
		for (const threads of [0, -2, 2.5, 2 ** 32, "8", "all"]) {
			await assert.rejects(
				resolveEffectiveSnapshotConfig({
					...base,
					sdk: { on: true, storage: sandbox.storeUrl, threads: threads as number },
				}),
				(error: { code?: string; message?: string }) =>
					error.code === "invalid-setting" &&
					error.message?.includes(`Invalid snapshots.threads value ${JSON.stringify(threads)}`) === true &&
					error.message.includes(
						"Set snapshots.threads to a whole number from 1 to 4294967295, such as 8, or remove it to hash on every CPU Atomic may use.",
					),
				String(threads),
			);
		}
	});

	test("invalid settings are reported as snapshot errors", async () => {
		const { sandbox, base } = setup();
		await assert.rejects(
			resolveEffectiveSnapshotConfig({
				...base,
				sdk: { on: true, storage: sandbox.storeUrl, chunkSizeBytes: 1000 },
			}),
			(error: { code?: string; name?: string }) =>
				error.name === "SnapshotError" && error.code === "invalid-setting",
		);
	});
});

describe("snapshot settings of a project's settings file", () => {
	test("count only in a trusted project, and a file without them leaves the result the same either way", async () => {
		const { sandbox, cwd, base } = setup();
		writeFileSync(
			join(sandbox.agentDir, "settings.json"),
			JSON.stringify({ snapshots: { on: true, storage: sandbox.storeUrl, chain: "global-chain" } }),
		);
		const files = {
			none: undefined,
			"other settings": JSON.stringify({ theme: "dark" }),
			"snapshot settings": JSON.stringify({ snapshots: { chain: "project-chain" } }),
			unreadable: "{",
			"not an object": "[]",
		};
		for (const dir of CONFIG_DIR_NAMES) {
			for (const [file, content] of Object.entries(files)) {
				for (const trusted of [true, false]) {
					rmSync(cwd, { recursive: true, force: true });
					mkdirSync(join(cwd, dir), { recursive: true });
					if (content !== undefined) writeFileSync(join(cwd, dir, "settings.json"), content);
					new ProjectTrustStore(sandbox.agentDir).set(cwd, trusted);

					const config = await resolveEffectiveSnapshotConfig(base);

					const expected = file === "snapshot settings" && trusted ? "project-chain" : "global-chain";
					assert.equal(config.chain, expected, `${dir}/settings.json with ${file}, trusted: ${trusted}`);
				}
			}
		}
	});
});
