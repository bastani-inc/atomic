/**
 * Writes the saved sessions a delivery smoke imports before it starts, so the subagents' `history://` searches have
 * history to read: `sessions` JSONL files of `turns` turns each, plus the vocabulary their words come from. The same
 * seed always writes the same files.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A small fast seeded random source (mulberry32): the same seed gives the same sequence. */
export function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const SYLLABLES = [
	"ka",
	"lo",
	"mi",
	"ten",
	"ra",
	"vo",
	"shi",
	"pel",
	"dor",
	"an",
	"ix",
	"qu",
	"bre",
	"sol",
	"nu",
	"fa",
	"gri",
	"zen",
];

export interface StoreOptions {
	readonly dir: string;
	readonly sessions: number;
	readonly turns: number;
	readonly cwd: string;
	readonly seed: number;
}

/** Writes the session files into `dir` and returns their paths and the vocabulary. */
export function writeSessionStore(options: StoreOptions): { files: string[]; words: string[] } {
	const random = seededRandom(options.seed);
	const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
	const between = (low: number, high: number): number => low + Math.floor(random() * (high - low + 1));
	const vocabulary = new Set<string>();
	for (let index = 0; index < 6000; index++) {
		let word = "";
		for (let part = between(2, 4); part > 0; part--) word += pick(SYLLABLES);
		vocabulary.add(word);
	}
	const words = [...vocabulary].sort();
	const line = (): string => {
		const parts: string[] = [];
		for (let count = between(6, 14); count > 0; count--)
			parts.push(pick(words) + (random() < 0.2 ? String(between(0, 999)) : ""));
		return parts.join(" ");
	};
	const pool = Array.from({ length: 4000 }, line);
	const block = (lines: number): string => Array.from({ length: lines }, () => pick(pool)).join("\n");
	const usage = {
		input: 1200,
		output: 180,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 1380,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const model = { api: "openai-completions", provider: "smoke", model: "smoke-model", usage };
	mkdirSync(options.dir, { recursive: true });
	const files: string[] = [];
	const base = 1_764_000_000_000;
	for (let session = 0; session < options.sessions; session++) {
		const day = String(1 + (session % 28)).padStart(2, "0");
		const id = uuidFrom(random);
		const lines = [
			JSON.stringify({
				type: "session",
				version: 4,
				id,
				createdAt: `2026-11-${day}T10:00:00.000Z`,
				cwd: options.cwd,
			}),
		];
		let parent: string | null = null;
		let entry = 0;
		const add = (message: object): void => {
			entry++;
			const entryId = (session * 1000 + entry).toString(16).padStart(8, "0");
			const minute = String(Math.floor(entry / 60) % 60).padStart(2, "0");
			const second = String(entry % 60).padStart(2, "0");
			lines.push(
				JSON.stringify({
					type: "message",
					id: entryId,
					parentId: parent,
					timestamp: `2026-11-${day}T10:${minute}:${second}.000Z`,
					message,
				}),
			);
			parent = entryId;
		};
		for (let turn = 0; turn < options.turns; turn++) {
			const at = base + session * 3_600_000 + turn * 1000;
			const callId = `call_${session}_${turn}`;
			add({ role: "user", content: `Session ${session} turn ${turn}: ${pick(pool)}`, timestamp: at });
			add({
				role: "assistant",
				content: [
					{ type: "text", text: `Checking ${pick(words)}.` },
					{ type: "toolCall", id: callId, name: "bash", arguments: { command: `make check-${pick(words)}` } },
				],
				...model,
				stopReason: "toolUse",
				timestamp: at + 1,
			});
			add({
				role: "toolResult",
				toolCallId: callId,
				toolName: "bash",
				content: [{ type: "text", text: block(between(150, 300)) }],
				isError: false,
				timestamp: at + 2,
			});
			add({
				role: "assistant",
				content: [
					{ type: "text", text: `### Result ${turn}\n\n${block(between(10, 30))}\n\n- ${line()}\n- ${line()}\n` },
				],
				...model,
				stopReason: "stop",
				timestamp: at + 3,
			});
		}
		const file = join(options.dir, `s${String(session).padStart(5, "0")}.jsonl`);
		writeFileSync(file, `${lines.join("\n")}\n`);
		files.push(file);
	}
	return { files, words };
}

function uuidFrom(random: () => number): string {
	const hex = Array.from({ length: 32 }, () => Math.floor(random() * 16).toString(16));
	hex[12] = "4";
	hex[16] = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
	const text = hex.join("");
	return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
}
