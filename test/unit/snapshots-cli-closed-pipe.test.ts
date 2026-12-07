import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { describe, it } from "vitest";
import { endQuietlyWhenReaderCloses } from "../../packages/coding-agent/src/cli/snapshots-command.js";

/**
 * A stdout whose reader went away, as `atomic snapshots status --json | head -c 100` leaves it. Like process.stdout on a
 * pipe, the failed write doesn't destroy it by itself.
 */
function closedPipe(): Writable {
	return new Writable({
		autoDestroy: false,
		write(_chunk, _encoding, callback) {
			callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" }));
		},
	});
}

describe("atomic snapshots output to a reader that stopped early", () => {
	it("drops the output it can no longer deliver instead of crashing", async () => {
		const stdout = closedPipe();
		endQuietlyWhenReaderCloses(stdout);
		stdout.write('{"on": false}\n');
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(stdout.destroyed, true);
		stdout.write("more\n");
		await new Promise((resolve) => setImmediate(resolve));
	});

	it("still reports any other stream error", () => {
		const stdout = closedPipe();
		endQuietlyWhenReaderCloses(stdout);
		assert.throws(() => stdout.emit("error", Object.assign(new Error("write EIO"), { code: "EIO" })), /write EIO/u);
	});
});
