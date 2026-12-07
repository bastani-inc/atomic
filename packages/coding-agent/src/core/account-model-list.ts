import { dirname } from "node:path";
import type { RefreshModelsContext } from "@bastani/atomic-ai";
import { ENV_AGENT_DIR } from "../config.js";

/** `code` of the error that stops a request when Atomic can't read or save an account's model list on this machine. */
export const ACCOUNT_MODEL_LIST_UNREADABLE = "account_model_list_unreadable";
/** `code` of the error that stops a turn with no chosen model while Atomic can't fetch an account's model list. */
export const ACCOUNT_MODEL_LIST_UNFETCHED = "account_model_list_unfetched";
/** `code` of the error that stops a turn on a model the account's model list, just read again, doesn't offer. */
export const MODEL_NOT_IN_ACCOUNT_LIST = "model_not_in_account_list";

/** `ModelRuntime[accountModelListError](provider, modelId?)`: the error that stops a request for that model, if any. */
export const accountModelListError = Symbol("accountModelListError");
/** `ModelRuntime[accountModelListProblems]()`: each provider whose account model list it couldn't save or fetch. */
export const accountModelListProblems = Symbol("accountModelListProblems");
/** `ModelRuntime[withoutGuessedModels](models)`: `models` without those Atomic must not pick by itself. */
export const withoutGuessedModels = Symbol("withoutGuessedModels");
/**
 * `ModelRuntime[retryAccountModelLists](providers?, signal?)`: read again the account model list of each provider (of
 * `providers`, or any) whose newest read failed; true when it read any again.
 */
export const retryAccountModelLists = Symbol("retryAccountModelLists");

/**
 * A refresh failed while it fetched or saved a provider account's model list, rather than while it refreshed the
 * provider's catalog. `local` says the failure happened on this machine, saving the list (a file Atomic can't write),
 * rather than fetching it (an HTTP error or no network). Its message is the cause's.
 */
export class AccountModelListReadError extends Error {
	readonly local: boolean;

	constructor(cause: unknown, local: boolean) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "AccountModelListReadError";
		this.local = local;
	}
}

/**
 * `read`, a provider refresh that fetches and saves an account's model list, with every failure it reports marked as an
 * {@link AccountModelListReadError}: local when saving the list to the credential failed. The context is its last
 * argument.
 */
export function readingAccountModelList<TArgs extends unknown[], TResult>(
	read: (...args: TArgs) => Promise<TResult>,
): (...args: TArgs) => Promise<TResult> {
	return async (...args) => {
		const context = args.at(-1) as RefreshModelsContext;
		const save = context.updateCredential;
		const marked = save
			? {
					...context,
					updateCredential: (update: Parameters<typeof save>[0]) =>
						save(update).catch((error: unknown) => {
							throw new AccountModelListReadError(error, true);
						}),
				}
			: context;
		try {
			return await read(...([...args.slice(0, -1), marked] as TArgs));
		} catch (error) {
			throw error instanceof AccountModelListReadError ? error : new AccountModelListReadError(error, false);
		}
	};
}

/** Cause chains are short; the bound only guards against a cycle. */
const MAX_CAUSE_DEPTH = 8;

/** The first error in `error`'s cause chain that a file operation raised: its OS error code, call and path. */
function fileError(error: unknown): { code: string; message: string; path: string; syscall?: string } | undefined {
	let current = error;
	for (let depth = 0; current instanceof Error && depth < MAX_CAUSE_DEPTH; depth++) {
		const { code, path, syscall } = current as NodeJS.ErrnoException;
		if (typeof code === "string" && typeof path === "string")
			return { code, message: current.message, path, ...(typeof syscall === "string" ? { syscall } : {}) };
		current = current.cause;
	}
	return undefined;
}

/** What the account that runs Atomic needs for the file operation `file` names to succeed. */
function accessFix(file: { path: string; syscall?: string }): string {
	// Reading a folder's attributes (the walk of a real path) needs that permission on the folder itself; creating,
	// writing or replacing a file needs write access to the folder that holds it.
	return file.syscall === "lstat" || file.syscall === "stat"
		? `let the account that runs Atomic read the attributes of ${file.path} (on Windows, the "Read attributes" permission on that folder)`
		: `let the account that runs Atomic write in ${dirname(file.path)}`;
}

/** The innermost message of `error`'s cause chain, or `HTTP <status>` for a refused model list request. */
function fetchFailure(error: Error): string {
	const status = /model list request failed: (\d{3})\b/.exec(error.message)?.[1];
	if (status) return `HTTP ${status}`;
	let current: Error = error;
	for (let depth = 0; current.cause instanceof Error && depth < MAX_CAUSE_DEPTH; depth++) current = current.cause;
	return current.message;
}

function providerLabel(provider: string): string {
	return provider === "github-copilot" ? "GitHub Copilot" : provider;
}

function withCode(message: string, code: string, cause: Error): Error {
	return Object.assign(new Error(message, { cause }), { code });
}

/**
 * The error that stops a request for one of `provider`'s built-in models after Atomic failed to save the account's
 * model list on this machine (`failure`) and holds no list saved before: the catalog would only guess which models the
 * account offers. It names the provider, the OS error and the file or folder, and what to change.
 */
export function accountModelListUnreadable(provider: string, failure: AccountModelListReadError): Error {
	const file = fileError(failure);
	const fix = file
		? file.code === "EPERM" || file.code === "EACCES"
			? `To fix it, ${accessFix(file)}, or set ${ENV_AGENT_DIR} to a folder that account can read and write, then send your message again: Atomic reads the list again on your next message.`
			: `To fix it, resolve the ${file.code} error on ${file.path}, then send your message again: Atomic reads the list again on your next message.`
		: `To fix it, check that Atomic can write its state folder (${ENV_AGENT_DIR}), then send your message again: Atomic reads the list again on your next message.`;
	return withCode(
		`Atomic couldn't save the model list of your ${providerLabel(provider)} account (${provider}), so it runs none of that provider's built-in models: the catalog may list models the account doesn't offer. Cause: ${file?.message ?? failure.message}. ${fix}`,
		ACCOUNT_MODEL_LIST_UNREADABLE,
		failure,
	);
}

/** The error that stops a turn with no chosen model while Atomic can't fetch `provider`'s account model list. */
export function accountModelListUnfetched(provider: string, failure: AccountModelListReadError): Error {
	return withCode(
		`Atomic couldn't read your ${providerLabel(provider)} model list (${fetchFailure(failure)}); it retries on your next message. To continue now, choose a model with /model.`,
		ACCOUNT_MODEL_LIST_UNFETCHED,
		failure,
	);
}

/**
 * The message for `provider` refusing `modelId` while Atomic couldn't fetch the account's model list: that list, which
 * would have said whether the account offers the model, is the likely cause, not the sign-in.
 */
export function refusedWithoutModelList(
	provider: string,
	modelId: string,
	code: string,
	failure: AccountModelListReadError,
): string {
	const label = providerLabel(provider);
	return `${label} refused ${modelId} (${code}), likely because the account doesn't offer it: Atomic couldn't read your ${label} model list (${fetchFailure(failure)}) to check, and retries on your next message. To continue now, choose another model with /model.`;
}

/** How many of the models the list offers the error below names. */
const OFFERED_EXAMPLES = 3;

/**
 * The error that stops a turn on `modelId` once the account's model list, read again for this turn, doesn't offer it:
 * the provider would refuse it. It names models the list offers (`offered`), so the person can pick one.
 */
export function notInAccountModelList(provider: string, modelId: string, offered: readonly string[]): Error {
	const label = providerLabel(provider);
	const choice =
		offered.length === 0
			? `It offers no model Atomic can use; check the account's plan, then choose another provider's model with /model.`
			: `To continue, choose a model it offers with /model, such as ${offered.slice(0, OFFERED_EXAMPLES).join(", ")}.`;
	return Object.assign(
		new Error(
			`The ${label} model list Atomic just read doesn't offer ${modelId}, so it wasn't sent there. ${choice}`,
		),
		{ code: MODEL_NOT_IN_ACCOUNT_LIST },
	);
}
