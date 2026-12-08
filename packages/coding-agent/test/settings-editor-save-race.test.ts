import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.js";
import { FileSettingsStorage } from "../src/core/settings-storage.js";
import type { SettingsScope } from "../src/core/settings-types.js";

/**
 * An editor saves settings.json without Atomic's lock. These tests save it the way an editor does while Atomic is
 * between reading the file under its lock and replacing it.
 */
describe("a settings save keeps what an editor saved while it was writing", () => {
	let root: string;
	let agentDir: string;
	let cwd: string;
	const globalPath = () => join(agentDir, "settings.json");
	const readJson = (): Record<string, unknown> => JSON.parse(readFileSync(globalPath(), "utf-8"));
	const editorSave = (settings: Record<string, unknown>) => writeFileSync(globalPath(), JSON.stringify(settings));
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "atomic-settings-editor-race-"));
		agentDir = join(root, "agent");
		cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		writeFileSync(globalPath(), JSON.stringify({ theme: "dark" }));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		rmSync(root, { recursive: true, force: true });
	});

	/**
	 * On Windows a rename another process's handle refuses (EPERM) is tried again for about two seconds. The editor saves
	 * while the first attempt is refused.
	 */

	it("says on stderr that a save at exit was given up to an editor, without throwing", () => {
		/** An editor saves the file on every attempt, and the save started before exit never finishes. */
		class EditorKeepsSaving extends FileSettingsStorage {
			override async withPrimaryWriteLockAsync(): Promise<void> {
				await new Promise<never>(() => {});
			}
			override withPrimaryWriteLockAtExit(
				scope: SettingsScope,
				fn: (currentPrimary: string | undefined) => string | undefined,
			): void {
				let save = 0;
				super.withPrimaryWriteLockAtExit(scope, (current) => {
					save += 1;
					editorSave({ theme: "light", save });
					return fn(current);
				});
			}
		}
		const manager = SettingsManager.fromStorage(new EditorKeepsSaving(cwd, agentDir));
		manager.setTheme("solarized");
		const written: string[] = [];
		vi.spyOn(fs, "writeSync").mockImplementation((fd: number, text: unknown) => {
			if (fd === 2) written.push(String(text));
			return String(text).length;
		});
		syncBuiltinESMExports();
		(SettingsManager as unknown as { saveUnsavedWritesAtExit(): void }).saveUnsavedWritesAtExit();
		assert.equal(written.length, 1, "one line on stderr");
		assert.match(
			written[0]!,
			/could not save your global settings before exiting: .*changed while it was being saved/,
		);
		assert.notEqual(readJson().theme, "solarized", "the editor's save stands");
	});
});

describe("a save keeps the keys it does not change exactly as they are on disk", () => {
	it("keeps keys Atomic does not know, such as removed settings, when it saves another setting", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-settings-raw-keys-"));
		try {
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const path = join(agentDir, "settings.json");
			const saved = {
				decisionModel: "auto",
				routerModel: "openai/gpt-6.1-sol",
				queueMode: "all",
				extensionSetting: { nested: true },
			};
			writeFileSync(path, JSON.stringify(saved));
			const manager = SettingsManager.create(join(root, "project"), agentDir);
			manager.setTheme("light");
			await manager.flush();
			assert.deepEqual(JSON.parse(readFileSync(path, "utf-8")), { ...saved, theme: "light" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
