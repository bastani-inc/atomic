import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.js";
import { builtinModels } from "../src/providers/all.js";
import { githubCopilotProvider, parseGitHubCopilotDiscoveredModels } from "../src/providers/github-copilot.js";

describe("GitHub Copilot classifiers", () => {
	for (const oauth of [false, true]) {
		it(`classifies Microsoft Decision models through the ${oauth ? "OAuth account" : "API key"} System One endpoint`, async () => {
			const credentials = new InMemoryCredentialStore();
			if (oauth) {
				await credentials.modify("github-copilot", async () => ({
					type: "oauth",
					access: "tid=test;exp=9999999999;proxy-ep=proxy.enterprise.githubcopilot.com;",
					refresh: "refresh",
					expires: Date.now() + 3_600_000,
					availableModelIds: ["example-chat-model"],
				}));
			}
			const models = builtinModels({ credentials });
			if (!oauth) await credentials.modify("github-copilot", async () => ({ type: "api_key", key: "secret" }));
			const v1 = models.getModelOfType("classifier", "github-copilot", "microsoft-decision-1");
			const v11 = models.getModelOfType("classifier", "github-copilot", "microsoft-decision-1.1");
			const luna = models.getModelOfType("classifier", "github-copilot", "gpt-6-luna-decisions");
			assert.ok(v1);
			assert.ok(v11);
			assert.ok(luna);
			assert.equal(v1.contextWindow, 32768);
			assert.equal(v11.contextWindow, 32768);
			assert.equal(v11.cost.input, 0.042);
			assert.deepEqual(v11.input, ["text"]);
			assert.equal(luna.api, "openai-decisions");
			assert.equal(luna.contextWindow, 1000000);
			assert.equal(luna.cost.input, 0.1);
			assert.deepEqual(luna.input, ["text", "image"]);
			assert.deepEqual((await models.getAvailableOfType("classifier", "github-copilot")).map((m) => m.id).sort(), [
				"gpt-6-luna-decisions",
				"microsoft-decision-1",
				"microsoft-decision-1.1",
			]);

			for (const model of [v1, v11]) {
				const urls: string[] = [];
				const result = await models.classify(
					model,
					{
						state: { text: "yes" },
						questions: {
							approved: { type: "bool", instructions: "Approval?", criteria: { true: "Yes", false: "No" } },
						},
					},
					{
						...(oauth ? {} : { apiKey: "secret" }),
						fetch: async (input, init) => {
							urls.push(String(input));
							const headers = new Headers(init?.headers);
							assert.ok(headers.get("editor-version"));
							assert.equal(
								headers.get("copilot-integration-id"),
								oauth ? "vscode-chat" : "copilot-developer-cli",
							);
							const body = JSON.parse(String(init?.body)) as { model?: string };
							assert.equal(body.model, model.id);
							return Response.json({ answers: { approved: { type: "noul", noul: 0.8 } } });
						},
					},
				);
				assert.deepEqual(urls, [
					`https://api.${oauth ? "enterprise" : "individual"}.githubcopilot.com/v1/systemone`,
				]);
				assert.deepEqual(result.answers.approved, { type: "bool", probability: 0.8 }, JSON.stringify(result));
			}
		});

		it(`classifies gpt-6-luna-decisions through the ${oauth ? "OAuth account" : "API key"} OpenAI Decisions endpoint`, async () => {
			const credentials = new InMemoryCredentialStore();
			if (oauth) {
				await credentials.modify("github-copilot", async () => ({
					type: "oauth",
					access: "tid=test;exp=9999999999;proxy-ep=proxy.business.githubcopilot.com;",
					refresh: "refresh",
					expires: Date.now() + 3_600_000,
					availableModelIds: ["example-chat-model"],
				}));
			}
			const models = builtinModels({ credentials });
			if (!oauth) await credentials.modify("github-copilot", async () => ({ type: "api_key", key: "secret" }));
			const luna = models.getModelOfType("classifier", "github-copilot", "gpt-6-luna-decisions");
			assert.ok(luna);

			const urls: string[] = [];
			const result = await models.classify(
				luna,
				{
					state: { topic: "billing" },
					images: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }],
					questions: {
						approved: { type: "bool", instructions: "Approval?", criteria: { true: "Yes", false: "No" } },
						route: {
							type: "choice",
							instructions: "Route ticket",
							criteria: { account: "Account", billing: "Billing" },
						},
					},
				},
				{
					...(oauth ? {} : { apiKey: "secret" }),
					fetch: async (input, init) => {
						urls.push(String(input));
						const headers = new Headers(init?.headers);
						assert.ok(headers.get("editor-version"));
						assert.equal(headers.get("copilot-integration-id"), oauth ? "vscode-chat" : "copilot-developer-cli");
						const body = JSON.parse(String(init?.body)) as {
							model?: string;
							input?: Array<{ role: string; content: Array<{ type: string }> }>;
							questions?: Array<{ type: string; name: string }>;
						};
						assert.equal(body.model, "gpt-6-luna-decisions");
						assert.equal(body.input?.[0]?.content[1]?.type, "input_image");
						assert.deepEqual(
							body.questions?.map((q) => [q.name, q.type]),
							[
								["approved", "predicate"],
								["route", "choice"],
							],
						);
						return Response.json({
							model: "gpt-6-luna",
							answers: [
								{ type: "predicate", name: "approved", probability: 0.9 },
								{
									type: "choice",
									name: "route",
									choice: "billing",
									confidence: 0.85,
									probabilities: [
										{ value: "account", probability: 0.15 },
										{ value: "billing", probability: 0.85 },
									],
								},
							],
							usage: { input_tokens: 120, output_tokens: 2, total_tokens: 122 },
						});
					},
				},
			);
			assert.deepEqual(urls, [`https://api.${oauth ? "business" : "individual"}.githubcopilot.com/v1/decisions`]);
			assert.deepEqual(result.answers.approved, { type: "bool", probability: 0.9 }, JSON.stringify(result));
			assert.deepEqual(result.answers.route, {
				type: "choice",
				choice: "billing",
				confidence: 0.85,
				probabilities: { account: 0.15, billing: 0.85 },
			});
			assert.equal(result.usage?.input, 120);
		});
	}

	for (const requestOverride of [false, true]) {
		it(`preserves ${requestOverride ? "request" : "model"} identity headers with a raw token`, async () => {
			const models = builtinModels();
			const v11 = models.getModelOfType("classifier", "github-copilot", "microsoft-decision-1.1");
			const luna = models.getModelOfType("classifier", "github-copilot", "gpt-6-luna-decisions");
			assert.ok(v11);
			assert.ok(luna);
			const provider = githubCopilotProvider();
			assert.ok(provider.classify);
			for (const [model, expectedPath, responseBody] of [
				[v11, "/v1/systemone", { answers: { approved: { type: "noul", noul: 0.8 } } }],
				[luna, "/v1/decisions", { answers: [{ type: "predicate", name: "approved", probability: 0.8 }] }],
			] as const) {
				const result = await provider.classify(
					{
						...model,
						baseUrl: "https://api.githubcopilot.com/v1",
						headers: {
							...model.headers,
							"Copilot-Integration-Id": "custom-model",
							"Editor-Version": "custom-editor",
						},
					},
					{
						state: {},
						questions: {
							approved: { type: "bool", instructions: "Approval?", criteria: { true: "Yes", false: "No" } },
						},
					},
					{
						apiKey: "secret",
						...(requestOverride ? { headers: { "Copilot-Integration-Id": "custom-request" } } : {}),
						fetch: async (input, init) => {
							assert.equal(new URL(String(input)).pathname, expectedPath);
							const headers = new Headers(init?.headers);
							assert.equal(
								headers.get("copilot-integration-id"),
								requestOverride ? "custom-request" : "custom-model",
							);
							assert.equal(headers.get("editor-version"), "custom-editor");
							return Response.json(responseBody);
						},
					},
				);
				assert.equal(result.stopReason, "stop", JSON.stringify(result));
			}
		});
	}

	it("keeps static classifiers out of remote chat discovery", () => {
		const models = builtinModels();
		const classifiers = ["microsoft-decision-1", "microsoft-decision-1.1", "gpt-6-luna-decisions"].map((id) => {
			const model = models.getModelOfType("classifier", "github-copilot", id);
			assert.ok(model);
			return model;
		});
		const discovered = parseGitHubCopilotDiscoveredModels(
			{
				data: classifiers.map((classifier) => ({
					id: classifier.id,
					capabilities: { type: "chat", supports: { tool_calls: true } },
				})),
			},
			classifiers,
		);
		assert.deepEqual(discovered, []);
	});
});
