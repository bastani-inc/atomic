import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { renameReplacingAsync } from "../rename-retry.ts";
import { isLegacySnapshotEntry, LEGACY_SNAPSHOT_ENTRY_TYPE, tombstoneLegacyEntry } from "./legacy-cleanup.js";

export interface LegacyJsonlSweepResult {
	readonly rewritten: boolean;
	readonly tombstonedEntries: number;
	readonly skippedReason?: "lock-unavailable" | "within-quiet-window" | "no-legacy-entries";
}

/**
 * What any write to a session file changes, as this machine's file system reports it: its identity, size and
 * modification time. The time is the writer's and only tells that the file may have changed, never how long ago.
 * `undefined` when the file is gone.
 */
export async function jsonlFileToken(sessionFilePath: string): Promise<string | undefined> {
	const st = await stat(sessionFilePath, { bigint: true }).catch(() => undefined);
	return st === undefined ? undefined : `${st.ino}:${st.size}:${st.mtimeNs}`;
}

/**
 * Whether a session file may hold an old snapshot entry: the bytes the sweep looks for are in it. `undefined` when the
 * file can't be read, so nothing is known of what it holds.
 */
export async function jsonlMayHoldLegacyEntries(sessionFilePath: string): Promise<boolean | undefined> {
	const content = await readFile(sessionFilePath).catch(() => undefined);
	return content === undefined
		? undefined
		: content.indexOf(Buffer.from(`"${LEGACY_SNAPSHOT_ENTRY_TYPE}"`, "utf8")) !== -1;
}

/**
 * Replaces the old snapshot entries of a session file with tombstones. With `unchangedSince`, the file's token from an
 * earlier look (see {@link jsonlFileToken}), a file that changed since is left as it is.
 */
export async function sweepLegacySessionInJsonl(
	sessionFilePath: string,
	options: {
		readonly withExclusiveAdvisoryLock: <T>(
			fn: () => Promise<T>,
		) => Promise<{ readonly acquired: boolean; readonly value?: T }>;
		readonly unchangedSince?: string;
		readonly indexFilePath?: string;
	},
): Promise<LegacyJsonlSweepResult> {
	const locked = await options.withExclusiveAdvisoryLock(async (): Promise<LegacyJsonlSweepResult> => {
		if (options.unchangedSince !== undefined && (await jsonlFileToken(sessionFilePath)) !== options.unchangedSince) {
			return { rewritten: false, tombstonedEntries: 0, skippedReason: "within-quiet-window" };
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
		try {
			// A load takes no lock: on Windows a reader that holds the session file open for a moment, in this process or
			// another, refuses the rename until it lets go.
			await renameReplacingAsync(tmp, sessionFilePath);
		} catch (error) {
			await unlink(tmp).catch(() => {});
			throw error;
		}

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
 * The file in a JSONL session directory where the background cleanup records the session files it found holding no old
 * snapshot entry, each with the stamp it had then (`clean`, see {@link jsonlStatStamp}), so later passes skip a file
 * only while its stamp is exactly that one. Any change of the file, a rename into its place, or a copy with old times
 * gives it another stamp, so it is read again; no clock decides that a file is unchanged. It also keeps the cleanup's
 * first look at each file with old entries (`looks`).
 */
export const LEGACY_JSONL_SWEEP_MARKER = ".legacy-snapshot-sweep.json";

/**
 * A session file's stamp from one `stat` (with `bigint: true`): its device, inode, size, and modification and
 * status-change times in nanoseconds. Every write, truncation, rename into place and change of its times gives the file
 * another stamp.
 */
export function jsonlStatStamp(st: BigIntStats): string {
	return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

/**
 * The background cleanup's mark of a session file as it found it: the file's token then (see {@link jsonlFileToken}) and
 * the machine's time. Every process shares it, and only a change of the file replaces it. A file is rewritten only once
 * a look at least the quiet window after the mark finds the same token, and two looks of one process at least the look
 * interval apart on its monotonic clock found it too.
 */
export interface LegacyJsonlLook {
	readonly token: string;
	readonly atMs: number;
}

export interface LegacyJsonlSweepMarker {
	/** Stamps of files found holding no old entry, by the file's path relative to the session directory. */
	readonly clean: Readonly<Record<string, string>>;
	/** First looks, by the file's path relative to the session directory. */
	readonly looks: Readonly<Record<string, LegacyJsonlLook>>;
}

function isLook(value: unknown): value is LegacyJsonlLook {
	const look = value as Partial<LegacyJsonlLook> | null;
	return (
		typeof look === "object" &&
		look !== null &&
		typeof look.token === "string" &&
		typeof look.atMs === "number" &&
		Number.isFinite(look.atMs)
	);
}

export async function readLegacyJsonlSweepMarker(directory: string): Promise<LegacyJsonlSweepMarker> {
	try {
		const parsed = JSON.parse(await readFile(join(directory, LEGACY_JSONL_SWEEP_MARKER), "utf8")) as {
			clean?: unknown;
			looks?: unknown;
		};
		const entries = (value: unknown) => (typeof value === "object" && value !== null ? Object.entries(value) : []);
		return {
			clean: Object.fromEntries(
				entries(parsed.clean).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
			),
			looks: Object.fromEntries(entries(parsed.looks).filter(([, look]) => isLook(look))),
		};
	} catch {
		return { clean: {}, looks: {} };
	}
}

export async function writeLegacyJsonlSweepMarker(directory: string, marker: LegacyJsonlSweepMarker): Promise<void> {
	const tmp = join(directory, `${LEGACY_JSONL_SWEEP_MARKER}.${process.pid}-${randomUUID()}.tmp`);
	try {
		await writeFile(tmp, JSON.stringify(marker), { mode: 0o600 });
		await rename(tmp, join(directory, LEGACY_JSONL_SWEEP_MARKER));
	} catch {
		await unlink(tmp).catch(() => {});
	}
}
