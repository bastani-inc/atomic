import { describe, expect, it } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import type { AuthOperationOptions, Credential } from "../src/auth/types.ts";
import { createModels, type ModelsRefreshResult, type Provider } from "../src/models.ts";
import { InMemoryModelsStore, type ModelsStoreEntry, type ModelsStoreOperationOptions } from "../src/models-store.ts";
import type { Api, Model } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { ModelsError } from "../src/utils/models-error.ts";

type Point = "credential read" | "stored read" | "cached publish" | "network fetch" | "store write";
type Superseder = "a newer network refresh" | "a newer cache-only refresh" | "deleteProvider" | "setProvider";

const points: Point[] = ["credential read", "stored read", "cached publish", "network fetch", "store write"];
const superseders: Superseder[] = [
	"a newer network refresh",
	"a newer cache-only refresh",
	"deleteProvider",
	"setProvider",
];

function model(id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "test-api",
		provider: "dynamic",
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 10000,
		maxTokens: 1000,
	};
}

/** Pauses the first refresh at one point until the test releases it or the refresh is aborted. */
class Pause {
	private armed = true;
	private markReached!: () => void;
	readonly reached = new Promise<void>((resolve) => {
		this.markReached = resolve;
	});
	private releaseHold!: () => void;
	private readonly hold = new Promise<void>((resolve) => {
		this.releaseHold = resolve;
	});

	readonly point: Point;

	constructor(point: Point) {
		this.point = point;
	}

	async at(point: Point, signal: AbortSignal | undefined): Promise<void> {
		if (!this.armed || point !== this.point) return;
		this.armed = false;
		this.markReached();
		await new Promise<void>((resolve, reject) => {
			void this.hold.then(resolve);
			signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	}

	release(): void {
		this.releaseHold();
	}
}

function fixture(pause: Pause) {
	const credentials = new (class extends InMemoryCredentialStore {
		override async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
			await pause.at("credential read", options?.signal);
			return super.read(providerId, options);
		}
	})();
	const store = new (class extends InMemoryModelsStore {
		override async read(providerId: string, options?: ModelsStoreOperationOptions) {
			await pause.at("stored read", options?.signal);
			return super.read(providerId, options);
		}
		override async write(providerId: string, entry: ModelsStoreEntry, options?: ModelsStoreOperationOptions) {
			await pause.at("store write", options?.signal);
			return super.write(providerId, entry, options);
		}
	})();
	let listed: string[] = [];
	let fetches = 0;
	const provider = (): Provider => ({
		id: "dynamic",
		name: "dynamic",
		auth: { apiKey: { name: "Ambient", resolve: async () => ({ auth: {} }) } },
		getModels: () => listed.map(model),
		refreshModels: async (context) => {
			if (!context.allowNetwork) {
				await pause.at("cached publish", context.signal);
				await context.publish({ update: () => {} });
				return;
			}
			await pause.at("network fetch", context.signal);
			const id = `listed-${++fetches}`;
			await context.publish({
				persist: { models: [model(id)] },
				update: () => {
					listed = [id];
				},
			});
		},
		stream: () => new AssistantMessageEventStream(),
		streamSimple: () => new AssistantMessageEventStream(),
	});
	const models = createModels({ credentials, modelsStore: store });
	models.setProvider(provider());
	return { models, provider, store, listed: () => listed };
}

function errorCode(result: ModelsRefreshResult): string | undefined {
	const error = result.errors.get("dynamic");
	return error instanceof ModelsError ? error.code : error?.message;
}

describe("a model list refresh that a newer one replaces", () => {
	for (const point of points) {
		for (const superseder of superseders) {
			it(`never reports success without a read list when ${superseder} replaces it at the ${point}`, async () => {
				const pause = new Pause(point);
				const { models, provider, store, listed } = fixture(pause);

				const first = models.refresh({ providers: ["dynamic"] });
				await pause.reached;
				let newer: Promise<ModelsRefreshResult> | undefined;
				if (superseder === "a newer network refresh") newer = models.refresh({ providers: ["dynamic"] });
				if (superseder === "a newer cache-only refresh") {
					newer = models.refresh({ providers: ["dynamic"], allowNetwork: false });
				}
				if (superseder === "deleteProvider") models.deleteProvider("dynamic");
				if (superseder === "setProvider") models.setProvider(provider());

				const result = await first;
				expect(result.aborted).toBe(false);
				const newest = point === "store write" ? "listed-2" : "listed-1";
				if (superseder === "a newer network refresh") {
					expect(result.errors.size).toBe(0);
					expect(listed()).toEqual([newest]);
					expect((await store.read("dynamic"))?.models.map((entry) => entry.id)).toEqual([newest]);
				} else {
					expect(errorCode(result)).toBe("superseded");
					expect(result.errors.get("dynamic")?.message).toBe(
						"The model list of dynamic wasn't read: a newer refresh or a change to the provider replaced this refresh first. Refresh again to read it.",
					);
				}
				expect((await newer)?.errors.size ?? 0).toBe(0);

				pause.release();
				await new Promise((resolve) => setTimeout(resolve, 0));
				if (superseder === "a newer network refresh") expect(listed()).toEqual([newest]);
			});
		}
	}

	it("lets a cache-only refresh answer for an older cache-only one", async () => {
		const pause = new Pause("cached publish");
		const { models } = fixture(pause);

		const first = models.refresh({ providers: ["dynamic"], allowNetwork: false });
		await pause.reached;
		const newer = models.refresh({ providers: ["dynamic"], allowNetwork: false });

		await expect(first).resolves.toEqual({ aborted: false, errors: new Map() });
		await expect(newer).resolves.toEqual({ aborted: false, errors: new Map() });
		pause.release();
	});

	it("does not let an unforced refresh answer for a forced one", async () => {
		const pause = new Pause("network fetch");
		const { models } = fixture(pause);

		const first = models.refresh({ providers: ["dynamic"], force: true });
		await pause.reached;
		const newer = models.refresh({ providers: ["dynamic"] });

		expect(errorCode(await first)).toBe("superseded");
		await expect(newer).resolves.toEqual({ aborted: false, errors: new Map() });
		pause.release();
	});

	it("reports the newer refresh's failure to the caller it answers for", async () => {
		const pause = new Pause("network fetch");
		const { models, provider } = fixture(pause);
		const first = models.refresh({ providers: ["dynamic"] });
		await pause.reached;
		models.setProvider({
			...provider(),
			refreshModels: async (context) => {
				if (context.allowNetwork) throw new Error("catalog endpoint answered 503");
			},
		});
		const newer = models.refresh({ providers: ["dynamic"] });

		expect((await first).errors.get("dynamic")?.message).toBe("catalog endpoint answered 503");
		expect((await newer).errors.get("dynamic")?.message).toBe("catalog endpoint answered 503");
		pause.release();
	});

	it("reports an aborted refresh, not superseded, when its own caller aborts while it waits for the newer one", async () => {
		const pause = new Pause("network fetch");
		const { models } = fixture(pause);
		const controller = new AbortController();
		const first = models.refresh({ providers: ["dynamic"], signal: controller.signal });
		await pause.reached;
		const newer = models.refresh({ providers: ["dynamic"] });
		controller.abort();

		await expect(first).resolves.toEqual({ aborted: true, errors: new Map() });
		await expect(newer).resolves.toEqual({ aborted: false, errors: new Map() });
		pause.release();
	});
});
