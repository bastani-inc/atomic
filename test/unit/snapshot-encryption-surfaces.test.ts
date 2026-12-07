import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AuthStorage, createAgentSession, ModelRuntime } from "@bastani/atomic";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { deriveSnapshotEncryptionKeys } from "../../packages/coding-agent/src/core/snapshot-storage/encryption.js";
import {
	openSnapshotObjectStore,
	registerSnapshotObjectStoreProvider,
	type SnapshotEncryptionOptions,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	baseMetadataObjectKey,
	ensureSnapshotBase,
	initSnapshotWorktree,
	loadBaseRefFromStore,
	prepareSnapshotBase,
	restoreSnapshot,
	type SnapshotSdkOptions,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";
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

type FauxProviderRegistration = ReturnType<typeof registerFauxProvider>;
const fauxRegistrations: FauxProviderRegistration[] = [];
const disposers: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (disposers.length > 0) await disposers.pop()!().catch(() => {});
	while (fauxRegistrations.length > 0) fauxRegistrations.pop()!.unregister();
	removeSnapshotSandboxes();
});

const KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const KEY_BASE64 = Buffer.from(KEY).toString("base64");
const PLAINTEXT = Buffer.from("PLAINTEXT-MARKER-THAT-MUST-NEVER-REACH-THE-STORE:".repeat(80).slice(0, BLOCK));
const CIPHERTEXT_HEADER = "ATENC2";
/** Objects whose content describes the user's work, and so must be ciphertext under client-side encryption. */
const ENCRYPTED_OBJECT = /^(?:data\/|manifests\/|bases\/[^/]+\.json$)/;

/** Every object file in the store, by path relative to it, with `/` separators. */
function storedObjects(sandbox: SnapshotSandbox): Map<string, Buffer> {
	const objects = new Map<string, Buffer>();
	if (!existsSync(sandbox.storeDir)) return objects;
	for (const relative of readdirSync(sandbox.storeDir, { recursive: true }).map(String)) {
		const path = join(sandbox.storeDir, relative);
		try {
			objects.set(relative.split("\\").join("/"), readFileSync(path));
		} catch {
			// A folder.
		}
	}
	return objects;
}

/**
 * Ciphertext at rest: data, manifests and base records are ATENC2, no object holds the worktree's plaintext, and data
 * objects are stored under keyed names, never under their content's SHA-256.
 */
function assertCiphertextAtRest(sandbox: SnapshotSandbox): void {
	const objects = storedObjects(sandbox);
	assert.ok(
		[...objects.keys()].some((path) => path.startsWith("bases/")),
		"the store holds a base record",
	);
	assert.ok(
		[...objects.keys()].some((path) => path.startsWith("manifests/")),
		"the store holds a manifest",
	);
	assert.ok(
		[...objects.keys()].some((path) => path.startsWith("data/keyed/")),
		"the store holds data objects under keyed names",
	);
	for (const [path, bytes] of objects) {
		assert.equal(path.startsWith("data/sha256/"), false, `${path} names its content's SHA-256`);
		assert.equal(bytes.indexOf(PLAINTEXT.subarray(0, 64)), -1, `${path} holds plaintext from the worktree`);
		if (ENCRYPTED_OBJECT.test(path)) {
			assert.equal(
				bytes.subarray(0, CIPHERTEXT_HEADER.length).toString(),
				CIPHERTEXT_HEADER,
				`${path} is not ciphertext`,
			);
		}
	}
}

/** Chain heads stay readable by the store's own conditional writes, so they must name no host and no user. */
function assertHeadsNameNoHostOrUser(sandbox: SnapshotSandbox): void {
	const heads = [...storedObjects(sandbox)].filter(([path]) => path.startsWith("heads/"));
	assert.ok(heads.length > 0, "the save wrote a chain head");
	const names = [hostname(), userInfo().username].filter((name) => name.length >= 3);
	for (const [path, bytes] of heads) {
		const text = bytes.toString("utf8");
		for (const name of names) assert.equal(text.includes(name), false, `${path} names "${name}"`);
		assert.match(JSON.parse(text).writerId, /^writer-[0-9a-f-]{36}$/);
	}
}

interface EncryptedSetup {
	readonly snapshots: (
		sandbox: SnapshotSandbox,
		controller: ReturnType<typeof createMockMount>["controller"],
	) => SnapshotSdkOptions;
	readonly env: NodeJS.ProcessEnv;
	readonly settings?: (sandbox: SnapshotSandbox) => object;
}

async function saveWith(setup: EncryptedSetup) {
	const sandbox = createSnapshotSandbox("atomic-encrypt-");
	if (setup.settings) {
		writeFileSync(join(sandbox.agentDir, "settings.json"), JSON.stringify(setup.settings(sandbox)));
	}
	const mock = createMockMount();
	const snapshots = setup.snapshots(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: setup.env };
	const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE_BYTES, ...common });
	const mount = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, chain: "enc", ...common });
	writeImageBlock(init.imagePath, BLOCK * 7, 0);
	const image = readFileSync(init.imagePath);
	PLAINTEXT.copy(image, BLOCK * 9);
	writeFileSync(init.imagePath, image);
	const saved = await saveSnapshot({ cwd: mount, chain: "enc", ...common });
	return { sandbox, saved, prepared };
}

const uncompressed = (
	sandbox: SnapshotSandbox,
	controller: ReturnType<typeof createMockMount>["controller"],
): SnapshotSdkOptions => ({ ...snapshotSettings(sandbox, controller), compression: "none" }) as SnapshotSdkOptions;

describe("encryption asked for on any surface stores only ciphertext", () => {
	test("SDK snapshots.encryption with key bytes", async () => {
		const { sandbox, saved } = await saveWith({
			snapshots: (sb, controller) => ({
				...uncompressed(sb, controller),
				encryption: { mode: "aes-256-gcm", key: KEY },
			}),
			env: {},
		});
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assertCiphertextAtRest(sandbox);
		assertHeadsNameNoHostOrUser(sandbox);
	});

	test("settings.json snapshots.encryption with a key file", async () => {
		const { sandbox, saved } = await saveWith({
			settings: (sb) => {
				const keyFile = join(sb.root, "snapshot.key");
				writeFileSync(keyFile, KEY_BASE64, { mode: 0o600 });
				return { snapshots: { encryption: { mode: "aes-256-gcm", keyFile } } };
			},
			snapshots: uncompressed,
			env: {},
		});
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assertCiphertextAtRest(sandbox);
	});

	test("ATOMIC_SNAPSHOTS_ENCRYPTION_KEY alone", async () => {
		const { sandbox, saved } = await saveWith({
			snapshots: uncompressed,
			env: { ATOMIC_SNAPSHOTS_ENCRYPTION_KEY: KEY_BASE64 },
		});
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assertCiphertextAtRest(sandbox);
	});

	test("a session given snapshots.encryption through createAgentSession saves its turn as ciphertext", async () => {
		const sandbox = createSnapshotSandbox("atomic-encrypt-session-");
		const mock = createMockMount();
		const snapshots: SnapshotSdkOptions = {
			...uncompressed(sandbox, mock.controller),
			on: true,
			encryption: { mode: "aes-256-gcm", key: KEY },
		};
		const cwd = sandbox.mount("session");
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		const init = await initSnapshotWorktree({
			cwd,
			baseId: prepared.base.baseId,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		const image = readFileSync(init.imagePath);
		PLAINTEXT.copy(image, BLOCK * 5);
		writeFileSync(init.imagePath, image);

		const faux = registerFauxProvider();
		fauxRegistrations.push(faux);
		const credentials = AuthStorage.inMemory();
		await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({
			credentials,
			modelsPath: join(sandbox.agentDir, "models.json"),
		});
		const model = faux.getModel();
		modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
		const { session } = await createAgentSession({
			cwd,
			agentDir: sandbox.agentDir,
			modelRuntime,
			model,
			noTools: "all",
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			snapshots,
		});
		disposers.push(() => session.dispose());
		const saved: boolean[] = [];
		session.subscribe((event) => {
			if (event.type === "snapshot_saved") saved.push(event.report.saved);
			if (event.type === "snapshot_save_failed") saved.push(false);
		});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: "notes.txt", content: "first" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("wrote first"),
		]);
		await session.prompt("first");

		assert.deepEqual(saved, [true]);
		assertCiphertextAtRest(sandbox);
		assertHeadsNameNoHostOrUser(sandbox);
	});
});

describe("encryption that can't be applied saves nothing", () => {
	for (const [name, encryption, env] of [
		["client-side mode without a key", { mode: "aes-256-gcm" }, {}],
		["a key of the wrong length", { mode: "aes-256-gcm", key: new Uint8Array(7) }, {}],
		["an unknown mode", { mode: "aes256", key: KEY }, {}],
		["a key without client-side mode", { key: KEY }, {}],
		["a key that isn't bytes", { mode: "aes-256-gcm", key: KEY_BASE64 }, {}],
		[
			"server-side mode with a key in the environment",
			{ mode: "sse" },
			{ ATOMIC_SNAPSHOTS_ENCRYPTION_KEY: KEY_BASE64 },
		],
		["a malformed key in the environment", undefined, { ATOMIC_SNAPSHOTS_ENCRYPTION_KEY: "not-a-32-byte-key" }],
	] as const) {
		test(name, async () => {
			const sandbox = createSnapshotSandbox("atomic-encrypt-refused-");
			const mock = createMockMount();
			const snapshots = {
				...uncompressed(sandbox, mock.controller),
				...(encryption !== undefined ? { encryption } : {}),
			} as SnapshotSdkOptions;
			await assert.rejects(
				prepareSnapshotBase({ imageSizeBytes: IMAGE_BYTES, snapshots, agentDir: sandbox.agentDir, env }),
				(error: unknown) => (error as { code?: string }).code === "invalid-setting",
			);
			const saved = await saveSnapshot({ cwd: sandbox.mount("a"), snapshots, agentDir: sandbox.agentDir, env });
			assert.equal(saved.saved, false);
			if (!saved.saved) assert.equal(saved.error.code, "invalid-setting");
			assert.equal(storedObjects(sandbox).size, 0);
		});
	}

	test("a store with server-side encryption opens without an encryption key of Atomic's", async () => {
		const sandbox = createSnapshotSandbox("atomic-encrypt-sse-");
		const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, encryption: { mode: "sse" }, env: {} });
		await store.close();
	});

	test("a key file that can't be read stops the open before any storage provider is created", async () => {
		const sandbox = createSnapshotSandbox("atomic-encrypt-keyfile-");
		let providersCreated = 0;
		const unregister = registerSnapshotObjectStoreProvider("file", () => {
			providersCreated += 1;
			throw new Error("the provider must not be created");
		});
		disposers.push(async () => unregister());
		await assert.rejects(
			openSnapshotObjectStore({
				url: sandbox.storeUrl,
				encryption: { mode: "aes-256-gcm", keyFile: join(sandbox.root, "missing.key") },
				env: {},
			}),
			(error: unknown) => (error as { code?: string }).code === "invalid-setting",
		);
		assert.equal(providersCreated, 0);
	});

	for (const [name, encryption] of [
		["a key without a mode", { key: KEY }],
		["an unknown mode", { mode: "aes-128", key: KEY }],
		["a key next to server-side mode", { mode: "sse", key: KEY }],
		["null instead of options", null],
	] as const) {
		test(`opening a store directly with ${name} is refused before any provider is created`, async () => {
			const sandbox = createSnapshotSandbox("atomic-encrypt-open-");
			let providersCreated = 0;
			const unregister = registerSnapshotObjectStoreProvider("file", () => {
				providersCreated += 1;
				throw new Error("the provider must not be created");
			});
			disposers.push(async () => unregister());
			await assert.rejects(
				openSnapshotObjectStore({
					url: sandbox.storeUrl,
					encryption: encryption as unknown as SnapshotEncryptionOptions,
					env: {},
				}),
				(error: unknown) => (error as { code?: string }).code === "invalid-setting",
			);
			assert.equal(providersCreated, 0);
			assert.equal(storedObjects(sandbox).size, 0);
		});
	}

	test("a base record stored in plaintext is refused under client-side encryption, never read as plaintext", async () => {
		const sandbox = createSnapshotSandbox("atomic-encrypt-plain-base-");
		const mock = createMockMount();
		const plain = uncompressed(sandbox, mock.controller);
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots: plain,
			agentDir: sandbox.agentDir,
			env: {},
		});
		const record = `bases/${prepared.base.baseId}.json`;
		const before = readFileSync(join(sandbox.storeDir, record));
		assert.equal(before.subarray(0, 1).toString(), "{");

		const encrypted = { ...plain, encryption: { mode: "aes-256-gcm", key: KEY } } as SnapshotSdkOptions;
		await assert.rejects(
			initSnapshotWorktree({
				cwd: sandbox.mount("a"),
				baseId: prepared.base.baseId,
				snapshots: encrypted,
				agentDir: sandbox.agentDir,
				env: {},
			}),
			(error: unknown) =>
				(error as { code?: string }).code === "corrupt" &&
				/can't be read with this snapshot encryption key/.test((error as Error).message) &&
				/atomic snapshots base create/.test((error as Error).message) &&
				/new storage prefix/.test((error as Error).message) &&
				/damaged/.test((error as Error).message),
		);
		assert.deepEqual(readFileSync(join(sandbox.storeDir, record)), before, "the plaintext record is left as it was");
	});
});

describe("RPC set_snapshots never ignores a field", () => {
	test("set_snapshots with encryption is refused with a typed error and changes nothing", async () => {
		const sandbox = createSnapshotSandbox("atomic-encrypt-rpc-");
		const faux = registerFauxProvider();
		fauxRegistrations.push(faux);
		const credentials = AuthStorage.inMemory();
		await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({
			credentials,
			modelsPath: join(sandbox.agentDir, "models.json"),
		});
		const model = faux.getModel();
		modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
		const cwd = sandbox.mount("rpc");
		const { session } = await createAgentSession({
			cwd,
			agentDir: sandbox.agentDir,
			modelRuntime,
			model,
			noTools: "all",
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		});
		disposers.push(() => session.dispose());
		const handler = createRpcCommandHandler({
			runtimeHost: { services: { agentDir: sandbox.agentDir, cwd } } as never,
			getSession: () => session as never,
			rebindSession: async () => {},
			output: () => {},
			inputForm: {} as never,
		});

		const refused = await handler({
			id: "enc",
			type: "set_snapshots",
			on: true,
			storage: sandbox.storeUrl,
			encryption: { mode: "aes-256-gcm", keyFile: join(sandbox.root, "missing.key") },
			persist: true,
		} as never);
		assert.ok(refused && !refused.success, JSON.stringify(refused));
		assert.equal(refused.errorCode, "snapshot_error");
		if (refused.errorCode === "snapshot_error") assert.equal(refused.errorDetails.code, "invalid-setting");
		assert.match(refused.error, /set_snapshots doesn't take `encryption`/);
		assert.match(refused.error, /ATOMIC_SNAPSHOTS_ENCRYPTION_KEY/);
		assert.equal(existsSync(join(sandbox.agentDir, "settings.json")), false);
		assert.equal(storedObjects(sandbox).size, 0);

		const state = await handler({ id: "state", type: "get_state" });
		assert.ok(state?.success && state.command === "get_state", JSON.stringify(state));
		assert.equal((state.data.snapshots as { on?: boolean } | undefined)?.on, false);
	});
});

/** The key ID an `ATENC2` object names, as 16 hex characters: the 8 bytes after its 8-byte magic. */
function writtenKeyId(bytes: Buffer): string {
	return bytes.subarray(8, 16).toString("hex");
}

/** Every object file under `dir`, by path relative to it, with `/` separators. */
function objectsUnder(dir: string): Map<string, Buffer> {
	const objects = new Map<string, Buffer>();
	for (const relative of readdirSync(dir, { recursive: true }).map(String)) {
		try {
			objects.set(relative.split("\\").join("/"), readFileSync(join(dir, relative)));
		} catch {
			// A folder.
		}
	}
	return objects;
}

describe("a base store with its own key", () => {
	test("keeps the base under the base store's key and each save under the storage key, through the SDK and the host commands", async () => {
		const sandbox = createSnapshotSandbox("atomic-two-keys-");
		const baseDir = join(sandbox.root, "base-store");
		mkdirSync(baseDir, { mode: 0o700 });
		const storageKey = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
		const baseKey = Uint8Array.from({ length: 32 }, (_, index) => 200 - index);
		const storageKeyFile = join(sandbox.root, "storage.key");
		const baseKeyFile = join(sandbox.root, "base.key");
		writeFileSync(storageKeyFile, Buffer.from(storageKey).toString("base64"), { mode: 0o600 });
		writeFileSync(baseKeyFile, Buffer.from(baseKey).toString("base64"), { mode: 0o600 });
		const storageKeyId = Buffer.from(deriveSnapshotEncryptionKeys(storageKey).keyId).toString("hex");
		const baseKeyId = Buffer.from(deriveSnapshotEncryptionKeys(baseKey).keyId).toString("hex");
		const mock = createMockMount();
		const snapshots = {
			...snapshotSettings(sandbox, mock.controller),
			baseStorage: pathToFileURL(baseDir).toString(),
			encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
			baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile },
		} as SnapshotSdkOptions;
		const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE_BYTES, ...common });
		const mount = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, chain: "two", ...common });
		writeImageBlock(init.imagePath, BLOCK * 3, 0x42);
		const saved = await saveSnapshot({ cwd: mount, chain: "two", ...common });
		if (!saved.saved) throw saved.error;
		// The base, record and chunks alike, is in the base store under its own key; each save, in the storage under
		// the storage key.
		const inBases = objectsUnder(baseDir);
		const inStorage = objectsUnder(sandbox.storeDir);
		assert.ok(
			[...inBases.keys()].some((path) => path.startsWith("bases/")),
			"the base store holds the base record",
		);
		assert.equal(
			[...inStorage.keys()].some((path) => path.startsWith("bases/")),
			false,
			"the storage holds no base record",
		);
		for (const [path, bytes] of inBases) {
			if (ENCRYPTED_OBJECT.test(path)) assert.equal(writtenKeyId(bytes), baseKeyId, path);
		}
		const encryptedInStorage = [...inStorage].filter(([path]) => ENCRYPTED_OBJECT.test(path));
		assert.ok(
			encryptedInStorage.some(([path]) => path.startsWith("manifests/")),
			"the storage holds the save",
		);
		for (const [path, bytes] of encryptedInStorage) assert.equal(writtenKeyId(bytes), storageKeyId, path);
		// Each is read back with its own key: a wake on another worktree restores the save.
		const woke = await restoreSnapshot({ cwd: sandbox.mount("b"), chain: "two", ...common });
		assert.equal(woke.status, "restored");
		if (woke.status !== "restored") throw new Error("unreachable");
		assert.equal(woke.generation, saved.generation);
		// A base store key that isn't the one the base was written with is refused, naming where it came from.
		await assert.rejects(
			ensureSnapshotBase({
				baseId: prepared.base.baseId,
				...common,
				snapshots: { ...snapshots, baseEncryption: { mode: "aes-256-gcm", keyFile: storageKeyFile } },
			}),
			(error: unknown) =>
				error instanceof Error &&
				(error as { code?: string }).code === "invalid-setting" &&
				error.message.includes(baseKeyId) &&
				error.message.includes("baseEncryption.keyFile"),
		);
		// So is a wake under that key on a machine that hasn't cached the base, which never calls the base missing.
		const underWrongKey = await restoreSnapshot({
			cwd: sandbox.mount("c"),
			chain: "two",
			...common,
			snapshots: {
				...snapshots,
				baseCacheDir: join(sandbox.root, "fresh-bases"),
				baseEncryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
			},
		});
		assert.equal(underWrongKey.status, "conversation-only");
		if (underWrongKey.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(underWrongKey.error?.code, "invalid-setting", underWrongKey.message);
		assert.ok(underWrongKey.message.includes(baseKeyId), underWrongKey.message);
		assert.ok(
			underWrongKey.message.includes(`but ${pathToFileURL(baseDir).toString()} was opened with`),
			underWrongKey.message,
		);
		assert.ok(underWrongKey.message.includes("baseEncryption.keyFile"), underWrongKey.message);
		// A base store under its own key, opened without one, is refused saying to pass the base store's key.
		const { baseEncryption: _baseKey, ...withoutBaseKey } = snapshots;
		await assert.rejects(
			ensureSnapshotBase({ baseId: prepared.base.baseId, ...common, snapshots: withoutBaseKey }),
			(error: unknown) =>
				error instanceof Error &&
				(error as { code?: string }).code === "invalid-setting" &&
				error.message.includes(baseKeyId) &&
				error.message.includes("baseEncryption.keyFile"),
		);
		// The host commands: the base store's key file reaches the base store, and a wrong one is refused naming its flag.
		const host = async (baseKeyFileArg: string | undefined) => {
			const output: string[] = [];
			const code = await runSnapshotsCommand(
				[
					"host",
					"ensure",
					prepared.base.baseId,
					"--storage",
					sandbox.storeUrl,
					"--base-storage",
					pathToFileURL(baseDir).toString(),
					"--encryption-key-file",
					storageKeyFile,
					...(baseKeyFileArg === undefined ? [] : ["--base-encryption-key-file", baseKeyFileArg]),
					"--json",
				],
				{
					cwd: sandbox.root,
					agentDir: sandbox.agentDir,
					env: {},
					stdout: (line) => output.push(line),
					stderr: (line) => output.push(line),
				},
			);
			return { code, output: output.join("\n") };
		};
		const ensured = await host(baseKeyFile);
		assert.equal(ensured.code, 0, ensured.output);
		const wrong = await host(storageKeyFile);
		assert.notEqual(wrong.code, 0);
		assert.match(wrong.output, /invalid-setting/);
		assert.match(wrong.output, /--base-encryption-key-file/);
		const withoutBaseKeyFile = await host(undefined);
		assert.notEqual(withoutBaseKeyFile.code, 0);
		assert.match(withoutBaseKeyFile.output, /invalid-setting/);
		assert.match(withoutBaseKeyFile.output, /--base-encryption-key-file/);
		// A base key file others can read is refused before anything is read, naming the file and its flag.
		if (process.platform !== "win32") {
			const shared = join(sandbox.root, "shared-base.key");
			writeFileSync(shared, Buffer.from(baseKey).toString("base64"));
			chmodSync(shared, 0o644);
			const open = await host(shared);
			assert.notEqual(open.code, 0);
			assert.ok(open.output.includes(shared), open.output);
			assert.ok(open.output.includes("given as --base-encryption-key-file, has mode 644"), open.output);
		}
	});

	test("asks for the base store's key, never the storage's, when only the base store is encrypted and its key is left out", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-key-only-");
		const baseDir = join(sandbox.root, "base-store");
		mkdirSync(baseDir, { mode: 0o700 });
		const baseKeyFile = join(sandbox.root, "base.key");
		writeFileSync(baseKeyFile, Buffer.from(KEY).toString("base64"), { mode: 0o600 });
		const mock = createMockMount();
		const withoutKeys = {
			...snapshotSettings(sandbox, mock.controller),
			baseStorage: pathToFileURL(baseDir).toString(),
		} as SnapshotSdkOptions;
		const withBaseKey = {
			...withoutKeys,
			baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile },
		} as SnapshotSdkOptions;
		const common = { agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE_BYTES, snapshots: withBaseKey, ...common });
		const mount = sandbox.mount("a");
		const init = await initSnapshotWorktree({
			cwd: mount,
			baseId: prepared.base.baseId,
			chain: "base-only",
			snapshots: withBaseKey,
			...common,
		});
		writeImageBlock(init.imagePath, BLOCK * 3, 0x42);
		const saved = await saveSnapshot({ cwd: mount, chain: "base-only", snapshots: withBaseKey, ...common });
		if (!saved.saved) throw saved.error;
		// Turning on the storage's encryption would encrypt the storage, which is meant to be unencrypted: the refusal
		// names only the base store's key.
		const namesOnlyTheBaseKey = (message: string, setting: string) => {
			assert.ok(message.includes(setting), message);
			assert.ok(message.includes(pathToFileURL(baseDir).toString()), message);
			assert.equal(message.includes("ATOMIC_SNAPSHOTS_ENCRYPTION_KEY"), false, message);
			assert.equal(message.includes("snapshots.encryption"), false, message);
		};
		const woke = await restoreSnapshot({
			cwd: sandbox.mount("b"),
			chain: "base-only",
			snapshots: { ...withoutKeys, baseCacheDir: join(sandbox.root, "fresh-bases") },
			...common,
		});
		assert.equal(woke.status, "conversation-only");
		if (woke.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(woke.error?.code, "invalid-setting", woke.message);
		namesOnlyTheBaseKey(woke.message, "baseEncryption.keyFile");
		await assert.rejects(
			ensureSnapshotBase({ baseId: prepared.base.baseId, snapshots: withoutKeys, ...common }),
			(error: unknown) => {
				assert.ok(error instanceof Error);
				assert.equal((error as { code?: string }).code, "invalid-setting");
				namesOnlyTheBaseKey(error.message, "baseEncryption.keyFile");
				return true;
			},
		);
		const host = async (...keyFlags: string[]) => {
			const output: string[] = [];
			const code = await runSnapshotsCommand(
				[
					"host",
					"ensure",
					prepared.base.baseId,
					"--storage",
					sandbox.storeUrl,
					"--base-storage",
					pathToFileURL(baseDir).toString(),
					...keyFlags,
					"--json",
				],
				{
					cwd: sandbox.root,
					agentDir: join(sandbox.root, "host-agent"),
					env: {},
					stdout: (line) => output.push(line),
					stderr: (line) => output.push(line),
				},
			);
			return { code, output: output.join("\n") };
		};
		const refused = await host();
		assert.notEqual(refused.code, 0);
		assert.match(refused.output, /invalid-setting/);
		namesOnlyTheBaseKey(refused.output, "--base-encryption-key-file");
		const ensured = await host("--base-encryption-key-file", baseKeyFile);
		assert.equal(ensured.code, 0, ensured.output);
	});

	test("names the base store's key through a provider's frozen, shared store, and leaves that store as it was", async () => {
		const sandbox = createSnapshotSandbox("atomic-base-key-provider-");
		const baseDir = join(sandbox.root, "base-store");
		mkdirSync(baseDir, { mode: 0o700 });
		const url = pathToFileURL(baseDir).toString();
		const baseId = `base-${"ab".repeat(16)}`;
		const record = new TextEncoder().encode("{}");
		const keyed = await openSnapshotObjectStore({ url, encryption: { mode: "aes-256-gcm", key: KEY } });
		await keyed.putIfAbsent(baseMetadataObjectKey(baseId), record, {
			sha256: sha256Bytes(record),
			size: record.byteLength,
		});
		await keyed.close();
		const real = await openSnapshotObjectStore({ url });
		// A provider may hand out one frozen store for every open.
		const shared = Object.freeze({
			storageType: real.storageType,
			url: real.url,
			get: (key: string, options?: Parameters<SnapshotObjectStore["get"]>[1]) => real.get(key, options),
			close: async () => {},
		}) as unknown as SnapshotObjectStore;
		const unregister = registerSnapshotObjectStoreProvider("file", () => shared);
		try {
			const base = await openSnapshotObjectStore({
				url,
				ownKeyNames: { keyFile: "--base-encryption-key-file", key: "--base-encryption-key-file" },
			});
			await assert.rejects(loadBaseRefFromStore(base, baseId), (error: unknown) => {
				assert.ok(error instanceof Error);
				assert.equal((error as { code?: string }).code, "invalid-setting");
				assert.ok(error.message.includes("pass its path as --base-encryption-key-file"), error.message);
				return true;
			});
			assert.equal(Object.hasOwn(shared, "ownKeySetting"), false);
			const storage = await openSnapshotObjectStore({ url });
			assert.equal(storage.ownKeySetting, undefined);
		} finally {
			unregister();
			await real.close();
		}
	});
});
