import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { test } from "vitest";
import intercom from "../../intercom/index.js";
import subagents from "../../subagents/src/extension/index.js";
import { markTrustedMandatoryRuntimeExtension } from "../src/core/mandatory-runtime-tools.js";
import { createHarness } from "./suite/harness.js";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.js";

test("script tool catalogs include subagent and Intercom but exclude direct requests", async () => {
	let catalog: string[] = [];
	const extensionsResult = await createTestExtensionsResult([
		intercom,
		subagents,
		(atomic) => {
			atomic.registerTool({
				name: "catalog_probe",
				label: "Catalog probe",
				description: "Inspect callable tools",
				concurrency: "exclusive",
				parameters: Type.Object({}),
				execute: async (_id, _args, _signal, _update, ctx) => {
					catalog = ctx.tools.map((tool) => tool.name);
					return { content: [{ type: "text", text: "catalog captured" }], details: {} };
				},
			});
		},
	]);
	markTrustedMandatoryRuntimeExtension(extensionsResult.extensions[0]!);
	const harness = await createHarness({ resourceLoader: createTestResourceLoader({ extensionsResult }) });
	try {
		for (const name of ["subagent", "intercom", "ask_user_question"])
			assert(harness.session.getActiveToolNames().includes(name), `${name} remains model-active`);
		assert(!harness.session.getActiveToolNames().includes("contact_supervisor"));
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("catalog_probe", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("inspect catalog");
		assert(catalog.includes("read"));
		assert(catalog.includes("bash"));
		assert(catalog.includes("subagent"));
		assert(catalog.includes("intercom"));
		assert(!catalog.includes("ask_user_question"));
		assert(!catalog.includes("contact_supervisor"));
	} finally {
		await harness.cleanup();
	}
});
