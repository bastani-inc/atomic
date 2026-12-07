import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { fdatasyncFile } from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";

const openError = vi.hoisted(() => ({ value: undefined as unknown }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...real,
		open: async (...args: Parameters<typeof real.open>) => {
			if (openError.value !== undefined) {
				const err = openError.value;
				openError.value = undefined;
				throw err;
			}
			return await real.open(...args);
		},
	};
});

const dirs: string[] = [];

afterEach(() => {
	openError.value = undefined;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("fdatasyncFile on Windows read-only files", () => {
	test("treats EPERM opening an existing file for writing on Windows as nothing to flush", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-fdatasync-win-"));
		dirs.push(dir);
		const file = join(dir, "readonly.img");
		writeFileSync(file, "data");

		const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		openError.value = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
		try {
			await fdatasyncFile(file);
		} finally {
			if (originalPlatform !== undefined) Object.defineProperty(process, "platform", originalPlatform);
		}
	});
});
