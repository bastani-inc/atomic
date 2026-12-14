import type { AgentMessage, ThinkingLevel } from "@bastani/atomic-agent-core";
import type { Api, Model } from "@bastani/atomic-ai/compat";
import type { AgentSession } from "./agent-session.js";
import type { ReleaseWhenIdleOptions } from "./agent-session-release.ts";
import type { ExtensionBindings } from "./agent-session-types.js";
import type {
	LoadExtensionsResult,
	SessionStartEvent,
	SubagentChildPolicy,
	ToolDefinition,
} from "./extensions/index.js";
import type { ModelFallbackReason } from "./model-resolver-types.ts";
import type { ModelRuntime } from "./model-runtime.js";
import type { ResourceLoader } from "./resource-loader.ts";
import type { SessionManager } from "./session-manager.ts";
import type { SettingsManager } from "./settings-manager.ts";
import type { SqliteDatabase } from "./storage/database.js";
import type { AdapterOptions, SecretRef, StorageSelection } from "./storage/provider.js";
import type { SessionStore } from "./storage/session/types.js";

/** A `createAgentSession({ storage })` selection: a database path, a caller-owned database, memory, or an adapter. */
export type SessionStorageOption =
	| { path: string; prefix?: string }
	| { database: SqliteDatabase; prefix?: string }
	| { memory: true }
	| { adapter: string; options?: AdapterOptions; secrets?: Readonly<Record<string, SecretRef>>; prefix?: string };

export type AtomicBuiltin = "subagents" | "mcp" | "web-access" | "intercom";

export interface CreateAgentSessionOptions {
	/** Shipped packages are enabled unless explicitly false. Independent of tool selection. */
	builtins?: Partial<Record<AtomicBuiltin, boolean>>;
	/** Working directory for project-local discovery. Default: process.cwd(), or the workspace worktree. */
	cwd?: string;
	/**
	 * Repository binding from `workspace({ … })`, or an already resolved binding. The session runs in the bound worktree
	 * (an explicit `cwd` must lie inside it), records the binding in the session, and a `"read-only"` workspace removes
	 * and refuses the file-writing tools (`write`, `edit`, `todo`).
	 */
	workspace?: import("./workspace/spec.ts").Workspace | import("./workspace/resolve.ts").BoundWorkspace;
	/** Global config directory. Default: ~/.atomic/agent */
	agentDir?: string;
	/**
	 * Storage for this session's sessions, in the form of the top-level `storage` setting. Outranks process-level selections and settings; `sessionStore` and
	 * `sessionManager` outrank it. Intercom keeps the process's selection.
	 */
	storage?: SessionStorageOption;

	/** Cancel the first prompt's optional lookup of a missing Copilot model. Local selection is unchanged. */
	signal?: AbortSignal;
	/** Canonical model/auth runtime. Defaults to agentDir/auth.json and models.json. */
	modelRuntime?: ModelRuntime;

	/** Model to use. Default: from settings, else first available */
	model?: Model<Api>;
	/** Thinking level. Default: from settings, else 'medium' (clamped to model capabilities) */
	thinkingLevel?: ThinkingLevel;
	/**
	 * Ordered fallback models as provider/model strings with optional :thinkingLevel suffix.
	 * Used by main-chat turns. Default: settings.fallbackModels
	 */
	fallbackModels?: string[];
	/** Hard eligibility gate applied before fallback inference. */
	isFallbackModelAllowed?: (model: Model<Api>, effort: string | undefined) => boolean;
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;

	/**
	 * Tool suppression mode.
	 *
	 * - "all": no active tools, even with an explicit allowlist
	 * - "builtin": suppress coding-tool defaults only when tools is omitted;
	 *   extension/custom tools remain enabled
	 */
	noTools?: "all" | "builtin";
	/**
	 * Optional allowlist of tool names or patterns where `*` matches any characters.
	 *
	 * When omitted, Atomic uses the resolved `defaultTools` setting for the initial
	 * built-in selection when configured. Otherwise it enables the default
	 * built-in tools (including codemode when its extension is loaded). Extension/custom tools remain enabled unless `noTools` changes
	 * that default. MCP tools stay registered for codemode and tool search unless
	 * an entry starts with `mcp__`; only matching tools are declared directly.
	 * `excludedTools` applies afterwards. `noTools: "all"` overrides this selection.
	 * Intercom follows the same selection and suppression rules as other extension tools.
	 * A list of only `+name`/`-name` entries changes the resolved defaults instead
	 * of allowlisting tools, and is reapplied on reload. Modifiers take exact names;
	 * mixing them with plain names or patterns throws. Total suppression still wins.
	 */
	tools?: string[];
	/**
	 * Optional blocklist of tool names or patterns, including MCP tools.
	 *
	 * Matching built-in, extension, and SDK custom tools are omitted from the
	 * final session tool registry and active tool set. Unknown names are ignored.
	 */
	excludedTools?: string[];
	/** Custom tools to register (in addition to built-in tools). */
	customTools?: ToolDefinition[];

	/** Resource loader. When omitted, DefaultResourceLoader is used. */
	resourceLoader?: ResourceLoader;
	/**
	 * Whether the default resource loader (without `resourceLoader`) warns about each context or system prompt file it
	 * cannot read (default `true`). A child session follows its parent's loader.
	 */
	reportUnreadableContextFiles?: boolean;

	/** Session manager. Default: SessionManager.create(cwd) */
	sessionManager?: SessionManager;
	/** Session storage. Defaults to the resolved settings or the shared local SQLite database. */
	sessionStore?: SessionStore | StorageSelection;
	/**
	 * Blockdiff worktree snapshot options for this session, overriding `snapshots.*` in settings.json and env vars.
	 */
	snapshots?: import("./snapshots/types.js").SnapshotSdkOptions;

	/** Settings manager. Default: SettingsManager.create(cwd, agentDir) */
	settingsManager?: SettingsManager;
	/** Session start event metadata for extension runtime startup. */
	sessionStartEvent?: SessionStartEvent;
	/** Host bindings installed before extension startup. Rebinding does not replay startup. */
	extensionBindings?: ExtensionBindings;
	/** Typed capability policy for an in-process subagent child. */
	subagentPolicy?: SubagentChildPolicy;
	/**
	 * The session's Intercom home group and the other groups it may reach. `group` replaces the group from
	 * `ATOMIC_INTERCOM_GROUP`, Intercom `config.json` and the project. The session
	 * lists, sends to and asks only sessions in `group`, `reachable`, or subgroups under `group`. It joins only `group` and `reachable` and can't leave `group`. Reach is one way. The broker enforces it. Change
	 * `reachable` later with `session.intercom.setReachable(groups)`. Invalid values throw `IntercomPolicyError`.
	 */
	intercom?: import("./intercom-policy.ts").IntercomSessionOptions;
	parentIntercomPolicy?: import("./intercom-policy.ts").IntercomPolicyView;
	/**
	 * Internal: parent-issued shell task owner for an in-process subagent child. Supplied by the
	 * parent's child-session options, so child background shells appear in the parent's `/tasks`.
	 */
	parentCommandTaskOwner?: import("./tasks/child-command-owner.js").ChildCommandTaskOwner;
	/**
	 * Internal: the launching session's project history. Supplied by the parent's child-session options, so
	 * `history://` in a subagent reads the project's sessions.
	 */
	inheritedHistory?: import("./tools/history-protocol.ts").ProjectHistory;
	/**
	 * Capacity policy for this session and its managed commands. Omitted, the session draws its own permit from the
	 * enclosing `withResourceAdmission` scope, if any. `null` means it holds none, even inside such a scope. Child
	 * options from `getChildSessionOptions()` carry the parent's admission, or `null` when the parent holds none.
	 */
	resourceAdmission?: ResourceAdmission | null;
	resourceAdmissionSignal?: AbortSignal;
	resourceAdmissionDelegated?: boolean;
	/**
	 * Receives the usage of every model call this session makes, and of every call its own child sessions report.
	 * A parent's child session options set it, so the parent emits `child_session_usage` for each call a subagent
	 * child makes.
	 */
	parentUsageSink?: (usage: import("@bastani/atomic-ai/compat").Usage) => void;
	/**
	 * Internal: in options from `getChildSessionOptions()`, the tools the parent's requests declare but hide (codemode
	 * reaches them), so a fork of its conversation sends that conversation as the parent did.
	 */
	parentHiddenTools?: readonly string[];
	/** Internal: the parent's visible active tools, including activations since its last request. */
	parentToolNames?: readonly string[];
	parentToolPolicy?: {
		readonly codemodeRoutingOnly?: boolean;
		readonly mcpTools: readonly (import("./mcp-child-policy.ts").NativeMcpToolIdentity & {
			readonly name: string;
			readonly deferred: boolean;
		})[];
		readonly inherit: boolean;
	};
	/**
	 * Internal: called with `true` when this session starts waiting for its resource-admission permit and `false` when
	 * the wait ends, so an in-process subagent's start budget can tell that wait from the rest of its setup.
	 */
	onResourceAdmissionWait?: (waiting: boolean) => void;
	/**
	 * Release the session once it has been idle (no run, compaction, shell command, queued message or background task)
	 * for `afterMs` milliseconds, from 0 to 2147483647: it lets go of everything live and keeps only its stored history,
	 * and subscribers get a `session_released` event first. Rehydrate it with `AgentSessionRuntime.rehydrate(sessionId)`.
	 * Validated before anything is created; an invalid value throws `AgentReleaseConfigError`.
	 */
	releaseWhenIdle?: ReleaseWhenIdleOptions;
	/** Transform the fully constructed base system prompt at session construction. */
	systemPromptTransform?: (prompt: string) => string;
	/**
	 * Internal: `systemPromptTransform` applied section by section. With it the session keeps sending the transformed
	 * prompt it first sent, also after it is reopened, and tells the model later changes as section updates.
	 */
	systemPromptSections?: SystemPromptSectionsTransform;
	/** Filter inherited session messages before they enter the new AgentSession. */
	initialContextTransform?: (messages: AgentMessage[]) => AgentMessage[];
}

/** `systemPromptTransform` applied to each section of the structured prompt; see `CreateAgentSessionOptions`. */
export interface SystemPromptSectionsTransform {
	/**
	 * What the transform lets the prompt hold, such as which inherited instructions it keeps. A prompt the session sent
	 * under another key, or that another session sent, is not sent again: the session sends its current prompt instead.
	 */
	readonly key: string;
	/** Each section as the transformed prompt holds it, keyed and ordered as in that prompt; one it drops is absent. */
	readonly transform: (sections: Record<string, string>) => Record<string, string>;
	/**
	 * The session continues another session's conversation (a forked subagent). Its first request sends that
	 * conversation exactly as the other session last sent it, so it is read from that session's prompt cache, then a
	 * note and the session's own sections after it. Its requests use `sessionId` as their prompt-cache key.
	 */
	readonly fork?: {
		readonly sessionId: string;
		/** The tools the other session's requests declared but hid; see `parentHiddenTools`. */
		readonly hiddenTools?: readonly string[];
		readonly activeTools?: readonly string[];
		/** Reapply a fresh ancestor's context transform under its recorded key, before appending fork turns. */
		readonly projectParentContext?: (messages: AgentMessage[], key: string) => AgentMessage[];
		/** The note that opens what the fork adds: the tools it may call, and those it reaches through codemode. */
		readonly note: (tools: {
			readonly tools: readonly string[];
			readonly throughCodemode: readonly string[];
		}) => string;
	};
}

export interface ResourceAdmissionRequest {
	readonly delegated?: boolean;
}

export interface ResourceProcessIdentity {
	readonly kind: "unix-process-group";
	readonly id: number;
}

export type ResourcePermit = (() => Promise<void>) & {
	bindProcess?: (identity: ResourceProcessIdentity) => Promise<void>;
};

export interface ResourceAdmission {
	acquire(
		kind: "session" | "process",
		signal?: AbortSignal,
		request?: ResourceAdmissionRequest,
	): Promise<ResourcePermit>;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Extensions result (for UI context setup in interactive mode) */
	extensionsResult: LoadExtensionsResult;
	/** Warning when a restored or configured model cannot be selected. */
	modelFallbackMessage?: string;
	/** Semantic reason for modelFallbackMessage; suitable for mode control flow. */
	modelFallbackReason?: ModelFallbackReason;
	/** The resolved workspace binding, when the session was created with `workspace`. */
	workspace?: import("./workspace/resolve.ts").BoundWorkspace;
	/** Outcome of the worktree snapshot restore check performed while opening the session. */
	snapshotRestore?: import("./snapshots/types.js").SnapshotRestoreReport;
}
