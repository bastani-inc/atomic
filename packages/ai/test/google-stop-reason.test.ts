import assert from "node:assert/strict";
import { FinishReason } from "@google/genai";
import { test } from "vitest";
import { mapStopReason } from "../src/api/google-shared.js";

test("Google consecutive tool-call limit maps to an error", () => {
	assert.equal(mapStopReason(FinishReason.TOO_MANY_TOOL_CALLS), "error");
});

test("Google 3.x refusal and failure finish reasons map to an error", () => {
	for (const reason of [
		FinishReason.MISSING_THOUGHT_SIGNATURE,
		FinishReason.MALFORMED_RESPONSE,
		FinishReason.ESCALATION,
		FinishReason.PUP_LIMITED_DISABLED,
		FinishReason.MODEL_ARMOR,
	]) {
		assert.equal(mapStopReason(reason), "error", reason);
	}
});
