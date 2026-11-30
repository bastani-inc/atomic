import { type AnyModel, type ClassifierApi, type ClassifierModel, isModelType } from "@bastani/atomic-ai";
import {
	DecisionConfigError,
	type DecisionConfigSource,
	DecisionModelUnavailableError,
	type DecisionSettingsScope,
} from "../decision/errors.js";
import type { DecisionModelSelectionOptions, StructuredOutputModel } from "./types.js";

/** What kind of registered model a `decisionModel` value names. */
export type DecisionModelKind = "unset" | "auto" | "classifier" | "chat" | "compactor" | "image" | "unknown";

/**
 * Classify a `decisionModel` string across every registered entry matching `provider/id`.
 * Dual-registered models (such as `llama.cpp`, registered as both chat and classifier) resolve as `"classifier"`.
 */
export function classifyDecisionModel(configured: string, models: readonly AnyModel[]): DecisionModelKind {
	const value = configured.trim();
	if (value === "") return "unset";
	if (value === "auto") return "auto";
	const matches = models.filter((candidate) => `${candidate.provider}/${candidate.id}` === value);
	if (matches.length === 0) return "unknown";
	if (matches.some((candidate) => isModelType(candidate, "classifier"))) return "classifier";
	if (matches.some((candidate) => isModelType(candidate, "compactor"))) return "compactor";
	if (matches.some((candidate) => isModelType(candidate, "image"))) return "image";
	return "chat";
}

export function splitProviderModelId(value: string): { provider: string; modelId: string } | undefined {
	const separator = value.indexOf("/");
	if (separator <= 0 || separator >= value.length - 1) return undefined;
	return { provider: value.slice(0, separator), modelId: value.slice(separator + 1) };
}

export function validateDecisionModelFormat(
	model: unknown,
	source: DecisionConfigSource,
	scope?: DecisionSettingsScope,
): string {
	const invalid = () =>
		new DecisionConfigError({
			code: "invalid-setting",
			source,
			field: "decisionModel",
			...(scope ? { scope } : {}),
		});
	if (typeof model !== "string" || model.trim() !== model) throw invalid();
	if (model === "") return "";
	if (model === "auto" || !splitProviderModelId(model)) throw invalid();
	return model;
}

export function resolveRegisteredClassifierModel(
	configured: string,
	modelRegistry: DecisionModelSelectionOptions["modelRegistry"],
): ClassifierModel<ClassifierApi> | undefined {
	const parts = splitProviderModelId(configured);
	if (!parts) return undefined;
	const direct = modelRegistry.getClassifierModel?.(parts.provider, parts.modelId);
	if (direct) return direct;
	const fallback = modelRegistry
		.getAll()
		.find(
			(candidate) => `${candidate.provider}/${candidate.id}` === configured && isModelType(candidate, "classifier"),
		);
	return fallback && isModelType(fallback, "classifier") ? fallback : undefined;
}

/**
 * Resolve the configured `decisionModel` setting: an exact registered classifier model only.
 * Unset (`""`) throws `DecisionModelUnavailableError({ reason: "not-configured" })` on first use.
 * Non-classifier, `"auto"`, or unknown IDs throw `DecisionModelUnavailableError({ reason: "not-in-catalog" })`.
 */
export function resolveDecisionModel(
	options: DecisionModelSelectionOptions,
): Extract<StructuredOutputModel, { kind: "classifier" }> {
	const configured = options.settings.getDecisionModel();
	if (typeof configured !== "string" || configured.trim() !== configured) {
		throw new DecisionConfigError({ code: "invalid-setting", source: "settings", field: "decisionModel" });
	}
	if (configured === "") {
		throw new DecisionModelUnavailableError({ reason: "not-configured" });
	}
	const classifier = resolveRegisteredClassifierModel(configured, options.modelRegistry);
	if (!classifier) {
		throw new DecisionModelUnavailableError({ reason: "not-in-catalog", model: configured });
	}
	return { kind: "classifier", fullId: configured, model: classifier };
}

/** The settings a `decisionModel` migration reads and writes. */
export interface DecisionModelSettings {
	getGlobalSettings(): { decisionModel?: string };
	getProjectSettings(): { decisionModel?: string };
	isProjectTrusted(): boolean;
	setDecisionModel(model: string, scope?: "global" | "project"): void;
	clearProjectDecisionModel?(): void;
}

/**
 * Clear a saved `decisionModel` naming `"auto"` or a registered non-classifier model (`chat`, `compactor`, `image`).
 * Project entries are removed rather than rewritten to `""` so a legacy project value does not shadow a valid global
 * classifier; global entries reset to `""` (unset). Registered classifiers (including dual-registered models such as
 * `llama.cpp`) and unknown IDs are left untouched. Never throws.
 */
export function migrateDecisionModelSettings(
	settings: DecisionModelSettings,
	models: readonly AnyModel[] | (() => readonly AnyModel[]),
): Array<{ scope: "global" | "project"; from: string }> {
	const migrated: Array<{ scope: "global" | "project"; from: string }> = [];
	const scopes: Array<"global" | "project"> = settings.isProjectTrusted() ? ["global", "project"] : ["global"];
	let resolvedModels: readonly AnyModel[] | undefined;
	for (const scope of scopes) {
		try {
			const value = (scope === "global" ? settings.getGlobalSettings() : settings.getProjectSettings())
				.decisionModel;
			if (typeof value !== "string") continue;
			const trimmed = value.trim();
			if (trimmed === "") continue;
			resolvedModels ??= typeof models === "function" ? models() : models;
			const kind = classifyDecisionModel(trimmed, resolvedModels);
			if (kind !== "auto" && kind !== "chat" && kind !== "compactor" && kind !== "image") continue;
			if (scope === "project" && settings.clearProjectDecisionModel) {
				settings.clearProjectDecisionModel();
			} else {
				settings.setDecisionModel("", scope);
			}
			migrated.push({ scope, from: value });
		} catch {
			// A settings file that cannot be written keeps its value; resolution still refuses non-classifiers.
		}
	}
	return migrated;
}
