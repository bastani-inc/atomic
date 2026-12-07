import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";

const HELPER = pathToFileURL(join(import.meta.dirname, "../../packages/coding-agent/src/utils/read-text-file.ts")).href;

/**
 * Node versions whose `readFileSync(path, "utf8")` aborts the process (heap corruption) while another process rewrites
 * the file in place: 24.21 to 24.23. 24.20, 22, 25 and 26 don't.
 */
const ABORTING_NODE = /^v24\.2[1-3]\./u.test(process.version);

/** Rewrites `file` in place until `stop` exists, as PowerShell's Set-Content does: cut to 0 bytes, then 4 KiB writes. */
const WRITER = `
const fs = require("node:fs");
const [file, stop] = process.argv.slice(1);
const data = Buffer.from(JSON.stringify(Array.from({ length: 4000 }, (_, i) => ({ id: i, name: "item " + i })), null, 2));
while (!fs.existsSync(stop)) {
	const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT);
	fs.ftruncateSync(fd, 0);
	for (let off = 0; off < data.length; off += 4096) fs.writeSync(fd, data, off, Math.min(4096, data.length - off), off);
	fs.closeSync(fd);
}`;

/** Reads `file` as text with `read` for 3 s, then prints how many reads it made. */
function reader(read: string): string {
	return `
import { readFileSync } from "node:fs";
import { readTextFileSync } from ${JSON.stringify(HELPER)};
const file = process.argv[1];
let reads = 0;
for (const end = Date.now() + 3000; Date.now() < end; reads++) ${read};
console.log(reads);`;
}

function run(args: readonly string[]): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }> {
	const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "ignore"] });
	let stdout = "";
	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf8");
	});
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => resolve({ code, signal, stdout: stdout.trim() }));
	});
}

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Reads a file with `read` in a child process while another child rewrites it in place. */
async function readWhileRewritten(read: string) {
	const dir = mkdtempSync(join(tmpdir(), "atomic-read-text-"));
	dirs.push(dir);
	const file = join(dir, "data.json");
	const stop = join(dir, "stop");
	writeFileSync(file, "[]");
	const writer = run(["-e", WRITER, file, stop]);
	try {
		return await run(["--input-type=module", "-e", reader(read), file]);
	} finally {
		writeFileSync(stop, "");
		await writer;
	}
}

// The child that rewrites the file uses POSIX in-place writes; Windows was not seen to abort.
describe.skipIf(!ABORTING_NODE || process.platform === "win32")(
	`reading a file another process rewrites in place, on Node ${process.version}`,
	() => {
		// The control, on request: it shows the harness reproduces the abort, which depends on timing, so it isn't a gate.
		test.runIf(process.env.ATOMIC_TEST_READFILE_UTF8_ABORT === "1")(
			'readFileSync(path, "utf8") itself takes the process down',
			async () => {
				const read = await readWhileRewritten("readFileSync(file, 'utf8')");
				assert.ok(
					read.signal === "SIGABRT" || read.code === 134,
					`the plain read ended with ${read.signal ?? read.code} after ${read.stdout || "no"} reads`,
				);
			},
			30_000,
		);

		test("readTextFileSync reads it as many times as it likes, the process staying up", async () => {
			const read = await readWhileRewritten("readTextFileSync(file)");
			assert.deepEqual({ code: read.code, signal: read.signal }, { code: 0, signal: null });
			assert.ok(Number(read.stdout) > 100, `${read.stdout} reads`);
		}, 30_000);
	},
);
