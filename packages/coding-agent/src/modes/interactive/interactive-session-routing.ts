import { dirname } from "node:path";
import type { Focusable } from "@bastani/atomic-tui";
import {
	interruptedRestoreChoicesText,
	type RestoreFilesAfter,
	restoreFilesResultText,
	sessionSnapshotWorktree,
} from "../../core/agent-session-snapshots.js";
import type { FilesRestoreError } from "../../core/agent-session-tree.ts";
import { isResumeFailure } from "../../core/resume/failure.ts";
import { acquireLiveSessionClaim } from "../../core/session-claims.js";
import type { SessionInfo } from "../../core/session-manager.ts";
import { SessionAlreadyOpenError } from "../../core/session-manager-errors.js";
import { createSessionId } from "../../core/session-manager-validation.ts";
import { sessionStoreReady } from "../../core/session-store-binding.ts";
import { commandInFolder, quoteShellWord, type RestoreFilesReport } from "../../core/snapshots/index.js";
import { canonicalizePathAsync } from "../../utils/paths.ts";
import { loadOnDemand } from "../../utils/updated-install.ts";
import { leaveWorktreeFolder, returnToWorktreeFolder } from "../interactive-engine/engine-folder.ts";
import { runsInteractiveEngine, withHostProjectTrustPrompt } from "../interactive-engine/extension-ui-bridge.ts";
import { promptHandle } from "./agent-view/agent-drafts.ts";
import { mountIdleStatus } from "./components/idle-status.ts";
import { awaitFirstContent } from "./components/prompt-slot.ts";
import { InteractiveModeBase } from "./interactive-mode-base.ts";
import {
	APP_NAME,
	type Component,
	type ExtensionCommandContext,
	getProjectTrustPathAsync,
	hasTrustRequiringProjectResourcesAsync,
	keyTextHint,
	Loader,
	MissingSessionCwdError,
	ProjectTrustStore,
	SessionManager,
	SessionSelectorComponent,
	Spacer,
	TreeSelectorComponent,
	TrustSelectorComponent,
	theme,
} from "./interactive-mode-deps.ts";
import type { MissingCwdForkSource } from "./interactive-mode-surface.ts";
import { showQueueRestoreFailure } from "./interactive-queueing.ts";
import { clearChatForRerender } from "./interactive-render-chat.ts";
import { onPreliminaryCatalogWithdrawn } from "./interactive-startup-trust.ts";
import { setSummaryCancellable } from "./interactive-summarization-retry-events.ts";
import { resolveResumeTarget } from "./resume-catalog.ts";
import { screenHoldOf } from "./screen-hold.ts";
import { withSessionLoading } from "./session-loading.js";
import { showSessionNotices } from "./session-notices.ts";

/**
 * Offers once to restore the files saved at the point a move to `entryId` lands on, when they differ from the current
 * ones. Keeping the current files is the default and what Esc chooses.
 */
export async function askToRestoreFiles(mode: InteractiveModeBase, entryId: string): Promise<boolean> {
	const saved = await mode.session.snapshots?.savedFilesAt?.(entryId).catch(() => undefined);
	if (saved === undefined || saved.isCurrent) return false;
	const restore = `Restore files (version ${saved.generation}, saved ${new Date(saved.savedAt).toLocaleString()})`;
	const choice = await mode.showExtensionSelector(
		"Restore the files from this point? Stop dev servers and watchers in the worktree first. Atomic saves your current files before it restores, so you can go back to them.",
		["Keep current files", restore],
	);
	return choice === restore;
}

/** Says what restoring the files with a move did, when it was asked for. */
export function showFilesRestoreOutcome(
	mode: InteractiveModeBase,
	result: { readonly filesRestored?: RestoreFilesReport; readonly filesRestoreError?: FilesRestoreError },
	after: RestoreFilesAfter = "move",
): void {
	if (result.filesRestored !== undefined) {
		const text = restoreFilesResultText(result.filesRestored, after);
		if (result.filesRestored.status === "restored-with-differences") mode.showWarning(text);
		else mode.showStatus(text);
	} else if (result.filesRestoreError !== undefined) {
		const { message, previousGeneration } = result.filesRestoreError;
		mode.showError(
			previousGeneration === undefined
				? `The files weren't restored: ${message.replace(/\.?$/u, ".")} To try again, open /tree, select the point you went to, and choose Restore files.`
				: `Restoring the files stopped part way: ${message.replace(/\.?$/u, ".")} Some files are from the restored version and some from before. ${interruptedRestoreChoicesText(previousGeneration, after)}`,
		);
	}
}

/**
 * Whether a move's result carries a restore of files that failed because the worktree isn't mounted (`not-mounted`):
 * its message already says so and how to mount it again. Any other failure says nothing about the mount.
 */
function failedForNotMounted(result: unknown): boolean {
	return (
		typeof result === "object" &&
		result !== null &&
		(result as FilesRestoreOutcome).filesRestoreError?.code === "not-mounted"
	);
}

interface FilesRestoreOutcome {
	readonly filesRestoreError?: FilesRestoreError;
}

/**
 * Runs `restore`, a move that restores files, with the terminal UI out of the worktree while the restore's saves detach
 * it (macOS and Windows): it stops watching git there and, when an engine runs the session, leaves the folder, since
 * either keeps Windows from detaching it. Afterwards it checks that the worktree is mounted again and goes back in;
 * when it isn't, it stays out and gives the command that mounts it, unless the restore failed with `not-mounted`,
 * whose message says that already.
 */
export async function outsideWorktreeWhileRestoring<T>(
	mode: InteractiveModeBase,
	restore: () => Promise<T>,
): Promise<T> {
	const worktree = await sessionSnapshotWorktree(mode.session);
	if (worktree?.saveMayDetach !== true) return await restore();
	mode.footerDataProvider.pauseGitWatching();
	let left = false;
	let result: T | undefined;
	try {
		// A session in this process moves it out of the folder for each save itself; an engine's host leaves on its own.
		left = runsInteractiveEngine(mode.runtimeHost) && leaveWorktreeFolder(worktree);
		result = await restore();
		return result;
	} finally {
		const mounted = left
			? (await returnToWorktreeFolder({ checkMount: true })) === "back"
			: await worktree.showsWorktreeImage().catch(() => false);
		if (mounted) {
			mode.footerDataProvider.resumeGitWatching();
		} else if (!failedForNotMounted(result)) {
			const mountAgain = commandInFolder(
				dirname(worktree.folder),
				`atomic snapshots restore --chain ${quoteShellWord(worktree.chain)} --into ${quoteShellWord(worktree.folder)}`,
			);
			mode.showWarning(
				`Atomic can't confirm that the worktree at "${worktree.folder}" is mounted again after restoring files. To mount it again, quit Atomic and run \`${mountAgain}\`.`,
			);
		}
	}
}

InteractiveModeBase.prototype.handleCloneCommand = async function (this: InteractiveModeBase): Promise<void> {
	// The prompt the command was typed in: a subagent's, when the clone was asked for from its view.
	const prompt = promptHandle(this, "viewed");
	await this.ensureDeferredStartupComplete();
	const leafId = this.sessionManager.getLeafId();
	if (!leafId) {
		this.showStatus("Nothing to clone yet");
		return;
	}

	try {
		const result = await withSessionLoading(this, "Cloning session", () =>
			this.runtimeHost.fork(leafId, { position: "at" }),
		);
		if (result.cancelled) {
			this.ui.requestRender();
			return;
		}

		this.renderCurrentSessionState();
		prompt.setText("");
		this.showStatus("Cloned to new session");
	} catch (error: unknown) {
		this.showError(error instanceof Error ? error.message : String(error));
	}
};

InteractiveModeBase.prototype.maybeSaveImplicitProjectTrustAfterReload = async function (
	this: InteractiveModeBase,
): Promise<boolean> {
	const cwd = this.sessionManager.getCwd();
	if (this.autoTrustOnReloadCwd !== cwd) {
		return false;
	}
	if (!this.settingsManager.isProjectTrusted() || !(await hasTrustRequiringProjectResourcesAsync(cwd))) {
		return false;
	}

	const trustStore = new ProjectTrustStore(this.runtimeHost.services.agentDir);
	try {
		if ((await trustStore.getAsync(cwd)) !== null) {
			this.autoTrustOnReloadCwd = undefined;
			return false;
		}
		await trustStore.setAsync(cwd, true);
		this.autoTrustOnReloadCwd = undefined;
		return true;
	} catch (error) {
		this.showWarning(
			`Could not save project trust after reload: ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
};

InteractiveModeBase.prototype.showTrustSelector = async function (this: InteractiveModeBase): Promise<void> {
	const cwd = this.sessionManager.getCwd();
	const trustStore = new ProjectTrustStore(this.runtimeHost.services.agentDir);
	const trustData = Promise.all([trustStore.getEntryAsync(cwd), getProjectTrustPathAsync(cwd)]);
	await withHostProjectTrustPrompt(
		this.runtimeHost,
		"select",
		"Project trust",
		() =>
			new Promise<void>((resolve, reject) => {
				this.showSelector((done) => {
					const heldInput: string[] = [];
					let selector: TrustSelectorComponent | undefined;
					let focused = false;
					let closed = false;
					const view: Component & Focusable = {
						capturesViewportInput: true,
						get focused() {
							return focused;
						},
						set focused(value: boolean) {
							focused = value;
							if (selector) selector.focused = value;
						},
						render: (width) => selector?.render(width) ?? [],
						invalidate: () => selector?.invalidate(),
						handleInput: (data) => {
							if (selector) selector.handleInput(data);
							else heldInput.push(data);
						},
						handleMouse: (event) => selector?.handleMouse(event),
					};
					// Until the saved decision is read the view draws nothing: the prompt's slot keeps its rows meanwhile. A key
					// pressed since the view opened shows it live, as a key does with any held part of the screen.
					const screen = screenHoldOf(this);
					const keysAtOpen = screen.keyPresses;
					awaitFirstContent(view, () => selector === undefined && screen.keyPresses === keysAtOpen);
					trustData.then(
						([savedDecision, trustPath]) => {
							if (closed) return;
							const shown = new TrustSelectorComponent({
								cwd,
								trustPath,
								savedDecision,
								projectTrusted: this.settingsManager.isProjectTrusted(),
								onSelect: (selection) => {
									trustStore.setManyAsync(selection.updates).then(
										() => {
											done();
											this.showStatus(
												`Saved trust decision: ${selection.trusted ? "trusted" : "untrusted"}. Restart ${APP_NAME} for this to take effect.`,
											);
										},
										(error: unknown) => {
											shown.selector.retrySelection();
											this.showError(error instanceof Error ? error.message : String(error));
										},
									);
								},
								onCancel: () => {
									done();
									this.ui.requestRender();
								},
							});
							shown.focused = focused;
							selector = shown;
							for (const data of heldInput.splice(0)) {
								if (closed) break;
								shown.handleInput(data);
							}
							this.ui.requestRender();
						},
						(error: unknown) => {
							reject(error);
							done();
						},
					);
					return {
						component: view,
						focus: view,
						dispose: () => {
							closed = true;
							resolve();
						},
					};
				});
			}),
	).catch((error: Error) => this.showError(error.message));
};

InteractiveModeBase.prototype.showTreeSelector = async function (
	this: InteractiveModeBase,
	initialSelectedId?: string,
): Promise<void> {
	await this.ensureDeferredStartupComplete();
	// The navigation's text is for main's prompt, also when the tree was opened from a subagent's view.
	const mainPrompt = promptHandle(this, "main");
	const archived =
		this.sessionManager.hasFullHistory?.() === false
			? await loadOnDemand("/tree", async () =>
					(await import("./components/stored-tree-view.js")).StoredTreeView.open(this.sessionManager),
				)
			: undefined;
	const tree = archived?.tree ?? this.sessionManager.getTree();
	const realLeafId = archived ? archived.leaf : this.sessionManager.getLeafId();
	if (archived) {
		archived.view.onUpdate = () => this.ui.requestRender();
		archived.view.onError = (error) => this.showError(error.message);
	}
	const initialFilterMode = this.settingsManager.getTreeFilterMode();

	if (tree.length === 0) {
		this.showStatus("No entries in session");
		return;
	}

	this.showSelector((done) => {
		const selector = new TreeSelectorComponent(
			tree,
			realLeafId,
			this.ui.terminal.rows,
			async (entryId) => {
				// Compare against the live leaf: a response that was streaming while the
				// selector was open may have advanced it past the captured value.
				if (entryId === this.sessionManager.getLeafId()) {
					done();
					// The files can differ from this point's saved ones only after a restore of them was refused or stopped.
					if (!(await askToRestoreFiles(this, entryId))) {
						this.showStatus("Already at this point");
						return;
					}
					try {
						const result = await outsideWorktreeWhileRestoring(this, () =>
							this.session.navigateTree(entryId, { restoreFiles: true }),
						);
						showFilesRestoreOutcome(this, result, { here: this.sessionManager.getCwd() });
					} catch (error) {
						this.showError(error instanceof Error ? error.message : String(error));
					}
					return;
				}

				// Ask about summarization
				done(); // Close selector first

				// Loop until user makes a complete choice or cancels to tree
				let wantsSummary = false;
				let customInstructions: string | undefined;

				// Check if we should skip the prompt (user preference to always default to no summary)
				if (!this.settingsManager.getBranchSummarySkipPrompt()) {
					while (true) {
						const summaryChoice = await this.showExtensionSelector("Summarize branch?", [
							"No summary",
							"Summarize",
							"Summarize with custom prompt",
						]);

						if (summaryChoice === undefined) {
							// User pressed escape - re-show tree selector with same selection
							this.showTreeSelector(entryId);
							return;
						}

						wantsSummary = summaryChoice !== "No summary";

						if (summaryChoice === "Summarize with custom prompt") {
							customInstructions = await this.showExtensionEditor("Custom summarization instructions");
							if (customInstructions === undefined) {
								// User cancelled - loop back to summary selector
								continue;
							}
						}

						// User made a complete choice
						break;
					}
				}

				const restoreFiles = await askToRestoreFiles(this, entryId);

				if (this.session.isStreaming) {
					// The clear goes out before the abort. The editor fills when the session answers, so a clear that
					// stalls or fails cannot hold up the abort.
					void this.restoreQueuedMessagesToEditor().catch((error: unknown) =>
						showQueueRestoreFailure(this, error),
					);
					await this.session.abort();
				}
				if (this.session.isCompacting) {
					this.showError(
						"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
					);
					return;
				}

				// Set up escape handler and loader if summarizing
				let summaryLoader: Loader | undefined;
				const originalOnEscape = this.defaultEditor.onEscape;

				if (wantsSummary) {
					this.defaultEditor.onEscape = () => {
						this.session.abortBranchSummary();
					};
					setSummaryCancellable(this, true);
					this.chatContainer.addChild(new Spacer(1));
					summaryLoader = new Loader(
						this.ui,
						(spinner) => theme.fg("accent", spinner),
						(text) => theme.fg("muted", text),
						`Summarizing branch... (${keyTextHint("app.interrupt", "Cancel")})`,
					);
					this.statusContainer.addChild(summaryLoader);
					this.ui.requestRender();
				}

				try {
					await this.ensureDeferredStartupComplete();
					const move = () =>
						this.session.navigateTree(entryId, {
							summarize: wantsSummary,
							customInstructions,
							...(restoreFiles ? { restoreFiles } : {}),
						});
					const result = restoreFiles ? await outsideWorktreeWhileRestoring(this, move) : await move();

					if (result.aborted) {
						// Summarization aborted - re-show tree selector with same selection
						this.showStatus("Branch summarization cancelled");
						this.showTreeSelector(entryId);
						return;
					}
					if (result.cancelled) {
						this.showStatus("Navigation cancelled");
						return;
					}

					// Update UI
					clearChatForRerender(this);
					this.renderInitialMessages();
					if (result.editorText && !mainPrompt.getText().trim()) {
						mainPrompt.setText(result.editorText);
					}
					this.showStatus("Navigated to selected point");
					showFilesRestoreOutcome(this, result);
				} catch (error) {
					this.showError(error instanceof Error ? error.message : String(error));
				} finally {
					if (summaryLoader) {
						summaryLoader.stop();
						this.statusContainer.clear();
						mountIdleStatus(this.statusContainer, this.settingsManager.getClearOnShrink());
					}
					setSummaryCancellable(this, false);
					this.defaultEditor.onEscape = originalOnEscape;
					// A cancelled tree move leaves the original branch ready for messages held by the editor.
					if (!this.compactionActive) void this.flushCompactionQueue({ willRetry: false });
				}
			},
			() => {
				done();
				this.ui.requestRender();
			},
			async (entryId, label) => {
				await this.sessionManager.appendLabelChange(entryId, label);
			},
			initialSelectedId,
			initialFilterMode,
			archived?.view,
		);
		selector.onLabelError = (error) => this.showError(error.message);
		selector.onLabelUpdate = () => this.ui.requestRender();
		const dispose = onPreliminaryCatalogWithdrawn(this, () => {
			selector.getTreeList().updateInitialFilter(this.settingsManager.getTreeFilterMode());
			this.ui.requestRender();
		});
		return {
			component: selector,
			focus: selector,
			dispose: () => {
				archived?.view.dispose();
				dispose?.();
			},
		};
	});
};

InteractiveModeBase.prototype.showSessionSelector = function (this: InteractiveModeBase): void {
	this.showSelector((done) => {
		const selector = new SessionSelectorComponent(
			async (onProgress) => {
				await sessionStoreReady(this.sessionManager);
				return SessionManager.list(this.sessionManager.getCwd(), this.sessionManager.getSessionStore(), onProgress);
			},
			async (onProgress) => {
				await sessionStoreReady(this.sessionManager);
				return SessionManager.listAll(this.sessionManager.getSessionStore(), onProgress);
			},
			async (selected) => {
				done();
				await resumeCatalogSelection(this, selected);
			},
			() => {
				done();
				this.ui.requestRender();
			},
			() => {
				done();
				void this.shutdown();
			},
			() => this.ui.requestRender(),
			{
				variant: "mixed",
				title: "Resume",
				deleteSession:
					this.sessionManager.getSessionStore().descriptor.adapter === "jsonl"
						? undefined
						: (id) => this.sessionManager.deleteSession(id),
				renameSession: async (selected, nextName) => {
					const next = (nextName ?? "").trim();
					if (!next) return;
					const store = this.sessionManager.getSessionStore();
					const directory = store.descriptor.adapter === "jsonl" ? dirname(selected.path) : undefined;
					if (
						selected.id === this.sessionManager.getSessionId() &&
						(directory === undefined ||
							(await canonicalizePathAsync(directory)) ===
								(await canonicalizePathAsync(this.sessionManager.getSessionDir())))
					) {
						await this.session.setSessionName(next);
					} else {
						const mgr = await this.sessionManager.openSessionById(selected.id, undefined, directory, {
							history: "tail",
						});
						try {
							await mgr.appendSessionInfo(next);
						} finally {
							if (mgr.getSessionStore() !== store) await mgr.getSessionStore().close();
						}
					}
				},
				showRenameHint: true,
				keybindings: this.keybindings,
			},

			{ id: this.sessionManager.getSessionId(), directory: this.sessionManager.getSessionDir() },
		);
		awaitFirstContent(selector, () => selector.awaitingFirstContent());
		return {
			component: selector,
			focus: selector,
			dispose: () => selector.dispose(),
		};
	});
};

async function resumeCatalogSelection(mode: InteractiveModeBase, selected: SessionInfo): Promise<void> {
	const directory =
		mode.sessionManager.getSessionStore().descriptor.adapter === "jsonl" ? dirname(selected.path) : undefined;
	await mode.handleResumeSession(selected.id, undefined, directory);
}

InteractiveModeBase.prototype.handleResumeTarget = async function (
	this: InteractiveModeBase,
	target: string,
): Promise<void> {
	if (/\s/.test(target) || target.startsWith("-")) {
		this.showError("Usage: /resume [session-id].");
		return;
	}
	try {
		const sessions = await withSessionLoading(this, "Finding session", async () => {
			await sessionStoreReady(this.sessionManager);
			return SessionManager.listAll(this.sessionManager.getSessionStore());
		});
		const resolution = resolveResumeTarget(target, sessions);
		if (resolution.kind === "session") {
			await resumeCatalogSelection(this, resolution.session);
		} else if (resolution.kind === "ambiguous") {
			this.showError(
				`Resume id "${target}" is ambiguous: ${resolution.matches.map((entry) => `session ${entry.id}`).join(", ")}. Use /resume to choose an entry, or provide a unique full id.`,
			);
		} else {
			this.showError(
				`No session matches "${target}". Use /resume to choose an entry, or provide a full id or unique 8-character hexadecimal prefix.`,
			);
		}
	} catch (error) {
		this.showError(error instanceof Error ? error.message : String(error));
	}
};

InteractiveModeBase.prototype.handleResumeSession = async function (
	this: InteractiveModeBase,
	sessionId: string,
	options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
	sessionDirectory?: string,
): Promise<{ cancelled: boolean }> {
	await this.ensureDeferredStartupComplete();
	InteractiveModeBase.prototype.clearWorkingLoader.call(this);
	mountIdleStatus(this.statusContainer, this.settingsManager.getClearOnShrink());
	try {
		const result = await withSessionLoading(this, "Loading session", (onProgress) =>
			this.runtimeHost.switchSession(sessionId, {
				withSession: options?.withSession,
				sessionDirectory,
				projectTrustContextFactory: (cwd) => this.createProjectTrustContext(cwd),
				history: "tail",
				onProgress,
			}),
		);
		if (result.cancelled) {
			return result;
		}
		this.renderCurrentSessionState();
		if (this.firstRunNoticeVisible) {
			this.clearFirstRunOnboardingUi();
		}
		this.showStatus("Resumed session");
		showSessionNotices(this, [...this.runtimeHost.takeResumeNotices()]);
		this.startSessionRecovery("resume");
		return result;
	} catch (error: unknown) {
		if (isResumeFailure(error)) {
			this.showError(error.message);
			return { cancelled: true };
		}
		if (error instanceof MissingSessionCwdError) {
			switch (await this.promptForMissingSessionCwd(error)) {
				case "continue": {
					const result = await withSessionLoading(this, "Loading session", (onProgress) =>
						this.runtimeHost.switchSession(sessionId, {
							cwdOverride: error.issue.fallbackCwd,
							sessionDirectory,
							withSession: options?.withSession,
							projectTrustContextFactory: (cwd) => this.createProjectTrustContext(cwd),
							history: "tail",
							onProgress,
						}),
					).catch((failure: unknown) => {
						if (!(failure instanceof SessionAlreadyOpenError)) throw failure;
						this.showError(failure.message);
						return { cancelled: true };
					});
					if (!result.cancelled) finishMissingCwdResume(this, `Resumed session in ${error.issue.fallbackCwd}`);
					return result;
				}
				case "fork":
					return this.switchToForkedSession({ sessionId, sessionDirectory }, error.issue.fallbackCwd, options);
				case undefined:
					this.showStatus("Resume cancelled");
					return { cancelled: true };
			}
		}
		return this.handleFatalRuntimeError("Failed to resume session", error);
	}
};

function finishMissingCwdResume(mode: InteractiveModeBase, status: string): void {
	mode.renderCurrentSessionState();
	if (mode.firstRunNoticeVisible) {
		mode.clearFirstRunOnboardingUi();
	}
	mode.showStatus(status);
	showSessionNotices(mode, mode.runtimeHost.takeResumeNotices());
	mode.startSessionRecovery("resume");
}

async function forkIntoActiveStore(
	mode: InteractiveModeBase,
	source: MissingCwdForkSource,
	cwd: string,
	id: string,
): Promise<SessionManager> {
	const store = mode.sessionManager.getSessionStore();
	if ("exportPath" in source) return SessionManager.forkFrom(source.exportPath, cwd, store, { id });
	const stored = await mode.sessionManager.openSessionById(source.sessionId, undefined, source.sessionDirectory);
	try {
		return await stored.forkTo(cwd, store, { id });
	} finally {
		if (stored.getSessionStore() !== store) await stored.getSessionStore().close();
	}
}

/**
 * Fork a session whose stored cwd is gone into `cwd`, in the store the current session lives in, and switch to the
 * fork. An extension that cancels the switch leaves no copy behind.
 */
InteractiveModeBase.prototype.switchToForkedSession = async function (
	this: InteractiveModeBase,
	source: MissingCwdForkSource,
	cwd: string,
	options?: Parameters<ExtensionCommandContext["switchSession"]>[1],
): Promise<{ cancelled: boolean }> {
	const { result, forkId } = await withSessionLoading(this, "Forking session", async (onProgress) => {
		const forkId = createSessionId();
		const releaseClaim = this.sessionManager.isPersisted()
			? await acquireLiveSessionClaim(forkId, { agentDir: this.runtimeHost.services.agentDir })
			: undefined;
		try {
			const fork = await forkIntoActiveStore(this, source, cwd, forkId);
			const result = await this.runtimeHost.switchSession(forkId, {
				withSession: options?.withSession,
				projectTrustContextFactory: (forkCwd) => this.createProjectTrustContext(forkCwd),
				history: "tail",
				onProgress,
				// The fork is a new session, which the session that opens it by ID cannot tell by itself.
				startedSession: fork,
			});
			if (result.cancelled) await this.sessionManager.deleteSession(forkId);
			return { result, forkId };
		} finally {
			await releaseClaim?.();
		}
	});
	if (!result.cancelled) finishMissingCwdResume(this, `Forked into new session ${forkId} in ${cwd}`);
	return result;
};
