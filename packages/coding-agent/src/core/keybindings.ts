import {
	type Keybinding,
	type KeybindingDefinitions,
	type KeybindingsConfig,
	type KeyId,
	TUI_KEYBINDINGS,
	KeybindingsManager as TuiKeybindingsManager,
} from "@bastani/atomic-tui";
import { readFile } from "fs/promises";
import { join } from "path";
import { getAgentDir } from "../config.js";
import { readTextFileSync } from "../utils/read-text-file.ts";
import { stripBom } from "../utils/text.ts";

export function useWindowsKeybindings(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return platform === "win32" || (platform === "linux" && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP));
}

const windowsKeybindings = useWindowsKeybindings();

const APP_KEYBINDINGS = {
	"app.interrupt": { defaultKeys: "escape", description: "Cancel or abort" },
	"app.clear": { defaultKeys: "ctrl+c", description: "Clear editor" },
	"app.exit": { defaultKeys: "ctrl+d", description: "Exit when editor is empty" },
	"app.suspend": {
		defaultKeys: process.platform === "win32" ? "alt+z" : "ctrl+z",
		description: process.platform === "win32" ? "Open PowerShell subshell" : "Suspend to background",
	},
	"app.thinking.cycle": {
		defaultKeys: "shift+tab",
		description: "Cycle thinking level",
	},
	"app.model.cycleForward": {
		defaultKeys: "ctrl+p",
		description: "Cycle to next model",
	},
	"app.model.cycleBackward": {
		defaultKeys: windowsKeybindings ? "alt+p" : "shift+ctrl+p",
		description: "Cycle to previous model",
	},
	"app.model.select": { defaultKeys: "ctrl+l", description: "Open model selector" },
	"app.history.search": { defaultKeys: "ctrl+r", description: "Search past prompts" },
	"app.tools.expand": { defaultKeys: "ctrl+o", description: "Toggle tool output" },
	"app.tasks.open": { defaultKeys: [], description: "Open task list" },
	"app.tasks.input": {
		defaultKeys: "i",
		description: "Type a line into the selected interactive (pty) shell in /tasks",
	},
	"app.tasks.openWaited": {
		defaultKeys: "alt+w",
		description: "Open the output of the shell a waiting subagent waits on",
	},
	"app.nav.back": { defaultKeys: "left", description: "Go back one level from an empty prompt" },
	"app.list.open": { defaultKeys: ["enter", "right"], description: "Open the selected item" },
	"app.list.stop": {
		defaultKeys: "x",
		description: "Stop the selected item (press again to confirm); dismiss a finished one",
	},
	"app.list.peek": { defaultKeys: "space", description: "Peek at the selected task" },
	"app.list.filter": { defaultKeys: "/", description: "Filter the list by name" },
	"app.keys.help": { defaultKeys: "?", description: "Show the keys of the current screen" },
	"app.agents.focus": { defaultKeys: "down", description: "Focus the agent panel from an empty prompt" },
	"app.agents.chord": { defaultKeys: "ctrl+x", description: "Start a background-work chord" },
	"app.agents.stopAll": {
		defaultKeys: "ctrl+k",
		description: "After the chord key: stop all background subagents and shells (press twice to confirm)",
	},
	"app.thinking.toggle": {
		defaultKeys: "ctrl+t",
		description: "Toggle thinking blocks",
	},
	"app.session.toggleNamedFilter": {
		defaultKeys: "ctrl+n",
		description: "Toggle named session filter",
	},
	"app.editor.external": {
		defaultKeys: "ctrl+g",
		description: "Open external editor",
	},
	"app.auth.copyUrl": { defaultKeys: "ctrl+x", description: "Copy OAuth sign-in URL" },
	"app.message.followUp": {
		defaultKeys: windowsKeybindings ? "ctrl+q" : "alt+enter",
		description: "Queue follow-up message",
	},
	"app.message.dequeue": {
		defaultKeys: windowsKeybindings ? "alt+q" : "alt+up",
		description: "Restore queued messages",
	},
	"app.clipboard.pasteImage": {
		defaultKeys: windowsKeybindings ? ["alt+v", "ctrl+v"] : "ctrl+v",
		description: "Paste files on macOS, images, or text from clipboard",
	},
	"app.session.new": { defaultKeys: [], description: "Start a new session" },
	"app.session.tree": { defaultKeys: [], description: "Open session tree" },
	"app.session.fork": { defaultKeys: [], description: "Fork current session" },
	"app.session.resume": { defaultKeys: [], description: "Resume a session" },
	"app.tree.foldOrUp": {
		defaultKeys: ["ctrl+left", "alt+left"],
		description: "Fold tree branch or move up",
	},
	"app.tree.unfoldOrDown": {
		defaultKeys: ["ctrl+right", "alt+right"],
		description: "Unfold tree branch or move down",
	},
	"app.tree.editLabel": {
		defaultKeys: "shift+l",
		description: "Edit tree label",
	},
	"app.tree.toggleLabelTimestamp": {
		defaultKeys: "shift+t",
		description: "Toggle tree label timestamps",
	},
	"app.session.togglePath": {
		defaultKeys: "ctrl+p",
		description: "Toggle session path display",
	},
	"app.session.toggleSort": {
		defaultKeys: "ctrl+s",
		description: "Toggle session sort mode",
	},
	"app.session.rename": {
		defaultKeys: "ctrl+r",
		description: "Rename session",
	},
	"app.session.delete": {
		defaultKeys: "ctrl+d",
		description: "Delete session",
	},
	"app.session.deleteNoninvasive": {
		defaultKeys: "ctrl+backspace",
		description: "Delete session when query is empty",
	},
	"app.models.enableAll": {
		defaultKeys: "ctrl+a",
		description: "Enable all models",
	},
	"app.models.clearAll": {
		defaultKeys: "ctrl+x",
		description: "Clear all models",
	},
	"app.models.toggleProvider": {
		defaultKeys: "ctrl+p",
		description: "Toggle all models for provider",
	},
	"app.models.reorderUp": {
		defaultKeys: windowsKeybindings ? "alt+q" : "alt+up",
		description: "Move model up in order",
	},
	"app.models.reorderDown": {
		defaultKeys: "alt+down",
		description: "Move model down in order",
	},
	"app.tree.filter.default": {
		defaultKeys: "ctrl+d",
		description: "Tree filter: default view",
	},
	"app.tree.filter.noTools": {
		defaultKeys: "ctrl+t",
		description: "Tree filter: hide tool results",
	},
	"app.tree.filter.userOnly": {
		defaultKeys: "ctrl+u",
		description: "Tree filter: user messages only",
	},
	"app.tree.filter.labeledOnly": {
		defaultKeys: "ctrl+l",
		description: "Tree filter: labeled entries only",
	},
	"app.tree.filter.all": {
		defaultKeys: "ctrl+a",
		description: "Tree filter: show all entries",
	},
	"app.tree.filter.cycleForward": {
		defaultKeys: "ctrl+o",
		description: "Tree filter: cycle forward",
	},
	"app.tree.filter.cycleBackward": {
		defaultKeys: "shift+ctrl+o",
		description: "Tree filter: cycle backward",
	},
} as const satisfies KeybindingDefinitions;

export type AppKeybinding = keyof typeof APP_KEYBINDINGS;
export type AppKeybindings = { [K in AppKeybinding]: true };

declare module "@bastani/atomic-tui" {
	interface Keybindings extends AppKeybindings {}
}

export const KEYBINDINGS = {
	...TUI_KEYBINDINGS,
	"tui.editor.undo": {
		...TUI_KEYBINDINGS["tui.editor.undo"],
		defaultKeys: process.platform === "win32" ? "ctrl+z" : windowsKeybindings ? "alt+z" : "ctrl+-",
	},
	"tui.altScreen.previousPrompt": {
		...TUI_KEYBINDINGS["tui.altScreen.previousPrompt"],
		defaultKeys: windowsKeybindings ? "ctrl+up" : ["ctrl+shift+up", "ctrl+up"],
	},
	"tui.altScreen.nextPrompt": {
		...TUI_KEYBINDINGS["tui.altScreen.nextPrompt"],
		defaultKeys: windowsKeybindings ? "ctrl+down" : ["ctrl+shift+down", "ctrl+down"],
	},
	// Unbind pi-tui 0.84.2's transcript-search defaults. Atomic no longer
	// exposes a find box over the transcript or an attached chat.
	"tui.altScreen.search": { defaultKeys: [], description: "Search the rendered transcript (disabled)" },
	"tui.altScreen.searchNext": { defaultKeys: [], description: "Select the next search match (disabled)" },
	"tui.altScreen.searchPrevious": { defaultKeys: [], description: "Select the previous search match (disabled)" },
	"tui.altScreen.searchClose": { defaultKeys: [], description: "Close transcript search (disabled)" },
	...APP_KEYBINDINGS,
} as const satisfies KeybindingDefinitions;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toKeybindingsConfig(value: unknown): KeybindingsConfig {
	if (!isRecord(value)) return {};

	const config: KeybindingsConfig = {};
	for (const [key, binding] of Object.entries(value)) {
		if (key === "$schema") continue;
		if (typeof binding === "string") {
			config[key] = binding as KeyId;
			continue;
		}
		if (Array.isArray(binding) && binding.every((entry) => typeof entry === "string")) {
			config[key] = binding as KeyId[];
		}
	}
	return config;
}

function loadRawConfig(path: string): Record<string, unknown> | undefined {
	try {
		return parseRawConfig(readTextFileSync(path));
	} catch {
		return undefined;
	}
}

async function loadRawConfigAsync(path: string): Promise<Record<string, unknown> | undefined> {
	try {
		return parseRawConfig(await readFile(path, "utf-8"));
	} catch {
		return undefined;
	}
}

function parseRawConfig(content: string): Record<string, unknown> | undefined {
	const parsed = JSON.parse(stripBom(content)) as unknown;
	return isRecord(parsed) ? parsed : undefined;
}

export class KeybindingsManager extends TuiKeybindingsManager {
	private configPath: string | undefined;

	constructor(userBindings: KeybindingsConfig = {}, configPath?: string) {
		super(KEYBINDINGS, userBindings);
		this.configPath = configPath;
	}

	static create(agentDir: string = getAgentDir()): KeybindingsManager {
		const configPath = join(agentDir, "keybindings.json");
		const userBindings = KeybindingsManager.loadFromFile(configPath);
		return new KeybindingsManager(userBindings, configPath);
	}

	reload(): void {
		if (!this.configPath) return;
		this.setUserBindings(KeybindingsManager.loadFromFile(this.configPath));
	}

	async reloadAsync(): Promise<void> {
		if (!this.configPath) return;
		this.setUserBindings(KeybindingsManager.toUserBindings(await loadRawConfigAsync(this.configPath)));
	}

	getEffectiveConfig(): KeybindingsConfig {
		return this.getResolvedBindings();
	}

	private static loadFromFile(path: string): KeybindingsConfig {
		return KeybindingsManager.toUserBindings(loadRawConfig(path));
	}

	private static toUserBindings(rawConfig: Record<string, unknown> | undefined): KeybindingsConfig {
		if (!rawConfig) return {};
		return toKeybindingsConfig(rawConfig);
	}
}

export type { Keybinding, KeybindingsConfig, KeyId };
