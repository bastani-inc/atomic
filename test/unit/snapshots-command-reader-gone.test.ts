import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { main } from "../../packages/coding-agent/src/main.ts";

describe("the atomic snapshots command of the CLI", () => {
	it("ends quietly when the reader of its standard output goes away", async () => {
		const before = process.stdout.listeners("error");
		const destroy = vi.spyOn(process.stdout, "destroy").mockImplementation(() => process.stdout);
		const exit = vi.spyOn(process, "exit").mockImplementation(((code) => {
			throw new Error(`process.exit(${code})`);
		}) as typeof process.exit);
		const write = vi.spyOn(process.stdout, "write").mockImplementation(((
			_chunk: unknown,
			encodingOrCallback?: unknown,
			callback?: () => void,
		) => {
			(typeof encodingOrCallback === "function" ? (encodingOrCallback as () => void) : callback)?.();
			return true;
		}) as typeof process.stdout.write);
		let added: Array<(error: Error) => void> = [];
		try {
			await main(["snapshots", "--help"]).catch((error: unknown) => {
				if (!(error instanceof Error && error.message.startsWith("process.exit("))) throw error;
			});
			added = process.stdout.listeners("error").filter((listener) => !before.includes(listener)) as Array<
				(error: Error) => void
			>;
			assert.equal(added.length, 1, "the command listens for its standard output's errors");
			added[0]!(Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" }));
			assert.equal(destroy.mock.calls.length, 1, "a reader that went away ends the output quietly");
			assert.throws(() => added[0]!(Object.assign(new Error("write EIO"), { code: "EIO" })), /write EIO/u);
		} finally {
			for (const listener of added) process.stdout.off("error", listener);
			destroy.mockRestore();
			exit.mockRestore();
			write.mockRestore();
		}
	});
});
