import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

/** What loading `@bastani/atomic-natives` gives instead of the real module, when set. */
const load = vi.hoisted(() => ({ natives: undefined as (() => unknown) | undefined }));

vi.mock("../../packages/coding-agent/src/utils/module-require.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/utils/module-require.js")>();
	return {
		...actual,
		createModuleRequire: (moduleUrl: string) => {
			const real = actual.createModuleRequire(moduleUrl);
			return Object.assign(
				(id: string) =>
					id === "@bastani/atomic-natives" && load.natives !== undefined ? load.natives() : real(id),
				real,
			);
		},
	};
});

describe("replacing a file on Windows without Atomic's native rename", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "atomic-rename-no-natives-"));
		// The native rename is looked up once per module: each test starts from a fresh one.
		vi.resetModules();
	});

	afterEach(async () => {
		Object.defineProperty(process, "platform", platform);
		load.natives = undefined;
		await rm(dir, { recursive: true, force: true });
	});

	for (const [why, natives] of [
		[
			"the native module can't be loaded",
			() => {
				throw new Error("Cannot find module '@bastani/atomic-natives'");
			},
		],
		["the native module is too old to have it", () => ({})],
	] as const) {
		it(`uses Node's rename when ${why}`, async () => {
			const { renameReplacing } = await import(
				"../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js"
			);
			const from = join(dir, "from.txt");
			const to = join(dir, "to.txt");
			await writeFile(from, "new");
			await writeFile(to, "old");
			load.natives = natives;
			Object.defineProperty(process, "platform", { ...platform, value: "win32" });
			const renamed = await renameReplacing(from, to);
			Object.defineProperty(process, "platform", platform);
			assert.equal(renamed, true);
			assert.equal(await readFile(to, "utf8"), "new");
		});
	}
});
