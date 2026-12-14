import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { RETURN_PATH_MESSAGE_LIMIT, RETURN_PATH_WINDOW_MS } from "../../packages/intercom/group.js";
import { subagentScriptAccess } from "../../packages/subagents/src/extension/codemode-access.js";
import { DEFAULT_PROMPT_GUIDANCE } from "../../packages/subagents/src/extension/prompt-guidance.js";
import { SUBAGENT_TOOL_DESCRIPTION } from "../../packages/subagents/src/extension/tool-description.js";

type JsonSchema = {
	readonly anyOf?: readonly JsonSchema[];
	readonly properties?: Readonly<Record<string, JsonSchema>>;
	readonly items?: JsonSchema;
	readonly const?: unknown;
};

function page(name: string): string {
	return readFileSync(new URL(`../../packages/${name}`, import.meta.url), "utf8");
}

/** The ids a script launch reports for an admitted child, read from the script result schema. */
function launchIds(): string[] {
	const results = (subagentScriptAccess.outputSchema as JsonSchema).anyOf ?? [];
	const launch = results.find((result) => result.properties?.action?.const === "launch");
	const admitted = launch?.properties?.tasks?.items?.anyOf?.find((slot) => slot.properties?.taskId);
	assert.ok(admitted?.properties, "the launch result schema lists an admitted slot");
	return Object.keys(admitted.properties)
		.filter((key) => key !== "agent" && key !== "state")
		.sort();
}

const surfaces = (): Record<string, string> => ({
	"prompt guidance": DEFAULT_PROMPT_GUIDANCE.join("\n"),
	"subagent tool description": SUBAGENT_TOOL_DESCRIPTION,
	"script description": subagentScriptAccess.description,
	"orchestration.md": page("coding-agent/docs/orchestration.md"),
	"subagents.md": page("coding-agent/docs/subagents.md"),
});

test("delegation guidance limits nested runs to the launching session and its depth budget", () => {
	const guides = {
		...surfaces(),
		"subagent skill": page("subagents/skills/subagent/SKILL.md"),
		"workflow skill": page("subagents/skills/workflow/SKILL.md"),
	};
	for (const [surface, text] of Object.entries(guides)) {
		assert.match(text, /subagents\.maxDepth/, surface);
		assert.match(text, /status and completion notices in (?:its|your) own chat/i, surface);
		assert.doesNotMatch(text, /one[- ]level (?:delegation|deep)|only the main session launches/i, surface);
	}
});

test("the prompt guidance and the orchestration docs name every id a launch reports", () => {
	const ids = launchIds();
	assert.deepEqual(ids, ["childId", "intercomGroup", "intercomTarget", "taskId"]);
	for (const [surface, text] of Object.entries(surfaces()))
		for (const id of ids) assert.ok(text.includes(id), `${surface} does not name ${id}`);
});

test("the prompt guidance and the orchestration docs state the return-path limits Intercom enforces and the reach-policy exception", () => {
	const limits = `${RETURN_PATH_MESSAGE_LIMIT} messages within ${RETURN_PATH_WINDOW_MS / 60_000} minutes`;
	const { "prompt guidance": guidance, "orchestration.md": orchestration } = surfaces();
	for (const [surface, text] of Object.entries({ "prompt guidance": guidance, "orchestration.md": orchestration })) {
		assert.ok(text.includes(limits), `${surface} does not say "${limits}"`);
		assert.ok(text.includes('action: "join"'), `${surface} does not show how to join the group`);
		assert.ok(text.includes("reach policy"), `${surface} does not say how a host reach policy changes this`);
	}
});
