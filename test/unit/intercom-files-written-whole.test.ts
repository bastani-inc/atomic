import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { pidPublication } from "../../packages/intercom/broker/pid-publication.ts";
import {
	announceBrokerStart,
	BROKER_ANNOUNCE_PATH_ENV,
	BROKER_ANNOUNCE_TOKEN_ENV,
} from "../../packages/intercom/broker/start-announcement.ts";
import { writeFileWholeSync } from "../../packages/intercom/broker/write-whole.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * Has a child process read `file` as fast as it can while `write` runs for 2 s, and returns how many reads found the
 * whole of what `whole` accepts and how many found anything else (a missing file is neither).
 */
async function readWhileWritten(
	write: () => void,
	whole: RegExp,
	dir: string,
	file: string,
): Promise<{ wholeReads: number; torn: number; writes: number }> {
	const stop = join(dir, "stop");
	const reader = spawn(
		process.execPath,
		[
			"-e",
			`const fs = require("node:fs");
			const [file, stop, pattern] = process.argv.slice(1);
			const whole = new RegExp(pattern, "u");
			let wholeReads = 0, torn = 0;
			while (!fs.existsSync(stop)) {
				let text;
				try { text = fs.readFileSync(file).toString("utf8"); } catch { continue; }
				if (whole.test(text)) wholeReads++; else torn++;
			}
			console.log(JSON.stringify({ wholeReads, torn }));`,
			file,
			stop,
			whole.source,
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
		for (const end = Date.now() + 2_000; Date.now() < end; writes++) write();
	} finally {
		writeFileSync(stop, "");
	}
	assert.equal(await closed, 0);
	return { ...(JSON.parse(output) as { wholeReads: number; torn: number }), writes };
}

describe("files intercom's broker writes for other processes", () => {
	it("a start announcement is never read empty or half written", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-intercom-whole-"));
		dirs.push(dir);
		const path = join(dir, "announce");
		const env = { [BROKER_ANNOUNCE_PATH_ENV]: path, [BROKER_ANNOUNCE_TOKEN_ENV]: "token-1" };
		const seen = await readWhileWritten(() => announceBrokerStart(env, 4242), /^token-1 4242\n$/, dir, path);
		assert.ok(seen.writes > 100, `${seen.writes} announcements`);
		assert.ok(seen.wholeReads > 0, "the reader saw the announcement");
		assert.equal(seen.torn, 0, `the reader found the announcement empty or half written ${seen.torn} times`);
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.endsWith(".tmp")),
			[],
			"no file is left under a name of its own",
		);
	}, 30_000);

	it("broker.pid, written as the broker publishes it, is never read empty or half written", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-intercom-whole-"));
		dirs.push(dir);
		const path = join(dir, "broker.pid");
		const content = pidPublication(4242, "0123456789abcdef0123456789abcdef");
		const seen = await readWhileWritten(
			() => writeFileWholeSync(path, content),
			new RegExp(`^${content.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&")}$`, "u"),
			dir,
			path,
		);
		assert.ok(seen.wholeReads > 0, "the reader saw broker.pid");
		assert.equal(seen.torn, 0, `the reader found broker.pid empty or half written ${seen.torn} times`);
	}, 30_000);

	// Root writes into a read-only folder, and Windows' read-only attribute does not stop new files in a folder.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a file that cannot be staged beside its target is not written in place",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "atomic-intercom-whole-"));
			dirs.push(dir);
			const path = join(dir, "broker.pid");
			writeFileSync(path, "old");
			chmodSync(dir, 0o555);
			try {
				assert.throws(() => writeFileWholeSync(path, "new"), { code: "EACCES" });
			} finally {
				chmodSync(dir, 0o755);
			}
			assert.equal(readFileSync(path).toString("utf8"), "old");
			assert.deepEqual(readdirSync(dir), ["broker.pid"]);
		},
	);
});
