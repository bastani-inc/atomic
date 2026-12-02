import assert from "node:assert/strict";
import { validateToolArguments } from "@bastani/atomic-ai";
import { test } from "vitest";
import { createAskUserQuestionToolDefinition } from "../src/core/tools/ask-user-question/index.ts";

const tool = createAskUserQuestionToolDefinition();

function questionWith(header: string, extra: Record<string, unknown> = {}) {
	return {
		questions: [
			{
				question: "Which deployment strategy should we use?",
				header,
				options: [
					{ label: "Blue-green", description: "Switch traffic at once." },
					{ label: "Canary", description: "Shift traffic gradually." },
				],
				...extra,
			},
		],
	};
}

function prepare(args: unknown): unknown {
	assert.ok(tool.prepareArguments, "ask_user_question prepares its arguments");
	return tool.prepareArguments(args);
}

function validate(args: unknown) {
	return validateToolArguments(tool, {
		type: "toolCall",
		id: "ask-header",
		name: tool.name,
		arguments: prepare(args) as Record<string, unknown>,
	});
}

test("shortens an over-long question header instead of rejecting the call (#6971)", () => {
	const args = questionWith("Deployment strategy", { multiSelect: null });

	const prepared = prepare(args);

	assert.equal(validate(args).questions[0].header, "Deployment stra…");
	assert.equal(args.questions[0].header, "Deployment strategy", "the model's own arguments are not modified");
	assert.equal(prepare(prepared), prepared, "preparing a shortened call again changes nothing");
});

test("cuts an over-long header between grapheme clusters, never inside one (#6971)", () => {
	const header = validate(questionWith("Pick a plan 👨‍👩‍👧‍👦 for everyone")).questions[0].header;

	assert.equal(header, "Pick a plan…");
	assert.ok(header.isWellFormed());
});

test("leaves headers within the limit, counted in grapheme clusters, unchanged (#6971)", () => {
	for (const header of ["Approach", "Exactly16Letters", "👨‍👩‍👧‍👦 Family plans"]) {
		const args = questionWith(header);
		assert.equal(prepare(args), args, header);
		assert.equal(validate(args).questions[0].header, header);
	}
});

test("still rejects an over-long option label, which identifies the answer (#6971)", () => {
	const args = questionWith("Approach");
	args.questions[0].options[0].label = "L".repeat(61);

	assert.throws(() => validate(args), /options\.0\.label/);
});
