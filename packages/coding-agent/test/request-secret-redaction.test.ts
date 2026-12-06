import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
	redactRequestErrorText,
	redactSessionErrorText,
	rememberRequestSecrets,
	requestSecrets,
} from "../src/core/request-secret-redaction.ts";

describe("request credentials in error text (#7062)", () => {
	it("collects a request's API key and credential headers whatever their length, trimmed", () => {
		assert.deepEqual(
			requestSecrets(" Zq7x \n", { Authorization: "Bearer tok9", "x-api-key": "k3y4", "X-Title": "My App" }),
			["Zq7x", "Bearer tok9", "tok9", "k3y4"],
		);
	});

	it("collects other values only when their name looks like a credential's and they are 8 characters or more", () => {
		assert.deepEqual(
			requestSecrets(
				undefined,
				{ "x-use-auth": "true", "x-session-token": "sess-1234567890" },
				{
					AWS_REGION: "us-east-1",
					AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG",
					SHORT_TOKEN: "abc",
				},
			),
			["sess-1234567890", "wJalrXUtnFEMI/K7MDENG"],
		);
	});

	it.each([
		["test", "404 model claude-latest not found"],
		["test", "400 Unsupported parameter: 'attestation'"],
		["none", "500 component nonexistent"],
		["test", "429 rate limit for test.example.com"],
	])("leaves a key shorter than 8 characters (%s) inside a word: %s", (key, text) => {
		assert.equal(redactRequestErrorText(text, [key]), text);
	});

	it.each([
		["key test rejected", "key [redacted] rejected"],
		["401 Incorrect API key provided: test.", "401 Incorrect API key provided: [redacted]."],
		['{"error":"bad key \'test\'"}', '{"error":"bad key \'[redacted]\'"}'],
	])("masks a key shorter than 8 characters where it stands alone: %s", (text, expected) => {
		assert.equal(redactRequestErrorText(text, ["test"]), expected);
	});

	it.each([
		["short", "ab\uD800cd"],
		["long", "abcdefgh\uD800ijklmn"],
	])("masks a %s key that holds a lone surrogate without failing", (_length, key) => {
		assert.equal(redactRequestErrorText(`bad key ${key} here`, [key]), "bad key [redacted] here");
	});

	it("never masks a key shorter than 4 characters by value", () => {
		assert.equal(redactRequestErrorText("HTTP 429 from x", ["429", "x"]), "HTTP 429 from x");
	});

	it("masks a key of 8 characters or more inside a word too", () => {
		assert.equal(redactRequestErrorText("model xQ7mZ9pLtail failed", ["xQ7mZ9pL"]), "model [redacted]tail failed");
	});

	it("keeps a running request's key masked however many other requests finish meanwhile", () => {
		const session = {};
		const running = "running-key-1234567890";
		rememberRequestSecrets(session, [running]);
		for (let index = 0; index < 40; index++) rememberRequestSecrets(session, [`other-key-${index}-1234567890`])();

		assert.equal(redactSessionErrorText(session, `401 bad key ${running}`), "401 bad key [redacted]");
	});

	it("keeps a finished request's key masked while it is among the latest finished requests' credentials", () => {
		const session = {};
		const finished = "finished-key-1234567890";
		rememberRequestSecrets(session, [finished])();
		for (let index = 0; index < 15; index++) rememberRequestSecrets(session, [`other-key-${index}-1234567890`])();

		assert.equal(redactSessionErrorText(session, `401 bad key ${finished}`), "401 bad key [redacted]");
	});
});
