import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "vitest";

import { loadAgentsFromDirWithDiagnostics } from "../../packages/subagents/src/agents/agents.js";

test("bundled agents inherit Intercom or include it in their fresh tool lists (#3111, #8191)", async () => {
	const root = join(process.cwd(), "packages/subagents/agents");
	const { agents, diagnostics } = await loadAgentsFromDirWithDiagnostics(root, "builtin");
	assert.deepEqual(diagnostics, []);
	assert.ok(agents.length >= 9);
	for (const { name, tools } of agents) {
		if (tools) assert.ok(tools.includes("intercom"), name);
	}
});
