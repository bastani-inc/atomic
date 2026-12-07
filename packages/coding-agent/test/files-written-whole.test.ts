import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { findSessionOpenHolder } from "../src/core/session-open-markers.js";
import { writeTodoFile } from "../src/core/tools/todos-storage.js";
import { writeFileWhole } from "../src/core/write-file-whole.js";
import { bunExecutable } from "./cli-test-helpers.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temporaryDirectory(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-files-whole-"));
	dirs.push(dir);
	return dir;
}

/**
 * Has a child process read `file` as fast as it can while `write` runs again and again for 2 s, and returns how many
 * reads ended with `end` and how many found anything else (a missing file is neither).
 */
async function readWhileWritten(
	write: () => Promise<void>,
	end: string,
	dir: string,
	file: string,
): Promise<{ wholeReads: number; torn: number; writes: number }> {
	const stop = join(dir, "stop");
	const reader = spawn(
		process.execPath,
		[
			"-e",
			`const fs = require("node:fs");
			const [file, stop, end] = process.argv.slice(1);
			let wholeReads = 0, torn = 0;
			while (!fs.existsSync(stop)) {
				let text;
				try { text = fs.readFileSync(file).toString("utf8"); } catch { continue; }
				if (text.endsWith(end)) wholeReads++; else torn++;
			}
			console.log(JSON.stringify({ wholeReads, torn }));`,
			file,
			stop,
			end,
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	let output = "";
	reader.stdout.on("data", (chunk: Buffer) => {
		output += chunk.toString("utf8");
	});
	const closed = new Promise<number | null>((resolve) => reader.once("close", resolve));
	let writes = 0;
	try {
		await new Promise((resolve) => setTimeout(resolve, 200));
		for (const deadline = Date.now() + 2_000; Date.now() < deadline; writes++) await write();
	} finally {
		writeFileSync(stop, "");
	}
	assert.equal(await closed, 0);
	return { ...(JSON.parse(output) as { wholeReads: number; torn: number }), writes };
}

describe("files Atomic rewrites while other processes may read them", () => {
	it("a todo is never read empty or half written while it is saved", async () => {
		const dir = temporaryDirectory();
		const path = join(dir, "0123abcd.md");
		const todo = {
			id: "0123abcd",
			title: "write files whole",
			tags: ["h-658"],
			status: "open",
			created_at: "2026-12-07T18:00:00.000Z",
			body: `${"A line of the todo's notes.\n".repeat(200)}The end of the notes.`,
		};
		await writeTodoFile(path, todo);
		const seen = await readWhileWritten(() => writeTodoFile(path, todo), "The end of the notes.\n", dir, path);
		assert.ok(seen.writes > 10, `${seen.writes} saves`);
		assert.ok(seen.wholeReads > 0, "the reader saw the todo");
		assert.equal(seen.torn, 0, `the reader found the todo empty or half written ${seen.torn} times`);
		assert.deepEqual(readdirSync(dir).sort(), ["0123abcd.md", "stop"], "no file is left under a name of its own");
	}, 30_000);

	it.skipIf(process.platform === "win32")("a file written through a link updates the file it links to", async () => {
		const dir = temporaryDirectory();
		const linked = join(dir, "real.md");
		writeFileSync(linked, "old");
		symlinkSync(linked, join(dir, "link.md"));

		await writeFileWhole(join(dir, "link.md"), "new");

		assert.ok(lstatSync(join(dir, "link.md")).isSymbolicLink(), "the link is still a link");
		assert.equal(readFileSync(linked).toString("utf8"), "new");
		assert.deepEqual(readdirSync(dir).sort(), ["link.md", "real.md"]);
	});

	it.skipIf(process.platform === "win32")("a file keeps its mode, and a new one gets the mode asked for", async () => {
		const dir = temporaryDirectory();
		const kept = join(dir, "kept.json");
		writeFileSync(kept, "{}", { mode: 0o600 });
		chmodSync(kept, 0o600);

		await writeFileWhole(kept, "{}\n", { mode: 0o644 });
		await writeFileWhole(join(dir, "new.json"), "{}\n", { mode: 0o600 });

		assert.equal(statSync(kept).mode & 0o777, 0o600);
		assert.equal(statSync(join(dir, "new.json")).mode & 0o777, 0o600);
	});

	// Root writes into a read-only folder, and Windows' read-only attribute does not stop new files in a folder.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a file that cannot be staged beside its target is not written in place",
		async () => {
			const dir = temporaryDirectory();
			const path = join(dir, "holder.json");
			writeFileSync(path, "old");
			chmodSync(dir, 0o555);
			try {
				await assert.rejects(writeFileWhole(path, "new"), { code: "EACCES" });
			} finally {
				chmodSync(dir, 0o755);
			}
			assert.equal(readFileSync(path).toString("utf8"), "old");
			assert.deepEqual(readdirSync(dir), ["holder.json"]);
		},
	);

	it("an open-session marker still being written under a name of its own does not count as one", async () => {
		const agentDir = temporaryDirectory();
		const markers = join(agentDir, "open-sessions", "session-1");
		mkdirSync(markers, { recursive: true });
		// Named by a process of this host that runs (this test's parent), as a marker another Atomic process stages.
		writeFileSync(
			join(markers, `${process.ppid}-0123456789abcdef.json.${process.ppid}.0123456789ab.tmp`),
			JSON.stringify({ pid: process.ppid, host: hostname() }),
		);

		assert.equal(await findSessionOpenHolder("session-1", { agentDir }), undefined);
	});

	// Root may write a read-only file, and Windows refuses a rename over one by itself.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a read-only file is refused, as writing it in place was",
		async () => {
			const dir = temporaryDirectory();
			const path = join(dir, "0123abcd.md");
			writeFileSync(path, "old");
			chmodSync(path, 0o444);

			await assert.rejects(writeFileWhole(path, "new"), { code: "EACCES" });

			assert.equal(readFileSync(path).toString("utf8"), "old");
			assert.deepEqual(readdirSync(dir), ["0123abcd.md"]);
		},
	);

	it("removes its exit listener once every staged write has settled", async () => {
		const dir = temporaryDirectory();
		const before = process.listenerCount("exit");
		await writeFileWhole(join(dir, "settled.txt"), "done");
		assert.equal(process.listenerCount("exit"), before);
	});

	it("leaves a pre-existing file at the temporary path untouched when exclusive open fails with EEXIST", async () => {
		const dir = temporaryDirectory();
		const path = join(dir, "0123abcd.md");
		const foreign = `${path}.${process.pid}.010203040506.tmp`;
		writeFileSync(foreign, "foreign");
		const before = process.listenerCount("exit");
		vi.resetModules();
		vi.doMock("node:crypto", async (importOriginal) => {
			const actual = await importOriginal<typeof import("node:crypto")>();
			return { ...actual, randomBytes: () => Buffer.from("010203040506", "hex") };
		});
		try {
			const { writeFileWhole: writeWithFixedNonce } = await import("../src/core/write-file-whole.js");
			await assert.rejects(writeWithFixedNonce(path, "new"), { code: "EEXIST" });
			await assert.rejects(writeWithFixedNonce(path, "new", { durable: true }), { code: "EEXIST" });
		} finally {
			vi.doUnmock("node:crypto");
			vi.resetModules();
		}
		assert.equal(readFileSync(foreign).toString("utf8"), "foreign");
		assert.equal(process.listenerCount("exit"), before);
	});

	it("a process that exits after exclusive open registers the staged file leaves no temporary file behind", async () => {
		const dir = temporaryDirectory();
		const path = join(dir, "0123abcd.md");
		const helper = resolve(import.meta.dirname, "../src/core/write-file-whole.ts");
		// Exits on the first microtask after exclusive open succeeds and registers the exit cleanup handler.
		const script = `const { writeFileWhole } = await import(${JSON.stringify(helper)});
const on = process.on;
process.on = function (name, ...args) {
	if (name === "exit") {
		console.log("staged");
		queueMicrotask(() => process.exit(71));
	}
	return on.call(this, name, ...args);
};
await writeFileWhole(${JSON.stringify(path)}, "the todo");`;
		for (let run = 0; run < 5; run++) {
			const child = spawn(bunExecutable(), ["-e", script], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
			let output = "";
			child.stdout.on("data", (chunk: Buffer) => {
				output += chunk.toString("utf8");
			});
			child.stderr.on("data", (chunk: Buffer) => {
				output += chunk.toString("utf8");
			});
			const code = await new Promise<number | null>((resolveExit) => child.once("exit", resolveExit));
			assert.equal(code, 71, output);
			assert.ok(output.includes("staged"), output);
			assert.deepEqual(
				readdirSync(dir).filter((name) => name.endsWith(".tmp")),
				[],
			);
		}
	}, 60_000);
});
