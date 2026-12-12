import type { ThinkingLevel } from "@bastani/atomic-agent-core";
import { normalizeProviderId } from "@bastani/atomic-ai";
import type { Api, Model } from "@bastani/atomic-ai/compat";
import { createTimeoutSignal } from "@bastani/atomic-timers";
import chalk from "chalk";
import { APP_NAME } from "../config.js";
import { raceWithAbortSignal } from "../utils/abort.js";
import { accountModelListProblems, withoutGuessedModels } from "./account-model-list.ts";
import { normalizeProviderKeys } from "./azure-provider-compat.js";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import { formatModelLabel } from "./model-label.ts";
import { resolveCliModel } from "./model-resolver-cli.ts";
import { findPreferredAvailableModel } from "./model-resolver-defaults.ts";
import { buildFallbackModel } from "./model-resolver-patterns.ts";
import type { InitialModelResult, ScopedModel } from "./model-resolver-types.ts";
import type { ModelRuntime } from "./model-runtime.js";
import { isOfflineModeEnabled } from "./package-manager-env.ts";
import { removedProviderMessage } from "./removed-providers.ts";

const STARTUP_EXTENSION_REFRESH_TIMEOUT_MS = 3_000;

async function discoverExtensionDefault(
	provider: string,
	modelId: string,
	runtime: ModelRuntime,
): Promise<Model<Api> | undefined> {
	if (
		!runtime.getRegisteredProviderConfig?.(provider)?.refreshModels ||
		!runtime.isNetworkRefreshEnabled() ||
		isOfflineModeEnabled() ||
		!runtime.hasConfiguredAuth(provider)
	)
		return undefined;

	const { signal, clear } = createTimeoutSignal(STARTUP_EXTENSION_REFRESH_TIMEOUT_MS);
	try {
		await raceWithAbortSignal(runtime.refresh({ providers: [provider], signal }), signal);
		return runtime.getModel(provider, modelId);
	} catch {
		return undefined;
	} finally {
		clear();
	}
}

const CONFIGURED_DEFAULT_MODEL_UNAVAILABLE_MESSAGE =
	"Configured default model is unavailable or unsupported. Update defaultProvider/defaultModel or use /model.";

/**
 * Explain a saved GitHub Copilot model an authenticated catalog lacks. Copilot models beyond the
 * built-in catalog come from the account's model list, which is cached only after a catalog refresh.
 */
export function uncachedCopilotModelHint(
	provider: string,
	modelId: string,
	modelRuntime: Pick<ModelRuntime, "getModel" | "hasConfiguredAuth">,
): string | undefined {
	provider = normalizeProviderId(provider);
	if (provider !== "github-copilot" || modelRuntime.getModel(provider, modelId)) return undefined;
	if (!modelRuntime.hasConfiguredAuth(provider)) return undefined;
	return `it is not in the cached GitHub Copilot model list; run "${APP_NAME} update --models" to refresh it`;
}

/**
 * The available models Atomic may pick by itself: not the built-in models of a provider whose account model list it
 * couldn't fetch (see `withoutGuessedModels`). A ModelRuntime-shaped object of an SDK caller offers them all.
 */
function pickableModels(modelRuntime: ModelRuntime): Model<Api>[] {
	const available = modelRuntime.getAvailableSnapshot();
	return [...(modelRuntime[withoutGuessedModels]?.(available) ?? available)];
}

async function buildConfiguredProviderFallbackModel(
	provider: string,
	modelId: string,
	modelRuntime: ModelRuntime,
): Promise<Model<Api> | undefined> {
	return buildFallbackModel(provider, modelId, await [...modelRuntime.getAvailableSnapshot()]);
}

/**
 * Resolve a model reference persisted in a session. Exact unauthenticated
 * models are authoritative failures; only an absent id may be reconstructed
 * from an authenticated model for the same dynamic/custom provider.
 */
export async function resolveRestoredModelReference(
	provider: string,
	modelId: string,
	modelRuntime: ModelRuntime,
): Promise<Model<Api> | undefined> {
	provider = normalizeProviderId(provider);
	const found = modelRuntime.getModel(provider, modelId);
	if (found) return modelRuntime.hasConfiguredAuth(found.provider) ? found : undefined;
	if (!modelRuntime.canRestoreUnknownModel(provider, modelId)) return undefined;
	return buildConfiguredProviderFallbackModel(provider, modelId, modelRuntime);
}

/**
 * Find the initial model to use based on priority:
 * 1. CLI args (provider + model)
 * 2. First model from scoped models (if not continuing/resuming)
 * 3. Restored from session (if continuing/resuming)
 * 4. Saved default from settings
 * 5. First available model with valid API key
 */
export async function findInitialModel(options: {
	cliProvider?: string;
	cliModel?: string;
	scopedModels: ScopedModel[];
	isContinuing: boolean;
	defaultProvider?: string;
	defaultModelId?: string;
	defaultThinkingLevel?: ThinkingLevel;
	modelThinkingLevels?: Record<string, ThinkingLevel>;
	modelRuntime: ModelRuntime;
}): Promise<InitialModelResult> {
	const {
		cliProvider,
		cliModel,
		scopedModels,
		isContinuing,
		defaultProvider: configuredDefaultProvider,
		defaultModelId,
		defaultThinkingLevel,
		modelThinkingLevels: configuredThinkingLevels,
		modelRuntime,
	} = options;
	const defaultProvider = configuredDefaultProvider ? normalizeProviderId(configuredDefaultProvider) : undefined;
	const modelThinkingLevels = configuredThinkingLevels ? normalizeProviderKeys(configuredThinkingLevels) : undefined;

	let model: Model<Api> | undefined;
	let thinkingLevel: ThinkingLevel = DEFAULT_THINKING_LEVEL;

	if (cliProvider && cliModel) {
		const resolved = resolveCliModel({
			cliProvider,
			cliModel,
			modelRuntime,
		});
		if (resolved.error) {
			console.error(chalk.red(resolved.error));
			process.exit(1);
		}
		if (resolved.model) {
			return {
				model: resolved.model,
				thinkingLevel: DEFAULT_THINKING_LEVEL,
				fallbackMessage: undefined,
			};
		}
	}

	if (scopedModels.length > 0 && !isContinuing) {
		const scopedModel = scopedModels[0];
		const perModel = modelThinkingLevels?.[`${scopedModel.model.provider}/${scopedModel.model.id}`];
		return {
			model: scopedModel.model,
			thinkingLevel: scopedModel.thinkingLevel ?? perModel ?? defaultThinkingLevel ?? DEFAULT_THINKING_LEVEL,
			fallbackMessage: undefined,
		};
	}

	if (defaultProvider && defaultModelId) {
		const found =
			modelRuntime.getModel(defaultProvider, defaultModelId) ??
			(await discoverExtensionDefault(defaultProvider, defaultModelId, modelRuntime));
		if (found && modelRuntime.hasConfiguredAuth(found.provider)) {
			model = found;
			const perModel = modelThinkingLevels?.[`${defaultProvider}/${defaultModelId}`];
			if (perModel) thinkingLevel = perModel;
			else if (defaultThinkingLevel) thinkingLevel = defaultThinkingLevel;
			return { model, thinkingLevel, fallbackMessage: undefined };
		}
		const removed = removedProviderMessage(defaultProvider, 'settings.json "defaultProvider"');
		if (removed) {
			return {
				model: undefined,
				thinkingLevel: DEFAULT_THINKING_LEVEL,
				fallbackMessage: removed,
				fallbackReason: "configured-provider-unsupported",
			};
		}
		if (!modelRuntime.getProvider(defaultProvider)) {
			return {
				model: undefined,
				thinkingLevel: DEFAULT_THINKING_LEVEL,
				fallbackMessage: CONFIGURED_DEFAULT_MODEL_UNAVAILABLE_MESSAGE,
				fallbackReason: "configured-provider-unsupported",
			};
		}
		const uncachedHint = uncachedCopilotModelHint(defaultProvider, defaultModelId, modelRuntime);
		if (uncachedHint) {
			return {
				model: undefined,
				thinkingLevel: DEFAULT_THINKING_LEVEL,
				fallbackMessage: `Configured default model ${formatModelLabel({ provider: defaultProvider, id: defaultModelId })} is unavailable: ${uncachedHint}, or choose another model with /model.`,
				fallbackReason: "configured-provider-unsupported",
			};
		}
	}

	// A model picked here is one the account offers: not a built-in model of a provider whose account model list Atomic
	// couldn't save (unavailable) or fetch (left out of the pick). Without one, say why instead of how to sign in.
	const availableModels = pickableModels(modelRuntime);
	if (availableModels.length > 0) {
		return {
			model: findPreferredAvailableModel(availableModels),
			thinkingLevel: DEFAULT_THINKING_LEVEL,
			fallbackMessage: undefined,
		};
	}

	const [unlisted] = modelRuntime[accountModelListProblems]?.() ?? [];
	return {
		model: undefined,
		thinkingLevel: DEFAULT_THINKING_LEVEL,
		fallbackMessage: unlisted?.error.message,
	};
}

/**
 * Restore model from session, with fallback to available models
 */
export async function restoreModelFromSession(
	savedProvider: string,
	savedModelId: string,
	currentModel: Model<Api> | undefined,
	shouldPrintMessages: boolean,
	modelRuntime: ModelRuntime,
): Promise<{
	model: Model<Api> | undefined;
	fallbackMessage: string | undefined;
}> {
	const savedLabel = formatModelLabel({ provider: savedProvider, id: savedModelId });
	const exactRestoredModel = modelRuntime.getModel(savedProvider, savedModelId);
	const restoredModel = await resolveRestoredModelReference(savedProvider, savedModelId, modelRuntime);

	if (restoredModel) {
		if (shouldPrintMessages) {
			console.log(chalk.dim(`Restored model: ${savedLabel}`));
		}
		return { model: restoredModel, fallbackMessage: undefined };
	}

	const reason = exactRestoredModel
		? "no auth configured"
		: (uncachedCopilotModelHint(savedProvider, savedModelId, modelRuntime) ?? "model no longer exists");

	if (shouldPrintMessages) {
		console.error(chalk.yellow(`Warning: Could not restore model ${savedLabel} (${reason}).`));
	}

	if (currentModel) {
		if (shouldPrintMessages) {
			console.log(chalk.dim(`Falling back to: ${formatModelLabel(currentModel)}`));
		}
		return {
			model: currentModel,
			fallbackMessage: `Could not restore model ${savedLabel} (${reason}). Using ${formatModelLabel(currentModel)}.`,
		};
	}

	const availableModels = pickableModels(modelRuntime);
	const fallbackModel = findPreferredAvailableModel(availableModels);
	if (fallbackModel) {
		if (shouldPrintMessages) {
			console.log(chalk.dim(`Falling back to: ${formatModelLabel(fallbackModel)}`));
		}

		return {
			model: fallbackModel,
			fallbackMessage: `Could not restore model ${savedLabel} (${reason}). Using ${formatModelLabel(fallbackModel)}.`,
		};
	}

	const [unlisted] = modelRuntime[accountModelListProblems]?.() ?? [];
	return {
		model: undefined,
		fallbackMessage: unlisted && `Could not restore model ${savedLabel} (${reason}). ${unlisted.error.message}`,
	};
}
