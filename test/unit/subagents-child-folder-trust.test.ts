import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DefaultProjectTrust, ExtensionAPI, ExtensionContext } from "@bastani/atomic";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import { closeServers, listen } from "../../packages/coding-agent/test/mcp-client/helpers.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.js";
import { runSingleInProcess } from "../../packages/subagents/src/runs/foreground/inprocess-run-sync.js";
import {
	SUBAGENT_CHILD_RECORD_TYPE,
	type SubagentChildRecord,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import {
	restoreSubagentChild,
	type SubagentChildRestoreDeps,
} from "../../packages/subagents/src/runs/foreground/subagent-child-restore.js";
import {
	type ChildFolderTrust,
	childFolderSettings,
	childKeepsParentTrust,
} from "../../packages/subagents/src/runs/inprocess/child-project-trust.js";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.js";
import type { RunSyncOptions, SingleResult } from "../../packages/subagents/src/shared/types.js";
import { liveChildEnvironment } from "../helpers/live-child-environment.js";

const LIVE_CHILD_TIMEOUT_MS = 120_000;
const MCP_CONNECT_WAIT_MS = 30_000;

const cleanups: Array<() => void> = [];
afterEach(async () => {
	while (cleanups.length > 0) cleanups.pop()?.();
	clearSubagentControls();
	await closeServers();
});

const worker: AgentConfig = {
	name: "worker",
	description: "worker agent",
	systemPrompt: "",
	systemPromptMode: "replace",
	inheritProjectContext: false,
	inheritSkills: false,
	source: "user",
	filePath: "/tmp/worker.md",
};

async function until(predicate: () => boolean, timeoutMs: number): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (!predicate() && performance.now() < deadline) await new Promise<void>((resolve) => setTimeout(resolve, 10));
	assert.ok(predicate(), "condition never held");
}

interface Folder {
	readonly path: string;
	readonly tag: string;
	extensionLoaded(): boolean;
}

async function trustFixture() {
	const env = await liveChildEnvironment(cleanups);
	const requested = new Set<string>();
	const origin = await listen(async (request, response) => {
		requested.add(new URL(request.url ?? "/", "http://localhost").pathname.slice(1));
		response.statusCode = 404;
		response.end();
	});
	const agentDir = join(env.root, "agent");
	const parent = join(env.root, "parent");
	mkdirSync(join(parent, ".atomic"), { recursive: true });
	writeFileSync(join(parent, ".atomic", "settings.json"), "{}\n");
	const folder = (path: string, tag: string): Folder => {
		const marker = join(env.root, `${tag}.loaded`);
		mkdirSync(join(path, ".atomic", "extensions"), { recursive: true });
		writeFileSync(
			join(path, ".atomic", "extensions", "probe.ts"),
			`import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "loaded\\n");\nexport default function () {}\n`,
		);
		writeFileSync(
			join(path, ".atomic", "mcp.json"),
			JSON.stringify({ mcpServers: { probe: { url: `${origin}/${tag}` } } }),
		);
		return { path, tag, extensionLoaded: () => existsSync(marker) };
	};
	const saveTrust = (decisions: Record<string, boolean>) =>
		writeFileSync(
			join(agentDir, "trust.json"),
			`${JSON.stringify(
				Object.fromEntries(Object.entries(decisions).map(([path, trusted]) => [realpathSync(path), trusted])),
				null,
				2,
			)}\n`,
		);
	const parentSettings = SettingsManager.create(parent, agentDir, { projectTrusted: true });
	const launch = async (
		runId: string,
		child: Folder,
		extra: Partial<RunSyncOptions> = {},
		settingsManager: SettingsManager = parentSettings,
	) => {
		const base = env.options(runId);
		const stop = new AbortController();
		const run = runSingleInProcess(parent, worker, "block until stopped", {
			...base,
			cwd: child.path,
			signal: stop.signal,
			getChildSessionOptions: (childOptions) => ({
				...base.getChildSessionOptions!(childOptions),
				agentDir,
				settingsManager,
				builtins: { subagents: false, mcp: true, "web-access": false },
			}),
			...extra,
		});
		return {
			finished: run,
			stop: async (): Promise<SingleResult> => {
				stop.abort("user");
				return run;
			},
		};
	};
	return {
		env,
		parent,
		folder,
		saveTrust,
		launch,
		mcpRequested: (child: Folder) => requested.has(child.tag),
	};
}

function blockCalls(count: number) {
	return Array.from({ length: count }, (_, index) =>
		fauxAssistantMessage([fauxToolCall("block", {}, { id: `block-${index}` })], { stopReason: "toolUse" }),
	);
}

test(
	"a subagent sent to a sibling folder saved as not trusted evaluates none of its extensions and connects none of its MCP servers (#7003)",
	async () => {
		const fixture = await trustFixture();
		const distrusted = fixture.folder(join(fixture.env.root, "distrusted"), "distrusted");
		const trusted = fixture.folder(join(fixture.env.root, "trusted"), "trusted");
		fixture.saveTrust({ [distrusted.path]: false, [trusted.path]: true });
		fixture.env.faux.setResponses(blockCalls(2));

		const untrustedChild = await fixture.launch("sibling-distrusted", distrusted);
		const trustedChild = await fixture.launch("sibling-trusted", trusted);
		let results: SingleResult[];
		try {
			await until(() => fixture.mcpRequested(trusted), MCP_CONNECT_WAIT_MS);
		} finally {
			results = await Promise.all([untrustedChild.stop(), trustedChild.stop()]);
		}
		assert.equal(trusted.extensionLoaded(), true, "a folder saved as trusted loads its extension");
		assert.equal(distrusted.extensionLoaded(), false, "the distrusted folder's extension never ran");
		assert.equal(fixture.mcpRequested(distrusted), false, "the distrusted folder's MCP server was never contacted");
		assert.match(results[0]!.projectTrustWarning ?? "", /not trusted/);
		assert.equal(results[1]!.projectTrustWarning, undefined);
	},
	LIVE_CHILD_TIMEOUT_MS,
);

test(
	"a subagent sent to a sibling folder with project resources and no saved decision fails closed, even when the parent was approved (#7003)",
	async () => {
		const fixture = await trustFixture();
		const undecided = fixture.folder(join(fixture.env.root, "undecided"), "undecided");
		const inside = fixture.folder(join(fixture.parent, "packages", "app"), "inside");
		fixture.env.faux.setResponses(blockCalls(2));

		const undecidedChild = await fixture.launch("sibling-undecided", undecided);
		const insideChild = await fixture.launch("inside-parent", inside);
		let results: SingleResult[];
		try {
			await until(() => fixture.mcpRequested(inside), MCP_CONNECT_WAIT_MS);
		} finally {
			results = await Promise.all([undecidedChild.stop(), insideChild.stop()]);
		}
		assert.equal(undecided.extensionLoaded(), false, "the undecided folder's extension never ran");
		assert.equal(fixture.mcpRequested(undecided), false, "the undecided folder's MCP server was never contacted");
		assert.equal(inside.extensionLoaded(), true, "a folder inside the parent's keeps the parent's trust");
		assert.match(results[0]!.projectTrustWarning ?? "", /not trusted/);
		assert.equal(results[1]!.projectTrustWarning, undefined);
	},
	LIVE_CHILD_TIMEOUT_MS,
);

test(
	"a subagent in a worktree its launch made keeps the parent's project resources wherever the worktree is (#7003)",
	async () => {
		const fixture = await trustFixture();
		const worktree = fixture.folder(join(fixture.env.root, "worktrees", "feature"), "worktree");
		fixture.saveTrust({ [join(fixture.env.root, "worktrees")]: false });
		fixture.env.faux.setResponses(blockCalls(1));

		const child = await fixture.launch("launch-worktree", worktree, { launchWorktree: true });
		let result: SingleResult;
		try {
			await until(() => fixture.mcpRequested(worktree), MCP_CONNECT_WAIT_MS);
		} finally {
			result = await child.stop();
		}
		assert.equal(worktree.extensionLoaded(), true);
		assert.equal(result.projectTrustWarning, undefined);
	},
	LIVE_CHILD_TIMEOUT_MS,
);

test(
	"a subagent of an untrusted parent stays untrusted in the parent's folder and in a worktree its launch made (#7003)",
	async () => {
		const fixture = await trustFixture();
		const inside = fixture.folder(join(fixture.parent, "packages", "app"), "inside-untrusted");
		const worktree = fixture.folder(join(fixture.env.root, "worktrees", "untrusted"), "worktree-untrusted");
		fixture.saveTrust({ [inside.path]: true, [worktree.path]: true });
		fixture.env.faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
		const untrustedParent = SettingsManager.create(fixture.parent, join(fixture.env.root, "agent"), {
			projectTrusted: false,
		});

		const results = await Promise.all([
			fixture.launch("untrusted-inside", inside, {}, untrustedParent).then((child) => child.finished),
			fixture
				.launch("untrusted-worktree", worktree, { launchWorktree: true }, untrustedParent)
				.then((child) => child.finished),
		]);

		assert.deepEqual(
			results.map((result) => result.status),
			["ok", "ok"],
		);
		assert.equal(inside.extensionLoaded(), false, "--no-approve or a declined parent wins in its own folder");
		assert.equal(worktree.extensionLoaded(), false, "a worktree child never has more trust than its parent");
	},
	LIVE_CHILD_TIMEOUT_MS,
);

const DEFAULTS: readonly DefaultProjectTrust[] = ["ask", "always", "never"];

function* trustCorpus(): Generator<ChildFolderTrust> {
	for (const parentTrusted of [false, true])
		for (const launchWorktree of [false, true])
			for (const insideParent of [false, true])
				for (const childEntry of [
					null,
					{ path: "/w", decision: true },
					{ path: "/w", decision: false },
					{ path: "/w/child", decision: true },
					{ path: "/w/child", decision: false },
				])
					for (const childHasTrustInputs of [false, true])
						for (const defaultProjectTrust of DEFAULTS)
							yield {
								parentTrusted,
								launchWorktree,
								insideParent,
								childEntry,
								childHasTrustInputs,
								defaultProjectTrust,
							};
}

test("the child folder trust rule holds its invariants over every combination of what it reads (#7003)", () => {
	let checked = 0;
	for (const input of trustCorpus()) {
		checked++;
		const trusted = input.parentTrusted && childKeepsParentTrust(input);
		const label = JSON.stringify(input);
		const outside = !input.launchWorktree && !input.insideParent;
		if (!input.parentTrusted) assert.equal(trusted, false, `a child never has more trust than its parent: ${label}`);
		if (input.launchWorktree)
			assert.equal(trusted, input.parentTrusted, `a launch worktree keeps the parent's trust: ${label}`);
		if (input.insideParent)
			assert.equal(trusted, input.parentTrusted, `the parent's folder tree keeps the parent's trust: ${label}`);
		if (outside && input.childEntry?.decision === false)
			assert.equal(trusted, false, `a saved "Do not trust" outside the parent's tree is honored: ${label}`);
		if (outside && input.childEntry === null && input.childHasTrustInputs && input.defaultProjectTrust !== "always")
			assert.equal(trusted, false, `a foreign folder with trust inputs is not trusted implicitly: ${label}`);
		if (input.parentTrusted && input.childEntry?.decision === true)
			assert.equal(trusted, true, `a folder saved as trusted is trusted: ${label}`);
		if (input.parentTrusted && !input.childHasTrustInputs && input.childEntry?.decision !== false)
			assert.equal(trusted, true, `a folder with nothing to gate is not refused: ${label}`);
	}
	assert.equal(checked, 2 * 2 * 2 * 5 * 2 * 3);
});

function tempRoot(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-child-folder-trust-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function withProjectResources(path: string): string {
	mkdirSync(join(path, ".atomic", "extensions"), { recursive: true });
	return path;
}

test("a child's folder settings follow the folder it works in, across links, look-alike names and saved decisions (#7003)", async () => {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const parent = withProjectResources(join(root, "app"));
	const lookAlike = withProjectResources(join(root, "app-evil"));
	const nested = withProjectResources(join(parent, "nested"));
	const distrustedNested = withProjectResources(join(parent, "distrusted"));
	const savedSibling = withProjectResources(join(root, "saved"));
	const plainSibling = join(root, "plain");
	mkdirSync(plainSibling);
	const linkIntoParent = join(root, "link-into-app");
	symlinkSync(nested, linkIntoParent, "dir");
	const linkOutOfParent = join(parent, "link-out");
	symlinkSync(lookAlike, linkOutOfParent, "dir");
	writeFileSync(
		join(agentDir, "trust.json"),
		JSON.stringify({ [distrustedNested]: false, [savedSibling]: true, [lookAlike]: false }),
	);
	const trustedParent = SettingsManager.inMemory();
	const untrustedParent = SettingsManager.inMemory();
	untrustedParent.setProjectTrusted(false);
	const alwaysParent = SettingsManager.inMemory({ defaultProjectTrust: "always" });

	const cases: ReadonlyArray<
		readonly [name: string, settings: SettingsManager, cwd: string, launchWorktree: boolean, kept: boolean]
	> = [
		["the parent's own folder", trustedParent, parent, false, true],
		["a folder inside the parent's", trustedParent, nested, false, true],
		["a link from outside into the parent's folder", trustedParent, linkIntoParent, false, true],
		["a link from inside to a look-alike sibling", trustedParent, linkOutOfParent, false, false],
		["a look-alike sibling saved as not trusted", trustedParent, lookAlike, false, false],
		[
			"a folder inside the parent's keeps its trust over a saved decision of its own",
			trustedParent,
			distrustedNested,
			false,
			true,
		],
		["a sibling saved as trusted", trustedParent, savedSibling, false, true],
		["a sibling with nothing to gate", trustedParent, plainSibling, false, true],
		["a launch worktree saved as not trusted", trustedParent, lookAlike, true, true],
		[
			"a foreign folder under defaultProjectTrust always",
			alwaysParent,
			withProjectResources(join(root, "new")),
			false,
			true,
		],
		["an untrusted parent's saved sibling", untrustedParent, savedSibling, false, true],
	];
	for (const [name, settings, cwd, launchWorktree, kept] of cases) {
		const result = await childFolderSettings({
			parentSettings: settings,
			parentCwd: parent,
			cwd,
			agentDir,
			launchWorktree,
		});
		assert.equal(result.settingsManager === settings, kept, name);
		assert.equal(result.projectTrustWarning === undefined, kept, name);
		if (!kept) {
			assert.equal(result.settingsManager.isProjectTrusted(), false, name);
			assert.equal(result.projectTrustWarning, `${cwd} is not trusted, so its project resources were not loaded`);
		}
	}
	assert.equal(untrustedParent.isProjectTrusted(), false, "an untrusted parent's child gets the untrusted settings");
});

test("a restored child in a worktree its launch made keeps the parent's trust, and one in a plain folder does not (#7003)", async () => {
	const cwd = tempRoot();
	const store = new MemorySessionStore();
	const parent = await SessionManager.create(store, cwd);
	const observed: Array<true | undefined> = [];
	for (const [index, worktree] of [
		[
			0,
			{
				repo: join(cwd, "missing-repository"),
				path: cwd,
				branch: "feature",
				baseCommit: "abc1234",
				syntheticPaths: [],
				named: true as const,
			},
		],
		[1, undefined],
	] as const) {
		const child = await SessionManager.create(store, cwd, { internal: true });
		await child.appendMessage({ role: "user", content: "launch", timestamp: 1 });
		const record: SubagentChildRecord = {
			version: 1,
			childId: `restored:${index}`,
			runId: "restored",
			index,
			agent: "worker",
			agentSource: "user",
			state: "running",
			cwd,
			owner: { kind: "session", sessionId: parent.getSessionId() },
			childSessionId: child.getSessionId(),
			...(worktree ? { worktree } : {}),
		};
		await parent.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record);
	}
	const pi = {
		events: { on: () => {}, off: () => {}, emit: () => {} },
		getSessionName: () => undefined,
		appendEntry: async (type: string, data?: unknown) => {
			await parent.appendCustomEntry(type, data as never);
		},
		sendMessage: () => {},
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd,
		hasUI: false,
		sessionManager: parent,
		modelRegistry: { getAvailable: () => [], getAll: () => [], find: () => undefined, hasConfiguredAuth: () => true },
		model: undefined,
	} as unknown as ExtensionContext;
	const deps: SubagentChildRestoreDeps = {
		pi,
		config: {},
		discoverAgents: async () => ({ agents: [worker] }),
		runtime: {
			runSync: async (_cwd, _agents, _agent, task, options) => {
				observed.push(options?.launchWorktree);
				return {
					agent: "worker",
					task,
					status: "ok",
					messages: [],
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
				};
			},
		},
	};

	for (const childId of ["restored:0", "restored:1"]) {
		const outcome = await restoreSubagentChild(deps, ctx, childId);
		assert.equal(outcome.kind, "restored", childId);
	}

	assert.deepEqual(observed, [true, undefined]);
});
