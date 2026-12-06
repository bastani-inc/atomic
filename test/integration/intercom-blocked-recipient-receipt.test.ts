/**
 * A send to a recipient whose engine stops answering past the receipt window (#7111). Its sender is told the outcome
 * is unknown, not that the message was not delivered; the message is then received and acknowledged once, and a later
 * send from the same sender after it.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, test } from "vitest";
import { getBrokerSocketPath } from "../../packages/intercom/broker/paths.js";
import { getJitiCliPath } from "../../packages/intercom/broker/spawn.js";
import { RECIPIENT_RECEIPT_TIMEOUT_MS, SEND_RESPONSE_TIMEOUT_MS } from "../../packages/intercom/retry-policy.js";
import { removeTestDirectory } from "../helpers/test-directory-removal.js";

const repoRoot = resolve(import.meta.dirname, "../..");
const extensionDir = join(repoRoot, "packages/intercom");
const RECIPIENT = join(repoRoot, "test/fixtures/intercom-stoppable-recipient.ts");
const agentDir = mkdtempSync(join(tmpdir(), "intercom-blocked-recipient-"));
const socketPath = getBrokerSocketPath(process.platform, agentDir);
const originalAgentDir = process.env.ATOMIC_CODING_AGENT_DIR;
process.env.ATOMIC_CODING_AGENT_DIR = agentDir;
mkdirSync(join(agentDir, "intercom"), { recursive: true });
const { IntercomClient } = await import("../../packages/intercom/broker/client.js");

const session = { cwd: "/tmp/blocked-recipient", model: "test", pid: process.pid, startedAt: 1, lastActivity: 1 };
const processes: ChildProcess[] = [];

async function startBroker(): Promise<void> {
	const broker = spawn(process.execPath, [getJitiCliPath(extensionDir), join(extensionDir, "broker/broker.ts")], {
		env: { ...process.env, ATOMIC_CODING_AGENT_DIR: agentDir },
		stdio: "ignore",
	});
	processes.push(broker);
	for (;;) {
		const connected = await new Promise<boolean>((resolveConnected) => {
			const probe = net.createConnection(socketPath);
			probe.once("connect", () => {
				probe.destroy();
				resolveConnected(true);
			});
			probe.once("error", () => resolveConnected(false));
		});
		if (connected) return;
		if (broker.exitCode !== null) throw new Error("Broker exited before its socket was ready");
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 20));
	}
}

afterAll(async () => {
	for (const child of processes.reverse()) {
		if (child.exitCode !== null || child.signalCode !== null) continue;
		child.kill("SIGCONT");
		await new Promise<void>((resolveExit) => {
			child.once("exit", () => resolveExit());
			child.kill("SIGTERM");
		});
	}
	if (originalAgentDir === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
	else process.env.ATOMIC_CODING_AGENT_DIR = originalAgentDir;
	removeTestDirectory(agentDir, { retries: 5, retryDelayMs: 100 });
});

/**
 * The recipient process, with every JSON line it printed so far, and a wait for the next one that matches. The wait
 * fails as soon as the process has ended, by exit or signal, with all it printed read.
 */
function recipientProcess() {
	const child = spawn(process.execPath, [getJitiCliPath(extensionDir), RECIPIENT, "recipient"], {
		env: { ...process.env, ATOMIC_CODING_AGENT_DIR: agentDir },
		stdio: ["ignore", "pipe", "ignore"],
	});
	processes.push(child);
	const lines: Record<string, string>[] = [];
	const waiters: Array<() => void> = [];
	let buffered = "";
	let ended: string | undefined;
	const wake = () => {
		for (const waiter of waiters.splice(0)) waiter();
	};
	child.stdout!.on("data", (chunk: Buffer) => {
		buffered += chunk.toString();
		const complete = buffered.split("\n");
		buffered = complete.pop()!;
		for (const line of complete) if (line.startsWith("{")) lines.push(JSON.parse(line) as Record<string, string>);
		wake();
	});
	// "close" comes after the process exited or was killed and its output was read.
	child.once("close", (code, signal) => {
		ended = `the recipient process ended (exit code ${code}, signal ${signal})`;
		wake();
	});
	child.once("error", (error) => {
		ended = `the recipient process failed: ${error.message}`;
		wake();
	});
	const until = async (done: () => boolean): Promise<void> => {
		while (!done()) {
			if (ended !== undefined) throw new Error(ended);
			await new Promise<void>((resolveLine) => waiters.push(resolveLine));
		}
	};
	return { child, lines, until };
}

test.skipIf(process.platform === "win32")(
	"a send to a recipient whose engine stops past the receipt window has an unknown outcome, then is received and acknowledged once and in order (#7111)",
	async () => {
		await startBroker();
		const sender = new IntercomClient();
		sender.on("error", () => {});
		await sender.connect({ ...session, name: "sender" });
		const recipient = recipientProcess();
		await recipient.until(() => recipient.lines.some((line) => line.ready));
		const recipientId = recipient.lines.find((line) => line.ready)!.ready!;
		try {
			// The recipient's engine stops answering: it reads nothing, acknowledges nothing and reports no progress.
			recipient.child.kill("SIGSTOP");
			const first = await sender.send(recipientId, { text: "first" });
			assert.equal(first.delivered, false);
			assert.equal(first.reasonCode, "outcome_unknown", JSON.stringify(first));
			assert.equal(recipient.lines.filter((line) => line.arrived).length, 0);

			// The sender goes on; the recipient's engine answers again.
			const second = sender.send(recipientId, { text: "second" });
			recipient.child.kill("SIGCONT");
			await recipient.until(() => recipient.lines.filter((line) => line.arrived).length >= 2);
			assert.equal((await second).delivered, true);
			// Nothing arrives twice afterwards.
			await new Promise((resolveQuiet) => setTimeout(resolveQuiet, 1_000));
			assert.deepEqual(
				recipient.lines.filter((line) => line.arrived).map((line) => line.text),
				["first", "second"],
				"each once, in the order sent",
			);
		} finally {
			recipient.child.kill("SIGCONT");
			await sender.disconnect();
		}
	},
	4 * (SEND_RESPONSE_TIMEOUT_MS + RECIPIENT_RECEIPT_TIMEOUT_MS),
);
