import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings } from "@bastani/atomic-tui";
import { afterEach, describe, test } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { TreeSelectorComponent } from "../src/modes/interactive/components/tree-selector.js";
import { UserMessageSelectorComponent } from "../src/modes/interactive/components/user-message-selector.js";
import { InteractiveModeBase } from "../src/modes/interactive/interactive-mode-base.js";
import "../src/modes/interactive/interactive-model-routing.js";
import "../src/modes/interactive/interactive-session-routing.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** A terminal UI over a two-prompt session whose earlier point has saved files, answering the offer with Restore. */
async function treeWithSavedFiles() {
	initTheme("dark", false);
	setKeybindings(new KeybindingsManager());
	const agentDir = mkdtempSync(join(tmpdir(), "atomic-tree-restore-agent-"));
	tempDirs.push(agentDir);
	const manager = await SessionManager.create(new MemorySessionStore(), "/project");
	const first = await manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const leaf = await manager.appendMessage({ role: "user", content: "second", timestamp: 2 });
	let selector!: TreeSelectorComponent;
	const moves: Array<{ readonly entryId: string; readonly options: unknown }> = [];
	const shown: string[] = [];
	const mode = {
		ensureDeferredStartupComplete: async () => {},
		sessionManager: manager,
		settingsManager: SettingsManager.inMemory({ branchSummary: { skipPrompt: true } }),
		session: {
			// Snapshots are off for this session's own lookups: the terminal UI stays where it is.
			_cwd: "/project",
			_storageAgentDir: agentDir,
			isStreaming: false,
			isCompacting: false,
			snapshots: {
				savedFilesAt: async () => ({
					generation: 3,
					snapshotId: "s3",
					savedAt: "2026-12-06T10:00:00.000Z",
					isCurrent: false,
				}),
			},
			navigateTree: async (entryId: string, options: unknown) => {
				moves.push({ entryId, options });
				return entryId === leaf
					? {
							cancelled: false,
							filesRestored: {
								status: "restored",
								generation: 3,
								previousGeneration: 7,
								differences: [],
								programs: [],
								ms: 1,
							},
						}
					: { cancelled: true };
			},
		},
		ui: { terminal: { rows: 24 }, requestRender() {} },
		defaultEditor: { onEscape: undefined },
		flushCompactionQueue: async () => {},
		showSelector(create: Parameters<InteractiveModeBase["showSelector"]>[0]) {
			const mounted = create(() => {});
			assert.ok(mounted.component instanceof TreeSelectorComponent);
			selector = mounted.component;
		},
		showExtensionSelector: async (_title: string, options: readonly string[]) => options[1],
		showError: (message: string) => shown.push(`error: ${message}`),
		showWarning: (message: string) => shown.push(`warning: ${message}`),
		showStatus: (message: string) => shown.push(`status: ${message}`),
	} as unknown as InteractiveModeBase;
	await InteractiveModeBase.prototype.showTreeSelector.call(mode);
	const choose = selector.getTreeList().onSelect as (entryId: string) => Promise<void>;
	return { first, leaf, choose, moves, shown };
}

describe("restoring a point's files from /tree", () => {
	test("at the point the conversation is at, the files are restored and the way back is a rollback", async () => {
		const { leaf, choose, moves, shown } = await treeWithSavedFiles();

		await choose(leaf);

		assert.deepEqual(moves, [{ entryId: leaf, options: { restoreFiles: true } }]);
		assert.equal(shown.length, 1, shown.join("\n"));
		assert.match(shown[0]!, /^status: Restored the files saved as version 3\./u);
		assert.match(
			shown[0]!,
			/quit Atomic, then run `.*atomic snapshots rollback --generation 7 --worktree .*project`/u,
		);
	});

	test("at an earlier point, the move asks for that point's files too", async () => {
		const { first, choose, moves } = await treeWithSavedFiles();

		await choose(first);

		assert.deepEqual(moves, [
			{ entryId: first, options: { summarize: false, customInstructions: undefined, restoreFiles: true } },
		]);
	});

	test("/fork from a point with saved files forks with them restored, and says how to get the files from before", async () => {
		initTheme("dark", false);
		setKeybindings(new KeybindingsManager());
		const agentDir = mkdtempSync(join(tmpdir(), "atomic-fork-restore-agent-"));
		tempDirs.push(agentDir);
		let selector!: UserMessageSelectorComponent;
		const forks: Array<{ readonly entryId: string; readonly options: unknown }> = [];
		const shown: string[] = [];
		const mode = {
			ensureDeferredStartupComplete: async () => {},
			session: {
				_cwd: "/project",
				_storageAgentDir: agentDir,
				sessionManager: undefined,
				getUserMessagesForForking: () => [{ entryId: "entry-1", text: "fork here" }],
				snapshots: {
					savedFilesAt: async () => ({
						generation: 3,
						snapshotId: "s3",
						savedAt: "2026-12-06T10:00:00.000Z",
						isCurrent: false,
					}),
				},
			},
			runtimeHost: {
				fork: async (entryId: string, options?: unknown) => {
					forks.push({ entryId, options });
					return {
						cancelled: false,
						selectedText: "fork here",
						filesRestored: {
							status: "restored",
							generation: 3,
							previousGeneration: 7,
							differences: [],
							programs: [],
							ms: 1,
						},
					};
				},
			},
			ui: { terminal: { rows: 24 }, requestRender() {} },
			showSelector(create: (done: () => void) => { component: unknown }) {
				const mounted = create(() => {});
				assert.ok(mounted.component instanceof UserMessageSelectorComponent);
				selector = mounted.component;
			},
			showExtensionSelector: async (_title: string, options: readonly string[]) => options[1],
			renderCurrentSessionState() {},
			editor: { setText() {} },
			showError: (message: string) => shown.push(`error: ${message}`),
			showWarning: (message: string) => shown.push(`warning: ${message}`),
			showStatus: (message: string) => shown.push(`status: ${message}`),
		} as unknown as InteractiveModeBase;

		await InteractiveModeBase.prototype.showUserMessageSelector.call(mode);
		await (selector.getMessageList().onSelect as (entryId: string) => Promise<void>)("entry-1");

		assert.deepEqual(forks, [{ entryId: "entry-1", options: { restoreFiles: true } }]);
		assert.equal(shown[0], "status: Forked to new session");
		assert.match(shown[1] ?? "", /^status: Restored the files saved as version 3\./u);
		assert.match(
			shown[1] ?? "",
			/saved as version 7 in the session you forked from; to go back to them, switch to it with \/resume/u,
		);
	});
});
