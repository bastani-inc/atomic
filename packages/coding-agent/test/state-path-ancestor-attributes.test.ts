import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GITHUB_COPILOT_MODELS } from "@bastani/atomic-ai/providers/github-copilot.models";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { FileAuthStorageBackend } from "../src/core/auth-storage-backends.js";
import { findInitialModel } from "../src/core/model-resolver.js";
import { ModelRuntime } from "../src/core/model-runtime.js";
import { FileModelsStore } from "../src/core/models-store.js";
import { claimSession } from "../src/core/session-claims.js";
import { settingsFileTarget, settingsFileTargetAsync } from "../src/core/settings-storage.js";
import { ProjectTrustStore } from "../src/core/trust-manager.js";

/**
 * On Windows, `fs.realpathSync` and `fs.realpath` read the attributes of every folder above a path, and fail with
 * EPERM on a folder the account may pass through but not read the attributes of (the account that runs a guest
 * Atomic inside another account's profile). These tests refuse that walk below one folder, the way Windows does, and
 * check that Atomic still saves its own files under it. `state-path-ancestor-attributes-windows.test.ts` makes
 * Windows itself refuse the walk.
 */
const walk = vi.hoisted(() => {
	const state = { blocked: undefined as string | undefined };
	const refusal = (path: unknown): Error | undefined => {
		const blocked = state.blocked;
		const target = String(path);
		if (!blocked || !(target.startsWith(`${blocked}/`) || target.startsWith(`${blocked}\\`))) return undefined;
		return Object.assign(new Error(`EPERM: operation not permitted, lstat '${blocked}'`), {
			errno: -4048,
			code: "EPERM",
			syscall: "lstat",
			path: blocked,
		});
	};
	const withRefusingWalk = (actual: typeof import("node:fs")) => {
		const realpathSync = Object.assign(
			(path: fs.PathLike, options?: fs.EncodingOption) => {
				const error = refusal(path);
				if (error) throw error;
				return actual.realpathSync(path, options);
			},
			{ native: actual.realpathSync.native },
		);
		const realpath = Object.assign(
			(path: fs.PathLike, options: unknown, callback?: unknown) => {
				const done = (typeof options === "function" ? options : callback) as (
					error: Error | null,
					resolved?: string,
				) => void;
				const error = refusal(path);
				if (error) {
					process.nextTick(done, error);
					return;
				}
				actual.realpath(path, done);
			},
			{ native: actual.realpath.native },
		);
		return { ...actual, default: { ...actual, realpathSync, realpath }, realpathSync, realpath };
	};
	return { state, withRefusingWalk };
});

vi.mock("node:fs", async (importOriginal) => walk.withRefusingWalk(await importOriginal<typeof import("node:fs")>()));
vi.mock("fs", async (importOriginal) => walk.withRefusingWalk(await importOriginal<typeof import("node:fs")>()));

let root: string;
/** The folder whose attributes the walk can't read. */
let blocked: string;
/** Atomic's state folder, below `blocked`. */
let agentDir: string;
/** The state folder's real path, as the walk spells it while it may read every folder. */
let realAgentDir: string;

beforeEach(() => {
	root = fs.mkdtempSync(join(tmpdir(), "atomic-ancestor-attributes-"));
	blocked = join(root, "profile", ".local");
	agentDir = join(blocked, "share", "atomic", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	realAgentDir = fs.realpathSync(agentDir);
	walk.state.blocked = blocked;
});

afterEach(() => {
	walk.state.blocked = undefined;
	fs.rmSync(root, { recursive: true, force: true });
});

describe("Atomic's state files below a folder whose attributes the account can't read", () => {
	it("refuses the walk itself, as Windows does", () => {
		assert.throws(() => fs.realpathSync(agentDir), { code: "EPERM", path: blocked });
	});

	it("saves an account's model list to auth.json, before and after the file exists", async () => {
		const storage = AuthStorage.create(join(agentDir, "auth.json"));
		const list = ["model-a", "model-b"];
		await storage.modify("github-copilot", async () => ({ type: "api_key", key: "key-1" }));
		await storage.modify("github-copilot", async (current) =>
			current?.type === "api_key" ? { ...current, availableModelIds: list } : current,
		);
		const saved = JSON.parse(fs.readFileSync(join(agentDir, "auth.json"), "utf8"));
		assert.deepEqual(saved["github-copilot"], { type: "api_key", key: "key-1", availableModelIds: list });
	});

	it("saves a provider's catalog to models-store.json, before and after the file exists", async () => {
		const store = new FileModelsStore(join(agentDir, "models-store.json"));
		await store.write("github-copilot", { models: [], checkedAt: 1 });
		await store.write("github-copilot", { models: [], checkedAt: 2 });
		assert.deepEqual(await store.read("github-copilot"), { models: [], checkedAt: 2 });
	});

	it("resolves settings.json to the file the walk names when it may read every folder", async () => {
		fs.writeFileSync(join(agentDir, "settings.json"), "{}");
		assert.equal(settingsFileTarget(join(agentDir, "settings.json")), join(realAgentDir, "settings.json"));
		assert.equal(await settingsFileTargetAsync(join(agentDir, "settings.json")), join(realAgentDir, "settings.json"));
	});

	it("saves project trust decisions to trust.json, before and after the file exists", async () => {
		const project = join(root, "project");
		fs.mkdirSync(project);
		const store = new ProjectTrustStore(agentDir);
		store.set(project, true);
		store.set(project, false);
		await store.setAsync(project, true);
		assert.equal(await store.getAsync(project), true);
	});

	it("claims a session before resuming it", () => {
		const release = claimSession("session-1", { agentDir });
		release();
	});

	it("reads and saves a GitHub Copilot account's model list there, and starts on a model the list contains", async () => {
		// The Windows pool case: a guest Atomic's state deep inside another account's profile.
		const listed = Object.keys(GITHUB_COPILOT_MODELS)[0] ?? "";
		const entry = (id: string) => ({
			id,
			name: id,
			model_picker_enabled: true,
			policy: { state: "enabled" },
			supported_endpoints: ["/chat/completions"],
			capabilities: { family: id, type: "chat", supports: { streaming: true, tool_calls: true } },
		});
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = input instanceof Request ? input : new Request(input, init);
			if (request.url.endsWith("/models")) return Response.json({ object: "list", data: [entry(listed)] });
			return new Response("not found", { status: 404 });
		});
		try {
			fs.writeFileSync(
				join(agentDir, "auth.json"),
				JSON.stringify({ "github-copilot": { type: "api_key", key: "github_pat_example" } }),
			);
			const modelRuntime = await ModelRuntime.create({
				authPath: join(agentDir, "auth.json"),
				modelsPath: join(agentDir, "models.json"),
				allowModelNetwork: false,
			});
			const result = await modelRuntime.refresh({ providers: ["github-copilot"], allowNetwork: true });

			assert.equal(result.errors.get("github-copilot")?.message, undefined);
			const saved = JSON.parse(fs.readFileSync(join(agentDir, "auth.json"), "utf8"));
			assert.deepEqual(saved["github-copilot"].availableModelIds, [listed]);
			const initial = await findInitialModel({ scopedModels: [], isContinuing: false, modelRuntime });
			assert.equal(initial.model?.id, listed);
		} finally {
			vi.restoreAllMocks();
		}
	});
});

describe.skipIf(process.platform === "win32")(
	"auth.json named through a link whose target climbs out of a linked folder",
	() => {
		// a/alias.json -> jump/../actual.json, and a/jump -> ../b/inner: opening the alias follows `jump` before `..`, so it
		// opens b/actual.json. Taking `jump/..` away by its spelling would name the decoy a/actual.json instead.
		let actual: string;
		let decoy: string;
		let alias: string;

		beforeEach(() => {
			const a = join(root, "a");
			fs.mkdirSync(a);
			fs.mkdirSync(join(root, "b", "inner"), { recursive: true });
			actual = join(root, "b", "actual.json");
			decoy = join(a, "actual.json");
			fs.writeFileSync(actual, "{}");
			fs.writeFileSync(decoy, "{}");
			fs.symlinkSync(join("..", "b", "inner"), join(a, "jump"));
			alias = join(a, "alias.json");
			// Spelled out: `join` would take `jump/..` away itself.
			fs.symlinkSync("jump/../actual.json", alias);
		});

		it("locks and saves the file the operating system opens", async () => {
			const opened = fs.realpathSync.native(alias);
			assert.equal(opened, fs.realpathSync.native(actual));
			const backend = new FileAuthStorageBackend(alias, [alias]);
			let held: { opened: boolean; decoy: boolean } | undefined;

			backend.withLock(() => {
				held = { opened: fs.existsSync(`${opened}.lock`), decoy: fs.existsSync(`${decoy}.lock`) };
				return { result: undefined, next: '{"saved":"sync"}' };
			});
			assert.deepEqual(held, { opened: true, decoy: false });
			await backend.withLockAsync(async () => {
				held = { opened: fs.existsSync(`${opened}.lock`), decoy: fs.existsSync(`${decoy}.lock`) };
				return { result: undefined, next: '{"saved":"async"}' };
			});
			assert.deepEqual(held, { opened: true, decoy: false });

			assert.equal(fs.readFileSync(actual, "utf8"), '{"saved":"async"}');
			assert.equal(fs.readFileSync(decoy, "utf8"), "{}");
			assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
		});
	},
);
