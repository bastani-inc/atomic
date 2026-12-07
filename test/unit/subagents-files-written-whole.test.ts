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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { saveBuiltinAgentOverride } from "../../packages/subagents/src/agents/agent-overrides.js";
import { writeFileWhole } from "../../packages/subagents/src/shared/write-whole.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temporaryDirectory(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-subagents-whole-"));
	dirs.push(dir);
	return dir;
}

/**
 * Has a child process read `file` as fast as it can while `write` runs again and again for 2 s, and returns how many
 * reads found what `whole` accepts and how many found anything else (a missing file is neither).
 */
async function readWhileWritten(
	write: () => Promise<void>,
	whole: (text: string) => boolean,
	stop: string,
	file: string,
): Promise<{ wholeReads: number; torn: number; writes: number }> {
	const reader = spawn(
		process.execPath,
		[
			"-e",
			`const fs = require("node:fs");
			const [file, stop, whole] = process.argv.slice(1);
			const accepts = new Function("text", whole);
			let wholeReads = 0, torn = 0;
			while (!fs.existsSync(stop)) {
				let text;
				try { text = fs.readFileSync(file).toString("utf8"); } catch { continue; }
				if (accepts(text)) wholeReads++; else torn++;
			}
			console.log(JSON.stringify({ wholeReads, torn }));`,
			file,
			stop,
			`return (${whole.toString()})(text);`,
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
		for (const end = Date.now() + 2_000; Date.now() < end; writes++) await write();
	} finally {
		writeFileSync(stop, "");
	}
	assert.equal(await closed, 0);
	return { ...(JSON.parse(output) as { wholeReads: number; torn: number }), writes };
}

describe("files the subagents package rewrites while other processes may read them", () => {
	it("a project's settings.json is never read empty or half written while an agent override is saved", async () => {
		const project = temporaryDirectory();
		mkdirSync(join(project, ".agents"));
		const settingsPath = await saveBuiltinAgentOverride(project, "worker", "project", { model: "first" });
		const seen = await readWhileWritten(
			async () => {
				await saveBuiltinAgentOverride(project, "worker", "project", { model: `model-${Math.random()}` });
			},
			(text) => {
				try {
					return typeof JSON.parse(text).subagents.agentOverrides.worker.model === "string";
				} catch {
					return false;
				}
			},
			join(project, "stop"),
			settingsPath,
		);
		assert.ok(seen.writes > 100, `${seen.writes} saves`);
		assert.ok(seen.wholeReads > 0, "the reader saw settings.json");
		assert.equal(seen.torn, 0, `the reader found settings.json empty or half written ${seen.torn} times`);
		assert.deepEqual(
			readdirSync(join(settingsPath, "..")).filter((name) => name.endsWith(".tmp")),
			[],
			"no file is left under a name of its own",
		);
	}, 30_000);

	it("a run history or cleanup marker written whole is never read empty or half written", async () => {
		const dir = temporaryDirectory();
		const path = join(dir, "run-history.jsonl");
		const content = `${'{"agent":"worker","task":"a task","exitCode":0}\n'.repeat(64)}`;
		const seen = await readWhileWritten(
			() => writeFileWhole(path, content),
			(text) => text.length === 3_072 && text.endsWith("}\n"),
			join(dir, "stop"),
			path,
		);
		assert.ok(seen.wholeReads > 0, "the reader saw the file");
		assert.equal(seen.torn, 0, `the reader found the file empty or half written ${seen.torn} times`);
	}, 30_000);

	// Root writes into a read-only folder, and Windows' read-only attribute does not stop new files in a folder.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a file that cannot be staged beside its target is not written in place",
		async () => {
			const dir = temporaryDirectory();
			const path = join(dir, ".last-cleanup");
			writeFileSync(path, "old");
			chmodSync(dir, 0o555);
			try {
				await assert.rejects(writeFileWhole(path, "new"), { code: "EACCES" });
			} finally {
				chmodSync(dir, 0o755);
			}
			assert.equal(readFileSync(path).toString("utf8"), "old");
			assert.deepEqual(readdirSync(dir), [".last-cleanup"]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"saving an override through a settings.json that is a link updates the file it links to and keeps the link",
		async () => {
			const project = temporaryDirectory();
			mkdirSync(join(project, ".agents"));
			const dotfiles = temporaryDirectory();
			const linked = join(dotfiles, "atomic-settings.json");
			writeFileSync(linked, `${JSON.stringify({ theme: "dark" })}\n`);
			mkdirSync(join(project, ".atomic"));
			symlinkSync(linked, join(project, ".atomic", "settings.json"));

			const settingsPath = await saveBuiltinAgentOverride(project, "worker", "project", { model: "chosen" });

			assert.equal(settingsPath, join(project, ".atomic", "settings.json"));
			assert.ok(lstatSync(settingsPath).isSymbolicLink(), "settings.json is still a link");
			assert.deepEqual(JSON.parse(readFileSync(linked).toString("utf8")), {
				theme: "dark",
				subagents: { agentOverrides: { worker: { model: "chosen" } } },
			});
			assert.deepEqual(readdirSync(dotfiles), ["atomic-settings.json"]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"saving an override keeps a settings.json readable only by its owner that way",
		async () => {
			const project = temporaryDirectory();
			mkdirSync(join(project, ".agents"));
			mkdirSync(join(project, ".atomic"));
			const settingsPath = join(project, ".atomic", "settings.json");
			writeFileSync(settingsPath, "{}\n", { mode: 0o600 });
			chmodSync(settingsPath, 0o600);

			await saveBuiltinAgentOverride(project, "worker", "project", { model: "chosen" });

			assert.equal(statSync(settingsPath).mode & 0o777, 0o600);
		},
	);
});
