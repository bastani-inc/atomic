import { randomUUID } from "node:crypto";
import { open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isLegacySnapshotEntry, LEGACY_SNAPSHOT_ENTRY_TYPE, tombstoneLegacyEntry } from "./legacy-cleanup.js";

export interface LegacyJsonlSweepResult {
	readonly rewritten: boolean;
	readonly tombstonedEntries: number;
	readonly skippedReason?: "lock-unavailable" | "within-quiet-window" | "no-legacy-entries";
}

export async function sweepLegacySessionInJsonl(
	sessionFilePath: string,
	options: {
		readonly withExclusiveAdvisoryLock: <T>(
			fn: () => Promise<T>,
		) => Promise<{ readonly acquired: boolean; readonly value?: T }>;
		readonly quietWindowMs?: number;
		readonly nowMs?: number;
		readonly indexFilePath?: string;
	},
): Promise<LegacyJsonlSweepResult> {
	const locked = await options.withExclusiveAdvisoryLock(async (): Promise<LegacyJsonlSweepResult> => {
		if (options.quietWindowMs !== undefined && options.quietWindowMs > 0) {
			const st = await stat(sessionFilePath);
			const nowMs = options.nowMs ?? Date.now();
			if (nowMs - st.mtimeMs < options.quietWindowMs) {
				return { rewritten: false, tombstonedEntries: 0, skippedReason: "within-quiet-window" };
			}
		}

		// Lines are kept as the bytes they are: only old entries are replaced, so bytes that are not valid UTF-8, such
		// as a torn last line, stay as written.
		const content = await readFile(sessionFilePath);
		const marker = Buffer.from(`"${LEGACY_SNAPSHOT_ENTRY_TYPE}"`, "utf8");
		if (content.indexOf(marker) === -1) {
			return { rewritten: false, tombstonedEntries: 0, skippedReason: "no-legacy-entries" };
		}
		let tombstonedEntries = 0;
		const rewrittenParts: Buffer[] = [];
		for (let start = 0; start <= content.length; ) {
			const newline = content.indexOf(0x0a, start);
			const end = newline === -1 ? content.length : newline;
			const line = content.subarray(start, end);
			let replacement: Buffer | undefined;
			if (line.indexOf(marker) !== -1) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(line.toString("utf8"));
				} catch {
					parsed = undefined;
				}
				if (
					isLegacySnapshotEntry(parsed) &&
					typeof (parsed as { id?: unknown }).id === "string" &&
					((parsed as { parentId?: unknown }).parentId === null ||
						typeof (parsed as { parentId?: unknown }).parentId === "string") &&
					typeof (parsed as { timestamp?: unknown }).timestamp === "string"
				) {
					const raw = parsed as { id: string; parentId: string | null; timestamp: string };
					replacement = Buffer.from(JSON.stringify(tombstoneLegacyEntry(raw)), "utf8");
					tombstonedEntries += 1;
				}
			}
			rewrittenParts.push(replacement ?? line);
			if (newline === -1) break;
			rewrittenParts.push(content.subarray(newline, newline + 1));
			start = newline + 1;
		}

		if (tombstonedEntries === 0) {
			return { rewritten: false, tombstonedEntries: 0, skippedReason: "no-legacy-entries" };
		}

		const dir = dirname(sessionFilePath);
		const tmp = join(dir, `.legacy-sweep-${process.pid}-${randomUUID()}.tmp`);
		const handle = await open(tmp, "wx", 0o600);
		try {
			await handle.writeFile(Buffer.concat(rewrittenParts));
			await handle.sync();
		} catch (error) {
			await handle.close().catch(() => {});
			await unlink(tmp).catch(() => {});
			throw error;
		}
		await handle.close();
		await rename(tmp, sessionFilePath);

		const idxPath = options.indexFilePath ?? `${sessionFilePath}.idx`;
		await unlink(idxPath).catch(() => {});

		return { rewritten: true, tombstonedEntries };
	});

	if (!locked.acquired) {
		return { rewritten: false, tombstonedEntries: 0, skippedReason: "lock-unavailable" };
	}
	return locked.value!;
}

/**
 * The file in a JSONL session directory where the background cleanup records that every session file whose status last
 * changed (`ctime`) before `cleanBeforeMs` holds no old snapshot entry, so later passes read only files changed since.
 * A file's status time moves on every write, rename and timestamp change, so a file copied in with an old modification
 * time is still read.
 */
export const LEGACY_JSONL_SWEEP_MARKER = ".legacy-snapshot-sweep.json";

export async function readLegacyJsonlSweepMarker(directory: string): Promise<number> {
	try {
		const parsed = JSON.parse(await readFile(join(directory, LEGACY_JSONL_SWEEP_MARKER), "utf8")) as {
			cleanBeforeMs?: unknown;
		};
		return typeof parsed.cleanBeforeMs === "number" && Number.isFinite(parsed.cleanBeforeMs)
			? parsed.cleanBeforeMs
			: 0;
	} catch {
		return 0;
	}
}

export async function writeLegacyJsonlSweepMarker(directory: string, cleanBeforeMs: number): Promise<void> {
	const tmp = join(directory, `${LEGACY_JSONL_SWEEP_MARKER}.${process.pid}-${randomUUID()}.tmp`);
	try {
		await writeFile(tmp, JSON.stringify({ cleanBeforeMs }), { mode: 0o600 });
		await rename(tmp, join(directory, LEGACY_JSONL_SWEEP_MARKER));
	} catch {
		await unlink(tmp).catch(() => {});
	}
}
