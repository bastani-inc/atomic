import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { readSecretScanValues } from "../../packages/coding-agent/src/core/snapshots/secret-scan.js";
import { toSnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

/** A file to cut to `length` bytes just before the first read of it, after Atomic has measured it. */
const shrink = vi.hoisted(() => ({ path: undefined as string | undefined, length: 0 }));

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	const { promisify } = await import("node:util");
	const read = ((fd: number, ...rest: unknown[]) => {
		if (shrink.path !== undefined && fs.fstatSync(fd).ino === fs.statSync(shrink.path).ino) {
			fs.truncateSync(shrink.path, shrink.length);
			shrink.path = undefined;
		}
		return (fs.read as (...args: unknown[]) => void)(fd, ...rest);
	}) as typeof fs.read;
	// `read` reports two values, which promisify turns into `{ bytesRead, buffer }` only through this.
	Object.defineProperty(read, promisify.custom, {
		value: (fd: number, buffer: Buffer, offset: number, length: number, position: number) =>
			new Promise((resolve, reject) => {
				read(fd, buffer, offset, length, position, (error, bytesRead) =>
					error ? reject(error) : resolve({ bytesRead, buffer }),
				);
			}),
	});
	return { ...fs, default: { ...fs, read }, read };
});

const dirs: string[] = [];
afterEach(() => {
	shrink.path = undefined;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function secretsFile(text: string): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-secrets-shrink-"));
	dirs.push(dir);
	const path = join(dir, "secrets.json");
	writeFileSync(path, text, { mode: 0o600 });
	chmodSync(path, 0o600);
	return path;
}

describe("a secrets file cut short while Atomic reads it", () => {
	test("is read up to its new end", { timeout: 10_000 }, async () => {
		const json = JSON.stringify({ values: ["ghs_shrinking_value_1234"] });
		const path = secretsFile(`${json}${" ".repeat(4096)}`);
		shrink.path = path;
		shrink.length = json.length;

		const values = await readSecretScanValues(path);

		assert.deepEqual(
			values.map((value) => value.toString("utf8")),
			["ghs_shrinking_value_1234"],
		);
		assert.equal(statSync(path).size, json.length, "the file was cut before it was read");
	});

	test("is refused when what is left isn't a whole list", { timeout: 10_000 }, async () => {
		const path = secretsFile(JSON.stringify({ values: ["ghs_shrinking_value_1234"] }));
		shrink.path = path;
		shrink.length = 12;

		const error = await readSecretScanValues(path).then(
			() => undefined,
			(e: unknown) => toSnapshotError(e),
		);

		assert.equal(error?.code, "invalid-setting");
		assert.equal(
			error?.message,
			`The secrets file "${path}" can't be used: it is not JSON of the form {"values": ["..."]}. Nothing was saved.`,
		);
	});
});
