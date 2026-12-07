import { existsSync } from "node:fs";
import { access, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { StorageAdapterModule } from "../../packages/coding-agent/src/core/storage/provider.js";
import base from "./storage-adapter.js";

/** Waits until `path` exists, looking for it off the broker's thread. */
async function waitFor(path: string): Promise<void> {
	while (
		!(await access(path).then(
			() => true,
			() => false,
		))
	)
		await delay(10);
}

/**
 * #5607: a broker's id-binding writes once `<path>.race` exists. The first, a returning session's claim, is written and
 * never answered. The second, that session's binding write once the claim went unanswered, is written, then reports
 * `.selected` and answers only after `.resume`. The third, another session's claim of the same id meanwhile, reports
 * `.contended` once it is written. Any later one that starts after `.resume` waits for `.allow-fresh` before it is
 * written.
 *
 * The broker's own timers bound its registrations, so the marker files are written and waited for off its thread: on a
 * loaded Windows runner writing one can take seconds, and the broker would answer that much past its bounds.
 */
export default {
	atomicStorageAdapter: 1,
	async openDatabase(options, context) {
		const database = await base.openDatabase(options, context);
		if (context.domain !== "intercom") return database;
		const marker = `${String(options.path)}.race`;
		let writes = 0;
		const transaction = database.transaction.bind(database);
		database.transaction = async (callback, transactionOptions) => {
			const concurrency = transactionOptions?.concurrency;
			const binding = concurrency?.kind === "serial" && concurrency.domain?.endsWith("intercom_session_bindings");
			if (!binding || !existsSync(marker)) return transaction(callback, transactionOptions);
			const write = ++writes;
			if (write > 2 && existsSync(`${marker}.resume`)) await waitFor(`${marker}.allow-fresh`);
			const result = await transaction(callback, transactionOptions);
			if (write === 1) return new Promise<never>(() => {});
			if (write === 2) {
				await writeFile(`${marker}.selected`, "");
				await waitFor(`${marker}.resume`);
			}
			if (write === 3) await writeFile(`${marker}.contended`, "");
			return result;
		};
		return database;
	},
} satisfies StorageAdapterModule;
