import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.ts";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { type BashOperations, createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { renderRawEntryInWorker } from "../src/core/tools/history-regex-worker.js";
import { entryLines } from "../src/core/tools/history-transcript.js";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";
import { stripTerminalControls } from "../src/utils/ansi.ts";
import { MAX_CONTROL_STRING_LENGTH, UNTERMINATED_CONTROL_SEQUENCE_MARKER } from "../src/utils/terminal-text.ts";
import {
	containsVtIntroducer,
	MAX_VT_CONTROL_STRING_LENGTH,
	normalizeVtText,
	VtTextNormalizer,
	type VtTextNormalizerOptions,
} from "../src/utils/vt-text-normalizer.js";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function streamChunks(chunks: readonly string[], options?: VtTextNormalizerOptions): string {
	const normalizer = new VtTextNormalizer(options);
	let out = "";
	for (const chunk of chunks) out += normalizer.write(chunk);
	return out + normalizer.end();
}

function streamBySingleCodeUnit(text: string, options?: VtTextNormalizerOptions): string {
	const normalizer = new VtTextNormalizer(options);
	let out = "";
	for (let i = 0; i < text.length; i++) out += normalizer.write(text[i]!);
	return out + normalizer.end();
}

function buildRealisticTuiFrame(frames: number): string {
	const parts: string[] = [
		"\x1b[?2026h\x1b[?1049h\x1b[?7l\x1b[?25l\x1b[2J\x1b[H",
		"\x1b]10;?\x07\x1b]11;?\x07\x1b_Ga=d,d=A,q=2\x1b\\",
	];
	for (let frame = 0; frame < frames; frame++) {
		for (let row = 1; row <= 24; row++) {
			const pad = " ".repeat(84);
			if (row === 1) {
				parts.push(`\x1b[${row};1H\x1b[2K\x1b[38;2;245;194;231mFrame ${frame} header\x1b[39m${pad}\x1b]8;;\x07`);
			} else if (row === 12) {
				parts.push(
					`\x1b[${row};1H\x1b[2K\x1b[1m\x1b[38;2;245;194;231m█\x1b[39m\x1b[22m\x1b[38;2;166;173;200m0.0%/1.0M (auto)\x1b[39m${pad}`,
				);
			} else {
				parts.push(`\x1b[${row};1H\x1b[2K${" ".repeat(110)}\x1b[0m\x1b]8;;\x07`);
			}
		}
	}
	parts.push("\x1b[0m\x1b[31m  TOTAL initialization time: 76ms\x1b[0m\r\n");
	parts.push("real\t0m0.899s\r\n");
	return parts.join("");
}

describe("VtTextNormalizer", () => {
	it("preserves plain text verbatim including NUL, trailing spaces, blank lines, CR, and keepContext", () => {
		const samples = [
			"plain text   \n\n\n<keepContext>exact\u0000span   </keepContext>\r\nlast line  ",
			"   leading and trailing   ",
			"\n\n\n",
			"before\u0000after",
			"windows\r\nlines\rwithout\nvt",
		];
		for (const sample of samples) {
			assert.equal(containsVtIntroducer(sample), false);
			assert.equal(normalizeVtText(sample), sample);
			assert.equal(streamBySingleCodeUnit(sample), sample);
			for (let split = 0; split <= sample.length; split++) {
				assert.equal(streamChunks([sample.slice(0, split), sample.slice(split)]), sample);
			}
		}
	});

	it("strips 7-bit and 8-bit CSI, OSC, DCS, SOS, PM, APC, Kitty graphics, and 2-char ESC sequences", () => {
		const cases: ReadonlyArray<readonly [string, string]> = [
			["\x1b[31mred\x1b[0m text", "red text"],
			["\x1b[38;2;245;194;231mtruecolor\x1b[39m   \nnext", "truecolor\nnext"],
			["\x1b]0;title\x07hello\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\", "hellolink"],
			["\x1b_Ga=d,d=A,q=2\x1b\\visible\x1bPqpayload\x1b\\\x1bXsos\x1b\\\x1b^pm\x07!", "visible!"],
			[
				"\u009b31mc1-csi\u009b0m \u009d0;title\u009c\u0090dcs\u009c\u0098sos\u009c\u009epm\u009c\u009fapc\u009cok",
				"c1-csi ok",
			],
			["\x1b(B\x1b=123\x1b>456\x1bcok", "123456ok"],
			["  \x1b[31mindented   \x1b[0m\r\nnext", "  indented\nnext"],
			["\x1b[1;1H   \x1b[2;1H   \x1b[3;1H first row   \x1b[4;1Hsecond row  ", " first row\nsecond row"],
			["\x1b[1;1Htop\x1b[2;1H   \x1b[3;1H   \x1b[4;1H   \x1b[5;1Hbottom", "top\n\nbottom"],
		];
		for (const [input, expected] of cases) {
			assert.equal(normalizeVtText(input), expected, JSON.stringify(input));
			assert.equal(streamBySingleCodeUnit(input), expected, `1-char streaming: ${JSON.stringify(input)}`);
			assert.equal(normalizeVtText(expected), expected, `idempotent: ${JSON.stringify(input)}`);
			assert.equal(containsVtIntroducer(expected), false);
		}
	});

	it("recovers from unterminated control strings without leaking ST backslash, 8-bit introducers, or orphan surrogates", () => {
		const payload = "p".repeat(MAX_VT_CONTROL_STRING_LENGTH);
		assert.equal(normalizeVtText(`a\x1b_${payload}after`), "aafter");
		assert.equal(normalizeVtText(`a\u009f${payload}after`), "aafter");
		assert.equal(normalizeVtText(`a\x1b_${payload}\x1b\\after`), "aafter");
		assert.equal(normalizeVtText(`a\u009d${payload}\x1b\\after`), "aafter");
		assert.equal(normalizeVtText(`a\x1b_${payload}\u009b31mred`), "ared");
		assert.equal(normalizeVtText(`a\x1b_${payload}\u009d0;t\u009cred`), "ared");
		assert.equal(normalizeVtText(`a\x1b_${"p".repeat(MAX_VT_CONTROL_STRING_LENGTH - 1)}😀after`), "aafter");
		assert.equal(
			streamBySingleCodeUnit(`a\x1b_${"p".repeat(MAX_VT_CONTROL_STRING_LENGTH - 1)}😀\x1b\\after`),
			"aafter",
		);

		const stAfterCutoff = `a\x1b]${"p".repeat(MAX_CONTROL_STRING_LENGTH)}mid\x1b\\b`;
		assert.equal(stripTerminalControls(stAfterCutoff), `a${UNTERMINATED_CONTROL_SEQUENCE_MARKER}midb`);
	});

	it("matches one-shot output across arbitrary chunk splits and stays idempotent for both normalizeCr modes", () => {
		const atoms = [
			"hello",
			" ",
			"   ",
			"\n",
			"\r",
			"\r\n",
			"\u0000",
			"😀",
			"\x1b[38;2;1;2;3m",
			"\x1b[2;1H",
			"\x1b[2K",
			"\x1b[0m",
			"\x1b]8;;https://x.test\x07",
			"\x1b_Ga=d\x1b\\",
			"\x1b\\",
			"\u009b1H",
			"\u009d0;t\u009c",
			"\x1b(B",
		];
		let seed = 0x13579bdf;
		const next = () => {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			return seed;
		};
		for (const normalizeCr of [false, true]) {
			const opts = { normalizeCr, maxControlStringLength: 16 };
			for (let i = 0; i < 200; i++) {
				const count = 1 + (next() % 12);
				let raw = "";
				for (let j = 0; j < count; j++) raw += atoms[next() % atoms.length]!;
				const oneShot = normalizeVtText(raw, opts);
				assert.equal(containsVtIntroducer(oneShot), false);
				if (normalizeCr) assert.equal(oneShot.includes("\r"), false);
				assert.equal(normalizeVtText(oneShot, opts), oneShot);
				assert.equal(streamBySingleCodeUnit(raw, opts), oneShot);
				const split = next() % (raw.length + 1);
				assert.equal(streamChunks([raw.slice(0, split), raw.slice(split)], opts), oneShot);
			}
		}
	});
});

describe("history:// ANSI normalization and byte budget", () => {
	it("shrinks raw ANSI TUI bash tool results to fit inside a single history:// read while keeping user/assistant verbatim", async () => {
		const cwd = resolve("/tmp/history-ansi-project");
		const store = new MemorySessionStore();
		const tuiPayload = buildRealisticTuiFrame(20);
		assert.ok(Buffer.byteLength(tuiPayload, "utf8") > 45_000, "raw fixture must exceed 40 KB history budget");

		const ts = "2026-11-28T10:00:00.000Z";
		const userText = "<keepContext>verbatim\u0000user   \x1b[31mkeep</keepContext>";
		const assistantText = "assistant verbatim   \x1b[32mkeep";
		const entries: SessionEntry[] = [
			{
				type: "message",
				id: "e1",
				parentId: null,
				timestamp: ts,
				message: { role: "user", content: [{ type: "text", text: userText }], timestamp: Date.parse(ts) },
			},
			{
				type: "message",
				id: "e2",
				parentId: "e1",
				timestamp: ts,
				message: {
					role: "assistant",
					content: [{ type: "text", text: assistantText }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-opus-4-6",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.parse(ts),
				},
			},
			{
				type: "message",
				id: "e3",
				parentId: "e2",
				timestamp: ts,
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "bash",
					content: [{ type: "text", text: tuiPayload }],
					isError: false,
					timestamp: Date.parse(ts),
				},
			},
			{
				type: "message",
				id: "e4",
				parentId: "e3",
				timestamp: ts,
				message: {
					role: "bashExecution",
					command: "atomic",
					output: "\x1b[31mFAIL\x1b[0m   \r\n\x1b[2Kdone",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					timestamp: Date.parse(ts),
				},
			},
			{
				type: "custom_message",
				id: "e5",
				parentId: "e4",
				timestamp: ts,
				customType: "task-completion",
				content: "\x1b[32mok\x1b[0m   \r\nfinished",
				display: true,
			},
		];

		try {
			await store.create({ version: 4, id: "ansi-session", createdAt: ts, cwd }, entries);
			const router = createHistoryRouter({ cwd, sessionStore: () => store });
			const read = await router.readSelected?.("history://sessions/ansi-session:1-5", {});
			assert.ok(read);
			assert.equal(
				read.includes("the byte budget ran out"),
				false,
				`unexpected byte budget stop:\n${read.slice(-400)}`,
			);
			assert.ok(read.includes(userText), "user <keepContext> must remain verbatim");
			assert.ok(read.includes(assistantText), "assistant text must remain verbatim");
			assert.ok(read.includes("TOTAL initialization time: 76ms"));
			assert.ok(read.includes("0.0%/1.0M (auto)"));
			assert.ok(read.includes("FAIL\ndone"));
			assert.ok(read.includes("ok\nfinished"));
			const afterToolResult = read.slice(read.indexOf("tool result bash"));
			assert.equal(containsVtIntroducer(afterToolResult), false);
		} finally {
			await store.close();
		}
	});

	it("keeps main-thread entryLines and worker renderRawEntryInWorker identical on ANSI entries", async () => {
		const ts = "2026-11-28T10:00:00.000Z";
		const tuiPayload = buildRealisticTuiFrame(4);
		const samples: SessionEntry[] = [
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: ts,
				message: { role: "user", content: "\x1b[31mkeep-user\x1b[0m   ", timestamp: Date.parse(ts) },
			},
			{
				type: "message",
				id: "t1",
				parentId: "u1",
				timestamp: ts,
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "bash",
					content: [{ type: "text", text: tuiPayload }],
					isError: false,
					timestamp: Date.parse(ts),
				},
			},
			{
				type: "message",
				id: "b1",
				parentId: "t1",
				timestamp: ts,
				message: {
					role: "bashExecution",
					command: "echo hi",
					output: "\x1b[1;1Hrow1   \x1b[2;1Hrow2\x1b_Gabc\x1b\\",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					timestamp: Date.parse(ts),
				},
			},
			{
				type: "custom_message",
				id: "c1",
				parentId: "b1",
				timestamp: ts,
				customType: "task-completion",
				content: [{ type: "text", text: "\x1b[32mgreen\x1b[0m   \r\nline2" }],
				display: true,
			},
		];
		const encoder = new TextEncoder();
		const decoder = new TextDecoder();
		for (const item of samples) {
			const workerResult = await renderRawEntryInWorker([encoder.encode(JSON.stringify(item))], 72, 5_000);
			assert.ok("renderedUtf8" in workerResult);
			assert.equal(decoder.decode(workerResult.renderedUtf8), entryLines(item).join("\n"));
		}
	});
});

describe("OutputAccumulator and bash tool ANSI sanitization", () => {
	it("sanitizes PTY ANSI output for model text without falsely truncating while keeping raw bytes for readFullOutput", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-vt-acc-"));
		tempDirs.push(dir);
		const rawAnsi = buildRealisticTuiFrame(25);
		assert.ok(Buffer.byteLength(rawAnsi, "utf8") > 51_200, "raw payload must exceed 50 KiB");

		const accumulator = new OutputAccumulator({
			tempFilePrefix: "vt-test",
			tempDir: dir,
			sanitizeTerminalOutput: true,
			normalizeCr: true,
		});
		const bytes = Buffer.from(rawAnsi, "utf8");
		for (let i = 0; i < bytes.length; i += 73) {
			accumulator.append(bytes.subarray(i, Math.min(bytes.length, i + 73)));
		}
		accumulator.finish();
		await accumulator.closeTempFile();

		const snapshot = accumulator.snapshot();
		assert.equal(snapshot.truncation.truncated, false);
		assert.equal(containsVtIntroducer(snapshot.content), false);
		assert.equal(snapshot.content.includes("\r"), false);
		assert.ok(snapshot.content.includes("TOTAL initialization time: 76ms"));
		assert.ok(Buffer.byteLength(snapshot.content, "utf8") < 12_000);

		const full = await accumulator.readFullOutput(1024 * 1024);
		assert.equal(full.truncated, false);
		assert.equal(full.content, rawAnsi);
	});

	it("returns clean model text from bash tool with pty: true while preserving structuredContent.output", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-vt-bash-"));
		tempDirs.push(dir);
		const rawAnsi = buildRealisticTuiFrame(25);
		const operations: BashOperations = {
			exec: async (_command, _cwd, { onData }) => {
				const buf = Buffer.from(rawAnsi, "utf8");
				onData(buf.subarray(0, 1000), "stdout");
				onData(buf.subarray(1000), "stdout");
				return { exitCode: 0 };
			},
		};
		const tool = createBashToolDefinition(dir, {
			operations,
			sessionTempDir: () => dir,
		});
		const result = await tool.execute("call-pty-ansi", { command: "atomic", pty: true });
		const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		assert.equal(containsVtIntroducer(text), false);
		assert.equal(text.includes("\r"), false);
		assert.ok(text.includes("TOTAL initialization time: 76ms"));
		assert.equal(result.details?.truncation, undefined);
		assert.equal(result.structuredContent?.output, rawAnsi);
	});
});
