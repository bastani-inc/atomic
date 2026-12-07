import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	registerSnapshotObjectStoreProvider,
	type SnapshotObjectStore,
	SnapshotStoreError,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import {
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshots,
	quoteShellWord,
	resolveWorktreeStateDir,
	rollbackSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	mountFolderOlderThanRestore,
	prepareTestBase,
	readImageSlice,
	recordImageDigestOf,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

const unregister: (() => void)[] = [];

afterEach(() => {
	while (unregister.length > 0) unregister.pop()!();
	removeSnapshotSandboxes();
});

const CHAIN = "unconfirmed";

/**
 * File storage that, once `faults.after` is set, fails the way a throttled cloud store can after a head update:
 * `"lost-reply"` takes the update and then answers it throttled, as when the reply to the try that took it is lost and
 * every later try is throttled; `"throttled-reads"` takes it and then throttles every read.
 */
function throttlingAfterHeadUpdate(): { after?: "lost-reply" | "throttled-reads"; headUpdated: boolean } {
	const faults: { after?: "lost-reply" | "throttled-reads"; headUpdated: boolean } = { headUpdated: false };
	unregister.push(
		registerSnapshotObjectStoreProvider("file", (parsed) => {
			const local = new LocalSnapshotObjectStore(
				(parsed as { readonly rootDir: string }).rootDir,
				parsed.canonicalUrl,
			);
			const throttled = (operation: string) =>
				new SnapshotStoreError({
					code: "throttled",
					storageUrl: local.url,
					operation,
					summary: "The storage throttled the request",
					hint: "Atomic gave up after 3 tries, waiting between them; the last one was throttled too.",
					retryable: true,
				});
			return new Proxy(local, {
				get(target, property) {
					if (property === "compareAndSwapHead") {
						return async (...args: Parameters<SnapshotObjectStore["compareAndSwapHead"]>) => {
							const swapped = await target.compareAndSwapHead(...args);
							if (faults.after === undefined) return swapped;
							faults.headUpdated = true;
							if (faults.after === "lost-reply") throw throttled("compareAndSwapHead");
							return swapped;
						};
					}
					if (
						faults.after === "throttled-reads" &&
						faults.headUpdated &&
						(property === "getHead" || property === "get" || property === "head" || property === "getToFile")
					) {
						return async () => {
							throw throttled(String(property));
						};
					}
					const value = Reflect.get(target, property, target) as unknown;
					return typeof value === "function" ? value.bind(target) : value;
				},
			}) as SnapshotObjectStore;
		}),
	);
	return faults;
}

/** A worktree whose chain is at generation 1, with changes since. */
async function savedOnce() {
	const faults = throttlingAfterHeadUpdate();
	const sandbox = createSnapshotSandbox("atomic-unconfirmed-head-");
	const mock = createMockMount();
	const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);
	writeImageBlock(init.imagePath, BLOCK * 5, 0xbb);
	return { faults, sandbox, common, mountA, imageA: init.imagePath };
}

const generations = async (env: Awaited<ReturnType<typeof savedOnce>>, chain = CHAIN) =>
	(await listSnapshots({ cwd: env.mountA, chain, ...env.common })).generations.map((g) => g.generation);

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** The words for a head update of `chain` to `generation` that the storage may have taken, read with `folder`'s settings. */
function unconfirmed(chain: string, generation: number, folder: string): string {
	return (
		"The storage throttled the request. Atomic gave up after 3 tries, waiting between them; the last one was throttled " +
		`too. Atomic sent the update that makes generation ${generation} the head of chain "${chain}", but can't tell ` +
		`whether the storage took it. Run \`atomic snapshots list --chain ${chain} --worktree ${quoteShellWord(folder)}\` to see, ` +
		"before you run the command again."
	);
}

describe("a head update the storage may have taken before it throttled", () => {
	test("a save says it can't tell whether the storage took it, and a save after it keeps the generation", async () => {
		const env = await savedOnce();
		env.faults.after = "lost-reply";

		const refused = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!refused.saved);
		assert.equal(refused.error.code, "throttled");
		assert.equal(refused.error.retryable, true);
		assert.equal(refused.error.message, unconfirmed(CHAIN, 2, env.mountA));

		env.faults.after = undefined;
		assert.deepEqual(await generations(env), [1, 2]);
		const again = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(again.saved, again.saved ? "" : again.error.message);
		assert.equal(again.generation, 2);
		assert.deepEqual(await generations(env), [1, 2]);
	});

	test("a rollback says it can't tell whether the storage took it, and leaves the worktree as it was", async () => {
		const env = await savedOnce();
		assert.equal((await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
		const { stateDir } = await resolveWorktreeStateDir(env.common.snapshots.imageDir, env.mountA);
		recordImageDigestOf(stateDir);
		env.faults.after = "lost-reply";

		const error = await rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, ...env.common }).then(
			() => assert.fail("the rollback went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "throttled");
		assert.equal(error.retryable, true);
		assert.equal(error.message, unconfirmed(CHAIN, 3, env.mountA));
		assert.equal(readImageSlice(env.imageA, BLOCK * 5)[0], 0xbb);
	});

	test("a fork says it can't tell whether the storage took its new chain", async () => {
		const env = await savedOnce();
		env.faults.after = "lost-reply";

		const error = await forkSnapshot({ fromChain: CHAIN, chain: "forked", ...env.common }).then(
			() => assert.fail("the fork went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "throttled");
		assert.equal(error.message, unconfirmed("forked", 1, process.cwd()));
	});

	test("a fork whose new chain is published but whose files then can't be read names the chain it made", async () => {
		const env = await savedOnce();
		const into = env.sandbox.mount("forked");
		await mountFolderOlderThanRestore(into);
		env.faults.after = "throttled-reads";

		const imagePath = join(env.sandbox.imageDir, "forked.img");
		const error = await forkSnapshot({
			fromChain: CHAIN,
			chain: "forked",
			into,
			imagePath,
			verifyBase: true,
			...env.common,
		}).then(
			() => assert.fail("the fork put the files in the folder"),
			(caught: unknown) => caught,
		);
		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "throttled");
		assert.equal(error.retryable, true);
		assert.match(
			error.message,
			new RegExp(
				`^Forked chain ${CHAIN} generation 1 to the new chain forked \\(snap-[0-9a-f]+\\), but its files couldn't be put ` +
					`in ${escapeRegExp(into)}: ${escapeRegExp("The storage throttled the request. Atomic gave up after 3 tries, waiting between them; the last one was throttled too.")} ` +
					escapeRegExp(
						`Fix that, then run \`atomic snapshots restore --snapshots --chain forked --into ${quoteShellWord(into)} ` +
							`--image ${quoteShellWord(imagePath)} --verify-base\`.`,
					) +
					"$",
				"u",
			),
		);

		env.faults.after = undefined;
		assert.deepEqual(await generations(env, "forked"), [1]);
	});
});
