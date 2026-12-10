import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import type { AuthContext } from "../src/auth/types.ts";
import { createModels } from "../src/models.ts";
import { builtinProviders } from "../src/providers/all.ts";
import { googleAiUltraProvider } from "../src/providers/google-ai-ultra.ts";

const ambient: AuthContext = { env: async () => undefined, fileExists: async () => false };

function completedStream(): Response {
	const events = [
		{ event_type: "step.start", index: 0, step: { type: "model_output", content: [] } },
		{ event_type: "step.delta", index: 0, delta: { type: "text", text: "hi" } },
		{ event_type: "step.stop", index: 0 },
		{ event_type: "interaction.completed", interaction: { status: "completed" } },
	];
	const body = events.map((event) => `event: ${event.event_type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

describe("Google AI Ultra plan provider", () => {
	it("is not a built-in provider, because each app needs its own Google client", () => {
		assert.equal(
			builtinProviders().some((provider) => provider.id === "google-ai-ultra"),
			false,
		);
	});

	it("sends a stored sign-in's access token to the plan endpoint", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("google-ai-ultra", async () => ({
			type: "oauth",
			access: "plan-access",
			refresh: "plan-refresh",
			expires: Date.now() + 3_600_000,
		}));
		const models = createModels({ credentials, authContext: ambient });
		models.setProvider(googleAiUltraProvider({ clientId: "app-client", clientSecret: "app-secret" }));
		const model = models.getModel("google-ai-ultra", "gemini-4-hydrogen");
		assert.ok(model);

		const requests: { url: string; authorization: string | undefined }[] = [];
		const message = await models.complete(
			model,
			{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
			{
				fetch: async (input, init) => {
					const headers = new Headers(init?.headers);
					requests.push({ url: String(input), authorization: headers.get("authorization") ?? undefined });
					return completedStream();
				},
			},
		);

		assert.deepEqual(requests, [
			{
				url: "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota",
				authorization: "Bearer plan-access",
			},
		]);
		assert.equal(message.stopReason, "stop");
	});
});
