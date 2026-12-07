import { clampThinkingLevel } from "@bastani/atomic-ai/compat";
import { retryAccountModelLists } from "./account-model-list.ts";
import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import { INTERACTIVE_MODEL_REFRESH_TIMEOUT_MS } from "./model-refresh-timeout.ts";
import { findInitialModel } from "./model-resolver-initial.ts";
import { sessionLifetime } from "./session-lifecycle-work.ts";
import { isUnknownModel } from "./unknown-model.ts";

/**
 * Before a turn, read again each account model list whose newest read failed: the list of the turn's provider, or every
 * such list while the session has no model. A failed read is never kept past the next message.
 *
 * A session that started on no model because of that failure starts this turn on the model a new session would start
 * on, once the list reads.
 */
export async function readAccountModelListsAgain(session: AgentSession): Promise<void> {
	const runtime = session._modelRuntime;
	const model = session.model;
	const noModel = model === undefined || isUnknownModel(model);
	const signal = AbortSignal.any([
		sessionLifetime(session),
		AbortSignal.timeout(INTERACTIVE_MODEL_REFRESH_TIMEOUT_MS),
	]);
	const readAgain = await runtime[retryAccountModelLists]?.(noModel ? undefined : [model.provider], signal);
	if (!readAgain || !noModel || session.model !== model) return;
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
	if (!initial.model || session.model !== model) return;
	session.agent.state.model = initial.model;
	session.agent.state.thinkingLevel = clampThinkingLevel(initial.model, initial.thinkingLevel);
	session._refreshBaseSystemPromptFromActiveTools();
}
