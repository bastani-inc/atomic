import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "vitest";
import {
	windowsAttachmentScript,
	windowsImageAttachmentScript,
	windowsPrepareMountPointScript,
	windowsReclaimReadOnlyCheckScript,
	windowsRefuseNewEntriesScript,
	windowsUnmountImageScript,
	windowsVerifyMountScript,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { powershellLiteral, quoteShellWord } from "../../packages/coding-agent/src/utils/shell-word.js";

/** The characters PowerShell reads as a single quote: `'` and the typographic U+2018 to U+201B. */
const SINGLE_QUOTES = "'\u2018\u2019\u201a\u201b";

/** A path with each of them in it, in names a person could give a folder. */
const QUOTED_PATH = "C:\\work\\it's \u2018odd\u2019 \u201alow\u201b; Write-Output INJECTED; '\\image.vhdx";

/**
 * The single-quoted string at `start` of `text`, as PowerShell's tokenizer reads it: any of the five single quotes
 * opens and closes it, and two of them in a row stand for the second one (the first is dropped). Returns what it holds
 * and where it ends.
 */
function readSingleQuoted(text: string, start: number): { readonly value: string; readonly end: number } {
	assert.ok(SINGLE_QUOTES.includes(text[start]!), `no quote at ${start}: ${text.slice(start, start + 20)}`);
	let value = "";
	let i = start + 1;
	for (;;) {
		assert.ok(i < text.length, "the string never ends");
		const c = text[i]!;
		if (SINGLE_QUOTES.includes(c)) {
			if (i + 1 < text.length && SINGLE_QUOTES.includes(text[i + 1]!)) {
				value += text[i + 1]!;
				i += 2;
				continue;
			}
			return { value, end: i + 1 };
		}
		value += c;
		i += 1;
	}
}

/** What the script assigns to `$name` with a single-quoted string, as PowerShell reads it. */
function assigned(script: string, name: string): string {
	const at = script.indexOf(`$${name} = `);
	assert.ok(at >= 0, `the script assigns no $${name}`);
	return readSingleQuoted(script, at + name.length + 4).value;
}

describe("PowerShell literals", () => {
	test("take every single quote PowerShell knows literally, typographic ones included", () => {
		const literal = powershellLiteral(QUOTED_PATH);
		const read = readSingleQuoted(literal, 0);
		assert.equal(read.value, QUOTED_PATH);
		assert.equal(read.end, literal.length, "the string ends where the literal does");
		const word = quoteShellWord(QUOTED_PATH, "win32");
		assert.equal(readSingleQuoted(word, 0).value, QUOTED_PATH);
		// Each quote on its own, too.
		for (const quote of SINGLE_QUOTES) {
			assert.equal(
				readSingleQuoted(powershellLiteral(`a${quote}b`), 0).value,
				`a${quote}b`,
				`U+${quote.codePointAt(0)}`,
			);
		}
	});

	test("give the scripts Atomic runs the exact paths they are about", () => {
		const image = QUOTED_PATH;
		const folder = "D:\\mounts\\\u2019worktree\u2018";
		assert.equal(assigned(windowsImageAttachmentScript(image), "img"), image);
		assert.equal(assigned(windowsPrepareMountPointScript(folder), "mp"), `${folder}\\`);
		const reclaim = windowsReclaimReadOnlyCheckScript(image, folder);
		assert.equal(assigned(reclaim, "img"), image);
		assert.equal(assigned(reclaim, "mp"), `${folder}\\`);
		const verify = windowsVerifyMountScript(image, folder);
		assert.equal(assigned(verify, "img"), image);
		assert.equal(assigned(verify, "mp"), `${folder}\\`);
		const attachment = windowsAttachmentScript(image, folder);
		assert.equal(assigned(attachment, "img"), image);
		assert.equal(assigned(attachment, "target"), folder);
		const refuse = windowsRefuseNewEntriesScript(folder, image);
		assert.equal(assigned(refuse, "mp"), folder);
		assert.equal(assigned(refuse, "img"), image);
		assert.equal(assigned(windowsUnmountImageScript(image, folder), "img"), image);
	});

	test.skipIf(process.platform !== "win32")(
		"run on Windows against the very file and folder a quoted path names",
		() => {
			const root = mkdtempSync(join(tmpdir(), "atomic-ps-literal-"));
			try {
				const named = join(root, "it's \u2018odd\u2019 \u201alow\u201b");
				mkdirSync(named);
				const file = join(named, "image.vhdx");
				writeFileSync(file, "not a disk image");
				const powershell = (script: string) =>
					spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
				// Not a disk image, so Get-DiskImage refuses it and the script opens the file itself: "False" only when it
				// opened that very file.
				const attached = powershell(windowsImageAttachmentScript(file));
				assert.equal(attached.stdout.trim().split(/\r?\n/u).at(-1), "False", attached.stderr);
				// The script makes the mount point folder: it is the one the path names.
				const mountPoint = join(named, "mount \u2019here\u2018");
				const prepared = powershell(windowsPrepareMountPointScript(mountPoint));
				assert.equal(prepared.status, 0, prepared.stderr);
				assert.ok(existsSync(mountPoint), prepared.stdout);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
		120_000,
	);
});
