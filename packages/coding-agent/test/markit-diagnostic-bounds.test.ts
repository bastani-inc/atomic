import { afterEach, expect, test, vi } from "vitest";
import { convertBufferWithMarkit, setMarkitDiagnosticSink } from "../src/utils/markit.js";

const fixture = vi.hoisted(() => ({ lines: [] as string[], markdown: "converted" }));
vi.mock("markit-ai", () => ({
	Markit: class {
		async convert() {
			const module = (
				globalThis as typeof globalThis & {
					$libmupdf_wasm_Module: { printErr(line: string): void };
				}
			).$libmupdf_wasm_Module;
			for (const line of fixture.lines) module.printErr(line);
			return { markdown: fixture.markdown };
		}
	},
}));

afterEach(() => vi.restoreAllMocks());

// Regression #2964: even successful conversions must surface bounded diagnostics.
test("bounds diagnostic count and oversized lines, and clears them between conversions", async () => {
	fixture.lines = Array.from({ length: 40 }, (_, i) => `${i}: ${"x".repeat(5000)}`);
	const messages: string[] = [];
	const dispose = setMarkitDiagnosticSink((message) => messages.push(message));
	try {
		expect(await convertBufferWithMarkit(new Uint8Array(), ".pdf")).toEqual({ content: "converted", ok: true });
		expect(messages).toHaveLength(1);
		const lines = messages[0]!.split("\n");
		expect(lines).toHaveLength(32);
		expect(lines[0]).toMatch(/^8: /);
		expect(lines.at(-1)).toMatch(/^39: /);
		expect(lines.every((line) => line.length === 4096)).toBe(true);
		fixture.lines = [];
		await convertBufferWithMarkit(new Uint8Array(), ".pdf");
		expect(messages).toHaveLength(1);
		fixture.lines = ["  verbatim  ", "  verbatim  ", ""];
		await convertBufferWithMarkit(new Uint8Array(), ".pdf");
		expect(messages[1]).toBe("  verbatim  \n  verbatim  \n");
	} finally {
		dispose();
	}
});

// Regression #2965: the stored failure suffix keeps MuPDF's text as written.
test("retains raw MuPDF failure diagnostics", async () => {
	const line = "  MUPDF_BEFORE\x1b[2J\x1b[1;1HMUPDF_AFTER\x07\r\x9b2J  ";
	fixture.lines = [line, line, ""];
	fixture.markdown = "";
	const raw: string[] = [];
	const dispose = setMarkitDiagnosticSink((message) => raw.push(message));
	try {
		const result = await convertBufferWithMarkit(new Uint8Array(), ".pdf");
		expect(result).toEqual({
			content: "",
			ok: false,
			error: `Conversion produced no output (mupdf: ${line}; ${line}; )`,
		});
		expect(raw).toEqual([`${line}\n${line}\n`]);
	} finally {
		dispose();
		fixture.markdown = "converted";
		fixture.lines = [];
	}
});
