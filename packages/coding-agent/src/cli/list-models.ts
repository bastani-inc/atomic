/**
 * List available models with optional fuzzy search
 */

import type { Api, Model } from "@bastani/atomic-ai/compat";
import { fuzzyFilter } from "@bastani/atomic-tui";
import chalk from "chalk";
import { accountModelListProblems, retryAccountModelLists } from "../core/account-model-list.ts";
import { formatNoModelsAvailableMessage } from "../core/auth-guidance.ts";
import { formatModelLabel, MODEL_LABEL_FIELD_SEPARATOR } from "../core/model-label.ts";
import { INTERACTIVE_MODEL_REFRESH_TIMEOUT_MS } from "../core/model-refresh-timeout.ts";
import type { ModelRuntime } from "../core/model-runtime.js";
import { type ModelSwitchThinkingSettings, thinkingLevelForModelSwitch } from "../core/model-switch-thinking-level.ts";
import { getModelSearchText } from "../modes/interactive/model-search.ts";
import { formatTokenCount } from "../utils/token-count.ts";

/**
 * List available models, optionally filtered by search pattern.
 *
 * Each row starts with the model's `provider/id`, a tab, and the level `--model provider/id` starts it at (empty for
 * a model without reasoning), so a row's first two fields are exactly what `--model provider/id:level` takes
 * (#4269). Columns are tab-separated for scripts.
 */
export async function listModels(
	modelRuntime: ModelRuntime,
	searchPattern: string | undefined,
	settings: ModelSwitchThinkingSettings,
): Promise<void> {
	const loadError = modelRuntime.getError();
	if (loadError) {
		console.error(chalk.yellow(`Warning: errors loading models.json:\n${loadError}`));
	}
	const catalogWarning = modelRuntime.getWarning();
	if (catalogWarning) {
		console.error(chalk.yellow(`Warning: ${catalogWarning}`));
	}
	// A failed account model list read is never kept: read the list again before listing.
	await modelRuntime[retryAccountModelLists]?.(undefined, AbortSignal.timeout(INTERACTIVE_MODEL_REFRESH_TIMEOUT_MS));
	const unreadableLists = (modelRuntime[accountModelListProblems]?.() ?? []).filter((problem) => problem.local);
	for (const { error } of unreadableLists) console.error(chalk.yellow(`Warning: ${error.message}`));

	const models = modelRuntime.getAvailableSnapshot();

	if (models.length === 0) {
		// The warnings above already say why a provider lists no models and what to change.
		if (unreadableLists.length === 0) console.log(formatNoModelsAvailableMessage());
		return;
	}

	// Apply fuzzy filter if search pattern provided; a display name still finds its model.
	let filteredModels: Model<Api>[] = [...models];
	if (searchPattern) {
		filteredModels = fuzzyFilter([...models], searchPattern, getModelSearchText);
	}

	if (filteredModels.length === 0) {
		console.log(`No models matching "${searchPattern}"`);
		return;
	}

	// Sort by provider, then by model id
	filteredModels.sort((a, b) => {
		const providerCmp = a.provider.localeCompare(b.provider);
		if (providerCmp !== 0) return providerCmp;
		return a.id.localeCompare(b.id);
	});

	const header = ["model", "level", "context", "max-out", "images"];
	console.log(header.join(MODEL_LABEL_FIELD_SEPARATOR));
	for (const model of filteredModels) {
		const row = [
			formatModelLabel(model),
			model.reasoning ? thinkingLevelForModelSwitch(model, { settings }) : "",
			formatTokenCount(model.contextWindow),
			formatTokenCount(model.maxTokens),
			model.input.includes("image") ? "yes" : "no",
		];
		console.log(row.join(MODEL_LABEL_FIELD_SEPARATOR));
	}
}
