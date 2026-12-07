import assert from "node:assert/strict";
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	initSnapshotWorktree,
	isSnapshotError,
	prepareSnapshotBase,
	readChainMarker,
	resolveWorktreeStateDir,
	type SnapshotSaveEvent,
	saveSnapshot,
	saveSnapshotInternal,
	writeChainMarker,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { pendingSaveMarkerPath } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	prepareTestBase,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

const CHAIN = "refusals-chain";

async function savedChain() {
	const sandbox = createSnapshotSandbox("atomic-save-refusals-");
	const mock = createMockMount();
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	const { stateDir } = await resolveWorktreeStateDir(sandbox.imageDir, mountA);
	return { sandbox, mock, snapshots, common, prepared, mountA, imageA: init.imagePath, stateDir, gen1 };
}

type Env = Awaited<ReturnType<typeof savedChain>>;

/** A save that measures its own wall time, to check the `ms` its report gives. */
async function timedSave(options: Parameters<typeof saveSnapshotInternal>[0]) {
	const before = performance.now();
	const report = await saveSnapshotInternal(options);
	return { report, elapsed: performance.now() - before };
}

function refusal(report: Awaited<ReturnType<typeof saveSnapshotInternal>>) {
	assert.ok(!report.saved, "the save went through");
	assert.ok(isSnapshotError(report.error), String(report.error));
	return report.error;
}

/** A base image file that isn't the prepared base: `bytes` long, or the base's size with other contents. */
function otherImage(sandbox: SnapshotSandbox, bytes = IMAGE_BYTES): string {
	const path = join(sandbox.root, `other-${bytes}.img`);
	writeFileSync(path, Buffer.alloc(bytes, 0x5c));
	return path;
}

function headFile(sandbox: SnapshotSandbox, chain = CHAIN): string {
	return join(sandbox.storeDir, "heads", `${chain}.json`);
}

describe("a save that can't start", () => {
	test("reports settings that don't resolve, with nothing omitted and the time it took", async () => {
		const sandbox = createSnapshotSandbox("atomic-save-refusals-");
		const { report, elapsed } = await timedSave({
			cwd: sandbox.mount("a"),
			agentDir: sandbox.agentDir,
			env: {},
			snapshots: { on: true, storage: sandbox.storeUrl, chunkSizeBytes: 1000 },
		});
		assert.deepEqual(Object.keys(report).sort(), ["error", "ms", "omitted", "saved"]);
		assert.deepEqual(report.omitted, []);
		assert.equal(refusal(report).code, "invalid-setting");
		assert.ok(report.ms >= 0 && report.ms <= elapsed + 1, `${report.ms} ms of ${elapsed}`);
	});

	test("reports snapshots that are off", async () => {
		const sandbox = createSnapshotSandbox("atomic-save-refusals-");
		const { report, elapsed } = await timedSave({
			cwd: sandbox.mount("a"),
			agentDir: sandbox.agentDir,
			env: {},
			snapshots: { on: false },
		});
		assert.deepEqual(report.omitted, []);
		const error = refusal(report);
		assert.equal(error.code, "snapshots-off");
		assert.equal(error.message, "Snapshots are turned off. Enable them with `atomic snapshots on --storage <url>`.");
		assert.equal(error.retryable, false);
		assert.ok(report.ms >= 0 && report.ms <= elapsed + 1, `${report.ms} ms of ${elapsed}`);
	});

	test("reports a list of values to scan for that can't be read", async () => {
		const env = await savedChain();
		const { report, elapsed } = await timedSave({
			cwd: env.mountA,
			chain: CHAIN,
			scanSecretsFile: join(env.sandbox.root, "no-such-secrets.json"),
			...env.common,
		});
		assert.deepEqual(report.omitted, []);
		refusal(report);
		assert.ok(report.ms >= 0 && report.ms <= elapsed + 1, `${report.ms} ms of ${elapsed}`);
	});

	test("refuses a worktree whose last restore didn't finish", async () => {
		const env = await savedChain();
		await writeRestoreMarker(env.stateDir, {
			version: 2,
			chain: CHAIN,
			snapshotId: env.gen1.snapshotId,
			generation: 1,
			phase: "staged",
			startedAt: new Date().toISOString(),
		});
		const { report, elapsed } = await timedSave({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.deepEqual(report.omitted, [{ reason: "restore-incomplete" }]);
		const error = refusal(report);
		assert.equal(error.code, "restore-incomplete");
		assert.equal(
			error.message,
			"An earlier worktree restore did not finish. Re-run restore before saving so a partial image is never recorded.",
		);
		assert.equal(error.retryable, false);
		assert.ok(report.ms >= 0 && report.ms <= elapsed + 1, `${report.ms} ms of ${elapsed}`);
	});
});

describe("a save that names the checkpoint it took", () => {
	test("reports it without an attestation when the host gave none", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		const events: SnapshotSaveEvent[] = [];
		const saved = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			onEvent: (event) => events.push(event),
			...env.common,
		});
		assert.equal(saved.saved, true);
		assert.deepEqual(events, [{ type: "checkpoint-captured", generation: 2 }]);
	});

	test("with a mount helper set, saves through the controller the caller passes", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xbb);
		const { mountController: _controller, ...settings } = env.snapshots;
		const saved = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			agentDir: env.sandbox.agentDir,
			env: {},
			snapshots: { ...settings, mountHelper: join(env.sandbox.root, "helper.sock") },
			mountController: env.mock.controller,
		});
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
	});
});

describe("a save that doesn't follow the chain's head", () => {
	test("refuses a head whose manifest is of another generation, though the worktree's record matches the head", async () => {
		const env = await savedChain();
		const head = JSON.parse(readFileSync(headFile(env.sandbox), "utf8")) as Record<string, unknown>;
		writeFileSync(headFile(env.sandbox), JSON.stringify({ ...head, generation: 2 }));
		const marker = (await readChainMarker(env.stateDir))!;
		await writeChainMarker(env.stateDir, { ...marker, generation: 2 });
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const error = refusal(await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common }));
		assert.equal(error.code, "corrupt");
		assert.equal(
			error.message,
			`Chain "${CHAIN}" head generation (2) disagrees with manifest "${env.gen1.snapshotId}" generation (1).`,
		);
	});
	for (const [field, value] of [
		["chain", "other-chain"],
		["snapshotId", "snap-other"],
		["manifestSha256", "e".repeat(64)],
	] as const) {
		test(`drops a save-in-progress record naming another ${field} than the head, and refuses`, async () => {
			const env = await savedChain();
			const before = (await readChainMarker(env.stateDir))!;
			writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
			const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
			if (!gen2.saved) throw gen2.error;
			const committed = (await readChainMarker(env.stateDir))!;
			await writeChainMarker(env.stateDir, before);
			writeFileSync(pendingSaveMarkerPath(env.stateDir), JSON.stringify({ ...committed, [field]: value }));
			const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
			assert.equal(refusal(refused).code, "chain-conflict");
			assert.equal((await readChainMarker(env.stateDir))?.generation, 1);
			assert.equal(existsSync(pendingSaveMarkerPath(env.stateDir)), false);
		});
	}

	test("refuses to start a new chain where a chain already has a head", async () => {
		const env = await savedChain();
		const head = JSON.parse(readFileSync(headFile(env.sandbox), "utf8")) as { updatedAt: string };
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, newChain: true, ...env.common });
		const error = refusal(refused);
		assert.equal(error.code, "chain-conflict");
		assert.equal(
			error.message,
			`Chain "${CHAIN}" already has a live head in storage (generation 1, updated ${head.updatedAt}); newChain refuses to overwrite an existing chain.`,
		);
		assert.equal(error.retryable, false);
	});

	test("expects generation 0 of a chain the worktree isn't on", async () => {
		const env = await savedChain();
		const mountB = env.sandbox.mount("b");
		await initSnapshotWorktree({ cwd: mountB, baseId: env.prepared.base.baseId, chain: "chain-b", ...env.common });
		writeImageBlock(
			(await readChainMarker((await resolveWorktreeStateDir(env.sandbox.imageDir, mountB)).stateDir))!.imagePath,
			BLOCK * 4,
			0xcc,
		);
		const other = await saveSnapshot({ cwd: mountB, chain: "chain-b", ...env.common });
		if (!other.saved) throw other.error;
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const refused = await saveSnapshot({ cwd: env.mountA, chain: "chain-b", ...env.common });
		const error = refusal(refused);
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, "head-advanced");
		assert.equal(error.expectedGeneration, 0);
		assert.equal(error.headGeneration, 1);
		assert.equal(error.retryable, false);
	});

	test("expects generation 0 when it names an image for a folder that was never set up", async () => {
		const env = await savedChain();
		const image = join(env.sandbox.root, "loose.img");
		copyFileSync(env.imageA, image);
		const refused = await saveSnapshotInternal({
			cwd: env.sandbox.mount("loose"),
			chain: CHAIN,
			imagePath: image,
			...env.common,
		});
		const error = refusal(refused);
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.expectedGeneration, 0);
	});

	test("refuses when the head is gone though the worktree holds a saved generation", async () => {
		const env = await savedChain();
		rmSync(headFile(env.sandbox));
		writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
		const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		const error = refusal(refused);
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, "head-missing");
		assert.equal(
			error.message,
			`Chain "${CHAIN}" head is missing from storage although this worktree holds generation 1. If this storage is new ` +
				"or was emptied on purpose, start a new chain: run `atomic snapshots save --new-chain` (or pass `newChain: true`), " +
				`pass --chain <new id> (ATOMIC_SNAPSHOTS_CHAIN), or delete ${join(env.stateDir, "chain.json")}.`,
		);
		assert.equal(error.retryable, false);
	});
});

describe("a save that names its base", () => {
	async function looseImage(env: Env) {
		const image = join(env.sandbox.root, "loose.img");
		copyFileSync(env.imageA, image);
		return { image, cwd: env.sandbox.mount("loose") };
	}

	test("refuses an image with no base to compare it with", async () => {
		const env = await savedChain();
		const { image, cwd } = await looseImage(env);
		const refused = await saveSnapshotInternal({ cwd, chain: "fresh-chain", imagePath: image, ...env.common });
		const error = refusal(refused);
		assert.equal(error.code, "base-unavailable");
		assert.equal(
			error.message,
			"No prepared base image is associated with this worktree. Initialize with `atomic snapshots init --base <baseId>` or pass `baseId`.",
		);
		assert.equal(error.retryable, false);
	});

	test("refuses a base that isn't in storage, for a folder that was never set up", async () => {
		const env = await savedChain();
		const { image, cwd } = await looseImage(env);
		const refused = await saveSnapshotInternal({
			cwd,
			chain: "fresh-chain",
			imagePath: image,
			baseId: `base-${"0".repeat(32)}`,
			...env.common,
		});
		assert.equal(refusal(refused).code, "base-unavailable");
	});

	test("refuses a base image file that is missing, of another size, or of other contents", async () => {
		const env = await savedChain();
		const { image, cwd } = await looseImage(env);
		const save = (baseImagePath: string) =>
			saveSnapshotInternal({
				cwd,
				chain: "fresh-chain",
				imagePath: image,
				baseId: env.prepared.base.baseId,
				baseImagePath,
				...env.common,
			});
		const missing = join(env.sandbox.root, "missing.img");
		const shorter = otherImage(env.sandbox, IMAGE_BYTES - BLOCK);
		const other = otherImage(env.sandbox);
		const { baseId, rawSha256 } = env.prepared.base;
		const expected: [string, string][] = [
			[missing, `Explicit base image "${missing}" does not exist or is not a regular file.`],
			[
				shorter,
				`Explicit base image "${shorter}" size (16773120 bytes) does not match base "${baseId}" (16777216 bytes).`,
			],
		];
		for (const [path, message] of expected) {
			const error = refusal(await save(path));
			assert.equal(error.code, "wrong-base");
			assert.equal(error.message, message);
			assert.equal(error.retryable, false);
		}
		const error = refusal(await save(other));
		assert.equal(error.code, "wrong-base");
		assert.match(
			error.message,
			new RegExp(
				`^Explicit base image "${escapeRegExp(other)}" digest \\([0-9a-f]{64}\\) does not match base "${baseId}" \\(${rawSha256}\\)\\.$`,
				"u",
			),
		);
		assert.equal(error.retryable, false);
	});

	test("refuses to upload a base from an image file when bases are kept in their own storage", async () => {
		const env = await savedChain();
		const { image, cwd } = await looseImage(env);
		const refused = await saveSnapshotInternal({
			cwd,
			chain: "fresh-chain",
			imagePath: image,
			baseImagePath: otherImage(env.sandbox),
			...env.common,
			snapshots: { ...env.snapshots, baseStorage: pathToFileURL(join(env.sandbox.root, "base-store")).toString() },
		});
		const error = refusal(refused);
		assert.equal(error.code, "base-unavailable");
		assert.equal(
			error.message,
			"When snapshots.baseStorage is configured, pass an existing prepared baseId instead of uploading a base from a document save.",
		);
		assert.equal(error.retryable, false);
	});

	test("refuses to upload a base from an image file while it scans for secrets", async () => {
		const env = await savedChain();
		const { image, cwd } = await looseImage(env);
		const secrets = join(env.sandbox.root, "secrets.json");
		writeFileSync(secrets, JSON.stringify({ values: ["a-secret-value"] }), { mode: 0o600 });
		const refused = await saveSnapshotInternal({
			cwd,
			chain: "fresh-chain",
			imagePath: image,
			baseImagePath: otherImage(env.sandbox),
			scanSecretsFile: secrets,
			...env.common,
		});
		const error = refusal(refused);
		assert.equal(error.code, "invalid-setting");
		assert.equal(
			error.message,
			"A save that scans for secrets can't also upload a new base, because the scan reads only what changed against the base. " +
				"Publish the base first (`atomic snapshots base create`), then save with --base <baseId>. Nothing was uploaded.",
		);
		assert.equal(error.retryable, false);
	});
});

describe("a save whose bases are kept in their own storage", () => {
	async function splitStorage(baseSettings: object = {}) {
		const sandbox = createSnapshotSandbox("atomic-save-split-");
		const mock = createMockMount();
		const baseStore = pathToFileURL(join(sandbox.root, "base-store")).toString();
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			agentDir: sandbox.agentDir,
			env: {},
			snapshots: { ...snapshotSettings(sandbox, mock.controller), storage: baseStore },
		});
		const snapshots = { ...snapshotSettings(sandbox, mock.controller), baseStorage: baseStore, ...baseSettings };
		const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
		const mountA = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
		return { sandbox, mock, common, prepared, mountA, imageA: init.imagePath };
	}

	test.skipIf(process.platform !== "linux")("leaves no folder of the base storage open", async () => {
		const env = await splitStorage();
		writeImageBlock(env.imageA, BLOCK * 4, 0xaa);
		const baseDir = realpathSync(join(env.sandbox.root, "base-store"));
		const openInBaseStore = () =>
			readdirSync("/proc/self/fd").filter((fd) => {
				try {
					return readlinkSync(join("/proc/self/fd", fd)) === baseDir;
				} catch {
					return false;
				}
			}).length;
		const before = openInBaseStore();
		const saved = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assert.equal(openInBaseStore(), before);
	});

	/** The base's packed object in the base storage, as its key and its file. */
	function baseObject(env: Awaited<ReturnType<typeof splitStorage>>) {
		const root = join(env.sandbox.root, "base-store");
		const found = readdirSync(join(root, "data"), { recursive: true, withFileTypes: true }).filter((entry) =>
			entry.isFile(),
		);
		assert.equal(found.length, 1, "the base storage holds one object: the base's");
		const file = join(found[0]!.parentPath, found[0]!.name);
		return { file, key: relative(root, file).split(sep).join("/") };
	}

	test("refuses a base object whose size isn't the base's before reading it", async () => {
		const env = await splitStorage();
		const object = baseObject(env);
		const size = statSync(object.file).size;
		appendFileSync(object.file, Buffer.from([0]));
		writeImageBlock(env.imageA, BLOCK * 4, 0xaa);
		const error = refusal(await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common }));
		assert.equal(error.code, "corrupt");
		assert.equal(
			error.message,
			`Prepared base object "${object.key}" for base "${env.prepared.base.baseId}" in base storage has size ${size + 1} bytes (expected ${size} bytes); refusing to publish. Prepare the base again, or point snapshots.baseStorage at the storage that holds it.`,
		);
	});

	test("remembers a base object read in full only for the credentials it was read with", async () => {
		const env = await splitStorage();
		const verifiedReads = join(env.sandbox.baseCacheDir, ".verified-reads");
		const credentials = [
			{ baseCredentialFile: join(env.sandbox.root, "first-base-credentials.json") },
			{ baseCredentialFile: join(env.sandbox.root, "second-base-credentials.json") },
			{ baseCredential: { type: "azure-sas" as const, sas: "sv=2024&sig=first" } },
			{ baseCredential: { type: "azure-sas" as const, sas: "sv=2024&sig=second" } },
		];
		for (const [index, credential] of credentials.entries()) {
			if (credential.baseCredentialFile !== undefined)
				writeFileSync(credential.baseCredentialFile, "{}", { mode: 0o600 });
			writeImageBlock(env.imageA, BLOCK * (4 + index), 0xaa + index);
			const saved = await saveSnapshot({
				cwd: env.mountA,
				chain: CHAIN,
				...env.common,
				snapshots: { ...env.common.snapshots, ...credential },
			});
			assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
			assert.equal(
				readdirSync(verifiedReads).length,
				index + 1,
				`a record for ${JSON.stringify(credential)} of its own`,
			);
		}
	});
});

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
