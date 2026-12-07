import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import {
	AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
} from "../../packages/coding-agent/src/core/agent-session-runtime.ts";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "../../packages/coding-agent/src/core/agent-session-services.ts";
import { AuthStorage } from "../../packages/coding-agent/src/core/auth-storage.ts";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.ts";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.ts";
import { useTemporaryAgentDir } from "../helpers/temporary-agent-dir.js";

useTemporaryAgentDir();

const PARENT_ELSEWHERE = {
	type: "info",
	message: "Parent history is in its original store or is no longer available.",
};

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

/** A runtime that only mirrors sessions another process already prepared for it, as the terminal UI's host does. */
class MirrorRuntime extends AgentSessionRuntime {
	protected override resumeBlueprints: "build" | "skip" = "skip";
}

async function runtimeFactory(root: string): Promise<CreateAgentSessionRuntimeFactory> {
	const faux = registerFauxProvider();
	faux.setResponses([fauxAssistantMessage("hello")]);
	cleanups.push(() => faux.unregister());
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials: authStorage, modelsPath: join(root, "models.json") });
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	return async ({ cwd, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd,
			agentDir: root,
			modelRuntime,
			model,
			resourceLoaderOptions: {
				builtinPackagePaths: [],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
			},
		});
		return {
			...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model })),
			services,
			diagnostics: services.diagnostics,
		};
	};
}

/**
 * A project folder with a session, and a fork of that session saved in a different session folder, so the fork's
 * parent history is in another store.
 */
async function forkInOtherStore() {
	const root = mkdtempSync(join(tmpdir(), "atomic-parent-history-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const project = join(root, "project");
	mkdirSync(project);
	const parentFile = join(root, "parent.jsonl");
	const timestamp = new Date(0).toISOString();
	writeFileSync(
		parentFile,
		`${[
			{ type: "session", version: 3, id: "parent-session", timestamp, cwd: project },
			{
				type: "message",
				id: "first",
				parentId: null,
				timestamp,
				message: { role: "user", content: "earlier work", timestamp: 1 },
			},
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n")}\n`,
	);
	const forkDirectory = join(root, "forks");
	const fork = await SessionManager.forkFrom(parentFile, project, forkDirectory);
	assert.equal(fork.getHeader()?.parentInOtherStore, true, "the fork's parent is in another store");
	const forkId = fork.getSessionId();
	await fork.getSessionStore().close();
	return { root, project, forkId, forkDirectory };
}

describe("resuming a session whose parent history is in another store", () => {
	test("a runtime that prepares its own resumes tells the person, once", async () => {
		const { root, project, forkId, forkDirectory } = await forkInOtherStore();
		const createRuntime = await runtimeFactory(root);
		const initial = await SessionManager.create(project);
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: project,
			agentDir: root,
			sessionManager: initial,
		});
		cleanups.push(async () => {
			await runtime.dispose();
			await initial.getSessionStore().close();
		});

		assert.deepEqual(await runtime.switchSession(forkId, { sessionDirectory: forkDirectory }), { cancelled: false });

		assert.deepEqual(
			runtime.takeResumeNotices().filter((notice) => notice.message === PARENT_ELSEWHERE.message),
			[PARENT_ELSEWHERE],
		);
		assert.deepEqual(runtime.takeResumeNotices(), [], "taken notices are gone");
	});

	test("a runtime that mirrors a session another process prepared says nothing about it", async () => {
		const { root, project, forkId, forkDirectory } = await forkInOtherStore();
		const createRuntime = await runtimeFactory(root);
		const initial = await SessionManager.create(project);
		const created = await createRuntime({ cwd: project, agentDir: root, sessionManager: initial });
		const runtime = new MirrorRuntime(created.session, created.services, createRuntime, created.diagnostics);
		cleanups.push(async () => {
			await runtime.dispose();
			await initial.getSessionStore().close();
		});

		assert.deepEqual(await runtime.switchSession(forkId, { sessionDirectory: forkDirectory }), { cancelled: false });

		assert.deepEqual(runtime.takeResumeNotices(), []);
	});
});
