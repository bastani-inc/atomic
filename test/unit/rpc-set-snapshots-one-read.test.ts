import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AuthStorage, createAgentSession, ModelRuntime } from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";

const hooks = vi.hoisted(() => ({ afterChainRecordRead: undefined as (() => void) | undefined }));

// Reading the worktree's chain record is the step between set_snapshots resolving its settings for the state it reports
// and checking their storage: a settings change made there lands between the two.
vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...original,
		readChainMarker: async (stateDir: string) => {
			const record = await original.readChainMarker(stateDir);
			const afterRead = hooks.afterChainRecordRead;
			hooks.afterChainRecordRead = undefined;
			afterRead?.();
			return record;
		},
	};
});

const { createRpcCommandHandler } = await import("../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js");

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	hooks.afterChainRecordRead = undefined;
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("RPC set_snapshots reads the snapshot settings once", () => {
	test("its storage check tests the storage of the settings it reports, even when settings.json changes meanwhile", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-rpc-set-snapshots-one-read-")));
		tempDirs.push(root);
		const agentDir = join(root, "agent");
		const cwd = join(root, "worktree");
		const store = join(root, "store");
		for (const dir of [agentDir, cwd, store]) mkdirSync(dir, { recursive: true });
		const settingsFile = join(agentDir, "settings.json");
		writeFileSync(settingsFile, JSON.stringify({ snapshots: { storage: pathToFileURL(store).toString() } }));

		const faux = registerFauxProvider();
		cleanups.push(() => faux.unregister());
		const credentials = AuthStorage.inMemory();
		await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(agentDir, "models.json") });
		const model = faux.getModel();
		modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model,
			noTools: "all",
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		});
		cleanups.push(() => session.dispose().catch(() => {}));
		const rpc = createRpcCommandHandler({
			runtimeHost: { services: { agentDir, cwd } } as never,
			getSession: () => session as never,
			rebindSession: async () => {},
			output: () => {},
			inputForm: {} as never,
		});

		// Storage that no longer parses, next to a field that no longer resolves.
		hooks.afterChainRecordRead = () =>
			writeFileSync(
				settingsFile,
				JSON.stringify({ snapshots: { storage: "foo://elsewhere", imageSizeBytes: "big" } }),
			);
		const set = (await rpc({ id: "t", type: "set_snapshots", on: true } as never)) as unknown as {
			readonly success: boolean;
			readonly error?: string;
			readonly data?: {
				readonly storage?: string;
				readonly check?: { readonly ok: boolean; readonly message: string };
			};
		};

		assert.equal(set.success, true, set.error);
		assert.equal(hooks.afterChainRecordRead, undefined, "the settings changed during the command");
		assert.deepStrictEqual(set.data?.check && [set.data.check.ok, set.data.check.message], [
			true,
			`Storage ${set.data?.storage} is reachable (read and write verified).`,
		]);
	});
});
