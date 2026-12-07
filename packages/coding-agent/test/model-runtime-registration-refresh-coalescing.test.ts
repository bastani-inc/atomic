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

test("sessions that open together register their provider with one catalog refresh running and one more after it", async () => {
	const runtime = await runtimeWithoutCatalog();
	const load = vi.spyOn(ModelConfig, "load");
	// Ten sessions opening at once, as when a swarm's children are restored.
	for (let session = 0; session < 10; session++) runtime.registerNativeProvider(sessionProvider());
	await runtime.whenRegistrationRefreshesSettled();
	expect(load).toHaveBeenCalledTimes(2);
});

test("a provider registered while a catalog refresh loads its config is refreshed by the pass after it", async () => {
	const runtime = await runtimeWithoutCatalog();
	const config = await ModelConfig.load(undefined);
	let releaseFirstLoad: () => void = () => {};
	const firstLoad = new Promise<ModelConfig>((resolve) => {
		releaseFirstLoad = () => resolve(config);
	});
	const original = ModelConfig.load;
	const load = vi
		.spyOn(ModelConfig, "load")
		.mockImplementation((path) => (load.mock.calls.length === 1 ? firstLoad : original(path)));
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
		releaseFirstLoad();
		await runtime.whenRegistrationRefreshesSettled();
		expect(refreshed.sort()).toEqual(["first", "second"]);
		expect(load).toHaveBeenCalledTimes(2);
	} finally {
		releaseFirstLoad();
	}
});
