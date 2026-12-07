import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { FileAuthStorageBackend } from "../src/core/auth-storage-backends.js";
import { FileModelsStore } from "../src/core/models-store.js";
import { claimSession } from "../src/core/session-claims.js";
import { settingsFileTarget } from "../src/core/settings-storage.js";
import { databaseRealPath, databaseRealPathSync } from "../src/core/storage/database-real-path.js";
import { ProjectTrustStore } from "../src/core/trust-manager.js";

/**
 * Windows itself refuses `fs.realpathSync`'s walk here, where it enforces the deny entries: the account may pass through
 * `profile\.local` but may neither list `profile` nor read the attributes of `.local`, the permissions of the account
 * that runs a guest Atomic in another account's profile. `state-path-ancestor-attributes.test.ts` covers the same saves
 * on every platform.
 */
describe.skipIf(process.platform !== "win32")(
	"Atomic's state files below a folder Windows won't show the account",
	() => {
		const account = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
		let root: string;
		let profile: string;
		let blocked: string;
		let agentDir: string;

		function icacls(...args: string[]): void {
			const result = spawnSync("icacls", args, { encoding: "utf8" });
			assert.equal(result.status, 0, `icacls ${args.join(" ")} failed: ${result.stdout}${result.stderr}`);
		}

		beforeEach(() => {
			root = mkdtempSync(join(tmpdir(), "atomic-ancestor-attributes-"));
			profile = join(root, "profile");
			blocked = join(profile, ".local");
			agentDir = join(blocked, "share", "atomic", "agent");
			mkdirSync(agentDir, { recursive: true });
			// Listing a folder grants read-attributes on its entries, so the profile denies that too.
			icacls(profile, "/deny", `${account}:(RD)`);
			icacls(blocked, "/deny", `${account}:(RA)`);
		});

		afterEach(() => {
			icacls(blocked, "/remove:d", account);
			icacls(profile, "/remove:d", account);
			rmSync(root, { recursive: true, force: true });
		});

		/** The walk's refusal of the state folder, or undefined when Windows lets this account read the folders anyway. */
		function walkRefusal(): unknown {
			try {
				realpathSync(agentDir);
				return undefined;
			} catch (error) {
				return error;
			}
		}

		it("saves auth.json, models-store.json and trust.json, resolves settings.json, and claims a session", async (context) => {
			// Where Windows still lets this account read the denied folders (GitHub's Windows runner did), the walk can't
			// fail and this case shows nothing; `state-path-ancestor-attributes.test.ts` still covers the saves.
			const refusal = walkRefusal();
			if (refusal === undefined) context.skip("Windows let this account read the denied folders' attributes");
			assert.equal((refusal as NodeJS.ErrnoException).code, "EPERM");
			const storage = AuthStorage.create(join(agentDir, "auth.json"));
			await storage.modify("github-copilot", async () => ({ type: "api_key", key: "key-1" }));
			await storage.modify("github-copilot", async (current) =>
				current?.type === "api_key" ? { ...current, availableModelIds: ["model-a"] } : current,
			);
			assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"))["github-copilot"], {
				type: "api_key",
				key: "key-1",
				availableModelIds: ["model-a"],
			});

			const store = new FileModelsStore(join(agentDir, "models-store.json"));
			await store.write("github-copilot", { models: [], checkedAt: 1 });
			await store.write("github-copilot", { models: [], checkedAt: 2 });
			assert.deepEqual(await store.read("github-copilot"), { models: [], checkedAt: 2 });

			const project = join(root, "project");
			mkdirSync(project);
			const trust = new ProjectTrustStore(agentDir);
			trust.set(project, true);
			await trust.setAsync(project, false);
			assert.equal(await trust.getAsync(project), false);

			const settings = join(agentDir, "settings.json");
			writeFileSync(settings, "{}");
			// Windows may spell the real path differently (long names, letter case), so the same file is the check.
			assert.equal(
				statSync(settingsFileTarget(settings), { bigint: true }).ino,
				statSync(settings, { bigint: true }).ino,
			);

			claimSession("session-1", { agentDir })();

			// The session store's synchronous open resolves its database file the same way.
			const database = join(agentDir, "sessions.db");
			writeFileSync(database, "");
			assert.equal(
				statSync(databaseRealPathSync(database), { bigint: true }).ino,
				statSync(database, { bigint: true }).ino,
			);
		});
	},
);

describe.skipIf(process.platform !== "win32")("auth.json named by its Windows short name", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "atomic-short-name-"));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** `path`'s short (8.3) form as Windows reports it, or `path` itself where the volume makes no short names. */
	function shortPath(path: string): string {
		// Verbatim, so cmd gets the quotes as written: `/s` takes off only the outer pair.
		const result = spawnSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${path}") do @echo %~sI"`], {
			encoding: "utf8",
			windowsVerbatimArguments: true,
		});
		assert.equal(result.status, 0, `cmd failed: ${result.stdout}${result.stderr}`);
		const short = result.stdout.trim();
		assert.ok(existsSync(short), `cmd answered ${JSON.stringify(short)}, which names no file`);
		return short;
	}

	it("resolves a session store database named by its short name alike for synchronous and asynchronous opens", async (context) => {
		const database = join(root, "account-sessions.db");
		writeFileSync(database, "");
		const short = shortPath(database);
		if (basename(short).toLowerCase() === basename(database).toLowerCase())
			context.skip("this volume gives the file no short name");

		// Both open locks are `<resolved path>-open.lock`, so the two resolutions must name the file alike.
		assert.equal(databaseRealPathSync(short), await databaseRealPath(short));
	});

	it("is locked under the name an Atomic that resolved by walking the path locks", async (context) => {
		const authPath = join(root, "account-credentials.json");
		writeFileSync(authPath, "{}");
		const short = shortPath(authPath);
		if (basename(short).toLowerCase() === basename(authPath).toLowerCase())
			context.skip("this volume gives the file no short name");
		// The walk keeps the last name as given, so an older Atomic opening the short name locks `<short name>.lock`.
		const walkLock = `${realpathSync(short)}.lock`;
		const longLock = `${authPath}.lock`;
		let held: { walk: boolean; long: boolean } | undefined;

		await new FileAuthStorageBackend(short, [short]).withLockAsync(async () => {
			held = { walk: existsSync(walkLock), long: existsSync(longLock) };
			return { result: undefined };
		});

		assert.deepEqual(held, { walk: true, long: false });
	});

	it("through a link to its short name, is locked under the name the walk gives the link's target", async (context) => {
		const authPath = join(root, "account-credentials.json");
		writeFileSync(authPath, "{}");
		const short = shortPath(authPath);
		if (basename(short).toLowerCase() === basename(authPath).toLowerCase())
			context.skip("this volume gives the file no short name");
		const alias = join(root, "alias.json");
		try {
			symlinkSync(short, alias, "file");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
			context.skip("this account may not create symbolic links");
		}
		const walkLock = `${realpathSync(alias)}.lock`;
		let held: { walk: boolean; long: boolean } | undefined;

		await new FileAuthStorageBackend(alias, [alias]).withLockAsync(async () => {
			held = { walk: existsSync(walkLock), long: existsSync(`${authPath}.lock`) };
			return { result: undefined };
		});

		assert.deepEqual(held, { walk: true, long: false });
	});
});
