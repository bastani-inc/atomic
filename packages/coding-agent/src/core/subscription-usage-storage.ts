import { withProviderTimeout } from "@bastani/atomic-ai/utils/provider-waits/timeout";
import { selectSessionStorageWithSettingsAsync } from "./session-storage.js";
import type { Settings } from "./settings-types.ts";
import type { SqliteDatabase } from "./storage/database.js";
import { UsageObservationStore, usageObservationStore } from "./storage/session/usage-observations.js";

const STORAGE_OPEN_MS = 5_000;
const STORAGE_CLOSE_MS = 1_000;

/** Standalone reports use the selected database without opening or creating a chat session. */
export async function withSelectedUsageStore<T>(
	cwd: string,
	agentDir: string,
	settings: Settings,
	signal: AbortSignal | undefined,
	run: (store: UsageObservationStore | undefined) => Promise<T>,
): Promise<T> {
	let owned: SqliteDatabase | undefined;
	const store = await withProviderTimeout(
		STORAGE_OPEN_MS,
		signal,
		async (opening) => {
			const selection = await selectSessionStorageWithSettingsAsync(cwd, { agentDir, settings });
			opening.throwIfAborted();
			if ("load" in selection) return usageObservationStore(selection);
			if (selection.kind === "database") return new UsageObservationStore(selection.database, selection.prefix);
			if (selection.kind !== "adapter" && selection.kind !== "sqlite") return undefined;
			const database =
				selection.kind === "sqlite"
					? await (await import("./storage/node-sqlite.js")).openNodeSqliteDatabase(selection.path)
					: await (await import("./storage/adapter-open.js")).openAdapterSelectionDatabase(selection, {
							agentDir,
							domain: "sessions",
							signal: opening,
						});
			if (opening.aborted) {
				await database.close().catch(() => {});
				return undefined;
			}
			owned = database;
			return new UsageObservationStore(database, selection.prefix);
		},
		"Usage storage",
	).catch(() => undefined);
	try {
		signal?.throwIfAborted();
		return await run(store);
	} finally {
		if (owned)
			await withProviderTimeout(STORAGE_CLOSE_MS, undefined, () => owned!.close(), "Usage storage close").catch(
				() => {},
			);
	}
}
