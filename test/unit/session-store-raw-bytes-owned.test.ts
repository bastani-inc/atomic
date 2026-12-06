/**
 * A store's raw entry bytes are the reader's own: a reader may hand them to a pattern worker, which leaves them empty
 * on its own thread. The conformance case that checks it fails for a store that hands out arrays it keeps and hands out
 * again, as a store that cached its entries' bytes would.
 */
import assert from "node:assert/strict";
import { expect, test } from "vitest";
import { registerSessionStoreConformance } from "../../packages/coding-agent/src/core/storage/session/conformance.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import type {
	SessionEntriesQuery,
	SessionEntryAt,
	SessionStore,
} from "../../packages/coding-agent/src/core/storage/session/types.js";

const CASE = "hands out raw entry bytes the reader owns: taking them leaves the session as it was";

/** The case's body, registered as the conformance suite registers it, run against `store`. */
function ownedBytesCase(store: () => SessionStore): () => Promise<void> {
	const cases = new Map<string, () => Promise<void>>();
	registerSessionStoreConformance(
		{
			describe: (_name, body) => body(),
			it: (name, body) => {
				if (name === CASE && !cases.has(name)) cases.set(name, body);
			},
		},
		"raw bytes",
		async (body) => {
			const subject = store();
			await body({ store: subject, reopen: async () => subject });
		},
	);
	const run = cases.get(CASE);
	assert.ok(run, "the conformance suite has the case");
	return run;
}

/** A memory store whose raw pages hand out the same arrays on every read: arrays it keeps. */
function storeKeepingItsArrays(kept: Map<number, Uint8Array>): SessionStore {
	const store = new MemorySessionStore();
	const encoder = new TextEncoder();
	const readEntryRange = store.readEntryRange!.bind(store);
	const keeping = {
		readEntryRange: async (sessionId: string, query: SessionEntriesQuery) => {
			const page = await readEntryRange(sessionId, query);
			if (query.raw !== true) return page;
			const entries = page.entries.map((item): SessionEntryAt => {
				let bytes = kept.get(item.seq);
				if (bytes === undefined) {
					const json =
						item.rawChunks === undefined
							? JSON.stringify(item.entry)
							: Buffer.concat([...item.rawChunks]).toString("utf8");
					bytes = encoder.encode(json);
					kept.set(item.seq, bytes);
				}
				return { seq: item.seq, entry: item.entry, rawChunks: [bytes] };
			});
			return { ...page, entries };
		},
	};
	return new Proxy(store, {
		get(target, key) {
			if (key === "readEntryRange") return keeping.readEntryRange;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as SessionStore;
}

test("the raw-bytes conformance case passes for a store that hands out bytes of its own each read", async () => {
	await ownedBytesCase(() => new MemorySessionStore())();
});

test("the raw-bytes conformance case fails for a store that hands out arrays it keeps", async () => {
	const kept = new Map<number, Uint8Array>();
	await expect(ownedBytesCase(() => storeKeepingItsArrays(kept))()).rejects.toThrow();
	// It failed because the reader took the arrays the store kept, and the store had nothing left to hand out.
	assert.equal(kept.size, 4);
	assert.ok([...kept.values()].every((bytes) => bytes.byteLength === 0));
});
