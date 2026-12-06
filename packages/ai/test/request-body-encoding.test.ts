import { afterEach, describe, expect, test, vi } from "vitest";
import { RequestBodyEncoding } from "../src/utils/request-body/encoding.ts";

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
/** The text of encoded bytes, which must be valid UTF-8: equal text then means equal bytes. */
function text(bytes: Uint8Array | undefined): string | undefined {
	return bytes === undefined ? undefined : strictUtf8.decode(bytes);
}

/** A small seeded generator, so a failing sequence can be replayed. */
function random(seed: number) {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
	const int = (limit: number) => Math.floor(next() * limit);
	const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
	return { next, int, pick };
}

type Random = ReturnType<typeof random>;

const STRINGS = [
	"",
	"a",
	'quote " and \\ backslash',
	"line\nbreak\ttab",
	"\u0000\u001f",
	"é😀",
	"\ud800 lone",
	"</script>",
];

function value(rng: Random, depth: number): unknown {
	const kind = rng.int(depth > 2 ? 9 : 12);
	switch (kind) {
		case 0:
			return rng.pick(STRINGS) + rng.int(1000);
		case 1:
			return rng.pick([0, -0, 1.5, -7, 1e21, Number.NaN, Number.POSITIVE_INFINITY]);
		case 2:
			return rng.next() < 0.5;
		case 3:
			return null;
		case 4:
			return undefined;
		case 5:
			return rng.pick(STRINGS).repeat(rng.int(50));
		case 6:
			return rng.int(100) === 0 ? new Date(rng.int(1e12)) : `s${rng.int(10)}`;
		case 7:
			return rng.int(100) === 0 ? () => 1 : rng.int(5);
		case 8:
			return rng.int(100) === 0 ? Object.assign(Object.create(null), { nullPrototype: rng.int(3) }) : "plain";
		case 9:
		case 10:
			return Array.from({ length: rng.int(4) }, () => value(rng, depth + 1));
		default: {
			const object: Record<string, unknown> = {};
			for (let index = rng.int(5); index > 0; index--)
				object[rng.pick(["role", "content", "id", "1", "type", "x"])] = value(rng, depth + 1);
			return object;
		}
	}
}

function message(rng: Random): Record<string, unknown> {
	const content =
		rng.next() < 0.5
			? rng.pick(STRINGS).repeat(rng.int(20)) + rng.int(1e6)
			: [
					{ type: "text", text: rng.pick(STRINGS) + rng.int(100) },
					...(rng.next() < 0.3
						? [{ type: "image_url", image_url: { url: `data:image/png;base64,${rng.int(1e9)}` } }]
						: []),
				];
	const result: Record<string, unknown> = { role: rng.pick(["user", "assistant", "tool", "system"]), content };
	if (rng.next() < 0.3)
		result.tool_calls = [
			{
				id: `call_${rng.int(100)}`,
				type: "function",
				function: { name: "bash", arguments: JSON.stringify({ command: rng.pick(STRINGS) }) },
			},
		];
	if (rng.next() < 0.2) result.extra = value(rng, 1);
	return result;
}

/** Changes one place in a body the way a conversation, a payload hook or careless code might. */
function change(rng: Random, body: Record<string, unknown>): void {
	const messages = body.messages as unknown[];
	switch (rng.int(12)) {
		case 0:
		case 1:
		case 2:
			messages.push(message(rng));
			break;
		case 3:
			if (messages.length > 0) messages[rng.int(messages.length)] = message(rng);
			break;
		case 4: {
			// In place, deep inside an element already encoded.
			const target = messages[rng.int(messages.length)];
			if (target && typeof target === "object" && !Array.isArray(target)) {
				const content = (target as Record<string, unknown>).content;
				if (Array.isArray(content) && content[0] && typeof content[0] === "object")
					(content[0] as Record<string, unknown>).text = `edited ${rng.int(100)}`;
				else (target as Record<string, unknown>).content = `edited ${rng.int(100)}`;
			}
			break;
		}
		case 5:
			if (messages.length > 0) messages.splice(rng.int(messages.length), 1);
			break;
		case 6:
			if (messages.length > 1) messages.reverse();
			break;
		case 7:
			// A new object with the same content.
			if (messages.length > 0) {
				const index = rng.int(messages.length);
				messages[index] = structuredClone(messages[index]);
			}
			break;
		case 8:
			// Same keys in another order.
			if (messages.length > 0) {
				const index = rng.int(messages.length);
				const target = messages[index];
				if (target && typeof target === "object" && !Array.isArray(target))
					messages[index] = Object.fromEntries(Object.entries(target).reverse());
			}
			break;
		case 9:
			body[rng.pick(["model", "stream", "temperature", "tools", "messages_meta"])] = value(rng, 1);
			break;
		case 10:
			if (messages.length > 0) messages[rng.int(messages.length)] = value(rng, 0);
			break;
		default: {
			const target = messages[rng.int(messages.length)];
			if (target && typeof target === "object" && !Array.isArray(target))
				(target as Record<string, unknown>).added = value(rng, 1);
		}
	}
}

describe("RequestBodyEncoding", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("every body it encodes is the same, byte for byte, as JSON.stringify gives", () => {
		let encoded = 0;
		for (let seed = 1; seed <= 60; seed++) {
			const rng = random(seed);
			const encoding = new RequestBodyEncoding();
			const body: Record<string, unknown> = { model: "gpt", messages: [], stream: true };
			if (rng.next() < 0.5)
				body.tools = [{ type: "function", function: { name: "bash", parameters: { type: "object" } } }];
			for (let step = 0; step < 120; step++) {
				change(rng, body);
				const expected = JSON.stringify(body);
				const actual = text(encoding.encode(body, "messages"));
				if (actual === undefined) continue;
				encoded++;
				expect(actual, `seed ${seed} step ${step}`).toBe(expected);
			}
		}
		expect(encoded).toBeGreaterThan(6000);
	});

	test("a second body encodes only its new and changed messages", () => {
		const encoding = new RequestBodyEncoding();
		const messages = Array.from({ length: 100 }, (_, index) => ({ role: "user", content: `message ${index}` }));
		encoding.encode({ model: "gpt", messages }, "messages");
		const next = {
			model: "gpt",
			messages: [...messages.map((item) => ({ ...item })), { role: "assistant", content: "reply" }],
		};
		next.messages[40]!.content = "changed";
		const stringify = vi.spyOn(JSON, "stringify");
		const body = encoding.encode(next, "messages");
		const encodedMessages = stringify.mock.calls.filter(([argument]) => next.messages.includes(argument as never));
		expect(encodedMessages.map(([argument]) => (argument as { content: string }).content)).toEqual([
			"changed",
			"reply",
		]);
		stringify.mockRestore();
		expect(text(body)).toBe(JSON.stringify(next));
	});

	test("a message changed in place after it was encoded is encoded again", () => {
		const encoding = new RequestBodyEncoding();
		const message = { role: "user", content: [{ type: "text", text: "before" }] };
		const body = { model: "gpt", messages: [message] };
		expect(text(encoding.encode(body, "messages"))).toBe(JSON.stringify(body));
		message.content[0]!.text = "after";
		expect(text(encoding.encode(body, "messages"))).toContain('"text":"after"');
	});

	test("a body or list that is not plain data is left to JSON.stringify", () => {
		const encoding = new RequestBodyEncoding();
		expect(encoding.encode({ model: "gpt", messages: [{ toJSON: () => "custom" }] }, "messages")).toBeUndefined();
		expect(encoding.encode({ model: "gpt", messages: "none" }, "messages")).toBeUndefined();
		expect(encoding.encode({ model: "gpt", messages: [], toJSON: () => ({}) }, "messages")).toBeUndefined();
		expect(encoding.encode({ model: "gpt", messages: [{ big: 1n }] }, "messages")).toBeUndefined();
		const nested = { model: "gpt", messages: [{ role: "user", at: new Date(0) }] };
		expect(text(encoding.encode(nested, "messages"))).toBe(JSON.stringify(nested));
	});

	test("a list JSON leaves out, and an element whose toJSON needs its index, are left to JSON.stringify", () => {
		const encoding = new RequestBodyEncoding();
		const hidden = { model: "gpt" };
		Object.defineProperty(hidden, "messages", { value: [{ role: "user", content: "hi" }], enumerable: false });
		expect(encoding.encode(hidden, "messages")).toBeUndefined();
		const inherited = Object.assign(Object.create({ messages: [{ role: "user", content: "hi" }] }), { model: "gpt" });
		expect(encoding.encode(inherited, "messages")).toBeUndefined();
		const callable = Object.assign(() => 1, { toJSON: (key: string) => `item ${key}` });
		expect(encoding.encode({ model: "gpt", messages: [{ role: "user" }, callable] }, "messages")).toBeUndefined();
		const plainFunction = { model: "gpt", messages: [() => 1, { role: "user" }] };
		expect(text(encoding.encode(plainFunction, "messages"))).toBe(JSON.stringify(plainFunction));
	});

	test("elements that stop being plain data after they were encoded are not reused", () => {
		const encoding = new RequestBodyEncoding();
		const element = { role: "user", content: "hi" };
		const body = { model: "gpt", messages: [element, { role: "user", content: "there" }] };
		expect(text(encoding.encode(body, "messages"))).toBe(JSON.stringify(body));
		Object.setPrototypeOf(
			element,
			class {
				toJSON() {
					return "custom";
				}
			}.prototype,
		);
		expect(encoding.encode(body, "messages")).toBeUndefined();
		for (const prototype of [Object.prototype, Array.prototype] as Array<{ toJSON?: () => unknown }>) {
			const fresh = new RequestBodyEncoding();
			const plain = { model: "gpt", messages: [{ role: "user", content: ["a", "b"] }] };
			expect(text(fresh.encode(plain, "messages"))).toBe(JSON.stringify(plain));
			prototype.toJSON = () => "polluted";
			try {
				const again = text(fresh.encode(plain, "messages"));
				if (again !== undefined) expect(again).toBe(JSON.stringify(plain));
			} finally {
				delete prototype.toJSON;
			}
		}
	});

	test("key order, sparse lists, NaN and text split at element boundaries encode as JSON.stringify does", () => {
		const encoding = new RequestBodyEncoding();
		const sparse = [1, , 3];
		const named = Object.assign([1, 2], { extra: "ignored" });
		const bodies = [
			{
				model: "gpt",
				messages: [
					{ "10": 1, "2": 2, a: 3 },
					{ b: 1, "1": 2 },
				],
			},
			{ model: "gpt", messages: [sparse, named, [Number.NaN, -0, Number.POSITIVE_INFINITY]] },
			{ model: "gpt", messages: ["\ud83d", "\ude00", "😀", { text: "end \ud83d" }, { text: "\ude00 start" }] },
		];
		for (const body of bodies) {
			for (let round = 0; round < 2; round++) {
				const encoded = encoding.encode(body, "messages");
				expect(encoded).toBeDefined();
				expect(Buffer.from(encoded!).equals(Buffer.from(new TextEncoder().encode(JSON.stringify(body))))).toBe(
					true,
				);
			}
		}
	});
});
