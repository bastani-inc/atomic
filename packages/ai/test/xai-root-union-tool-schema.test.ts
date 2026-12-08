import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { getJsonSchemaToolParameters } from "../src/api/constrained-sampling.ts";
import { stream as streamResponses } from "../src/api/openai-responses.ts";
import { convertResponsesTools } from "../src/api/openai-responses-shared.ts";
import type { Context, Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

function createMcpStyleTool(): Tool {
	return {
		name: "mcp__betterstack__create_monitor",
		description: "Create a monitor from a URL or a Playwright scenario",
		parameters: {
			type: "object",
			properties: {
				url: { type: ["string", "null"] },
				scenario_name: { type: "string" },
			},
			required: [],
			anyOf: [{ required: ["url"] }, { required: ["scenario_name"] }],
		} as unknown as Tool["parameters"],
		constrainedSampling: false,
	};
}

function parametersOf(tool: Tool): Record<string, unknown> {
	return tool.parameters as unknown as Record<string, unknown>;
}

async function readRequestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

describe("root object unions in tool schemas", () => {
	it("types constraint-only root anyOf branches as objects for xAI", () => {
		const tool = createMcpStyleTool();
		const authored = JSON.stringify(tool.parameters);

		const [converted] = convertResponsesTools([tool]);

		expect(converted).toMatchObject({ type: "function", name: tool.name });
		expect((converted as { parameters: Record<string, unknown> }).parameters).toEqual({
			...parametersOf(tool),
			anyOf: [
				{ type: "object", required: ["url"] },
				{ type: "object", required: ["scenario_name"] },
			],
		});
		expect(JSON.stringify(tool.parameters)).toBe(authored);
	});

	it("types oneOf branches and leaves typed or referenced branches alone", () => {
		const typedBranch = { type: "object", required: ["a"] };
		const refBranch = { $ref: "#/$defs/b" };
		const tool: Tool = {
			name: "one_of",
			description: "",
			parameters: {
				type: "object",
				properties: { a: { type: "string" }, b: { type: "string" } },
				oneOf: [typedBranch, refBranch, { required: ["b"] }],
			} as unknown as Tool["parameters"],
		};

		const parameters = getJsonSchemaToolParameters(tool, false) as unknown as Record<string, unknown>;

		expect(parameters.oneOf).toEqual([typedBranch, refBranch, { type: "object", required: ["b"] }]);
	});

	it("returns schemas without untyped root union branches unchanged", () => {
		const objectTool: Tool = {
			name: "plain",
			description: "",
			parameters: { type: "object", properties: { q: { type: "string" } } } as unknown as Tool["parameters"],
		};
		const typedUnionTool: Tool = {
			name: "typed_union",
			description: "",
			parameters: {
				type: "object",
				anyOf: [{ type: "object", required: ["q"] }],
			} as unknown as Tool["parameters"],
		};
		const rootlessUnionTool: Tool = {
			name: "rootless_union",
			description: "",
			parameters: { anyOf: [{ required: ["q"] }] } as unknown as Tool["parameters"],
		};

		for (const tool of [objectTool, typedUnionTool, rootlessUnionTool]) {
			expect(getJsonSchemaToolParameters(tool, false)).toBe(tool.parameters);
		}
	});

	it("sends typed root union branches in the xAI Responses request body", async () => {
		let capturedBody: Record<string, unknown> | undefined;
		const server = createServer(async (request, response) => {
			capturedBody = await readRequestBody(request);
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		const model: Model<"openai-responses"> = {
			id: "grok-4.7",
			name: "Grok 4.7",
			api: "openai-responses",
			provider: "xai",
			baseUrl: `http://127.0.0.1:${port}`,
			compat: { supportsLongCacheRetention: false },
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 500000,
			maxTokens: 500000,
		};

		try {
			const context: Context = {
				messages: [{ role: "user", content: "Create a monitor", timestamp: Date.now() }],
				tools: [createMcpStyleTool()],
			};
			const events = streamResponses(model, normalizeContext(context), {
				apiKey: "test-key",
				cacheRetention: "none",
			});
			for await (const event of events) {
				if (event.type === "done" || event.type === "error") break;
			}
		} finally {
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		}

		const sentTools = capturedBody?.tools as Array<{ name: string; parameters: Record<string, unknown> }> | undefined;
		const sentTool = sentTools?.[0];
		if (sentTool === undefined) throw new Error("the request sent no tools");
		expect(sentTool.name).toBe("mcp__betterstack__create_monitor");
		expect(sentTool.parameters.anyOf).toEqual([
			{ type: "object", required: ["url"] },
			{ type: "object", required: ["scenario_name"] },
		]);
	});
});
