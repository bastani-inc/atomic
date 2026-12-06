import { InMemoryCredentialStore } from "@bastani/atomic-ai";
import { describe, expect, test } from "vitest";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.js";

function holdFirstRead() {
	let markReading!: () => void;
	const reading = new Promise<void>((resolve) => {
		markReading = resolve;
	});
	let release!: () => void;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let held = false;
	return {
		reading,
		release,
		refreshModels: async ({ allowNetwork, signal }: { allowNetwork: boolean; signal: AbortSignal }) => {
			if (allowNetwork && !held) {
				held = true;
				markReading();
				await new Promise<void>((resolve, reject) => {
					void released.then(resolve);
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			}
			return [];
		},
	};
}

describe("a model list read that another refresh of the runtime replaces", () => {
	test("tells its caller the list wasn't read when a provider is unregistered meanwhile", async () => {
		const registry = await createInMemoryModelRegistry(new InMemoryCredentialStore());
		const runtime = getModelRuntime(registry);
		const listed = holdFirstRead();
		registry.registerProvider("listed-catalog", { apiKey: "listed-key", refreshModels: listed.refreshModels });
		registry.registerProvider("other-catalog", { apiKey: "other-key", refreshModels: async () => [] });
		await runtime.whenRegistrationRefreshesSettled();

		const read = runtime.refresh({ providers: ["listed-catalog"], allowNetwork: true });
		await listed.reading;
		registry.unregisterProvider("other-catalog");
		const result = await read;

		expect(result.aborted).toBe(false);
		expect(result.errors.get("listed-catalog")).toMatchObject({
			code: "superseded",
			message:
				"The model list of listed-catalog wasn't read: a newer refresh or a change to the provider replaced this refresh first. Refresh again to read it.",
		});
		listed.release();
		await runtime.whenRegistrationRefreshesSettled();
	});

	test("saves a credential even when a provider registration replaces the refresh that checks it", async () => {
		const registry = await createInMemoryModelRegistry(new InMemoryCredentialStore());
		const runtime = getModelRuntime(registry);
		const listed = holdFirstRead();
		registry.registerProvider("listed-catalog", { refreshModels: listed.refreshModels });
		await runtime.whenRegistrationRefreshesSettled();

		const saved = runtime.saveCredential("listed-catalog", { type: "api_key", key: "listed-key" });
		await listed.reading;
		registry.registerProvider("other-catalog", { apiKey: "other-key", refreshModels: async () => [] });

		await expect(saved).resolves.toBeUndefined();
		expect(runtime.hasConfiguredAuth("listed-catalog")).toBe(true);
		listed.release();
		await runtime.whenRegistrationRefreshesSettled();
	});
});
