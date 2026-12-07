import { normalizeProviderId } from "@bastani/atomic-ai";
import { type Api, clampThinkingLevel, type Model } from "@bastani/atomic-ai/compat";
import { raceWithAbortSignal } from "../utils/abort.js";
import { accountModelListProblems, notInAccountModelList, retryAccountModelLists } from "./account-model-list.ts";
import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import { INTERACTIVE_MODEL_REFRESH_TIMEOUT_MS } from "./model-refresh-timeout.ts";
import { findInitialModel } from "./model-resolver-initial.ts";
import { sessionLifetime } from "./session-lifecycle-work.ts";
import { isUnknownModel } from "./unknown-model.ts";

/**
 * The model a session's turn was stopped on because the account's list, read again, didn't offer it: later turns on the
 * same model stop the same way while the list still leaves it out, though nothing needs reading again.
 */
const refusedModels = new WeakMap<object, Model<Api>>();

/** The error that stops a turn on `model` when its provider's list reads and doesn't offer it, or undefined. */
function notOffered(runtime: AgentSession["_modelRuntime"], model: Model<Api>): Error | undefined {
	const provider = model.provider;
	const stillUnread = (runtime[accountModelListProblems]?.() ?? []).some((problem) => problem.provider === provider);
	const offered = runtime.getAvailableSnapshot().filter((candidate) => candidate.provider === provider);
	if (stillUnread || offered.some((candidate) => candidate.id === model.id)) return undefined;
	return notInAccountModelList(
		provider,
		model.id,
		offered.map((candidate) => candidate.id),
	);
}

/** What {@link readAccountModelListsAgain} reads again while the turn waits for it, and how long it waits. */
interface Reading {
	readonly runtime: AgentSession["_modelRuntime"];
	readonly model: Model<Api> | undefined;
	readonly noModel: boolean;
	readonly signal: AbortSignal;
}

/**
 * Before a turn, read again each account model list whose newest read failed: the list of the turn's provider, or every
 * such list while the session has no model. A failed read is never kept past the next message.
 *
 * The turn waits for the read at most 15 seconds, or until the session closes; then it goes on with what is known, so a
 * list still unread stops it with that error. A session that started on no model because of the failure starts this
 * turn on the model and thinking level a new session would start on, once the list reads. A turn on a model the list,
 * once read, doesn't offer stops with an error naming models it does offer, before the provider would refuse it.
 */
export async function readAccountModelListsAgain(session: AgentSession): Promise<void> {
	const runtime = session._modelRuntime;
	const model = session.model;
	const noModel = model === undefined || isUnknownModel(model);
	// A model that never resolved to a provider has no list to read; the turn's own check names it.
	if (!noModel && typeof model.provider !== "string") return;
	if (!noModel && refusedModels.get(session) === model) {
		const refused = notOffered(runtime, model);
		if (refused) throw refused;
		refusedModels.delete(session);
	}
	// Most turns have nothing to read again: they make no signal, timer or listener, so a session keeps none of them.
	const provider = noModel ? undefined : normalizeProviderId(model.provider);
	const unread = (runtime[accountModelListProblems]?.() ?? []).some(
		(problem) => provider === undefined || problem.provider === provider,
	);
	if (!unread) return;
	const lifetime = sessionLifetime(session);
	const bound = new AbortController();
	const stop = () => bound.abort();
	if (lifetime.aborted) stop();
	lifetime.addEventListener("abort", stop, { once: true });
	const timer = setTimeout(stop, INTERACTIVE_MODEL_REFRESH_TIMEOUT_MS);
	timer.unref?.();
	try {
		await readWithin(session, { runtime, model, noModel, signal: bound.signal });
	} finally {
		clearTimeout(timer);
		lifetime.removeEventListener("abort", stop);
	}
}

async function readWithin(session: AgentSession, { runtime, model, noModel, signal }: Reading): Promise<void> {
	const reading = runtime[retryAccountModelLists]?.(noModel || !model ? undefined : [model.provider], signal);
	if (!reading) return;
	let readAgain: boolean;
	try {
		// The whole read, its configuration load included, is bounded: the refresh may go on, but the turn doesn't wait.
		readAgain = await raceWithAbortSignal(reading, signal);
	} catch {
		// Past the bound, closed, or failed: the failure stays recorded, and the turn's own checks report it.
		return;
	}
	if (!readAgain || signal.aborted || session.model !== model) return;
	if (!noModel && model) {
		// A list that now reads, and doesn't offer the model the session is on, would only have the provider refuse it.
		const refused = notOffered(runtime, model);
		if (refused) {
			refusedModels.set(session, model);
			throw refused;
		}
		return;
	}
	const settings = session.settingsManager;
	const initial = await findInitialModel({
		scopedModels: [],
		isContinuing: false,
		defaultProvider: settings.getDefaultProvider(),
		defaultModelId: settings.getDefaultModel(),
		defaultThinkingLevel: settings.getDefaultThinkingLevel(),
		modelThinkingLevels: settings.getAllModelThinkingLevels(),
		modelRuntime: runtime,
	});
	if (!initial.model || signal.aborted || session.model !== model) return;
	// The level a new session on this model starts at (see createAgentSession): the model's own, else the default.
	const level =
		settings.getModelThinkingLevel(initial.model.provider, initial.model.id) ??
		settings.getDefaultThinkingLevel() ??
		DEFAULT_THINKING_LEVEL;
	session.agent.state.model = initial.model;
	session.agent.state.thinkingLevel = clampThinkingLevel(initial.model, level);
	session._refreshBaseSystemPromptFromActiveTools();
}
