import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";
import { AuthStorage, createAgentSession, ModelRuntime } from "@bastani/atomic";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import {
	openSnapshotObjectStore,
	registerSnapshotObjectStoreProvider,
	type SnapshotEncryptionOptions,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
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
