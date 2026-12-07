import assert from "node:assert/strict";
import {
	copyFileSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "vitest";
import { bunExecutable, spawnSyncCollect } from "../helpers/runtime.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const scriptSrc = join(root, "packages/natives/scripts/stage-platform-notices.ts");

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function createStageDir(): string {
	const stage = mkdtempSync(join(tmpdir(), "atomic-stage-notices-"));
	directories.push(stage);
	mkdirSync(join(stage, "scripts"), { recursive: true });
	copyFileSync(scriptSrc, join(stage, "scripts", "stage-platform-notices.ts"));
	return stage;
}

function runStageScript(stage: string): { code: number | null; stdout: string; stderr: string } {
	const result = spawnSyncCollect([bunExecutable(), join(stage, "scripts", "stage-platform-notices.ts")], {
		cwd: stage,
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		code: result.exitCode,
		stdout: result.stdout.toString(),
		stderr: result.stderr.toString(),
	};
}

test("stages NOTICE and optional LICENSE atomically and skips subdirectories without package.json", () => {
	const stage = createStageDir();
	writeFileSync(join(stage, "NOTICE"), "NOTICE-CONTENT\n");
	writeFileSync(join(stage, "LICENSE"), "LICENSE-CONTENT\n");
	const linuxDir = join(stage, "npm", "linux-x64-gnu");
	const emptyDir = join(stage, "npm", "empty-dir");
	mkdirSync(linuxDir, { recursive: true });
	mkdirSync(emptyDir, { recursive: true });
	writeFileSync(join(linuxDir, "package.json"), JSON.stringify({ name: "pkg", files: ["atomic.node"] }, null, 2));

	const res = runStageScript(stage);
	assert.equal(res.code, 0, res.stderr);
	assert.equal(readFileSync(join(linuxDir, "NOTICE"), "utf8"), "NOTICE-CONTENT\n");
	assert.equal(readFileSync(join(linuxDir, "LICENSE"), "utf8"), "LICENSE-CONTENT\n");
	const manifest = JSON.parse(readFileSync(join(linuxDir, "package.json"), "utf8")) as { files: string[] };
	assert.deepEqual(manifest.files, ["atomic.node", "NOTICE", "LICENSE"]);
	assert.equal(
		readdirSync(linuxDir).some((entry) => entry.endsWith(".tmp")),
		false,
	);
	assert.deepEqual(readdirSync(emptyDir), []);
});

test("stages NOTICE without LICENSE when LICENSE is absent, and fails clearly when NOTICE or npm/ is missing", () => {
	const noNotice = createStageDir();
	mkdirSync(join(noNotice, "npm", "linux-x64-gnu"), { recursive: true });
	assert.match(runStageScript(noNotice).stderr, /Missing required notice file/u);

	const noNpm = createStageDir();
	writeFileSync(join(noNpm, "NOTICE"), "NOTICE\n");
	assert.match(runStageScript(noNpm).stderr, /Missing generated npm platform directory/u);

	const noLicense = createStageDir();
	writeFileSync(join(noLicense, "NOTICE"), "NOTICE-ONLY\n");
	const targetDir = join(noLicense, "npm", "linux-x64-gnu");
	mkdirSync(targetDir, { recursive: true });
	writeFileSync(join(targetDir, "package.json"), JSON.stringify({ name: "pkg", files: ["atomic.node"] }));
	const res = runStageScript(noLicense);
	assert.equal(res.code, 0, res.stderr);
	assert.equal(readFileSync(join(targetDir, "NOTICE"), "utf8"), "NOTICE-ONLY\n");
	const manifest = JSON.parse(readFileSync(join(targetDir, "package.json"), "utf8")) as { files: string[] };
	assert.deepEqual(manifest.files, ["atomic.node", "NOTICE"]);
	assert.equal(readdirSync(targetDir).includes("LICENSE"), false);
});

test.skipIf(process.platform === "win32")(
	"refuses a symlinked platform package.json and replaces symlinked NOTICE/LICENSE without writing through targets",
	() => {
		const linkManifestStage = createStageDir();
		writeFileSync(join(linkManifestStage, "NOTICE"), "NOTICE\n");
		const victimManifest = join(linkManifestStage, "victim-package.json");
		writeFileSync(victimManifest, '{"name":"victim","files":[]}\n');
		const targetA = join(linkManifestStage, "npm", "linux-x64-gnu");
		mkdirSync(targetA, { recursive: true });
		symlinkSync(victimManifest, join(targetA, "package.json"));

		const manifestRes = runStageScript(linkManifestStage);
		assert.notEqual(manifestRes.code, 0);
		assert.equal(readFileSync(victimManifest, "utf8"), '{"name":"victim","files":[]}\n');

		const linkNoticeStage = createStageDir();
		writeFileSync(join(linkNoticeStage, "NOTICE"), "NEW-NOTICE\n");
		writeFileSync(join(linkNoticeStage, "LICENSE"), "NEW-LICENSE\n");
		const victimNotice = join(linkNoticeStage, "victim-notice.txt");
		const victimLicense = join(linkNoticeStage, "victim-license.txt");
		writeFileSync(victimNotice, "untouched-notice");
		writeFileSync(victimLicense, "untouched-license");
		const targetB = join(linkNoticeStage, "npm", "linux-x64-gnu");
		mkdirSync(targetB, { recursive: true });
		writeFileSync(join(targetB, "package.json"), JSON.stringify({ name: "pkg", files: [] }));
		symlinkSync(victimNotice, join(targetB, "NOTICE"));
		symlinkSync(victimLicense, join(targetB, "LICENSE"));

		const noticeRes = runStageScript(linkNoticeStage);
		assert.equal(noticeRes.code, 0, noticeRes.stderr);
		assert.equal(readFileSync(victimNotice, "utf8"), "untouched-notice");
		assert.equal(readFileSync(victimLicense, "utf8"), "untouched-license");
		assert.equal(lstatSync(join(targetB, "NOTICE")).isSymbolicLink(), false);
		assert.equal(lstatSync(join(targetB, "LICENSE")).isSymbolicLink(), false);
		assert.equal(readFileSync(join(targetB, "NOTICE"), "utf8"), "NEW-NOTICE\n");
		assert.equal(readFileSync(join(targetB, "LICENSE"), "utf8"), "NEW-LICENSE\n");
	},
);
