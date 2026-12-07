import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type AgentSessionEvent, AuthStorage, ModelRuntime, SessionManager } from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";
import {
	createAgentSessionServices,
	createUnstartedAgentSessionFromServices,
} from "../../packages/coding-agent/src/core/agent-session-services.ts";

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	// No worktree image from another image folder shows at these folders (the platform's mount table isn't read).
	return { ...actual, worktreeImageInOtherFolder: async () => undefined };
});

const { announceSessionSnapshots } = await import("../../packages/coding-agent/src/core/agent-session-snapshots.js");

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Workspace {
	readonly cwd: string;
	readonly agentDir: string;
	readonly sessionDir: string;
}

/** A folder with snapshots on in its agent folder's settings, which is not a snapshot worktree. */
function workspace(prefix: string): Workspace {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(root);
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const sessionDir = join(root, "sessions");
	for (const dir of [cwd, agentDir, sessionDir]) mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			snapshots: { on: true, storage: pathToFileURL(join(root, "store")).href, imageDir: join(root, "images") },
		}),
	);
	return { cwd, agentDir, sessionDir };
}

async function services(ws: Workspace) {
	const faux = registerFauxProvider();
	cleanups.push(() => faux.unregister());
	const credentials = AuthStorage.inMemory();
	await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(ws.agentDir, "models.json") });
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	const created = await createAgentSessionServices({
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		modelRuntime,
		resourceLoaderOptions: { builtinPackagePaths: [], noSkills: true, noPromptTemplates: true, noThemes: true },
	});
	return { services: created, model };
}

describe("an unstarted session, as the CLI assembles it", () => {
	test("records its model and thinking level by default", async () => {
		const ws = workspace("atomic-unstarted-records-");
		const { services: created, model } = await services(ws);
		const sessionManager = await SessionManager.create(ws.cwd, ws.sessionDir);
		const { session } = await createUnstartedAgentSessionFromServices({ services: created, sessionManager, model });
		cleanups.push(() => session.dispose());
		const types = sessionManager.getEntries().map((entry) => entry.type);
		assert.ok(types.includes("model_change"), types.join(", "));
		assert.ok(types.includes("thinking_level_change"), types.join(", "));
	});

	test("a host whose engine opens the session's snapshots has nothing to announce about them", async () => {
		const ws = workspace("atomic-unstarted-host-");
		const { services: created, model } = await services(ws);
		const { session } = await createUnstartedAgentSessionFromServices(
			{ services: created, sessionManager: SessionManager.inMemory(ws.cwd), model },
			true,
			false,
			false,
		);
		cleanups.push(() => session.dispose());
		const events: AgentSessionEvent[] = [];
		cleanups.push(session.subscribe((event) => events.push(event)));

		announceSessionSnapshots(session);

		assert.deepEqual(
			events.filter((event) => event.type === "snapshot_restored"),
			[],
		);
	});

	test("a session at the very start of its transcript, opened without writing its start entries, keeps its open notice once", async () => {
		const ws = workspace("atomic-unstarted-at-start-");
		const { services: created, model } = await services(ws);
		const first = await SessionManager.create(ws.cwd, ws.sessionDir);
		await first.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		await first.recordBranch(null);
		const file = first.getSessionFile();
		assert.ok(file !== undefined);

		for (let open = 0; open < 2; open++) {
			const sessionManager: SessionManager = await SessionManager.open(file, ws.sessionDir);
			const { session } = await createUnstartedAgentSessionFromServices(
				{ services: created, sessionManager, model },
				false,
			);
			assert.equal(sessionManager.getLeafId(), null, "the session opens before its first entry");
			const notices: string[] = [];
			session.subscribe((event) => {
				if (event.type === "snapshot_restored" && event.notice !== undefined) notices.push(event.notice);
			});
			announceSessionSnapshots(session);
			await session.dispose();
			assert.equal(notices.length, 1, `open ${open + 1} shows the notice`);
			assert.match(notices[0]!, /not a snapshot worktree/u);
		}

		const reopened = await SessionManager.open(file, ws.sessionDir);
		const scope = reopened.chatRecordScope();
		assert.ok(scope);
		const kept = (await scope.store.read(scope.owner, [""])).filter(
			({ record }) => record.kind === "line" && record.text.includes("not a snapshot worktree"),
		);
		assert.equal(kept.length, 1);
	});
});
