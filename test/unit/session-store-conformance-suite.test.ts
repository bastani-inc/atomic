import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { registerSessionStoreConformance } from "../../packages/coding-agent/src/core/storage/session/conformance.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";
import type { SessionStore } from "../../packages/coding-agent/src/core/storage/session/types.js";

const SELECTED_PAGES = "reads selected pages of entries by sequence and rejects stale generations (#5554)";
const scratch: string[] = [];

afterEach(() => {
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A JSONL store with some of its methods replaced, as a store implementer might get them wrong. */
async function changedStore(
	overrides: (store: JsonlSessionStore) => Partial<Record<keyof SessionStore, unknown>> = () => ({}),
): Promise<SessionStore> {
	const directory = mkdtempSync(join(tmpdir(), "atomic-conformance-suite-"));
	scratch.push(directory);
	const store = await JsonlSessionStore.open(directory, { exactDirectory: true });
	const replaced: Record<string | symbol, unknown> = overrides(store);
	return new Proxy(store, {
		get(target, property) {
			if (Object.hasOwn(replaced, property)) return replaced[property];
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as unknown as SessionStore;
}

/** The suite's case `title`, as registered for a store that is never reopened, run against `store`. */
function suiteCase(title: string, store: () => Promise<SessionStore>): () => Promise<void> {
	let found: (() => Promise<void>) | undefined;
	registerSessionStoreConformance(
		{
			describe: (_name, body) => body(),
			it: (name, body) => {
				if (name === title) found ??= body;
			},
		},
		"a store under test",
		async (body) => {
			const subject = await store();
			try {
				await body({ store: subject, reopen: async () => subject });
			} finally {
				await subject.close().catch(() => {});
			}
		},
	);
	assert.ok(found, `the suite has no case "${title}"`);
	return found;
}

describe("the session store conformance suite that store implementers run", () => {
	test("passes a store that reads selected pages correctly", async () => {
		await suiteCase(SELECTED_PAGES, () => changedStore())();
	});

	test("fails a store whose selected pages come back in the wrong order", async () => {
		const reversed = () =>
			changedStore((store) => ({
				readSelectedPage: async (...args: Parameters<NonNullable<SessionStore["readSelectedPage"]>>) => {
					const page = await store.readSelectedPage(...args);
					return { ...page, items: [...page.items].reverse() };
				},
			}));
		await assert.rejects(suiteCase(SELECTED_PAGES, reversed)());
	});

	test("skips the selected-page case for a store that can't read ranges", async () => {
		await suiteCase(SELECTED_PAGES, () => changedStore(() => ({ readRange: undefined })))();
	});
});
