import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, test } from "vitest";
import {
	type RawSnapshotSettingsInput,
	resolveSnapshotStorageConfig,
	resolveSnapshotsOnRequest,
	snapshotStorageError,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

/** An absolute local folder as a file URL on any OS (`file:///srv/...` names no drive on Windows, so it is not one). */
const VALID_STORAGE = pathToFileURL(join(tmpdir(), "snapshots")).href;
const INVALID_STORAGE = "postgres://db.example/snapshots";

/** The layers that can set snapshot settings, highest first. */
const LAYERS = ["rpc", "sdk", "cli", "env", "project", "global"] as const;
type Layer = (typeof LAYERS)[number];

type EnabledChoice = "unset" | "on" | "off";
type StorageChoice = "unset" | "valid" | "invalid";
type LayerChoice = { readonly enabled: EnabledChoice; readonly storage: StorageChoice };

function layerInput(choice: LayerChoice): RawSnapshotSettingsInput {
	return {
		...(choice.enabled === "unset" ? {} : { on: choice.enabled === "on" }),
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
			assert.equal(config.on, turnedOn, label);
			assert.equal(config.onSource, highestEnabled ?? "default", label);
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

	test("a leftover snapshots.engine in settings.json is a removed setting, whatever its value, never a failure", () => {
		for (const engine of ["metadata-only", "content", "fast"]) {
			// As settings.json holds it: a key the settings type no longer has.
			const globalSettings = { on: true, storage: VALID_STORAGE, engine };
			const config = resolveSnapshotStorageConfig(
				{ globalSettings, env: {}, agentDir: "/home/user/.atomic/agent", cwd: "/work/repo" },
				{ requireStorageWhenEnabled: true },
			);
			assert.equal(config.active, true, engine);
			assert.equal(config.storageError, undefined, engine);
			assert.deepEqual(
				config.removedSettings,
				[
					{
						key: "snapshots.engine",
						source: "global",
						message:
							"`snapshots.engine` was removed in 0.11.0; Atomic picks how a save finds changed blocks for each file system, and `atomic snapshots status` shows which one it uses.",
					},
				],
				engine,
			);
		}
	});

	test("a 0.10.x settings file that says enabled: true leaves snapshots off, even with storage, and says why", () => {
		for (const globalSettings of [{ enabled: true }, { enabled: true, storage: VALID_STORAGE }]) {
			const config = resolveSnapshotStorageConfig(
				{ globalSettings, env: {}, agentDir: "/home/user/.atomic/agent", cwd: "/work/repo" },
				{ requireStorageWhenEnabled: true },
			);
			assert.equal(config.on, false, JSON.stringify(globalSettings));
			assert.equal(config.onSource, "default");
			assert.equal(config.active, false);
			assert.deepEqual(config.removedSettings, [
				{
					key: "snapshots.enabled",
					source: "global",
					message:
						"`snapshots.enabled` is the switch of Atomic 0.10's older snapshots and no longer turns snapshots on. To turn worktree snapshots on, run `atomic snapshots on --storage <url>` (it writes `snapshots.on` and removes this key); otherwise delete the key.",
				},
			]);
		}
		const turnedOn = resolveSnapshotStorageConfig(
			{ globalSettings: { on: true }, env: {} },
			{ requireStorageWhenEnabled: false },
		);
		assert.equal(turnedOn.on, true);
		assert.match(
			turnedOn.storageError?.message ?? "",
			/^Snapshots are turned on in settings\.json, but no snapshot storage is set, so no snapshots are being saved/,
		);
	});

	test("asking for storage that is required throws the reason: missing storage or the URL's own error", () => {
		assert.throws(
			() => resolveSnapshotStorageConfig({ sdk: { on: true }, env: {} }, { requireStorageWhenEnabled: true }),
			(error: unknown) => (error as { code?: string }).code === "no-storage",
		);
		assert.throws(
			() =>
				resolveSnapshotStorageConfig(
					{ sdk: { on: true, storage: INVALID_STORAGE }, env: {} },
					{ requireStorageWhenEnabled: true },
				),
			(error: unknown) => (error as { code?: string }).code === "bad-storage-url",
		);
		const off = resolveSnapshotStorageConfig({ sdk: { storage: INVALID_STORAGE }, env: {} });
		assert.equal(off.on, false);
		assert.equal(off.storageError?.code, "bad-storage-url");
	});

	test("the no-storage message says who turned snapshots on and leads with the fix on that same surface", () => {
		const byEnv = resolveSnapshotStorageConfig(
			{ env: { ATOMIC_SNAPSHOTS: "1" } },
			{ requireStorageWhenEnabled: false },
		);
		assert.match(
			byEnv.storageError?.message ?? "",
			/^Snapshots are turned on by ATOMIC_SNAPSHOTS, but no snapshot storage is set, so no snapshots are being saved \(no-storage\)\. Set an az:\/\/, s3:\/\/, gs:\/\/, or file:\/\/ URL with ATOMIC_SNAPSHOTS_STORAGE=<url>\. Other ways to set it: /,
		);
		assert.match(
			byEnv.storageError?.message ?? "",
			/ To turn snapshots off instead: unset ATOMIC_SNAPSHOTS\. See https:/,
		);
		const byFlag = resolveSnapshotStorageConfig({ cli: { on: true }, env: {} }, { requireStorageWhenEnabled: false });
		assert.match(
			byFlag.storageError?.message ?? "",
			/turned on by --snapshots,.*with --snapshots-storage <url>\. Other ways to set it: /,
		);
		assert.match(byFlag.storageError?.message ?? "", /To turn snapshots off instead: leave out --snapshots\./);
		const bySettings = resolveSnapshotStorageConfig(
			{ globalSettings: { on: true }, env: {} },
			{ requireStorageWhenEnabled: false },
		);
		assert.equal(
			bySettings.storageError?.message,
			"Snapshots are turned on in settings.json, but no snapshot storage is set, so no snapshots are being saved (no-storage). " +
				"Set an az://, s3://, gs://, or file:// URL with `atomic snapshots on --storage <url>`, which saves it as snapshots.storage in settings.json. " +
				"Other ways to set it: --snapshots-storage <url>; ATOMIC_SNAPSHOTS_STORAGE=<url>; the SDK option snapshots.storage; or the RPC command set_snapshots. " +
				"To turn snapshots off instead: `atomic snapshots off`. See https://docs.bastani.ai/worktree-snapshots/cloud-storage",
		);
		const byProject = resolveSnapshotStorageConfig(
			{ projectSettings: { on: true }, projectTrusted: true, env: {} },
			{ requireStorageWhenEnabled: false },
		);
		assert.match(byProject.storageError?.message ?? "", /turned on in the project's \.atomic\/settings\.json/);
		assert.match(
			byProject.storageError?.message ?? "",
			/To turn snapshots off instead: `atomic snapshots off --project`/,
		);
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

	test("the 0.10 name enabled is refused as an RPC, SDK or CLI option, with the name to use", () => {
		for (const layer of ["rpc", "sdk", "cli"] as const) {
			assert.throws(
				() => resolveSnapshotStorageConfig({ [layer]: { enabled: true, storage: VALID_STORAGE }, env: {} }),
				(error: unknown) =>
					(error as { code?: string }).code === "invalid-setting" &&
					(error as { source?: string }).source === layer &&
					/^The snapshots option `enabled` is named `on` \(invalid-setting\)\. Use `on: true` to turn worktree snapshots on, or `on: false` to turn them off\.$/.test(
						(error as Error).message,
					),
				layer,
			);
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

	test("the lenient read of enabled skips untrusted project settings and layers left out by the settings sources", () => {
		assert.deepEqual(resolveSnapshotsOnRequest({ projectSettings: { on: true }, projectTrusted: false, env: {} }), {
			on: false,
			source: "default",
		});
		assert.deepEqual(
			resolveSnapshotsOnRequest({
				globalSettings: { on: true },
				env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags" },
			}),
			{ on: false, source: "default" },
		);
		assert.deepEqual(
			resolveSnapshotsOnRequest({
				globalSettings: { on: true },
				env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,typo" },
			}),
			{ on: false, source: "default" },
		);
		assert.deepEqual(resolveSnapshotsOnRequest({ globalSettings: { on: true }, engine: "nope", env: {} } as never), {
			on: true,
			source: "global",
		});
		assert.deepEqual(resolveSnapshotsOnRequest({ globalSettings: { enabled: true }, env: {} }), {
			on: false,
			source: "default",
		});
	});
});
