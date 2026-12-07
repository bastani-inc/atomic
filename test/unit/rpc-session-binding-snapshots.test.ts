import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, AuthStorage, createAgentSession, ModelRuntime } from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";
import { AgentSessionRuntime } from "../../packages/coding-agent/src/core/agent-session-runtime.ts";
import { FooterDataProvider } from "../../packages/coding-agent/src/core/footer-data-provider.ts";
import { RpcSessionBinding } from "../../packages/coding-agent/src/modes/rpc/rpc-session-binding.ts";
import { removeTestDirectory } from "../helpers/test-directory-removal.js";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	vi.restoreAllMocks();
	while (tempDirs.length > 0) removeTestDirectory(tempDirs.pop()!, { retries: 20, retryDelayMs: 50 });
});

/** A session opened through the SDK, as an RPC engine opens one, with snapshots left off. */
async function openSession(): Promise<{
	readonly session: AgentSession;
	readonly cwd: string;
	readonly agentDir: string;
}> {
	const root = mkdtempSync(join(tmpdir(), "atomic-rpc-binding-snapshots-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "worktree");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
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
	return { session, cwd, agentDir };
}

function bindingFor(session: AgentSession, cwd: string, agentDir: string) {
	const runtime = new AgentSessionRuntime(session, { cwd, agentDir } as never, async () => {
		throw new Error("this test never replaces the session");
	});
	const output: object[] = [];
	const binding = new RpcSessionBinding({
		runtimeHost: runtime,
		output: (record) => output.push(record),
		pendingExtensionRequests: new Map(),
		requestShutdown: () => {},
	});
	cleanups.push(() => binding.disposeSubscriptions());
	return { binding, output };
}

describe("an RPC host bound to a session", () => {
	test("hears once how the session's worktree snapshot opened", async () => {
		const { session, cwd, agentDir } = await openSession();
		const { binding, output } = bindingFor(session, cwd, agentDir);

		await binding.rebindSession();
		await binding.rebindSession();

		const announced = output.filter((record) => (record as { type?: string }).type === "snapshot_restored");
		assert.equal(announced.length, 1, JSON.stringify(announced));
		const { report } = announced[0] as { report: { status: string; why?: string } };
		assert.equal(report.status, "conversation-only");
		assert.equal(report.why, "snapshots-off");
	});

	test("stops and restarts its footer's git watching when the engine steps out of the worktree and back", async () => {
		const { session, cwd, agentDir } = await openSession();
		const { binding } = bindingFor(session, cwd, agentDir);
		const paused = vi.spyOn(FooterDataProvider.prototype, "pauseGitWatching");
		const resumed = vi.spyOn(FooterDataProvider.prototype, "resumeGitWatching");

		// Before the session is bound there is no footer yet: nothing to stop or restart, and nothing fails.
		binding.gitWatching.pause();
		binding.gitWatching.resume();
		assert.equal(paused.mock.calls.length + resumed.mock.calls.length, 0);

		await binding.rebindSession();
		binding.gitWatching.pause();
		assert.equal(paused.mock.calls.length, 1);
		assert.equal(resumed.mock.calls.length, 0);
		binding.gitWatching.resume();
		assert.equal(resumed.mock.calls.length, 1);
	});

	test("a session bound while git watching is stopped, as a fork that restores files binds one, starts with it stopped", async () => {
		const { session, cwd, agentDir } = await openSession();
		const { binding } = bindingFor(session, cwd, agentDir);
		const started = vi.spyOn(FooterDataProvider.prototype, "startGitWatcher");
		const paused = vi.spyOn(FooterDataProvider.prototype, "pauseGitWatching");
		const resumed = vi.spyOn(FooterDataProvider.prototype, "resumeGitWatching");

		binding.gitWatching.pause();
		await binding.rebindSession();

		// The new footer stops watching straight after it starts, before anything else runs in the session.
		assert.equal(started.mock.calls.length, 1);
		assert.equal(paused.mock.calls.length, 1);
		assert.equal(paused.mock.contexts[0], started.mock.contexts[0]);
		assert.ok(started.mock.invocationCallOrder[0]! < paused.mock.invocationCallOrder[0]!);
		binding.gitWatching.resume();
		assert.equal(resumed.mock.calls.length, 1);
		assert.equal(resumed.mock.contexts[0], started.mock.contexts[0]);
	});
});
