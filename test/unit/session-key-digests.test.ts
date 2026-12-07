import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import { SessionKeyDigests } from "../../packages/coding-agent/src/core/storage/session/key-digests.js";

/** The saved form of a set of keys: the first 16 bytes of each key's SHA-256 over its UTF-16 code units, sorted, once each. */
function savedForm(keys: Iterable<string>): string {
	const digests = new Map<string, Buffer>();
	for (const key of keys) {
		const digest = createHash("sha256").update(Buffer.from(key, "utf16le")).digest().subarray(0, 16);
		digests.set(digest.toString("hex"), digest);
	}
	return Buffer.concat([...digests.values()].sort(Buffer.compare)).toString("base64");
}

/** A small seeded generator, so a failure names a case that runs again the same way. */
function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
		return state / 2 ** 31;
	};
}

test("admission keys added in batches of any size, to a saved set or a new one, save as the sorted digests of every key", () => {
	for (let seed = 1; seed <= 40; seed++) {
		const next = random(seed);
		const keys: string[] = [];
		const saved = Array.from({ length: Math.floor(next() * 300) }, (_, i) => `saved-${seed}-${i}`);
		let digests = new SessionKeyDigests(savedForm(saved));
		keys.push(...saved);
		for (let batch = 0; batch < 6; batch++) {
			// Up to 150 keys a batch crosses the point where added keys are merged into the saved ones, and repeats some.
			for (let added = Math.floor(next() * 150); added > 0; added--) {
				const key =
					next() < 0.2 && keys.length > 0
						? keys[Math.floor(next() * keys.length)]!
						: `k-${seed}-${batch}-${added}`;
				digests.add(key);
				keys.push(key);
			}
			assert.equal(digests.serialize(), savedForm(keys), `seed ${seed}, batch ${batch}`);
			// A later fold starts again from the saved text.
			if (next() < 0.5) digests = new SessionKeyDigests(digests.serialize());
		}
		for (const key of keys) assert.ok(digests.has(key), `seed ${seed}: ${key} is kept`);
		assert.ok(!digests.has(`absent-${seed}`), `seed ${seed}: a key never added is absent`);
		const other = Array.from({ length: Math.floor(next() * 200) }, (_, i) => `other-${seed}-${i}`);
		digests.mergeEncoded(savedForm(other));
		assert.equal(digests.serialize(), savedForm([...keys, ...other]), `seed ${seed}: merged with another saved set`);
	}
});

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)]!;
}

test("adding admission keys to a session that admitted 200,000 copies the saved keys in one piece, not one at a time (#7133)", () => {
	const saved = savedForm(Array.from({ length: 200_000 }, (_, i) => `admitted-${i}`));
	const sessions = { long: new SessionKeyDigests(saved), new: new SessionKeyDigests() };
	const took = { long: [] as number[], new: [] as number[] };
	for (let round = 0; round < 21; round++) {
		for (const [name, digests] of Object.entries(sessions) as [keyof typeof sessions, SessionKeyDigests][]) {
			const started = performance.now();
			// The 64th key merges the added keys into the saved ones.
			for (let key = 0; key < 64; key++) digests.add(`${name}-${round}-${key}`);
			took[name].push(performance.now() - started);
		}
	}
	const long = median(took.long);
	const short = median(took.new);
	console.log(`64 admission keys: ${long.toFixed(3)} ms with 200,000 saved, ${short.toFixed(3)} ms in a new session`);
	// The added keys go where a search of the saved ones puts them, and the saved keys between them are copied in one
	// piece: about 1.5 ms here. Merging them one saved key at a time took 17 ms or more.
	assert.ok(long < short * 3 + 5, `64 keys took ${long.toFixed(3)} ms with 200,000 saved, ${short.toFixed(3)} ms new`);
});
