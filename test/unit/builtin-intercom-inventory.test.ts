import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "vitest";

import { loadAgentsFromDirWithDiagnostics } from "../../packages/subagents/src/agents/agents.js";

test("shipped writers inherit Intercom and specialist allowlists include it (#3111, #8191)", async () => {
	const root = join(process.cwd(), "packages/subagents/agents");
	const { agents, diagnostics } = await loadAgentsFromDirWithDiagnostics(root, "builtin");
	assert.deepEqual(diagnostics, []);
	assert.ok(agents.length >= 9);
	const inherited = [];
	for (const { name, tools } of agents) {
		if (tools === undefined) inherited.push(name);
		else assert.ok(tools.includes("intercom"), name);
	}
	assert.deepEqual(inherited.sort(), ["code-simplifier", "debugger", "worker"]);
});
