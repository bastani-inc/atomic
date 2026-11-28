import { describe, expect, it } from "vitest";
import { getModels, streamSimple } from "../src/compat.js";
import { getSupportedThinkingLevels } from "../src/models.js";
import type { ThinkingLevel } from "../src/types.js";
import { publishedModel } from "./live-catalog-model.js";

const XIAOMI_PROVIDERS = ["xiaomi", "xiaomi-token-plan-cn", "xiaomi-token-plan-ams", "xiaomi-token-plan-sgp"] as const;
const DEPRECATED_MODEL_IDS = ["mimo-v2-flash", "mimo-v2-omni", "mimo-v2-pro", "mimo-v2.5", "mimo-v2.5-pro"] as const;
const REPLACEMENT_MODEL_IDS = ["mimo-v2.6-flash", "mimo-v2.6-pro"] as const;
const REPLACEMENT_CASES = XIAOMI_PROVIDERS.flatMap((provider) =>
	REPLACEMENT_MODEL_IDS.map((modelId) => ({ provider, modelId })),
);

describe("Xiaomi MiMo models", () => {
	it.each(XIAOMI_PROVIDERS)("omits deprecated models from %s", (provider) => {
		const modelIds = getModels(provider).map((model) => model.id);
		for (const modelId of DEPRECATED_MODEL_IDS) expect(modelIds).not.toContain(modelId);
	});

	it.for(REPLACEMENT_CASES)("keeps replacement model $modelId on $provider", ({ provider, modelId }, ctx) => {
		const model = publishedModel(provider, modelId, ctx);
		expect(model.provider).toBe(provider);
		expect(model.id).toBe(modelId);
	});

	it.each(XIAOMI_PROVIDERS)("models %s reasoning as an off/on toggle (#10818)", async (provider) => {
		const models = getModels(provider).filter((model) => model.reasoning);
		expect(models.length).toBeGreaterThan(0);

		for (const model of models) {
			expect(getSupportedThinkingLevels(model)).toEqual(["off", "high"]);

			const capturePayload = async (reasoning: ThinkingLevel | undefined) => {
				let payload: { thinking?: { type: string }; reasoning_effort?: string } | undefined;
				await streamSimple(
					model,
					{ messages: [{ role: "user", content: "test", timestamp: 0 }] },
					{
						apiKey: "test-xiaomi-key",
						reasoning,
						onPayload: (value) => {
							payload = value as { thinking?: { type: string }; reasoning_effort?: string };
							throw new Error("payload captured");
						},
					},
				).result();
				return payload;
			};

			const enabled = await capturePayload("high");
			expect(enabled?.thinking).toEqual({ type: "enabled" });
			expect(enabled?.reasoning_effort).toBeUndefined();

			const disabled = await capturePayload(undefined);
			expect(disabled?.thinking).toEqual({ type: "disabled" });
			expect(disabled?.reasoning_effort).toBeUndefined();
		}
	});
});
