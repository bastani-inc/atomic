import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
	type RawSnapshotSettingsInput,
	resolveSnapshotEnabledRequest,
	resolveSnapshotStorageConfig,
	snapshotStorageError,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

const VALID_STORAGE = "file:///srv/snapshots";
const INVALID_STORAGE = "postgres://db.example/snapshots";

/** The layers that can set snapshot settings, highest first. */
const LAYERS = ["rpc", "sdk", "cli", "env", "project", "global"] as const;
type Layer = (typeof LAYERS)[number];

type EnabledChoice = "unset" | "on" | "off";
type StorageChoice = "unset" | "valid" | "invalid";
type LayerChoice = { readonly enabled: EnabledChoice; readonly storage: StorageChoice };

function layerInput(choice: LayerChoice): RawSnapshotSettingsInput {
	return {
		...(choice.enabled === "unset" ? {} : { enabled: choice.enabled === "on" }),
		...(choice.storage === "unset" ? {} : { storage: choice.storage === "valid" ? VALID_STORAGE : INVALID_STORAGE }),
	};
}

function envFor(choice: LayerChoice): NodeJS.ProcessEnv {
	return {
		...(choice.enabled === "unset" ? {} : { ATOMIC_SNAPSHOTS: choice.enabled === "on" ? "1" : "0" }),
		...(choice.storage === "unset"
			? {}
			: { ATOMIC_SNAPSHOTS_STORAGE: choice.storage === "valid" ? VALID_STORAGE : INVALID_STORAGE }),
	};
}

function resolve(choices: Readonly<Record<Layer, LayerChoice>>) {
	return resolveSnapshotStorageConfig(
		{
			rpc: layerInput(choices.rpc),
			sdk: layerInput(choices.sdk),
			cli: layerInput(choices.cli),
			env: envFor(choices.env),
			projectSettings: layerInput(choices.project),
			projectTrusted: true,
			globalSettings: layerInput(choices.global),
			agentDir: "/home/user/.atomic/agent",
			cwd: "/work/repo",
		},
		{ requireStorageWhenEnabled: false },
	);
}

/** A small deterministic generator, so a failure names a case that reproduces. */
function* randomLayerMaps(seed: number, count: number): Generator<Record<Layer, LayerChoice>> {
	let state = seed;
	const next = (n: number): number => {
		state = (state * 1103515245 + 12345) % 2147483648;
		return state % n;
	};
	const enabledChoices: readonly EnabledChoice[] = ["unset", "on", "off"];
	const storageChoices: readonly StorageChoice[] = ["unset", "valid", "invalid"];
	for (let i = 0; i < count; i++) {
		const map = {} as Record<Layer, LayerChoice>;
		for (const layer of LAYERS) {
			map[layer] = { enabled: enabledChoices[next(3)]!, storage: storageChoices[next(3)]! };
		}
		yield map;
	}
}

describe("snapshot settings: turned on versus actually saving", () => {
	test("snapshots save only when the highest layer that sets enabled turns them on and the highest storage value is a valid URL", () => {
		for (const choices of randomLayerMaps(20261205, 3000)) {
			const highestEnabled = LAYERS.find((layer) => choices[layer].enabled !== "unset");
			const highestStorage = LAYERS.find((layer) => choices[layer].storage !== "unset");
			const turnedOn = highestEnabled !== undefined && choices[highestEnabled].enabled === "on";
			const storageValid = highestStorage !== undefined && choices[highestStorage].storage === "valid";

			const config = resolve(choices);
			const label = JSON.stringify(choices);
			assert.equal(config.enabled, turnedOn, label);
			assert.equal(config.enabledSource, highestEnabled ?? "default", label);
			assert.equal(config.active, turnedOn && storageValid, label);
			assert.equal(config.storage !== undefined, storageValid, label);
			if (turnedOn && !storageValid) {
				assert.equal(
					config.storageError?.code,
					highestStorage === undefined ? "no-storage" : "bad-storage-url",
					label,
				);
			}
			if (highestStorage !== undefined && choices[highestStorage].storage === "invalid") {
				assert.equal(config.storageError?.code, "bad-storage-url", label);
			}
		}
	});

	test("a 0.10.x settings file that only says enabled: true is turned on but saves nothing", () => {
		const config = resolveSnapshotStorageConfig(
			{ globalSettings: { enabled: true }, env: {}, agentDir: "/home/user/.atomic/agent", cwd: "/work/repo" },
			{ requireStorageWhenEnabled: false },
		);
		assert.equal(config.enabled, true);
		assert.equal(config.enabledSource, "global");
		assert.equal(config.active, false);
		assert.equal(config.storageError?.code, "no-storage");
		assert.match(
			config.storageError?.message ?? "",
			/^Snapshots are turned on in settings\.json, but no snapshot storage is set, so no snapshots are being saved/,
		);
	});

	test("asking for storage that is required throws the reason: missing storage or the URL's own error", () => {
		assert.throws(
			() => resolveSnapshotStorageConfig({ sdk: { enabled: true }, env: {} }, { requireStorageWhenEnabled: true }),
			(error: unknown) => (error as { code?: string }).code === "no-storage",
		);
		assert.throws(
			() =>
				resolveSnapshotStorageConfig(
					{ sdk: { enabled: true, storage: INVALID_STORAGE }, env: {} },
					{ requireStorageWhenEnabled: true },
				),
			(error: unknown) => (error as { code?: string }).code === "bad-storage-url",
		);
		const off = resolveSnapshotStorageConfig({ sdk: { storage: INVALID_STORAGE }, env: {} });
		assert.equal(off.enabled, false);
		assert.equal(off.storageError?.code, "bad-storage-url");
	});

	test("the no-storage message says who turned snapshots on and leads with the fix on that same surface", () => {
		const byEnv = resolveSnapshotStorageConfig(
			{ env: { ATOMIC_SNAPSHOTS: "1" } },
			{ requireStorageWhenEnabled: false },
		);
		assert.match(
			byEnv.storageError?.message ?? "",
			/^Snapshots are turned on by ATOMIC_SNAPSHOTS, but no snapshot storage is set, so no snapshots are being saved \(no-storage\)\. Set an az:\/\/, s3:\/\/, gs:\/\/, or file:\/\/ URL with ATOMIC_SNAPSHOTS_STORAGE=<url> \(or /,
		);
		assert.match(byEnv.storageError?.message ?? "", /, or turn snapshots off: unset ATOMIC_SNAPSHOTS\. See https:/);
		const byFlag = resolveSnapshotStorageConfig(
			{ cli: { enabled: true }, env: {} },
			{ requireStorageWhenEnabled: false },
		);
		assert.match(
			byFlag.storageError?.message ?? "",
			/turned on by --snapshots,.*with --snapshots-storage <url> \(or /,
		);
		assert.match(byFlag.storageError?.message ?? "", /turn snapshots off: leave out --snapshots\./);
		const byProject = resolveSnapshotStorageConfig(
			{ projectSettings: { enabled: true }, projectTrusted: true, env: {} },
			{ requireStorageWhenEnabled: false },
		);
		assert.match(byProject.storageError?.message ?? "", /turned on in the project's \.atomic\/settings\.json/);
		assert.match(byProject.storageError?.message ?? "", /turn snapshots off: `atomic snapshots off --project`/);
		for (const config of [byEnv, byFlag, byProject]) {
			const message = config.storageError?.message ?? "";
			for (const surface of [
				"settings.json",
				"--snapshots-storage <url>",
				"ATOMIC_SNAPSHOTS_STORAGE=<url>",
				"the SDK option snapshots.storage",
				"the RPC command set_snapshots",
				"https://docs.bastani.ai/worktree-snapshots/cloud-storage",
			]) {
				assert.ok(message.includes(surface), `${surface} in ${message}`);
			}
		}
	});

	test("the no-storage message for commands that need storage while snapshots are off does not say they are on", () => {
		const off = resolveSnapshotStorageConfig({ env: {} }, { requireStorageWhenEnabled: false });
		const message = snapshotStorageError(off).message;
		assert.match(message, /^No snapshot storage is set \(no-storage\)\./);
		assert.doesNotMatch(message, /turned on/);
		assert.match(message, /atomic snapshots on --storage <url>/);
		assert.match(message, /ATOMIC_SNAPSHOTS_STORAGE/);
		assert.match(message, /set_snapshots/);
	});

	test("the old ATOMIC_SETTINGS_SOURCES name stops snapshot settings from resolving instead of being ignored", () => {
		assert.throws(
			() =>
				resolveSnapshotStorageConfig({
					globalSettings: { enabled: true, storage: VALID_STORAGE },
					env: { ATOMIC_SETTINGS_SOURCES: "env,flags" },
				}),
			(error: unknown) =>
				(error as { code?: string }).code === "invalid-setting" &&
				/^ATOMIC_SETTINGS_SOURCES was renamed ATOMIC_SNAPSHOTS_SETTINGS_SOURCES.*Set ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags and unset ATOMIC_SETTINGS_SOURCES\.$/.test(
					(error as Error).message,
				),
		);
		assert.deepEqual(
			resolveSnapshotEnabledRequest({
				globalSettings: { enabled: true },
				env: { ATOMIC_SETTINGS_SOURCES: "env,flags" },
			}),
			{ enabled: false, source: "default" },
		);
	});

	test("the lenient read of enabled skips untrusted project settings and layers left out by the settings sources", () => {
		assert.deepEqual(
			resolveSnapshotEnabledRequest({ projectSettings: { enabled: true }, projectTrusted: false, env: {} }),
			{ enabled: false, source: "default" },
		);
		assert.deepEqual(
			resolveSnapshotEnabledRequest({
				globalSettings: { enabled: true },
				env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags" },
			}),
			{ enabled: false, source: "default" },
		);
		assert.deepEqual(
			resolveSnapshotEnabledRequest({
				globalSettings: { enabled: true },
				env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,typo" },
			}),
			{ enabled: false, source: "default" },
		);
		assert.deepEqual(
			resolveSnapshotEnabledRequest({ globalSettings: { enabled: true }, engine: "nope", env: {} } as never),
			{ enabled: true, source: "global" },
		);
	});
});
