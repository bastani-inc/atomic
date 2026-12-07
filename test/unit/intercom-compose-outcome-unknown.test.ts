import assert from "node:assert/strict";
import type { TUI } from "@bastani/atomic-tui";
import { beforeAll, test } from "vitest";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.ts";
import { initTheme, theme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import type { IntercomClient, SendResult } from "../../packages/intercom/broker/client.ts";
import type { SessionInfo } from "../../packages/intercom/types.ts";
import { ComposeOverlay, type ComposeResult } from "../../packages/intercom/ui/compose.ts";

const peer: SessionInfo = {
	id: "peer-id",
	name: "peer",
	cwd: "/peer",
	model: "test",
	pid: 1,
	startedAt: 1,
	lastActivity: 1,
};

beforeAll(() => {
	initTheme("dark");
});

/** The compose overlay sending `text` to a peer whose send answers `answer`. */
async function composeAndSend(text: string, answer: SendResult) {
	const sends: string[] = [];
	const finished: ComposeResult[] = [];
	const client = {
		async send(_to: string, input: { text: string }): Promise<SendResult> {
			sends.push(input.text);
			return answer;
		},
	} as unknown as IntercomClient;
	const tui = { requestRender() {} } as unknown as TUI;
	const compose = new ComposeOverlay(tui, theme, new KeybindingsManager(), peer, "peer", client, (result) =>
		finished.push(result),
	);
	compose.handleInput(text);
	compose.handleInput("\r");
	const result = await compose.pendingSend;
	return { compose, result, finished, sends };
}

test("a message whose outcome is unknown closes the compose overlay saying it may still arrive, not as refused", async () => {
	const { result, finished, sends } = await composeAndSend("deploy is done", {
		id: "message-1",
		delivered: false,
		reason: "The recipient did not confirm that it saved the message in time.",
		reasonCode: "outcome_unknown",
	});
	assert.deepEqual(sends, ["deploy is done"]);
	assert.equal(finished.length, 1, "the overlay stays open, offering the same text to send again");
	assert.equal(result?.sent, false);
	assert.match(result?.unconfirmed ?? "", /^Message to "peer": outcome unknown, it may still arrive\./);
	assert.match(result?.unconfirmed ?? "", /Check with the recipient before sending it again/);
});

test("a refused message keeps the compose overlay open with its reason", async () => {
	const { compose, result, finished } = await composeAndSend("deploy is done", {
		id: "message-1",
		delivered: false,
		reason: "Session not found",
	});
	assert.equal(result, undefined);
	assert.deepEqual(finished, []);
	assert.ok(compose.render(80).some((line) => line.includes("Session not found")));
});
