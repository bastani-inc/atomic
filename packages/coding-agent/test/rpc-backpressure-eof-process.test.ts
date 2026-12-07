import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { bunExecutable, cliPath, removeTempDirs } from "./cli-test-helpers.ts";

const tempDirs: string[] = [];
afterEach(() => removeTempDirs(tempDirs));

const MACOS_STACK_LOGGING_NOTICE = /^\S+\(\d+\) MallocStackLogging: .*(?:\n|$)/gm;

function spawnRpcChild() {
	const root = mkdtempSync(join(tmpdir(), "atomic-rpc-backpressure-eof-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const child = spawn(
		bunExecutable(),
		[
			cliPath,
			"--mode",
			"rpc",
			"--no-session",
			"--offline",
			"--no-extensions",
			"--no-builtin-extensions",
			"--no-tools",
		],
		{
			cwd: root,
			env: {
				...process.env,
				ANTHROPIC_API_KEY: "",
				ANTHROPIC_OAUTH_TOKEN: "",
				ATOMIC_CODING_AGENT_DIR: agentDir,
				PI_CODING_AGENT_DIR: "",
			},
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		},
	);
	child.stdin.on("error", () => {});
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code, signal) => resolve({ code, signal }));
	});
	return {
		child,
		exited,
		stderr: () => stderr.replace(MACOS_STACK_LOGGING_NOTICE, ""),
	};
}

async function waitForReadyAndPauseStdout(child: ReturnType<typeof spawnRpcChild>["child"]): Promise<string> {
	let buffered = "";
	await new Promise<void>((resolve, reject) => {
		const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
			reject(new Error(`RPC child exited before ready: code=${code} signal=${signal}`));
		};
		const onData = (chunk: Buffer) => {
			buffered += chunk.toString("utf8");
			for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				if (!line.trim()) continue;
				const record = JSON.parse(line) as { id?: string };
				if (record.id === "ready") {
					child.stdout.off("data", onData);
					child.off("close", onClose);
					child.stdout.pause();
					resolve();
					return;
				}
			}
		};
		child.once("close", onClose);
		child.stdout.on("data", onData);
		child.stdin.write(`${JSON.stringify({ type: "get_state", id: "ready" })}\n`);
	});
	return buffered;
}

// 96 * 16 KiB = 1.5 MiB of echoed response bytes exceeds OS pipe buffers across Linux x86_64/ARM64 (up to 1 MiB),
// macOS, and Windows.
const PAD_COUNT = 96;
const PAD_PAYLOAD = "x".repeat(16 * 1024);

function buildPadBatch(): string {
	let batch = "";
	for (let i = 0; i < PAD_COUNT; i += 1) {
		batch += `${JSON.stringify({ type: "pad_fill", id: `pad-${i}-${PAD_PAYLOAD}` })}\n`;
	}
	return batch;
}

describe("RPC subprocess stdout backpressure at EOF (#6931)", () => {
	test("emits every parse reply and exits 0 once a backpressured stdout pipe drains after EOF (#6931)", async () => {
		const { child, exited, stderr } = spawnRpcChild();
		try {
			const leftover = await waitForReadyAndPauseStdout(child);

			child.stdin.write(buildPadBatch());
			const parseCount = 19;
			child.stdin.end('{"invalid":\n'.repeat(parseCount));

			// Hold stdout unread so EOF arrives while replies are blocked on pipe backpressure.
			await new Promise((resolve) => setTimeout(resolve, 400));
			assert.equal(child.exitCode, null, "child must remain blocked on stdout backpressure until pipe drains");

			const chunks: Buffer[] = leftover.length > 0 ? [Buffer.from(leftover, "utf8")] : [];
			child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
			child.stdout.resume();

			const { code, signal } = await exited;
			const lines = Buffer.concat(chunks)
				.toString("utf8")
				.split("\n")
				.filter((line) => line.trim().length > 0);
			const records = lines.map(
				(line) => JSON.parse(line) as { type?: string; command?: string; success?: boolean },
			);
			const padReplies = records.filter(
				(record) => record.type === "response" && record.command === "pad_fill" && record.success === false,
			);
			const parseReplies = records.filter(
				(record) => record.type === "response" && record.command === "parse" && record.success === false,
			);

			assert.equal(signal, null);
			assert.equal(code, 0, stderr());
			assert.equal(stderr(), "");
			assert.equal(padReplies.length, PAD_COUNT);
			assert.equal(parseReplies.length, parseCount);
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await exited;
		}
	});

	test("exits non-zero when stdout closes while replies are pending at EOF (#6931)", async () => {
		const { child, exited } = spawnRpcChild();
		try {
			await waitForReadyAndPauseStdout(child);

			child.stdin.write(buildPadBatch());
			child.stdin.end('{"invalid":\n'.repeat(19));
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.equal(child.exitCode, null, "child must still be blocked on stdout backpressure before EPIPE");

			// Close the read end of stdout without draining; the child must not exit 0.
			child.stdout.destroy();

			const { code, signal } = await exited;
			assert.equal(signal, null);
			assert.notEqual(code, 0);
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await exited;
		}
	});
});
