import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	initSnapshotWorktree,
	initSnapshotWorktreeInternal,
	isSnapshotError,
	listSnapshots,
	quoteShellWord,
	resolveWorktreeStateDir,
	restoreSnapshotInternal,
	rollbackSnapshot,
	type SnapshotError,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	recordImageDigestOf,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

const CHAIN = "host-restore";

/** A chain with two generations saved from worktree A. */
async function twoGenerations(extraSettings: object = {}) {
	const sandbox = createSnapshotSandbox("atomic-host-restore-");
	const mock = createMockMount();
	const snapshots = snapshotSettings(sandbox, mock.controller, extraSettings);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	writeImageBlock(init.imagePath, BLOCK * 5, 0xbb);
	const gen2 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen2.saved) throw gen2.error;
	return { sandbox, mock, snapshots, common, prepared, mountA };
}

async function head(env: Awaited<ReturnType<typeof twoGenerations>>) {
	return listSnapshots({ cwd: env.mountA, chain: CHAIN, ...env.common });
}

async function refusal(run: () => Promise<unknown>): Promise<SnapshotError> {
	try {
		await run();
	} catch (error) {
		assert.ok(isSnapshotError(error), String(error));
		return error;
	}
	assert.fail("expected the run to refuse");
}

describe("restore with --head-must-be", () => {
	test("wakes the head it expects", async () => {
		const env = await twoGenerations();
		const report = await restoreSnapshotInternal({
			cwd: env.sandbox.mount("b"),
			chain: CHAIN,
			headMustBe: 2,
			...env.common,
		});
		assert.equal(report.status, "restored");
		if (report.status !== "restored") return;
		assert.equal(report.generation, 2);
		assert.equal(report.skippedUnacknowledged, undefined);
	});

	test("refuses a different head before mounting anything, naming the head it found", async () => {
		const env = await twoGenerations();
		const mountB = env.sandbox.mount("b");
		const callsBefore = env.mock.calls.length;
		const error = await refusal(() =>
			restoreSnapshotInternal({ cwd: mountB, chain: CHAIN, headMustBe: 1, ...env.common }),
		);
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, "head-advanced");
		assert.equal(error.headGeneration, 2);
		assert.equal(error.expectedGeneration, 1);
		assert.match(error.message, /head is at generation 2, but this restore expected generation 1/u);
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
		assert.equal(existsSync(mountB), false);
	});

	test("refuses a chain with no head when it expects one", async () => {
		const env = await twoGenerations();
		const error = await refusal(() =>
			restoreSnapshotInternal({ cwd: env.sandbox.mount("b"), chain: "never-saved", headMustBe: 3, ...env.common }),
		);
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, "head-missing");
		assert.equal(error.headGeneration, undefined);
		assert.equal(error.expectedGeneration, 3);
	});

	test("refuses to publish an older generation over the head unless asked to skip it, by the caller's option name", async () => {
		const env = await twoGenerations();
		const callsBefore = env.mock.calls.length;
		const refused =
			'Restoring generation 1 of chain "host-restore" would publish it over head generation 2; nothing was mounted or changed.';
		for (const [layers, fix] of [
			[{}, " Pass `skipUnacknowledged: true` to replace that head on purpose."],
			[{ cli: {} }, " Pass --skip-unacknowledged to replace that head on purpose."],
		] as const) {
			const error = await refusal(() =>
				restoreSnapshotInternal({
					cwd: env.sandbox.mount("b"),
					chain: CHAIN,
					generation: 1,
					headMustBe: 2,
					...env.common,
					...layers,
				}),
			);
			assert.equal(error.code, "chain-conflict");
			assert.equal(error.conflict, "head-advanced");
			assert.equal(error.retryable, false);
			assert.equal(error.headGeneration, 2);
			assert.equal(error.message, `${refused}${fix}`);
		}
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
		assert.equal((await head(env)).head?.generation, 2);
	});

	test("with --skip-unacknowledged, publishes the older generation's files as the next generation", async () => {
		const env = await twoGenerations();
		const report = await restoreSnapshotInternal({
			cwd: env.sandbox.mount("b"),
			chain: CHAIN,
			generation: 1,
			headMustBe: 2,
			skipUnacknowledged: true,
			...env.common,
		});
		assert.equal(report.status, "restored");
		if (report.status !== "restored") return;
		assert.equal(report.generation, 3);
		assert.equal(report.skippedUnacknowledged, 2);
		const listed = await head(env);
		assert.equal(listed.head?.generation, 3);
		assert.equal(listed.generations.at(-1)?.rolledBackFromGeneration, 1);
	});

	test("--skip-unacknowledged without --head-must-be is refused", async () => {
		const env = await twoGenerations();
		const report = await restoreSnapshotInternal({
			cwd: env.sandbox.mount("b"),
			chain: CHAIN,
			generation: 1,
			skipUnacknowledged: true,
			...env.common,
		});
		assert.equal(report.status, "conversation-only");
		if (report.status !== "conversation-only") return;
		assert.equal(report.why, "error");
		assert.equal(report.error?.code, "invalid-setting");
		assert.equal(report.error?.retryable, false);
		assert.equal(
			report.error?.message,
			"skipUnacknowledged needs headMustBe: name the unacknowledged head you expect, so no other head is replaced.",
		);
		assert.equal((await head(env)).head?.generation, 2);
	});
});

describe("restore with --expect-generation", () => {
	test("a rollback whose record names another generation, or another base, is refused before it mounts anything", async () => {
		const env = await twoGenerations();
		const callsBefore = env.mock.calls.length;
		const wrongGeneration = await refusal(() =>
			rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, expectGeneration: 2, ...env.common }),
		);
		assert.equal(wrongGeneration.code, "chain-conflict");
		assert.match(wrongGeneration.message, /names generation 2 .* would mount generation 1/u);
		const wrongBase = await refusal(() =>
			rollbackSnapshot({
				cwd: env.mountA,
				chain: CHAIN,
				generation: 1,
				expectBase: { baseId: env.prepared.base.baseId, rawSha256: "0".repeat(64) },
				...env.common,
			}),
		);
		assert.equal(wrongBase.code, "wrong-base");
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
		assert.equal((await head(env)).head?.generation, 2);
	});

	test("refuses before mounting when the record names another generation", async () => {
		const env = await twoGenerations();
		const callsBefore = env.mock.calls.length;
		const error = await refusal(() =>
			restoreSnapshotInternal({ cwd: env.sandbox.mount("b"), chain: CHAIN, expectGeneration: 1, ...env.common }),
		);
		assert.equal(error.code, "chain-conflict");
		// The head didn't move: only the record and the generation to mount disagree.
		assert.equal(error.conflict, undefined);
		assert.equal(error.headGeneration, undefined);
		assert.equal(error.expectedGeneration, 1);
		assert.match(error.message, /names generation 1 .* would mount generation 2/u);
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
	});

	test("passes when it names the generation being mounted", async () => {
		const env = await twoGenerations();
		const report = await restoreSnapshotInternal({
			cwd: env.sandbox.mount("b"),
			chain: CHAIN,
			generation: 2,
			expectGeneration: 2,
			...env.common,
		});
		assert.equal(report.status, "restored");
	});

	test("a rollback's record names the generation it rolls back to, not the one it publishes", async () => {
		const env = await twoGenerations();
		const callsBefore = env.mock.calls.length;
		// Rolling back to generation 1 publishes generation 3 with its files; the record names generation 1.
		const published = await refusal(() =>
			rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, expectGeneration: 3, ...env.common }),
		);
		assert.equal(published.code, "chain-conflict");
		assert.match(published.message, /names generation 3 .* would mount generation 1/u);
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
		assert.equal((await head(env)).head?.generation, 2);

		recordImageDigestOf((await resolveWorktreeStateDir(env.common.snapshots.imageDir, env.mountA)).stateDir);
		const report = await rollbackSnapshot({
			cwd: env.mountA,
			chain: CHAIN,
			generation: 1,
			expectGeneration: 1,
			...env.common,
		});
		assert.equal(report.status, "restored", JSON.stringify(report));
		if (report.status !== "restored") return;
		assert.equal(report.generation, 3);
		assert.equal((await head(env)).head?.generation, 3);
	});
});

describe("the expected record with a mount helper", () => {
	test("plain text is refused before the helper is asked anything", async () => {
		const env = await twoGenerations({ mountHelper: "/run/no-such-helper.sock" });
		const callsBefore = env.mock.calls.length;
		const report = await restoreSnapshotInternal({
			cwd: env.sandbox.mount("b"),
			chain: CHAIN,
			expect: "not-a-signed-record",
			...env.common,
		});
		assert.equal(report.status, "conversation-only");
		if (report.status !== "conversation-only") return;
		assert.equal(report.error?.code, "invalid-setting");
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
	});

	test("a JSON record reaches the mount as given", async () => {
		const env = await twoGenerations({ mountHelper: "/run/no-such-helper.sock" });
		const record = { payload: "eyJnIjoyfQ", signature: "c2ln" };
		const report = await restoreSnapshotInternal({
			cwd: env.sandbox.mount("b"),
			chain: CHAIN,
			expect: record,
			...env.common,
		});
		assert.equal(report.status, "restored");
		assert.deepEqual(env.mock.expects.at(-1), record);
	});
});

describe("a restore asked to bring back only the head", () => {
	const olderThanHead = (worktree: string) =>
		`Generation 1 is older than the head of chain ${CHAIN} (generation 2), and restore only brings back the head; ` +
		"nothing was restored and the chain was not changed. To look at generation 1, or keep working from it on a new " +
		`chain, run \`atomic snapshots fork --from-chain ${CHAIN} --generation 1 --into <empty-folder>\`. To move chain ` +
		`${CHAIN} back to it on purpose, run \`atomic snapshots rollback --generation 1 --worktree ${worktree}\`.`;

	test("refuses an older generation, naming a folder to fork into and the worktree to roll back", async () => {
		const env = await twoGenerations();
		for (const [cwd, worktree] of [
			[env.sandbox.mount("b"), "<worktree>"],
			[env.mountA, quoteShellWord(env.mountA)],
		] as const) {
			const error = await refusal(() =>
				restoreSnapshotInternal({ cwd, chain: CHAIN, generation: 1, refuseOlderGeneration: true, ...env.common }),
			);
			assert.equal(error.code, "generation-not-head");
			assert.equal(error.retryable, false);
			assert.equal(error.message, olderThanHead(worktree));
		}
		assert.equal((await head(env)).head?.generation, 2);
	});
});

describe("rollback with --head-must-be", () => {
	test("publishes an older generation without --skip-unacknowledged when the head is the expected one", async () => {
		const env = await twoGenerations();
		recordImageDigestOf((await resolveWorktreeStateDir(env.common.snapshots.imageDir, env.mountA)).stateDir);
		const report = await rollbackSnapshot({
			cwd: env.mountA,
			chain: CHAIN,
			generation: 1,
			headMustBe: 2,
			...env.common,
		});
		assert.equal(report.status, "restored");
		assert.equal((await head(env)).head?.generation, 3);
	});

	test("refuses when the head moved", async () => {
		const env = await twoGenerations();
		const error = await refusal(() =>
			rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, headMustBe: 1, ...env.common }),
		);
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.headGeneration, 2);
		assert.equal((await head(env)).head?.generation, 2);
	});
});

describe("init with --head-must-be 0", () => {
	test("refuses a chain that already has a head before creating the image", async () => {
		const env = await twoGenerations();
		const mountB = env.sandbox.mount("b");
		const imageB = join(env.sandbox.imageDir, "b.img");
		const callsBefore = env.mock.calls.length;
		const error = await refusal(() =>
			initSnapshotWorktree({
				cwd: mountB,
				baseId: env.prepared.base.baseId,
				chain: CHAIN,
				imagePath: imageB,
				headMustBe: 0,
				...env.common,
			}),
		);
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, "head-advanced");
		assert.equal(error.headGeneration, 2);
		assert.equal(error.expectedGeneration, 0);
		assert.equal(existsSync(imageB), false);
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
	});

	test("initializes a new chain and hands the expected record to the mount", async () => {
		const env = await twoGenerations();
		const record = { payload: "eyJnIjowfQ", signature: "c2ln" };
		const res = await initSnapshotWorktree({
			cwd: env.sandbox.mount("b"),
			baseId: env.prepared.base.baseId,
			chain: "fresh-chain",
			headMustBe: 0,
			expectGeneration: 0,
			expect: record,
			...env.common,
		});
		assert.equal(res.chain, "fresh-chain");
		assert.deepEqual(env.mock.expects.at(-1), record);
	});

	for (const option of ["headMustBe", "expectGeneration"] as const) {
		test(`refuses ${option} other than 0`, async () => {
			const env = await twoGenerations();
			const error = await refusal(() =>
				initSnapshotWorktree({
					cwd: env.sandbox.mount("b"),
					baseId: env.prepared.base.baseId,
					chain: "fresh-chain",
					[option]: 1,
					...env.common,
				}),
			);
			assert.equal(error.code, "invalid-setting");
		});
	}
});

describe("the base a host expects", () => {
	const OTHER_SHA = "0".repeat(64);

	test("init refuses a base whose SHA-256 isn't the expected one before making the image", async () => {
		const env = await twoGenerations();
		const imageB = join(env.sandbox.imageDir, "b.img");
		const callsBefore = env.mock.calls.length;
		const error = await refusal(() =>
			initSnapshotWorktree({
				cwd: env.sandbox.mount("b"),
				baseId: env.prepared.base.baseId,
				chain: "fresh-chain",
				imagePath: imageB,
				expectBase: { baseId: env.prepared.base.baseId, rawSha256: OTHER_SHA },
				...env.common,
			}),
		);
		assert.equal(error.code, "wrong-base");
		assert.equal(existsSync(imageB), false);
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
	});

	test("restore refuses a generation built on another base before anything is mounted or written", async () => {
		const env = await twoGenerations();
		const mountB = env.sandbox.mount("b");
		const imageB = join(env.sandbox.imageDir, "b.img");
		const callsBefore = env.mock.calls.length;
		const error = await refusal(() =>
			restoreSnapshotInternal({
				cwd: mountB,
				chain: CHAIN,
				generation: 2,
				imagePath: imageB,
				expectBase: {
					baseId: env.prepared.base.baseId,
					rawSha256: env.prepared.base.rawSha256,
					compactSha256: OTHER_SHA,
				},
				...env.common,
			}),
		);
		assert.equal(error.code, "wrong-base");
		assert.equal(
			error.message,
			`Generation 2 of chain "${CHAIN}" names compact SHA-256 ${env.prepared.base.compactSha256}, not ${OTHER_SHA}, ` +
				"so Atomic won't use it. Check which base the host recorded for this document.",
		);
		assert.equal(existsSync(imageB), false);
		assert.equal(existsSync(mountB), false);
		assert.deepEqual(env.mock.calls.slice(callsBefore), []);
	});

	test("init and restore go ahead when the base is exactly the expected one", async () => {
		const env = await twoGenerations();
		const expectBase = {
			baseId: env.prepared.base.baseId,
			rawSha256: env.prepared.base.rawSha256,
			compactSha256: env.prepared.base.compactSha256,
		};
		const init = await initSnapshotWorktree({
			cwd: env.sandbox.mount("b"),
			baseId: env.prepared.base.baseId,
			chain: "fresh-chain",
			expectBase,
			...env.common,
		});
		assert.equal(init.base.baseId, env.prepared.base.baseId);
		const report = await restoreSnapshotInternal({
			cwd: env.sandbox.mount("c"),
			chain: CHAIN,
			generation: 2,
			expectBase,
			...env.common,
		});
		assert.equal(report.status, "restored");
	});
});

describe("init settings from command-line flags", () => {
	test("are read when ATOMIC_SNAPSHOTS_SETTINGS_SOURCES allows only env and flags", async () => {
		const env = await twoGenerations();
		const res = await initSnapshotWorktreeInternal({
			cwd: env.sandbox.mount("b"),
			baseId: env.prepared.base.baseId,
			agentDir: env.sandbox.agentDir,
			env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags" },
			snapshots: { mountController: env.mock.controller },
			cli: {
				chain: "flag-chain",
				storage: env.sandbox.storeUrl,
				baseCacheDir: env.sandbox.baseCacheDir,
				imageDir: env.sandbox.imageDir,
			},
		});
		assert.equal(res.chain, "flag-chain");
	});
});

/** Makes every folder and file under `dir` read-only, so any write to that storage fails. */
function freeze(dir: string, mode: { readonly dirs: number; readonly files: number }): void {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) freeze(path, mode);
		else chmodSync(path, mode.files);
	}
	chmodSync(dir, mode.dirs);
}

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("read-only storage", () => {
	test("an ordinary wake and an init with --head-must-be 0 write nothing to storage", async () => {
		const env = await twoGenerations();
		freeze(env.sandbox.storeDir, { dirs: 0o555, files: 0o444 });
		try {
			const woke = await restoreSnapshotInternal({
				cwd: env.sandbox.mount("b"),
				chain: CHAIN,
				generation: 2,
				headMustBe: 2,
				expectGeneration: 2,
				...env.common,
			});
			assert.equal(woke.status, "restored", JSON.stringify(woke));
			const fresh = await initSnapshotWorktree({
				cwd: env.sandbox.mount("c"),
				baseId: env.prepared.base.baseId,
				chain: "fresh-chain",
				headMustBe: 0,
				expectGeneration: 0,
				...env.common,
			});
			assert.equal(fresh.chain, "fresh-chain");
			assert.equal(statSync(env.sandbox.storeDir).mode & 0o777, 0o555);
			// The same storage refuses a save, which has to write.
			writeImageBlock(woke.status === "restored" ? woke.imagePath : "", BLOCK * 9, 0xee);
			const save = await saveSnapshot({ cwd: env.sandbox.mount("b"), chain: CHAIN, ...env.common });
			assert.equal(save.saved, false);
		} finally {
			freeze(env.sandbox.storeDir, { dirs: 0o755, files: 0o644 });
		}
	});
});
