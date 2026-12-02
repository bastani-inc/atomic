import { stripTerminalSequences, type Terminal } from "@bastani/atomic-tui";
import { main } from "../../../packages/coding-agent/src/main.ts";
import type { InteractiveMode } from "../../../packages/coding-agent/src/modes/interactive/interactive-mode.ts";
import { IsolatedInteractiveRuntime } from "../../../packages/coding-agent/src/modes/interactive-engine/isolated-runtime.ts";
import { hasInteractiveEngineBootstrapArg } from "../../../packages/coding-agent/src/utils/interactive-engine-bootstrap.ts";

const CONTROL_PREFIX = "@@ATOMIC_TEST@@";

function report(value: Record<string, object | boolean | null | number | string | undefined>): void {
	process.stdout.write(`${CONTROL_PREFIX}${JSON.stringify(value)}\n`);
}

/** Components that have been mounted where the editor lives, for staleness checks. */
const seenInlineComponents = new Set<unknown>();

/**
 * Host UI ownership snapshot. Engine-death recovery has to put the editor back
 * into `editorContainer`, give it focus, drop any overlay, and unwind the
 * blocking inline custom-UI depth, so each of those is reported directly.
 *
 * `focusIsStaleInline` catches the nested-teardown defect specifically: an
 * overlay closing after the inline layer restored focus to the inline proxy it
 * had captured, which by then was disposed and detached.
 */
function hostUiState(mode: InteractiveMode | undefined): Record<string, boolean | number | undefined> {
	if (!mode) return {};
	const focused = (mode.ui as unknown as { focusedComponent?: unknown }).focusedComponent;
	const inline = mode.editorContainer.children as readonly unknown[];
	for (const child of inline) if (child !== mode.editor) seenInlineComponents.add(child);
	return {
		editorMounted: inline.includes(mode.editor),
		focusIsEditor: focused === mode.editor,
		focusIsStaleInline: focused !== undefined && focused !== null
			&& focused !== mode.editor
			&& seenInlineComponents.has(focused)
			&& !inline.includes(focused),
		blockingInlineDepth: mode.blockingInlineCustomUiDepth,
		hasOverlay: mode.ui.hasOverlay(),
	};
}

class RecordingTerminal implements Terminal {
	columns = 100;
	rows = 36;
	kittyProtocolActive = false;
	private onInput: ((data: string) => void) | undefined;
	private output = "";
	private renders = 0;

	start(onInput: (data: string) => void): void {
		this.onInput = onInput;
		report({ type: "terminal_ready", hostPid: process.pid });
	}
	stop(): void { this.onInput = undefined; }
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.renders += 1;
		this.output = `${this.output}${data}`.slice(-512 * 1024);
		report({ type: "render", renders: this.renders, output: this.output.slice(-32 * 1024) });
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
	inject(data: string): void {
		report({ type: "input_received", data });
		this.onInput?.(data);
	}
	snapshot(mode: InteractiveMode | undefined): void {
		const runtime = mode?.runtimeHost;
		report({
			type: "state",
			hostPid: process.pid,
			renders: this.renders,
			output: this.output,
			enginePid: runtime instanceof IsolatedInteractiveRuntime ? runtime.getEnginePid() : undefined,
			generation: runtime instanceof IsolatedInteractiveRuntime ? runtime.getEngineGeneration() : undefined,
			sessionFile: mode?.session.sessionFile,
			modelProvider: mode?.session.model?.provider,
			modelId: mode?.session.model?.id,
			thinkingLevel: mode?.session.thinkingLevel,
			deferredStartupThinkingLevel: mode?.options.deferredStartupThinkingLevel,
			deferredSavedThinkingLevel: mode?.options.deferredSavedThinkingLevel,
			modelFallbackMessage: runtime?.modelFallbackMessage,
			modelFallbackReason: runtime?.modelFallbackReason,
			expandKeys: mode?.keybindings.getKeys("app.tools.expand"),
			expandDisplay: mode?.getAppKeyDisplay("app.tools.expand"),
			toolsExpanded: mode?.toolOutputExpanded,
			...hostUiState(mode),
		});
	}
}

async function reportAutocomplete(mode: InteractiveMode | undefined, prefix: string): Promise<void> {
	const provider = mode?.autocompleteProvider;
	if (!provider) {
		report({ type: "autocomplete", prefix, items: null });
		return;
	}
	const controller = new AbortController();
	const suggestions = await provider.getSuggestions([prefix], 0, prefix.length, { signal: controller.signal });
	report({
		type: "autocomplete",
		prefix,
		items: (suggestions?.items ?? []).map((item) => ({ value: item.value, label: item.label })),
	});
}

async function runHost(): Promise<void> {
	const terminal = new RecordingTerminal();
	let mode: InteractiveMode | undefined;
	let buffer = "";
	const reloadSession = async (): Promise<void> => {
		if (!mode) return;
		await mode.handleReloadCommand();
		report({ type: "reload_done", expandKeys: mode.keybindings.getKeys("app.tools.expand") });
	};
	const mutateSession = async (): Promise<void> => {
		if (!mode?.session.model || !(mode.runtimeHost instanceof IsolatedInteractiveRuntime)) return;
		await mode.session.setModel(mode.session.model);
		(await mode.session.setThinkingLevel(mode.session.thinkingLevel === "high" ? "low" : "high"));
		(await mode.session.setSessionName("exactly-once"));
		await mode.runtimeHost.synchronize();
		report({ type: "mutation_done", sessionFile: mode.session.sessionFile });
	};
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		buffer += chunk;
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline === -1) break;
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			try {
				const command = JSON.parse(line) as { type?: string; data?: string };
				if (command.type === "input" && typeof command.data === "string") terminal.inject(command.data);
				else if (command.type === "shortcut" && typeof command.data === "string") {
					report({
						type: "shortcut",
						data: command.data,
						shortcutHandled: mode?.defaultEditor.onExtensionShortcut?.(command.data) ?? false,
					});
				}
				else if (command.type === "state") terminal.snapshot(mode);
				else if (command.type === "chat_text") {
					report({ type: "chat_text", output: mode ? stripTerminalSequences(mode.chatContainer.render(200).join("\n")) : undefined });
				}
				else if (command.type === "mutate") void mutateSession();
				else if (command.type === "reload") void reloadSession();
				else if (command.type === "autocomplete" && typeof command.data === "string") void reportAutocomplete(mode, command.data);
			} catch {}
		}
	});
	const heartbeat = setInterval(() => {
		const runtime = mode?.runtimeHost;
		report({
			type: "heartbeat",
			at: performance.now(),
			enginePid: runtime instanceof IsolatedInteractiveRuntime ? runtime.getEnginePid() : undefined,
			generation: runtime instanceof IsolatedInteractiveRuntime ? runtime.getEngineGeneration() : undefined,
			recovering: runtime instanceof IsolatedInteractiveRuntime ? runtime.isRecovering() : undefined,
			editorText: mode?.editor.getText(),
			streaming: mode?.session.isStreaming,
			inputHandlerReady: mode?.inputHandlerReadyRecorded ?? false,
			...hostUiState(mode),
		});
	}, 10);
	try {
		await main(process.argv.slice(2), {
			internalInteractiveHarness: {
				forceInteractive: true,
				terminal,
				onMode: (created) => {
					mode = created;
					const showWarning = created.showWarning.bind(created);
					created.showWarning = (...args) => {
						report({ type: "warning", message: args[0] });
						return showWarning(...args);
					};
					const getUserInput = created.getUserInput.bind(created);
					created.getUserInput = () => {
						const input = getUserInput();
						report({ type: "input_loop_ready" });
						terminal.snapshot(created);
						return input;
					};
					if (created.runtimeHost instanceof IsolatedInteractiveRuntime) {
						created.runtimeHost.onDiagnostic((diagnostic) => report({ type: "diagnostic", message: diagnostic.message }));
						created.runtimeHost.onKeybindingState((state) => {
							const expandBinding = state.effectiveBindings["app.tools.expand"];
							report({
								type: "keybinding_state",
								shortcutKeys: state.shortcuts.map((shortcut) => shortcut.key),
								expandKeys: expandBinding === undefined ? [] : Array.isArray(expandBinding) ? expandBinding : [expandBinding],
							});
						});
						void created.runtimeHost.waitUntilBound().then(
							() => report({
								type: "engine_bound",
								generation: created.runtimeHost instanceof IsolatedInteractiveRuntime
									? created.runtimeHost.getEngineGeneration()
									: undefined,
							}),
							(error: Error) => report({ type: "diagnostic", message: `Engine binding failed: ${error.message}` }),
						);
						void created.runtimeHost.waitUntilResourcesReady().then(
							() => report({ type: "engine_resources_ready" }),
							(error: Error) => report({ type: "engine_resources_failed", message: error.message }),
						);
					}
					created.session.subscribe((event) => report({ type: "session_event", eventType: event.type }));
				},
			},
		});
	} finally {
		clearInterval(heartbeat);
	}
}

// The engine child is identified by its private bootstrap argument now that no
// engine-only environment variable ever reaches it.
if (hasInteractiveEngineBootstrapArg(process.argv.slice(2))) await main(process.argv.slice(2));
else await runHost();
