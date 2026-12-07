import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelConfig } from "../src/core/model-config.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

afterEach(() => {
	vi.restoreAllMocks();
});

async function runtimeWithoutCatalog(): Promise<ModelRuntime> {
	return ModelRuntime.create({ credentials: AuthStorage.inMemory(), modelsPath: null, refreshOnCreate: false });
}

/** A provider an extension brings, as each session that opens brings its own copy of it. */
function sessionProvider(): Parameters<ModelRuntime["registerNativeProvider"]>[0] {
	return {
		id: "session-provider",
		name: "session-provider",
		auth: { apiKey: { resolve: async () => ({ apiKey: "test" }) } },
		getModels: () => [],
		stream: () => {
			throw new Error("not streamed");
		},
		streamSimple: () => {
			throw new Error("not streamed");
		},
	} as unknown as Parameters<ModelRuntime["registerNativeProvider"]>[0];
}

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

test("sessions that open together register their provider with one catalog refresh running and one more after it", async () => {
	const runtime = await runtimeWithoutCatalog();
	const load = vi.spyOn(ModelConfig, "load");
	// Ten sessions opening at once, as when a swarm's children are restored.
	for (let session = 0; session < 10; session++) runtime.registerNativeProvider(sessionProvider());
	await runtime.whenRegistrationRefreshesSettled();
	expect(load).toHaveBeenCalledTimes(2);
});

test("spaced registrations that arrive while a catalog pass is refreshing share one follow-up pass", async () => {
	const runtime = await runtimeWithoutCatalog();
	const firstEntered = deferred();
	const releaseFirst = deferred();
	let firstRefreshes = 0;
	const refreshed: string[] = [];
	try {
		runtime.registerProvider("first", {
			apiKey: "test",
			refreshModels: async () => {
				firstRefreshes += 1;
				refreshed.push("first");
				if (firstRefreshes === 1) {
					firstEntered.resolve();
					await releaseFirst.promise;
				}
				return [];
			},
		});
		await firstEntered.promise;
		// Five more registrations arrive after pass 1 already finished loading config and entered models.refresh.
		for (let i = 0; i < 5; i++) {
			const id = `later-${i}`;
			runtime.registerProvider(id, {
				apiKey: "test",
				refreshModels: async () => {
					refreshed.push(id);
					return [];
				},
			});
		}
		releaseFirst.resolve();
		await runtime.whenRegistrationRefreshesSettled();
		expect(firstRefreshes).toBe(2);
		expect(new Set(refreshed)).toEqual(new Set(["first", "later-0", "later-1", "later-2", "later-3", "later-4"]));
	} finally {
		releaseFirst.resolve();
	}
});

test("a provider registered while a catalog refresh loads its config is refreshed by the pass after it", async () => {
	const runtime = await runtimeWithoutCatalog();
	const config = await ModelConfig.load(undefined);
	const firstLoad = deferred<ModelConfig>();
	const original = ModelConfig.load;
	const load = vi
		.spyOn(ModelConfig, "load")
		.mockImplementation((path) => (load.mock.calls.length === 1 ? firstLoad.promise : original(path)));
	const refreshed: string[] = [];
	const catalog = (providerId: string) => ({
		apiKey: "test",
		refreshModels: async () => {
			refreshed.push(providerId);
			return [];
		},
	});
	try {
		runtime.registerProvider("first", catalog("first"));
		// The first registration's pass is still loading its config when the second provider registers.
		runtime.registerProvider("second", catalog("second"));
		firstLoad.resolve(config);
		await runtime.whenRegistrationRefreshesSettled();
		expect(refreshed.sort()).toEqual(["first", "second"]);
		expect(load).toHaveBeenCalledTimes(2);
	} finally {
		firstLoad.resolve(config);
	}
});

test("a scoped foreground refresh during a running pass does not drop a newly registered provider or get superseded by it", async () => {
	const runtime = await runtimeWithoutCatalog();
	const otherNetworkEntered = deferred();
	const releaseOtherNetwork = deferred();
	const otherCalls: Array<{ allowNetwork: boolean; key: string | undefined }> = [];
	runtime.registerProvider("other", {
		apiKey: "other-resolved-key",
		refreshModels: async ({ allowNetwork, credential, signal }) => {
			otherCalls.push({
				allowNetwork,
				key: credential?.type === "api_key" ? credential.key : undefined,
			});
			if (allowNetwork) {
				otherNetworkEntered.resolve();
				await new Promise<void>((resolve, reject) => {
					void releaseOtherNetwork.promise.then(resolve);
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			}
			return [];
		},
	});
	await runtime.whenRegistrationRefreshesSettled();
	otherCalls.length = 0;

	const firstEntered = deferred();
	const releaseFirst = deferred();
	let firstCalls = 0;
	let secondRefreshed = 0;
	try {
		runtime.registerProvider("first", {
			apiKey: "first-key",
			refreshModels: async () => {
				firstCalls += 1;
				if (firstCalls === 1) {
					firstEntered.resolve();
					await releaseFirst.promise;
				}
				return [];
			},
		});
		await firstEntered.promise;

		// Provider "second" registers while pass 1 is composing.
		runtime.registerProvider("second", {
			apiKey: "second-key",
			refreshModels: async () => {
				secondRefreshed += 1;
				return [];
			},
		});

		// Then a scoped foreground refresh starts for "other" only and stays in flight while pass 1 finishes.
		const scoped = runtime.refresh({ providers: ["other"], allowNetwork: true });
		await otherNetworkEntered.promise;

		releaseFirst.resolve();
		await runtime.whenRegistrationRefreshesSettled();
		releaseOtherNetwork.resolve();
		const scopedResult = await scoped;

		expect(scopedResult.aborted).toBe(false);
		expect(scopedResult.errors.size).toBe(0);
		expect(secondRefreshed).toBe(1);
		// "other" must only see its own scoped refresh phases, never a trailing offline pass from "second".
		expect(otherCalls.at(-1)).toEqual({ allowNetwork: true, key: "other-resolved-key" });
	} finally {
		releaseFirst.resolve();
		releaseOtherNetwork.resolve();
	}
});

test("a full foreground refresh after a queued registration discards the owed offline pass", async () => {
	const runtime = await runtimeWithoutCatalog();
	const firstEntered = deferred();
	const releaseFirst = deferred();
	let firstCalls = 0;
	const secondCalls: Array<{ allowNetwork: boolean; key: string | undefined }> = [];
	try {
		runtime.registerProvider("first", {
			apiKey: "first-key",
			refreshModels: async () => {
				firstCalls += 1;
				if (firstCalls === 1) {
					firstEntered.resolve();
					await releaseFirst.promise;
				}
				return [];
			},
		});
		await firstEntered.promise;

		runtime.registerProvider("second", {
			apiKey: "second-resolved-key",
			refreshModels: async ({ allowNetwork, credential }) => {
				secondCalls.push({
					allowNetwork,
					key: credential?.type === "api_key" ? credential.key : undefined,
				});
				return [];
			},
		});

		const foreground = await runtime.refresh({ allowNetwork: true });
		expect(foreground.aborted).toBe(false);
		expect(foreground.errors.size).toBe(0);
		const callsAfterForeground = secondCalls.length;
		expect(secondCalls.at(-1)).toEqual({ allowNetwork: true, key: "second-resolved-key" });

		releaseFirst.resolve();
		await runtime.whenRegistrationRefreshesSettled();
		expect(secondCalls.length).toBe(callsAfterForeground);
	} finally {
		releaseFirst.resolve();
	}
});

test("a failing pass still runs an owed pass, and a final pass failure leaves no unhandled rejection", async () => {
	const runtime = await runtimeWithoutCatalog();
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	const firstLoad = deferred<ModelConfig>();
	const original = ModelConfig.load;
	let call = 0;
	const load = vi.spyOn(ModelConfig, "load").mockImplementation((path) => {
		call += 1;
		if (call === 1) return firstLoad.promise;
		if (call === 3) return Promise.reject(new Error("final config load failed"));
		return original(path);
	});
	const refreshed: string[] = [];
	const catalog = (id: string) => ({
		apiKey: "test",
		refreshModels: async () => {
			refreshed.push(id);
			return [];
		},
	});
	try {
		// Pass 1 fails while provider "second" is owed: owed pass 2 still runs and refreshes "second".
		runtime.registerProvider("first", catalog("first"));
		runtime.registerProvider("second", catalog("second"));
		firstLoad.reject(new Error("first config load failed"));
		await runtime.whenRegistrationRefreshesSettled();
		expect(refreshed.sort()).toEqual(["first", "second"]);

		// A fresh registration after the loop stops triggers pass 3, which rejects as the final pass.
		runtime.registerProvider("third", catalog("third"));
		await runtime.whenRegistrationRefreshesSettled();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(unhandled).toEqual([]);

		// After the final-pass failure, a later registration still starts a new pass cleanly.
		refreshed.length = 0;
		runtime.registerProvider("fourth", catalog("fourth"));
		await runtime.whenRegistrationRefreshesSettled();
		expect(refreshed).toContain("fourth");
		expect(load).toHaveBeenCalledTimes(4);
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

test("a re-entrant registration or waiter inside ModelConfig.load sees the active loop immediately", async () => {
	const runtime = await runtimeWithoutCatalog();
	const config = await ModelConfig.load(undefined);
	const firstLoad = deferred<ModelConfig>();
	const original = ModelConfig.load;
	const refreshed: string[] = [];
	let callsDuringFirstLoad = 0;
	let waiterSettledBeforeRelease = false;
	let waiterFromSyncPreamble: Promise<void> | undefined;
	const catalog = (id: string) => ({
		apiKey: "test",
		refreshModels: async () => {
			refreshed.push(id);
			return [];
		},
	});
	const load = vi.spyOn(ModelConfig, "load").mockImplementation((path) => {
		if (load.mock.calls.length === 1) {
			waiterFromSyncPreamble = runtime.whenRegistrationRefreshesSettled().then(() => {
				waiterSettledBeforeRelease = refreshed.length === 0;
			});
			runtime.registerProvider("reentrant", catalog("reentrant"));
			callsDuringFirstLoad = load.mock.calls.length;
			return firstLoad.promise;
		}
		return original(path);
	});
	try {
		runtime.registerProvider("initial", catalog("initial"));
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(callsDuringFirstLoad).toBe(1);
		expect(waiterSettledBeforeRelease).toBe(false);
		firstLoad.resolve(config);
		await waiterFromSyncPreamble;
		expect(refreshed.sort()).toEqual(["initial", "reentrant"]);
		expect(load).toHaveBeenCalledTimes(2);
	} finally {
		firstLoad.resolve(config);
	}
});

test("a delayed registration pass does not downgrade models.json after a newer scoped foreground refresh", async () => {
	const dir = mkdtempSync(join(tmpdir(), "atomic-h672-"));
	const stalePath = join(dir, "stale-models.json");
	const freshPath = join(dir, "fresh-models.json");
	const modelsJson = (modelId: string) =>
		JSON.stringify({
			providers: {
				"cfg-provider": {
					api: "openai-completions",
					baseUrl: "https://cfg.example.test/v1",
					apiKey: "cfg-key",
					models: [{ id: modelId, name: modelId }],
				},
			},
		});
	writeFileSync(stalePath, modelsJson("stale-model"));
	writeFileSync(freshPath, modelsJson("fresh-model"));
	const staleConfig = await ModelConfig.load(stalePath);
	const freshConfig = await ModelConfig.load(freshPath);
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: freshPath,
		refreshOnCreate: false,
	});
	const firstLoad = deferred<ModelConfig>();
	let call = 0;
	vi.spyOn(ModelConfig, "load").mockImplementation(() => {
		call += 1;
		return call === 1 ? firstLoad.promise : Promise.resolve(freshConfig);
	});
	let firstRefreshed = 0;
	try {
		runtime.registerProvider("first", {
			apiKey: "first-key",
			refreshModels: async () => {
				firstRefreshed += 1;
				return [];
			},
		});
		// Pass 1 is held in ModelConfig.load with staleConfig; a newer scoped refresh loads freshConfig first.
		await runtime.refresh({ providers: ["other"], allowNetwork: false });
		firstLoad.resolve(staleConfig);
		await runtime.whenRegistrationRefreshesSettled();
		expect(firstRefreshed).toBe(1);
		expect(runtime.getModel("cfg-provider", "fresh-model")).toBeDefined();
		expect(runtime.getModel("cfg-provider", "stale-model")).toBeUndefined();
	} finally {
		firstLoad.resolve(staleConfig);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("unregistering a configured provider clears its configured auth across a partial pass while preserving any stored credential", async () => {
	const credentials = AuthStorage.inMemory({ "removed-stored": { type: "api_key", key: "kept-stored-key" } });
	const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
	runtime.registerProvider("removed-inline", { apiKey: "inline-key", refreshModels: async () => [] });
	runtime.registerProvider("removed-stored", {
		api: "openai-completions",
		baseUrl: "https://stored.example.test/v1",
		models: [{ id: "m1", name: "m1" }],
		refreshModels: async () => [],
	});
	await runtime.whenRegistrationRefreshesSettled();
	expect(runtime.hasConfiguredAuth("removed-inline")).toBe(true);
	expect(runtime.hasConfiguredAuth("removed-stored")).toBe(true);
	expect(runtime.getStoredCredentialType("removed-stored")).toBe("api_key");

	const config = await ModelConfig.load(undefined);
	const firstLoad = deferred<ModelConfig>();
	const original = ModelConfig.load;
	let calls = 0;
	vi.spyOn(ModelConfig, "load").mockImplementation((path) => {
		calls += 1;
		return calls === 1 ? firstLoad.promise : original(path);
	});
	let retainedRefreshes = 0;
	try {
		runtime.registerProvider("retained", {
			apiKey: "retained-key",
			refreshModels: async () => {
				retainedRefreshes += 1;
				return [];
			},
		});
		runtime.unregisterProvider("removed-inline");
		runtime.unregisterProvider("removed-stored");

		await runtime.refresh({ providers: ["unrelated"], allowNetwork: false });
		firstLoad.resolve(config);
		await runtime.whenRegistrationRefreshesSettled();

		expect(runtime.getProvider("removed-inline")).toBeUndefined();
		expect(runtime.getProvider("removed-stored")).toBeUndefined();
		expect(runtime.hasConfiguredAuth("removed-inline")).toBe(false);
		expect(runtime.hasConfiguredAuth("removed-stored")).toBe(false);
		expect(runtime.getStoredCredentialType("removed-stored")).toBe("api_key");
		expect(retainedRefreshes).toBe(1);
	} finally {
		firstLoad.resolve(config);
	}
});
