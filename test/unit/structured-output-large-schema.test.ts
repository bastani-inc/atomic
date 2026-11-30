// Regression for #3090: full model/effort catalogs must retain strict pair validation.
import assert from "node:assert/strict";
import type { ClassifierApi, ClassifierModel, JsonObject } from "@bastani/atomic-ai";
import { Type } from "typebox";
import { test, vi } from "vitest";

import {
	chatDecisionModel,
	decisionChatModel,
	decisionMessage,
	decisionRequest,
	messageStream,
	routeModel,
} from "../helpers/structured-output.js";

const pairs = Array.from({ length: 1997 }, (_, index) => ({
	model: `provider/model-${index}`,
	effort: index % 2 === 0 ? "high" : "low",
}));
const schema = Type.Unsafe<{ model: string; effort: string }>({
	type: "object",
	properties: { model: Type.String(), effort: Type.Union([Type.String(), Type.Null()]) },
	required: ["model", "effort"],
	additionalProperties: false,
	anyOf: pairs.map((pair) =>
		Type.Object(
			{ model: Type.Literal(pair.model), effort: Type.Literal(pair.effort) },
			{ additionalProperties: false },
		),
	),
});

function requestFor(value: JsonObject) {
	const request = decisionRequest();
	const dispatch = vi.fn(() => messageStream(decisionMessage(value)));
	return {
		dispatch,
		request: {
			...request,
			schema,
			modelRegistry: { ...request.modelRegistry, streamSimple: dispatch },
			classifier: {
				questions: { pair: { instructions: "Choose an eligible pair.", criteria: { last: "Last pair" } } },
				decode: () => pairs.at(-1)!,
			},
		},
	};
}

test("ordinary routing accepts the last exact pair in a 1997-candidate schema", async () => {
	const value = pairs.at(-1)!;
	const { request, dispatch } = requestFor(value);
	const result = await routeModel(request, undefined, { model: chatDecisionModel() });
	assert.deepEqual(result.value, value);
	assert.equal(dispatch.mock.calls.length, 1);
});

for (const [name, value] of [
	["wrong model/effort pair", { ...pairs.at(-1)!, effort: "low" }],
	["unknown property", { ...pairs.at(-1)!, extra: true }],
	["missing required effort", { model: pairs.at(-1)!.model }],
	["null effort", { ...pairs.at(-1)!, effort: null }],
] as const) {
	test(`ordinary routing rejects ${name} against all 1997 candidates after bounded repairs without normalization`, async () => {
		const before = structuredClone(value);
		const { request, dispatch } = requestFor(value);
		await assert.rejects(routeModel(request, undefined, { model: chatDecisionModel() }), {
			name: "Error",
			message:
				/^Invalid structured output: response does not match the decision schema\. Failing paths: .{1,600}\. Routing output repair exhausted after 4 attempts\. Attempts: (?:\d\) stopReason=toolUse \d+ms(?:; |\.)){4}$/,
		});
		assert.equal(dispatch.mock.calls.length, 4);
		assert.deepEqual(value, before);
	});
}

const classifier: ClassifierModel<ClassifierApi> = {
	...decisionChatModel,
	type: "classifier",
	provider: "fixture",
	id: "pair",
	api: "typesafe-system-one",
	compat: undefined,
};

for (const valid of [true, false]) {
	test(`classifier output is ${valid ? "accepted" : "rejected"} against the full 1997-pair schema`, async () => {
		const value = { ...pairs.at(-1)!, effort: valid ? "high" : "low" };
		const { request, dispatch } = requestFor(value);
		const classify = vi.fn(async () => ({
			api: classifier.api,
			provider: classifier.provider,
			model: classifier.id,
			answers: { pair: { type: "choice" as const, choice: "last", probabilities: { last: 1 }, confidence: 1 } },
			stopReason: "stop" as const,
			timestamp: Date.now(),
		}));
		request.settings = { getDecisionModel: () => "fixture/pair" };
		request.currentModel = undefined;
		request.classifier.decode = () => value;
		request.modelRegistry = {
			...request.modelRegistry,
			getClassifierModel: (provider, id) => (provider === "fixture" && id === "pair" ? classifier : undefined),
			classify,
		};
		if (valid) assert.deepEqual((await routeModel(request)).value, value);
		else await assert.rejects(routeModel(request), /Classifier returned no valid decision/);
		assert.equal(classify.mock.calls.length, 1);
		assert.equal(dispatch.mock.calls.length, 0);
	});
}
