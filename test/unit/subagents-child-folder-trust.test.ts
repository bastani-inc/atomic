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
import { hasProjectTrustInputsAsync } from "../../packages/coding-agent/src/core/trust-manager.js";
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
	hasTrustInputsBelow,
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
		parentCwd: string = parent,
	) => {
		const base = env.options(runId);
		const stop = new AbortController();
		const run = runSingleInProcess(parentCwd, worker, "block until stopped", {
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
		agentDir,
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
			await until(() => fixture.mcpRequested(trusted) && fixture.env.faux.state.callCount >= 2, MCP_CONNECT_WAIT_MS);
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
			await until(() => fixture.mcpRequested(inside) && fixture.env.faux.state.callCount >= 2, MCP_CONNECT_WAIT_MS);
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
	"a subagent inside the parent's folder honors a subfolder saved as not trusted, and trust its parent has only for having nothing to gate does not flow down (#7003)",
	async () => {
		const fixture = await trustFixture();
		const vendored = fixture.folder(join(fixture.parent, "vendor", "third-party"), "vendored");
		const src = join(fixture.env.root, "src");
		const srcRepo = fixture.folder(join(src, "repo"), "src-repo");
		const srcSaved = fixture.folder(join(src, "saved"), "src-saved");
		fixture.saveTrust({ [vendored.path]: false, [srcSaved.path]: true });
		fixture.env.faux.setResponses(blockCalls(3));
		const srcSettings = SettingsManager.create(src, fixture.agentDir, { projectTrusted: true });

		const vendoredChild = await fixture.launch("vendored", vendored);
		const srcRepoChild = await fixture.launch("src-repo", srcRepo, {}, srcSettings, src);
		const srcSavedChild = await fixture.launch("src-saved", srcSaved, {}, srcSettings, src);
		let results: SingleResult[];
		try {
			await until(
				() => fixture.mcpRequested(srcSaved) && fixture.env.faux.state.callCount >= 3,
				MCP_CONNECT_WAIT_MS,
			);
		} finally {
			results = await Promise.all([vendoredChild.stop(), srcRepoChild.stop(), srcSavedChild.stop()]);
		}
		assert.equal(vendored.extensionLoaded(), false, "a subfolder saved as not trusted is not trusted");
		assert.equal(fixture.mcpRequested(vendored), false);
		assert.equal(srcRepo.extensionLoaded(), false, "a folder with nothing to gate passes no trust to its subfolders");
		assert.equal(fixture.mcpRequested(srcRepo), false);
		assert.equal(srcSaved.extensionLoaded(), true, "a subfolder saved as trusted is trusted");
		assert.deepEqual(
			results.map((result) => result.projectTrustWarning),
			[
				`${vendored.path} is not trusted, so its project resources were not loaded`,
				`${srcRepo.path} is not trusted, so its project resources were not loaded`,
				undefined,
			],
		);
	},
	LIVE_CHILD_TIMEOUT_MS,
);

test(
	"a subagent in a worktree runs with the trust of the folder the worktree was made from, wherever the worktree is (#7003)",
	async () => {
		const fixture = await trustFixture();
		const fromParent = fixture.folder(join(fixture.env.root, "worktrees", "feature"), "worktree");
		const foreignSource = join(fixture.env.root, "foreign");
		mkdirSync(foreignSource);
		const fromForeign = fixture.folder(join(fixture.env.root, "worktrees", "foreign"), "foreign-worktree");
		fixture.saveTrust({ [join(fixture.env.root, "worktrees")]: false, [foreignSource]: false });
		fixture.env.faux.setResponses(blockCalls(2));

		const parentChild = await fixture.launch("parent-worktree", fromParent, { worktreeSource: fixture.parent });
		const foreignChild = await fixture.launch("foreign-worktree", fromForeign, { worktreeSource: foreignSource });
		let results: SingleResult[];
		try {
			await until(
				() => fixture.mcpRequested(fromParent) && fixture.env.faux.state.callCount >= 2,
				MCP_CONNECT_WAIT_MS,
			);
		} finally {
			results = await Promise.all([parentChild.stop(), foreignChild.stop()]);
		}
		assert.equal(fromParent.extensionLoaded(), true, "a worktree of the parent's folder keeps its trust");
		assert.equal(results[0]!.projectTrustWarning, undefined);
		assert.equal(fromForeign.extensionLoaded(), false, "a worktree of a folder saved as not trusted is not trusted");
		assert.equal(fixture.mcpRequested(fromForeign), false);
		assert.equal(
			results[1]!.projectTrustWarning,
			`${fromForeign.path} is a worktree of ${foreignSource}, which is not trusted, so its project resources were not loaded`,
		);
	},
	LIVE_CHILD_TIMEOUT_MS,
);

test(
	"a subagent of an untrusted parent stays untrusted in the parent's folder and in a worktree made from it (#7003)",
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
				.launch("untrusted-worktree", worktree, { worktreeSource: fixture.parent }, untrustedParent)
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
		for (const insideParent of [false, true])
			for (const childEntry of [null, { path: "/w", decision: true }, { path: "/w", decision: false }])
				for (const childEntryBelowParent of childEntry === null ? [false] : [false, true])
					for (const childHasTrustInputs of [false, true])
						for (const parentHasTrustInputs of [false, true])
							for (const defaultProjectTrust of DEFAULTS)
								yield {
									parentTrusted,
									insideParent,
									childEntry,
									childEntryBelowParent,
									childHasTrustInputs,
									parentHasTrustInputs,
									defaultProjectTrust,
								};
}

test("the child folder trust rule holds its invariants over every combination of what it reads (#7003)", () => {
	let checked = 0;
	for (const input of trustCorpus()) {
		checked++;
		const trusted = input.parentTrusted && childKeepsParentTrust(input);
		const label = JSON.stringify(input);
		const inside = input.insideParent;
		const entry = input.childEntry;
		const ownEntry = entry !== null && (!inside || input.childEntryBelowParent);
		const parentDecided = entry !== null || input.parentHasTrustInputs || input.defaultProjectTrust === "always";
		if (!input.parentTrusted) assert.equal(trusted, false, `a child never has more trust than its parent: ${label}`);
		if (!input.parentTrusted) continue;
		if (ownEntry) assert.equal(trusted, entry.decision, `the folder's own saved decision is honored: ${label}`);
		if (inside && entry !== null && !input.childEntryBelowParent)
			assert.equal(trusted, true, `a decision that covers the parent's folder covers its subfolders: ${label}`);
		if (inside && entry === null && parentDecided)
			assert.equal(trusted, true, `an actual decision for the parent's folder flows into its subfolders: ${label}`);
		if (inside && entry === null && !parentDecided && input.childHasTrustInputs)
			assert.equal(
				trusted,
				false,
				`trust the parent has only for having nothing to gate does not flow down: ${label}`,
			);
		if (!inside && entry === null && input.childHasTrustInputs && input.defaultProjectTrust !== "always")
			assert.equal(trusted, false, `a foreign folder with trust inputs is not trusted implicitly: ${label}`);
		if (!ownEntry && (!input.childHasTrustInputs || input.defaultProjectTrust === "always"))
			assert.equal(trusted, true, `a folder with nothing to gate, or under "always", is not refused: ${label}`);
	}
	assert.equal(checked, 2 * 2 * (1 + 2 + 2) * 2 * 2 * 3);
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

test("a child's folder settings follow the folder it works in, across links, look-alike names, saved decisions and worktree sources (#7003)", async () => {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const parent = withProjectResources(join(root, "app"));
	const lookAlike = withProjectResources(join(root, "app-evil"));
	const nested = withProjectResources(join(parent, "nested"));
	const vendored = withProjectResources(join(parent, "vendor", "third-party"));
	const vendoredDeeper = withProjectResources(join(vendored, "packages", "lib"));
	const vendoredTrusted = withProjectResources(join(vendored, "packages", "reviewed"));
	const savedSibling = withProjectResources(join(root, "saved"));
	const plainSibling = join(root, "plain");
	mkdirSync(plainSibling);
	const src = join(root, "src");
	const srcRepo = withProjectResources(join(src, "repo"));
	const srcPlain = join(src, "plain");
	mkdirSync(srcPlain, { recursive: true });
	const srcSaved = withProjectResources(join(src, "saved"));
	const worktree = withProjectResources(join(root, "worktrees", "feature"));
	const linkIntoParent = join(root, "link-into-app");
	symlinkSync(nested, linkIntoParent, "dir");
	const linkOutOfParent = join(parent, "link-out");
	symlinkSync(lookAlike, linkOutOfParent, "dir");
	writeFileSync(
		join(agentDir, "trust.json"),
		JSON.stringify({
			[vendored]: false,
			[vendoredTrusted]: true,
			[savedSibling]: true,
			[lookAlike]: false,
			[srcSaved]: true,
			[join(root, "worktrees")]: false,
		}),
	);
	const trustedParent = SettingsManager.inMemory();
	const untrustedParent = SettingsManager.inMemory();
	untrustedParent.setProjectTrusted(false);
	const alwaysParent = SettingsManager.inMemory({ defaultProjectTrust: "always" });

	const cases: ReadonlyArray<{
		readonly name: string;
		readonly cwd: string;
		readonly kept: boolean;
		readonly settings?: SettingsManager;
		readonly parentCwd?: string;
		readonly worktreeSource?: string;
	}> = [
		{ name: "the parent's own folder", cwd: parent, kept: true },
		{ name: "a folder inside the parent's", cwd: nested, kept: true },
		{ name: "a link from outside into the parent's folder", cwd: linkIntoParent, kept: true },
		{ name: "a link from inside to a look-alike sibling", cwd: linkOutOfParent, kept: false },
		{ name: "a look-alike sibling saved as not trusted", cwd: lookAlike, kept: false },
		{ name: "a subfolder of the parent's saved as not trusted", cwd: vendored, kept: false },
		{ name: "a folder below a subfolder saved as not trusted", cwd: vendoredDeeper, kept: false },
		{ name: "a folder saved as trusted below one saved as not trusted", cwd: vendoredTrusted, kept: true },
		{ name: "a sibling saved as trusted", cwd: savedSibling, kept: true },
		{ name: "a sibling with nothing to gate", cwd: plainSibling, kept: true },
		{
			name: "a subfolder with project resources of a parent trusted only for having nothing to gate",
			parentCwd: src,
			cwd: srcRepo,
			kept: false,
		},
		{
			name: "a subfolder with nothing to gate of a parent trusted only for having nothing to gate",
			parentCwd: src,
			cwd: srcPlain,
			kept: true,
		},
		{
			name: "a subfolder saved as trusted of a parent trusted only for having nothing to gate",
			parentCwd: src,
			cwd: srcSaved,
			kept: true,
		},
		{
			name: "a subfolder with project resources under defaultProjectTrust always",
			settings: alwaysParent,
			parentCwd: src,
			cwd: srcRepo,
			kept: true,
		},
		{
			name: "a worktree made from the parent's folder, where worktrees are saved as not trusted",
			cwd: worktree,
			worktreeSource: parent,
			kept: true,
		},
		{ name: "a worktree made from a folder inside the parent's", cwd: worktree, worktreeSource: nested, kept: true },
		{
			name: "a worktree made from a folder saved as not trusted",
			cwd: worktree,
			worktreeSource: lookAlike,
			kept: false,
		},
		{
			name: "a worktree made from a folder saved as trusted",
			cwd: worktree,
			worktreeSource: savedSibling,
			kept: true,
		},
		{
			name: "a worktree made from a subfolder of the parent's saved as not trusted",
			cwd: worktree,
			worktreeSource: vendored,
			kept: false,
		},
		{
			name: "a foreign folder under defaultProjectTrust always",
			settings: alwaysParent,
			cwd: withProjectResources(join(root, "new")),
			kept: true,
		},
		{ name: "an untrusted parent's saved sibling", settings: untrustedParent, cwd: savedSibling, kept: true },
	];
	for (const { name, cwd, kept, settings = trustedParent, parentCwd = parent, worktreeSource } of cases) {
		const result = await childFolderSettings({ parentSettings: settings, parentCwd, cwd, agentDir, worktreeSource });
		assert.equal(result.settingsManager === settings, kept, name);
		assert.equal(result.projectTrustWarning === undefined, kept, name);
		if (!kept) {
			assert.equal(result.settingsManager.isProjectTrusted(), false, name);
			assert.equal(
				result.projectTrustWarning,
				worktreeSource === undefined
					? `${cwd} is not trusted, so its project resources were not loaded`
					: `${cwd} is a worktree of ${worktreeSource}, which is not trusted, so its project resources were not loaded`,
				name,
			);
		}
	}
	assert.equal(untrustedParent.isProjectTrusted(), false, "an untrusted parent's child gets the untrusted settings");
});

test("a folder below one with no trust inputs has trust inputs exactly when a session started in it would (#7003)", async () => {
	const layouts: ReadonlyArray<readonly [name: string, paths: readonly string[], expected: boolean]> = [
		["nothing", [], false],
		["extensions in the folder's own config dir", ["a/b/.atomic/extensions/"], true],
		["settings in the nearest config dir above it", ["a/.atomic/settings.json"], true],
		["only extensions in the nearest config dir above it", ["a/.atomic/extensions/"], false],
		["a context file above it", ["a/AGENTS.md"], true],
		["a context file in it", ["a/b/CLAUDE.md"], true],
		["project skills above it", ["a/.agents/skills/"], true],
		["a legacy agents dir above it", ["a/.agents/"], true],
		["inert state in its config dir", ["a/b/.atomic/todos/"], false],
		["the home folder's own skills, with home above it", ["a/.agents/skills/", "home:a"], false],
	];
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	const restoreHome = () => {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previousUserProfile;
	};
	cleanups.push(restoreHome);
	for (const [name, paths, expected] of layouts) {
		const root = tempRoot();
		const cwd = join(root, "a", "b");
		mkdirSync(cwd, { recursive: true });
		restoreHome();
		const home = paths.find((path) => path.startsWith("home:"));
		if (home) {
			process.env.HOME = join(root, home.slice("home:".length));
			process.env.USERPROFILE = process.env.HOME;
		}
		for (const path of paths.filter((entry) => !entry.startsWith("home:"))) {
			if (path.endsWith("/")) mkdirSync(join(root, path), { recursive: true });
			else {
				mkdirSync(join(root, path, ".."), { recursive: true });
				writeFileSync(join(root, path), "{}\n");
			}
		}
		assert.equal(await hasTrustInputsBelow(root, cwd), expected, name);
		assert.equal(await hasProjectTrustInputsAsync(cwd), expected, `a session there agrees: ${name}`);
	}
});

test("a restored child in a worktree is judged by the folder its worktree was made from, and one in a plain folder by its own (#7003)", async () => {
	const cwd = tempRoot();
	const store = new MemorySessionStore();
	const parent = await SessionManager.create(store, cwd);
	const observed: Array<string | undefined> = [];
	const recorded = {
		repo: join(cwd, "missing-repository"),
		path: cwd,
		branch: "feature",
		baseCommit: "abc1234",
		syntheticPaths: [],
		named: true as const,
	};
	for (const [index, worktree] of [
		[0, { ...recorded, source: join(cwd, "source") }],
		[1, recorded],
		[2, undefined],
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
				observed.push(options?.worktreeSource);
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

	for (const childId of ["restored:0", "restored:1", "restored:2"]) {
		const outcome = await restoreSubagentChild(deps, ctx, childId);
		assert.equal(outcome.kind, "restored", childId);
	}

	assert.deepEqual(observed, [join(cwd, "source"), join(cwd, "missing-repository"), undefined]);
});
