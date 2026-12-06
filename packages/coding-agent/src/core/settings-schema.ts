import { ModelThinkingLevelSchema } from "@bastani/atomic-ai/providers/model-schema";
import { type Static, type TSchemaOptions, Type } from "@bastani/atomic-ai/utils/typebox/index";
import { SETTINGS_DEFAULTS } from "./settings-defaults.ts";

function nonNegativeSafeInteger(options: { default?: number; description?: string } = {}) {
	return Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, ...options });
}

function caseInsensitive(word: string): string {
	return [...word].map((letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`).join("");
}

/** Mirrors `parseHttpIdleTimeoutMs`: milliseconds, `disabled`, or a duration such as `30s`, `5m`, `1h`. */
const TIMEOUT_STRING_PATTERN = `^(?:${caseInsensitive("disabled")}|[0-9]+(?:${caseInsensitive("ms")}|[smhSMH])?)$`;

function timeoutSetting(options?: TSchemaOptions) {
	return Type.Union([Type.Number({ minimum: 0 }), Type.String({ pattern: TIMEOUT_STRING_PATTERN })], options);
}

const CompactionSettingsSchema = Type.Object({
	enabled: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.compaction.enabled })),
	reserveTokens: Type.Optional(
		nonNegativeSafeInteger({
			description: "Free context tokens below which automatic compaction starts.",
			default: SETTINGS_DEFAULTS.compaction.reserveTokens,
		}),
	),
});

const BranchSummarySettingsSchema = Type.Object({
	reserveTokens: Type.Optional(
		Type.Number({
			description: "Tokens reserved when selecting branch history; the provider sizes summary output.",
			default: SETTINGS_DEFAULTS.branchSummary.reserveTokens,
		}),
	),
	skipPrompt: Type.Optional(
		Type.Boolean({
			description: 'When true, skips the "Summarize branch?" prompt and defaults to no summary.',
			default: SETTINGS_DEFAULTS.branchSummary.skipPrompt,
		}),
	),
});

const SessionSummarySettingsSchema = Type.Object({
	enabled: Type.Optional(
		Type.Boolean({
			description: "Generate a one-line resume-picker summary once the agent goes idle.",
			default: SETTINGS_DEFAULTS.sessionSummary.enabled,
		}),
	),
});

function positiveSafeInteger(options: { default: number; description: string }) {
	return Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, ...options });
}

const SnapshotSettingsSchema = Type.Object({
	on: Type.Optional(
		Type.Boolean({
			description:
				"Turn worktree snapshots on. They are saved only when snapshots.storage is also set. `atomic snapshots on` and `off` write this key.",
			default: SETTINGS_DEFAULTS.snapshots.on,
		}),
	),
	enabled: Type.Optional(
		Type.Boolean({
			description:
				"The switch of Atomic 0.10's older snapshots. Ignored since 0.11: it no longer turns snapshots on. Use snapshots.on.",
			deprecated: true,
		}),
	),
	storage: Type.Optional(
		Type.String({
			description:
				"Snapshot storage URL (az://<account>/<container>[/<prefix>], abfss://<container>@<account>.dfs.core.windows.net[/<prefix>], https://<account>.blob.core.windows.net/<container>[/<prefix>], s3://<bucket>[/<prefix>], gs://<bucket>[/<prefix>], or file:///abs/path). Credentials are never permitted in this URL.",
		}),
	),
	chain: Type.Optional(
		Type.String({
			description:
				"Optional snapshot chain identifier for worktrees shared across multiple sessions. Sessions default to the session ID; standalone CLI saves mint and record a per-worktree chain.",
		}),
	),
	engine: Type.Optional(
		Type.Union([Type.Literal("auto"), Type.Literal("metadata-only"), Type.Literal("content")], {
			description:
				"Blockdiff capture engine selection (auto chooses the fastest engine supported by the filesystem).",
			default: "auto",
		}),
	),
	cacheDir: Type.Optional(
		Type.String({
			description:
				"Local read-through cache directory for verified snapshot objects (defaults to ~/.atomic/agent/snapshot-cache for cloud snapshot storage).",
		}),
	),
	cacheMaxBytes: Type.Optional(
		Type.Integer({
			minimum: 0,
			maximum: Number.MAX_SAFE_INTEGER,
			description:
				"Maximum size of the local read-through snapshot cache in bytes (0 disables caching; default 512 MiB).",
			default: 512 * 1024 * 1024,
		}),
	),
	azure: Type.Optional(
		Type.Object({
			endpoint: Type.Optional(
				Type.String({
					description: "Optional custom Azure Blob endpoint URL (for sovereign clouds, proxies, or Azurite).",
				}),
			),
			encryptionScope: Type.Optional(
				Type.String({
					description: "Optional Azure Storage encryption scope for server-side encryption.",
				}),
			),
		}),
	),
	s3: Type.Optional(
		Type.Object({
			endpoint: Type.Optional(
				Type.String({
					description: "Custom S3-compatible endpoint URL (MinIO, Cloudflare R2, Backblaze B2).",
				}),
			),
			region: Type.Optional(
				Type.String({
					description: 'S3 region name (for example "us-east-1" or "auto" for Cloudflare R2).',
				}),
			),
			forcePathStyle: Type.Optional(
				Type.Boolean({
					description: "Use path-style bucket URLs (required for MinIO and many S3-compatible endpoints).",
				}),
			),
			kmsKeyId: Type.Optional(
				Type.String({
					description: "Optional AWS KMS key ID or ARN for SSE-KMS (defaults to SSE-S3 AES-256).",
				}),
			),
		}),
	),
	gcs: Type.Optional(
		Type.Object({
			endpoint: Type.Optional(
				Type.String({
					description: "Optional custom Google Cloud Storage endpoint URL (for proxies or fake-gcs-server).",
				}),
			),
			kmsKeyName: Type.Optional(
				Type.String({
					description: "Optional Cloud KMS key resource name for CMEK (defaults to Google-managed AES-256).",
				}),
			),
		}),
	),
	encryption: Type.Optional(
		Type.Object({
			mode: Type.Union([Type.Literal("sse"), Type.Literal("aes-256-gcm")], {
				description:
					'Snapshot encryption mode: "sse" (cloud server-side encryption, default) or "aes-256-gcm" (optional client-side encryption).',
				default: "sse",
			}),
			keyFile: Type.Optional(
				Type.String({
					description:
						"Path to a mode-0600 32-byte key file for client-side AES-256-GCM encryption (or set ATOMIC_SNAPSHOTS_ENCRYPTION_KEY). Never store key material inline in settings.json.",
				}),
			),
		}),
	),
	tuning: Type.Optional(
		Type.Object({
			multipartThresholdBytes: Type.Optional(
				nonNegativeSafeInteger({
					description: "Uploads larger than this many bytes use multipart (block) upload. Default 8 MiB.",
				}),
			),
			multipartPartBytes: Type.Optional(
				nonNegativeSafeInteger({
					description: "Part size in bytes for multipart uploads. Default 8 MiB; Amazon S3 needs at least 5 MiB.",
				}),
			),
			maxRetries: Type.Optional(
				nonNegativeSafeInteger({
					description:
						"Most retries of a request after throttling, a server error or a dropped connection. Default 5.",
				}),
			),
			retryBaseDelayMs: Type.Optional(
				nonNegativeSafeInteger({
					description: "First retry delay in milliseconds; it grows with each retry. Default 200.",
				}),
			),
			retryMaxDelayMs: Type.Optional(
				nonNegativeSafeInteger({ description: "Longest retry delay in milliseconds. Default 30000." }),
			),
			requestTimeoutMs: Type.Optional(
				nonNegativeSafeInteger({
					description: "Longest time one storage request may take, in milliseconds. Default 60000.",
				}),
			),
			idleTimeoutMs: Type.Optional(
				nonNegativeSafeInteger({
					description:
						"Longest time a request may stall, sending and receiving nothing, before it is retried, in milliseconds. Default 30000.",
				}),
			),
			multipartConcurrency: Type.Optional(
				nonNegativeSafeInteger({ description: "Parts uploaded or downloaded at once for one object. Default 16." }),
			),
			objectConcurrency: Type.Optional(
				nonNegativeSafeInteger({ description: "Objects uploaded at once while a snapshot is saved. Default 32." }),
			),
		}),
	),
	imageSizeBytes: Type.Optional(
		positiveSafeInteger({
			description:
				"Sparse disk-image virtual size in bytes for newly created worktree and base images (default 20 GiB).",
			default: SETTINGS_DEFAULTS.snapshots.imageSizeBytes,
		}),
	),
	maxDiffBytes: Type.Optional(
		positiveSafeInteger({
			description:
				"Maximum stored snapshot diff size in bytes before save fails with image-too-large (default 4 GiB).",
			default: SETTINGS_DEFAULTS.snapshots.maxDiffBytes,
		}),
	),
	chunkSizeBytes: Type.Optional(
		positiveSafeInteger({
			description:
				"Fixed 4 KiB-aligned logical bucket size in bytes for chunking .bdiff range data across generations (default 8 MiB).",
			default: SETTINGS_DEFAULTS.snapshots.chunkSizeBytes,
		}),
	),
	compression: Type.Optional(
		Type.Union([Type.Literal("zstd"), Type.Literal("none")], {
			description:
				'Per-chunk compression mode for snapshot diff and base objects: "zstd" (fast level 1, default) or "none".',
			default: SETTINGS_DEFAULTS.snapshots.compression,
		}),
	),
	keepGenerations: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: Number.MAX_SAFE_INTEGER,
			description:
				"Optional maximum number of generations retained per chain; unset keeps every generation of a live chain.",
		}),
	),
	baseCacheDir: Type.Optional(
		Type.String({
			description:
				"Directory storing verified read-only prepared base images (defaults to ~/.atomic/agent/snapshot-bases). Place on the same reflink filesystem as imageDir.",
		}),
	),
	baseStorage: Type.Optional(
		Type.String({
			description:
				"Optional separate snapshot storage URL for shared read-only prepared bases (az://, abfss://, https://<acct>.blob.core.windows.net/..., s3://, gs://, or file://). Credentials are never permitted in this URL.",
		}),
	),
	imageDir: Type.Optional(
		Type.String({
			description:
				"Directory storing active sparse worktree disk images and local chain markers (defaults to ~/.atomic/agent/snapshot-images).",
		}),
	),
	mountHelper: Type.Optional(
		Type.String({
			description:
				"Optional Unix domain socket path (Linux/macOS) or Windows named pipe path for a privileged host mount helper speaking Atomic's JSON-line mount protocol.",
		}),
	),
	mountHelperImageDir: Type.Optional(
		Type.String({
			description:
				"The mount helper's images folder. With a mount helper, a worktree image must be <mountHelperImageDir>/<imageId>.img, and Atomic sends the helper only the imageId.",
		}),
	),
	mountHelperSlotDir: Type.Optional(
		Type.String({
			description:
				"The mount helper's slots folder. With a mount helper, a worktree is mounted at <mountHelperSlotDir>/<slot>.root, and Atomic sends the helper only the slot.",
		}),
	),
});

const ResumeSettingsSchema = Type.Object({
	waitForBlueprint: Type.Optional(
		Type.Union([Type.Literal("prompt"), Type.Literal("tools")], {
			description:
				'When a resume restores a worktree, what waits for its blueprint build. "prompt": the session opens once the build has finished. "tools": the session opens and the first request goes out while the build runs; every tool call waits for it. Default: "prompt" in the interactive TUI, "tools" without a UI (-p, --mode json, --mode rpc, SDK sessions).',
		}),
	),
	cache: Type.Optional(
		Type.Array(
			Type.Object({
				paths: Type.Array(Type.String(), {
					description: "Package store directories to cache (absolute or under ~ and outside the repository).",
				}),
				kind: Type.Optional(
					Type.Literal("store", {
						description: '"store" (default): a package store outside the worktree.',
					}),
				),
				keyFiles: Type.Optional(
					Type.Array(Type.String(), {
						description:
							"Files, relative to the repository root, whose content keys these paths. Default: the lockfiles and toolchain files.",
					}),
				),
			}),
			{
				description:
					"Extra cache paths for `atomic blueprint cache-key`, added to the package-manager stores it detects from the repository's lockfiles. Paths that could hold credentials are refused.",
			},
		),
	),
});

const ProviderRetrySettingsSchema = Type.Object({
	timeoutMs: Type.Optional(Type.Number({ description: "SDK or provider request timeout in milliseconds." })),
	maxRetries: Type.Optional(Type.Number({ description: "SDK or provider retry attempts." })),
	maxRetryDelayMs: Type.Optional(
		Type.Number({
			description: "Maximum server-requested delay before failing.",
			default: SETTINGS_DEFAULTS.retry.provider.maxRetryDelayMs,
		}),
	),
});

const RetrySettingsSchema = Type.Object({
	enabled: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.retry.enabled })),
	maxRetries: Type.Optional(Type.Number({ default: SETTINGS_DEFAULTS.retry.maxRetries })),
	baseDelayMs: Type.Optional(
		Type.Number({
			description: "Exponential backoff base delay in milliseconds: 2s, 4s, 8s.",
			default: SETTINGS_DEFAULTS.retry.baseDelayMs,
		}),
	),
	maxAgentDelayMs: Type.Optional(
		Type.Number({
			description: "Maximum agent-level backoff delay in milliseconds. 0 retries immediately.",
			default: SETTINGS_DEFAULTS.retry.maxAgentDelayMs,
		}),
	),
	fallbackOnContentFilter: Type.Optional(
		Type.Boolean({
			description:
				"When a provider's content filter refuses a request, such as OpenAI's HTTP 422 cyber_policy, move to the next fallback model instead of retrying the same one.",
			default: SETTINGS_DEFAULTS.retry.fallbackOnContentFilter,
		}),
	),
	provider: Type.Optional(ProviderRetrySettingsSchema),
	maxDelayMs: Type.Optional(
		Type.Number({
			description: "Legacy retry delay setting. Use provider.maxRetryDelayMs instead.",
			deprecated: true,
		}),
	),
});

const TerminalSettingsSchema = Type.Object({
	showImages: Type.Optional(
		Type.Boolean({
			description: "Show images when the terminal supports them.",
			default: SETTINGS_DEFAULTS.terminal.showImages,
		}),
	),
	imageWidthCells: Type.Optional(
		Type.Number({
			description: "Preferred inline image width in terminal cells.",
			default: SETTINGS_DEFAULTS.terminal.imageWidthCells,
		}),
	),
	clearOnShrink: Type.Optional(
		Type.Boolean({
			description: "Clear empty rows when content shrinks.",
			default: SETTINGS_DEFAULTS.terminal.clearOnShrink,
		}),
	),
	showTerminalProgress: Type.Optional(
		Type.Boolean({
			description: "Show OSC 9;4 terminal progress indicators.",
			default: SETTINGS_DEFAULTS.terminal.showTerminalProgress,
		}),
	),
	hyperlinks: Type.Optional(
		Type.Union([Type.Boolean(), Type.Literal("auto")], {
			description: 'Hyperlink capability override. "auto" and invalid values keep terminal detection.',
		}),
	),
	images: Type.Optional(
		Type.Union([Type.Literal("kitty"), Type.Literal("iterm2"), Type.Literal("auto"), Type.Literal(false)], {
			description: 'Inline-image protocol override. false disables images; "auto" keeps terminal detection.',
		}),
	),
	trueColor: Type.Optional(
		Type.Union([Type.Boolean(), Type.Literal("auto")], {
			description: 'Truecolor capability override. "auto" and invalid values keep terminal detection.',
		}),
	),
});

const ImageSettingsSchema = Type.Object({
	autoResize: Type.Optional(
		Type.Boolean({
			description: "Resize images to 2000x2000 maximum for better model compatibility.",
			default: SETTINGS_DEFAULTS.images.autoResize,
		}),
	),
	blockImages: Type.Optional(
		Type.Boolean({
			description: "When true, prevents all images from being sent to LLM providers.",
			default: SETTINGS_DEFAULTS.images.blockImages,
		}),
	),
});

const SearchSettingsSchema = Type.Object({
	contextBefore: Type.Optional(
		Type.Number({
			description: "Number of context lines before each search match.",
			default: SETTINGS_DEFAULTS.search.contextBefore,
		}),
	),
	contextAfter: Type.Optional(
		Type.Number({
			description: "Number of context lines after each search match.",
			default: SETTINGS_DEFAULTS.search.contextAfter,
		}),
	),
});

const HerdrSettingsSchema = Type.Object({
	enabled: Type.Optional(
		Type.Boolean({
			description: "Enable the built-in reporter in an eligible Herdr pane.",
			default: SETTINGS_DEFAULTS.herdr.enabled,
		}),
	),
});

function thinkingBudgetsSettings(options?: TSchemaOptions) {
	return Type.Object(
		{
			minimal: Type.Optional(Type.Number()),
			low: Type.Optional(Type.Number()),
			medium: Type.Optional(Type.Number()),
			high: Type.Optional(Type.Number()),
		},
		options,
	);
}

const ThinkingBudgetsSettingsSchema = thinkingBudgetsSettings();

const MarkdownSettingsSchema = Type.Object({
	codeBlockIndent: Type.Optional(Type.String({ default: SETTINGS_DEFAULTS.markdown.codeBlockIndent })),
	mermaid: Type.Optional(
		Type.Union([Type.Literal("off"), Type.Literal("final"), Type.Literal("streaming")], {
			default: SETTINGS_DEFAULTS.markdown.mermaid,
		}),
	),
	latex: Type.Optional(
		Type.Boolean({
			description: "Render LaTeX expressions as terminal-friendly Unicode math.",
			default: SETTINGS_DEFAULTS.markdown.latex,
		}),
	),
});

const WarningSettingsSchema = Type.Object({
	anthropicExtraUsage: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.warnings.anthropicExtraUsage })),
});

const TaskSettingsSchema = Type.Object({
	heartbeatMs: Type.Optional(
		Type.Union([Type.Literal(0), Type.Number({ minimum: 60_000 })], {
			description:
				"Default cadence, in milliseconds, of the periodic heartbeat sent to a chat for each of its running background shells and subagents. 0 disables; otherwise at least 60000. A tool call's heartbeatMs overrides it.",
			default: SETTINGS_DEFAULTS.tasks.heartbeatMs,
		}),
	),
	heartbeatWakesIdleSession: Type.Optional(
		Type.Boolean({
			description:
				"Whether a task heartbeat that arrives while the chat is idle after an interrupt starts a turn at once. When false, it waits for your next message.",
			default: SETTINGS_DEFAULTS.tasks.heartbeatWakesIdleSession,
		}),
	),
	maxShellCommands: Type.Optional(
		Type.Integer({
			minimum: 1,
			description:
				"How many shell commands Atomic runs at once, across its sessions and their subagents. A command launched past it waits in a queue and starts by itself when one ends. Unset, it is four per CPU, at least 32, within the system's open-file and process limits.",
		}),
	),
	maxShellCommandsPerSession: Type.Optional(
		Type.Integer({
			minimum: 1,
			description:
				"How many of those shell commands one session, or one subagent, runs at once, so commands that never end (dev servers, watchers) cannot hold every slot. Unset, half of maxShellCommands.",
		}),
	),
});

function codemodeMode(options?: TSchemaOptions) {
	return Type.Union([Type.Literal("on"), Type.Literal("only")], options);
}

const CodemodeModeSchema = codemodeMode();

const CodemodeSettingsSchema = Type.Object({
	mode: Type.Optional(
		codemodeMode({
			description:
				'How codemode presents tools. "on" keeps direct tool declarations visible with script-call information; "only" hides ordinary direct callable declarations so the model uses scripts. Model-only tools remain directly available.',
			default: SETTINGS_DEFAULTS.codemode.mode,
		}),
	),
	inlineBudget: Type.Optional(
		Type.Number({
			minimum: 0,
			description: "Estimated tokens available for inline codemode tool declarations.",
			default: SETTINGS_DEFAULTS.codemode.inlineBudget,
		}),
	),
});

const PackageSourceSchema = Type.Union(
	[
		Type.String({ description: "Load all resources from the package." }),
		Type.Object({
			source: Type.String(),
			autoload: Type.Optional(
				Type.Boolean({ description: "When false, start empty and only apply explicit resource patterns." }),
			),
			extensions: Type.Optional(Type.Array(Type.String())),
			skills: Type.Optional(Type.Array(Type.String())),
			prompts: Type.Optional(Type.Array(Type.String())),
			themes: Type.Optional(Type.Array(Type.String())),
			mcpServers: Type.Optional(Type.Array(Type.String())),
			agents: Type.Optional(Type.Array(Type.String())),
		}),
	],
	{
		description:
			"Package source for npm or git packages. Use the string form to load all resources or the object form to filter resources.",
	},
);

const StringArraySchema = Type.Array(Type.String());

const SkillsInputSchema = Type.Union(
	[
		StringArraySchema,
		Type.Object(
			{
				enableSkillCommands: Type.Optional(Type.Boolean()),
				customDirectories: Type.Optional(StringArraySchema),
			},
			{ deprecated: true },
		),
	],
	{ description: "Local skill file paths or directories." },
);

export const StorageSelectionSchema = Type.Union([
	Type.Object(
		{
			path: Type.Optional(Type.String({ description: "Database path relative to the Atomic home directory." })),
			memory: Type.Optional(Type.Boolean({ description: "Explicitly select ephemeral storage." })),
			prefix: Type.Optional(Type.String()),
		},
		{
			additionalProperties: false,
			not: { required: ["path", "memory"], properties: { path: { minLength: 1 }, memory: { const: true } } },
		},
	),
	Type.Object(
		{
			adapter: Type.String({ minLength: 1, description: "User-installed storage adapter module specifier." }),
			options: Type.Optional(
				Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()])),
			),
			secrets: Type.Optional(
				Type.Record(
					Type.String(),
					Type.Union([
						Type.Object({ env: Type.String() }, { additionalProperties: false }),
						Type.Object({ file: Type.String() }, { additionalProperties: false }),
					]),
				),
			),
			prefix: Type.Optional(Type.String()),
		},
		{ additionalProperties: false },
	),
]);

export const SessionStorageSelectionSchema = Type.Union([
	StorageSelectionSchema,
	Type.Object({ dir: Type.String() }, { additionalProperties: false }),
]);

export const SettingsSchema = Type.Object(
	{
		$schema: Type.Optional(Type.String({ description: "JSON Schema reference." })),
		storage: Type.Optional(StorageSelectionSchema),
		sessions: Type.Optional(Type.Object({ storage: Type.Optional(SessionStorageSelectionSchema) })),
		lastChangelogVersion: Type.Optional(Type.String()),
		firstRunOnboardingStartedVersion: Type.Optional(
			Type.String({ description: "Managed onboarding state; leave unchanged." }),
		),
		onboardedVersion: Type.Optional(
			Type.String({ description: "Managed onboarding completion state; leave unchanged." }),
		),
		defaultProvider: Type.Optional(Type.String()),
		defaultModel: Type.Optional(Type.String()),
		decisionModel: Type.Optional(
			Type.String({
				description:
					'Classifier model used for decisions (decide() and structured_output calls without their own model). Unset ("") by default, raising an error on first use until set to an exact registered classifier provider/model ID.',
				default: SETTINGS_DEFAULTS.decisionModel,
			}),
		),
		compactionModel: Type.Optional(
			Type.String({
				description:
					'Compaction model: "auto" or an empty string clears the context window at compaction and lets the agent recover from session history; an exact provider/model selects a registered compactor model, whose output replaces the context. A chat or classifier model saved here is reset to "auto".',
			}),
		),
		defaultThinkingLevel: Type.Optional(ModelThinkingLevelSchema),
		modelThinkingLevels: Type.Optional(
			Type.Record(Type.String(), ModelThinkingLevelSchema, {
				description: 'Per-model default thinking level overrides keyed by "provider/modelId".',
			}),
		),
		fallbackModels: Type.Optional(
			Type.Array(Type.String(), {
				description:
					'Ordered main-chat fallback models, written as "provider/model" with an optional thinking-level suffix such as ":high".',
			}),
		),
		transport: Type.Optional(
			Type.Union(
				[Type.Literal("auto"), Type.Literal("sse"), Type.Literal("websocket"), Type.Literal("websocket-cached")],
				{ default: SETTINGS_DEFAULTS.transport },
			),
		),
		steeringMode: Type.Optional(
			Type.Union([Type.Literal("all"), Type.Literal("one-at-a-time")], {
				default: SETTINGS_DEFAULTS.steeringMode,
			}),
		),
		followUpMode: Type.Optional(
			Type.Union([Type.Literal("all"), Type.Literal("one-at-a-time")], {
				default: SETTINGS_DEFAULTS.followUpMode,
			}),
		),
		theme: Type.Optional(Type.String()),
		enableAnalytics: Type.Optional(
			Type.Boolean({
				description: "Opt in to analytics data sharing. Storage only; Atomic does not transmit analytics.",
			}),
		),
		trackingId: Type.Optional(
			Type.String({ description: "Analytics tracking identifier, generated when analytics is enabled." }),
		),
		deviceId: Type.Optional(
			Type.String({
				description: "Stable installation UUID, generated when authentication first needs it. Global only.",
			}),
		),
		showCacheMissNotices: Type.Optional(
			Type.Boolean({
				description: "Show cache cost and provider recovery notices.",
				default: SETTINGS_DEFAULTS.showCacheMissNotices,
			}),
		),
		compaction: Type.Optional(CompactionSettingsSchema),
		branchSummary: Type.Optional(BranchSummarySettingsSchema),
		sessionSummary: Type.Optional(SessionSummarySettingsSchema),
		snapshots: Type.Optional(SnapshotSettingsSchema),
		resume: Type.Optional(ResumeSettingsSchema),
		retry: Type.Optional(RetrySettingsSchema),
		hideThinkingBlock: Type.Optional(Type.Boolean({ default: SETTINGS_DEFAULTS.hideThinkingBlock })),
		anthropicThinkingDisplay: Type.Optional(
			Type.Union([Type.Literal("updates"), Type.Literal("summarized")], {
				description: "On supported Claude models, choose visible progress updates or reasoning summaries.",
			}),
		),
		externalEditor: Type.Optional(
			Type.String({ description: "Command for Ctrl+G external editor; takes precedence over VISUAL and EDITOR." }),
		),
		shellPath: Type.Optional(
			Type.String({
				description: "Custom shell path, for example for Cygwin on Windows, with support for leading ~ expansion.",
			}),
		),
		quietStartup: Type.Optional(
			Type.Union([Type.Boolean(), Type.Literal("header")], {
				description: 'When true, hide all startup output. When "header", keep only the startup header.',
				default: SETTINGS_DEFAULTS.quietStartup,
			}),
		),
		defaultProjectTrust: Type.Optional(
			Type.Union([Type.Literal("ask"), Type.Literal("always"), Type.Literal("never")], {
				description: "Global setting only.",
				default: SETTINGS_DEFAULTS.defaultProjectTrust,
			}),
		),
		shellCommandPrefix: Type.Optional(
			Type.String({
				description:
					"Shell code run before every bash command, for example to activate a Python virtual environment.",
			}),
		),
		shellEnvironmentPolicy: Type.Optional(
			Type.Object(
				{
					inherit: Type.Optional(
						Type.Union([Type.Literal("all"), Type.Literal("core"), Type.Literal("none")], {
							description:
								'Where the variables a shell command gets start from: "all" (default), "core" (PATH, HOME, USER, SHELL, TMPDIR and the like), or "none".',
						}),
					),
					ignoreDefaultExcludes: Type.Optional(
						Type.Boolean({
							description:
								"If false, drop every variable whose name contains KEY, SECRET or TOKEN, ignoring case. Default true: keep them.",
						}),
					),
					exclude: Type.Optional(
						Type.Array(Type.String(), {
							description: "Patterns of variable names to drop, with * and ?, ignoring case, such as AWS_*.",
						}),
					),
					set: Type.Optional(
						Type.Record(Type.String(), Type.String(), { description: "Variables to set, after the drops." }),
					),
					includeOnly: Type.Optional(
						Type.Array(Type.String(), {
							description: "If not empty, patterns of the only variable names to keep, ignoring case.",
						}),
					),
				},
				{ additionalProperties: false },
			),
		),
		loadShellStartupFiles: Type.Optional(
			Type.Boolean({
				description:
					"Give shell commands the aliases, functions and PATH from your interactive shell's startup files (~/.bashrc, ~/.zshrc, your PowerShell profile). Set false to run commands without them.",
				default: SETTINGS_DEFAULTS.loadShellStartupFiles,
			}),
		),
		search: Type.Optional(SearchSettingsSchema),
		npmCommand: Type.Optional(
			Type.Array(Type.String(), {
				description:
					'Command used for npm package lookup and installation, in argv form such as ["mise", "exec", "node@20", "--", "npm"].',
			}),
		),
		selfUpdateCommand: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 1,
				description:
					'Command `atomic update` runs to update Atomic itself, in argv form such as ["mise", "use", "-g", "npm:{packageName}@{version}"]. Placeholders: {packageName}, {version}, {installSpec}. ATOMIC_SELF_UPDATE_COMMAND takes precedence. Global setting only.',
			}),
		),
		collapseChangelog: Type.Optional(
			Type.Boolean({
				description: "Show the condensed changelog after update; use /changelog for the full changelog.",
				default: SETTINGS_DEFAULTS.collapseChangelog,
			}),
		),
		debug: Type.Optional(
			Type.Boolean({
				description:
					"Debug mode: turn on every debug output and write it to the debug log that /debug shows. Global setting only.",
				default: SETTINGS_DEFAULTS.debug,
			}),
		),
		enableInstallTelemetry: Type.Optional(
			Type.Boolean({
				description: "Send an anonymous version-adoption ping on eligible interactive launches.",
				default: SETTINGS_DEFAULTS.enableInstallTelemetry,
			}),
		),
		packages: Type.Optional(
			Type.Array(PackageSourceSchema, {
				description: "npm or git package sources, as strings or objects with resource filtering.",
			}),
		),
		extensions: Type.Optional(
			Type.Array(Type.String(), { description: "Local extension file paths or directories." }),
		),
		skills: Type.Optional(SkillsInputSchema),
		prompts: Type.Optional(
			Type.Array(Type.String(), { description: "Local prompt template file paths or directories." }),
		),
		themes: Type.Optional(Type.Array(Type.String(), { description: "Local theme file paths or directories." })),
		enableSkillCommands: Type.Optional(
			Type.Boolean({
				description: "Register skills as /skill:name commands.",
				default: SETTINGS_DEFAULTS.enableSkillCommands,
			}),
		),
		terminal: Type.Optional(TerminalSettingsSchema),
		herdr: Type.Optional(HerdrSettingsSchema),
		images: Type.Optional(ImageSettingsSchema),
		enabledModels: Type.Optional(
			Type.Array(Type.String(), {
				description: "Model patterns for cycling, in the same format as the --models CLI flag.",
			}),
		),
		defaultTools: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"Initial tool selection. Plain names replace the inherited selection; +name and -name entries add or remove tools.",
			}),
		),
		doubleEscapeAction: Type.Optional(
			Type.Union([Type.Literal("fork"), Type.Literal("tree"), Type.Literal("none")], {
				description: "Action for double-escape with an empty editor.",
				default: SETTINGS_DEFAULTS.doubleEscapeAction,
			}),
		),
		treeFilterMode: Type.Optional(
			Type.Union(
				[
					Type.Literal("default"),
					Type.Literal("no-tools"),
					Type.Literal("user-only"),
					Type.Literal("labeled-only"),
					Type.Literal("all"),
				],
				{
					description: "Default filter when opening /tree.",
					default: SETTINGS_DEFAULTS.treeFilterMode,
				},
			),
		),
		thinkingBudgets: Type.Optional(
			thinkingBudgetsSettings({
				description: "Custom token budgets for thinking levels.",
			}),
		),
		editorPaddingX: Type.Optional(
			Type.Number({
				description: "Horizontal padding for the input editor (0-3).",
				default: SETTINGS_DEFAULTS.editorPaddingX,
			}),
		),
		outputPad: Type.Optional(
			Type.Union([Type.Literal(0), Type.Literal(1)], {
				description: "Horizontal padding for transcript content.",
				default: SETTINGS_DEFAULTS.outputPad,
			}),
		),
		autocompleteMaxVisible: Type.Optional(
			Type.Number({
				description: "Maximum visible items in the autocomplete dropdown (3-20).",
				default: SETTINGS_DEFAULTS.autocompleteMaxVisible,
			}),
		),
		showHardwareCursor: Type.Optional(
			Type.Boolean({ description: "Show the terminal cursor while still positioning it for IME." }),
		),
		fullscreenScrollbar: Type.Optional(
			Type.Union([Type.Literal("auto"), Type.Literal("always"), Type.Literal("hidden")], {
				description: "Fullscreen transcript scrollbar visibility.",
				default: SETTINGS_DEFAULTS.fullscreenScrollbar,
			}),
		),
		fullscreenExitOutput: Type.Optional(
			Type.Union([Type.Literal("transcript"), Type.Literal("resume-hint")], {
				description:
					"What the terminal keeps when a fullscreen session exits: the final transcript with a resume hint, or only the resume hint.",
				default: SETTINGS_DEFAULTS.fullscreenExitOutput,
			}),
		),
		fullscreenCopyOnSelect: Type.Optional(
			Type.Boolean({
				description: "Copy fullscreen text selections automatically on mouse release.",
				default: SETTINGS_DEFAULTS.fullscreenCopyOnSelect,
			}),
		),
		fullscreenWheelScrollLines: Type.Optional(
			Type.Union([Type.Number(), Type.Literal("auto")], {
				description: "Lines scrolled per wheel event in fullscreen mode; numeric values are clamped from 1 to 100.",
				default: SETTINGS_DEFAULTS.fullscreenWheelScrollLines,
			}),
		),
		codemode: Type.Optional(CodemodeSettingsSchema),
		markdown: Type.Optional(MarkdownSettingsSchema),
		warnings: Type.Optional(WarningSettingsSchema),
		tasks: Type.Optional(TaskSettingsSchema),
		httpProxy: Type.Optional(
			Type.String({
				description:
					"Proxy URL applied as HTTP_PROXY and HTTPS_PROXY for Atomic-managed HTTP clients. Global only.",
			}),
		),
		httpIdleTimeoutMs: Type.Optional(
			timeoutSetting({
				description:
					'HTTP idle timeout as milliseconds, a duration such as "30s", "5m", or "1h", or "disabled"; 0 or "disabled" disables it.',
				default: SETTINGS_DEFAULTS.httpIdleTimeoutMs,
			}),
		),
		cacheWarming: Type.Optional(
			Type.Union([Type.Literal("off"), Type.Literal("streaming"), Type.Literal("idle")], {
				description:
					'Cache-warming profile. "idle" also warms between agent runs. Global only because each refresh costs money.',
				default: SETTINGS_DEFAULTS.cacheWarming,
			}),
		),
		websocketConnectTimeoutMs: Type.Optional(
			timeoutSetting({
				description:
					'WebSocket connect or open handshake timeout as milliseconds, a duration such as "30s", or "disabled"; 0 or "disabled" disables it.',
			}),
		),
		streamDeadlineMs: Type.Optional(
			timeoutSetting({
				description:
					'Maximum wait for provider stream progress (keepalives do not count), as milliseconds, a duration such as "30s", or "disabled"; 0 or "disabled" disables the progress timer.',
			}),
		),
		queueMode: Type.Optional(
			Type.Union([Type.Literal("all"), Type.Literal("one-at-a-time")], {
				description: "Legacy setting migrated to steeringMode.",
				deprecated: true,
			}),
		),
		websockets: Type.Optional(
			Type.Boolean({ description: "Legacy setting migrated to transport.", deprecated: true }),
		),
	},
	{ additionalProperties: true },
);

type SettingsInput = Static<typeof SettingsSchema>;

export interface CompactionSettings extends Static<typeof CompactionSettingsSchema> {}
export interface BranchSummarySettings extends Static<typeof BranchSummarySettingsSchema> {}
export interface SessionSummarySettings extends Static<typeof SessionSummarySettingsSchema> {}
export interface SnapshotSettings extends Static<typeof SnapshotSettingsSchema> {}
export interface ResumeSettings extends Static<typeof ResumeSettingsSchema> {}
export interface ProviderRetrySettings extends Static<typeof ProviderRetrySettingsSchema> {}
export interface RetrySettings extends Omit<Static<typeof RetrySettingsSchema>, "maxDelayMs"> {}
export interface TerminalSettings extends Static<typeof TerminalSettingsSchema> {}
export interface ImageSettings extends Static<typeof ImageSettingsSchema> {}
export interface SearchSettings extends Static<typeof SearchSettingsSchema> {}
export interface ThinkingBudgetsSettings extends Static<typeof ThinkingBudgetsSettingsSchema> {}
export type MermaidRenderingMode = NonNullable<Static<typeof MarkdownSettingsSchema>["mermaid"]>;
export interface MarkdownSettings extends Static<typeof MarkdownSettingsSchema> {}
export interface WarningSettings extends Static<typeof WarningSettingsSchema> {}
export interface TaskSettings extends Static<typeof TaskSettingsSchema> {}
export type CodemodeMode = Static<typeof CodemodeModeSchema>;
export interface CodemodeSettings extends Static<typeof CodemodeSettingsSchema> {}
export type DefaultProjectTrust = NonNullable<SettingsInput["defaultProjectTrust"]>;
export type QuietStartup = NonNullable<SettingsInput["quietStartup"]>;
export type TransportSetting = NonNullable<SettingsInput["transport"]>;
export type PackageSource = Static<typeof PackageSourceSchema>;
export type FullscreenExitOutput = NonNullable<SettingsInput["fullscreenExitOutput"]>;
export type CacheWarmingMode = NonNullable<SettingsInput["cacheWarming"]>;
export interface Settings extends Omit<SettingsInput, "queueMode" | "retry" | "skills" | "websockets"> {
	retry?: RetrySettings;
	skills?: string[];
}
