import assert from "node:assert/strict";
import { test } from "vitest";
import { DEFAULT_PROMPT_GUIDANCE } from "../../packages/subagents/src/extension/prompt-guidance.js";

const guidance = DEFAULT_PROMPT_GUIDANCE.join("\n");

test("the parent delegates bounded specialist work rather than every task", () => {
	assert.match(guidance, /single subagent/);
	assert.match(guidance, /parallel tasks for independent work/);
	assert.match(guidance, /Honor requests to work inline/);
	assert.match(guidance, /testing, review and evidence inline/);
	assert.match(guidance, /Do not claim completed work was undone/);
	assert.match(guidance, /debugger subagent for actual failures/);
	assert.doesNotMatch(
		guidance,
		/all non-trivial operations should be delegated|spawn a debugger subagent first|Prefer async mode for every subagent launch/,
	);
});

test("model overrides use the configured catalog, never credentials or invented model IDs", () => {
	for (const phrase of [
		"each named agent use its declared model and fallback policy",
		"omit the explicit model argument",
		"documented task requirement",
		"Do not choose an ad hoc model merely for diversity",
		'`model: "auto"`, which the builtin agents declare, runs the user\'s configured default model',
		"or the current session's model when no default is configured",
		'subagent({ action: "models" })',
		"Pin only a returned fullId",
		"thinking level listed for that entry",
		"no catalog model fits",
		"leave the child unpinned",
		"Do not inspect credentials",
	])
		assert.ok(guidance.includes(phrase), phrase);
});

test("children coordinate directly in their inherited group and can reach their supervisor across groups", () => {
	assert.match(guidance, /inherit this session's Intercom group across single, parallel, and follow-up work/);
	assert.match(guidance, /The Intercom supervisor action reaches you across groups by default/);
	assert.doesNotMatch(guidance, /contact_supervisor/);
	assert.match(guidance, /Default to peer-to-peer \(swarm\)/);
	assert.match(
		guidance,
		/There are no limits on communication between agents; it is encouraged whenever you need to\./,
	);
	assert.match(guidance, /the supervisor is not a message relay/);
	assert.doesNotMatch(guidance, /do not coordinate spontaneously|bound the exchange/i);
	assert.match(
		guidance,
		/for very complex work or when the user asks for heavy parallelism, run hundreds or thousands of agents/,
	);
	assert.match(guidance, /self-organize into teams .* and coordinate peer-to-peer/);
});

test("a group: true launch leaves the parent outside the children's group until it joins", () => {
	assert.match(
		guidance,
		/group: true gives one launch call's children a new group of their own, which you are not in/,
	);
	assert.match(guidance, /intercom\(\{ action: "join", group: intercomGroup \}\)/);
	assert.match(guidance, /after an intercom join, the group joined last/);
});

test("the parent keeps childId as the child's handle and treats taskId as one attempt", () => {
	for (const phrase of [
		"childId (<runId>:<index>) never changes: use it for status, pause, quit and resume, also after a restart",
		"taskId names one attempt",
		"wait observes only the attempt it names, never a newer one",
		'call subagent({ action: "status", id: childId }) and replace the stored taskId before you wait again',
		"Never resume or relaunch a child just because an earlier attempt settled",
		"Send Intercom messages to its intercomTarget, never to a taskId",
	])
		assert.ok(guidance.includes(phrase), phrase);
});
