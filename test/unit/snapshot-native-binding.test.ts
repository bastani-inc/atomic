import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";

const nativeExports: { current: Record<string, unknown> } = { current: {} };
const loads: string[] = [];

vi.mock("../../packages/coding-agent/src/utils/module-require.js", () => ({
	createModuleRequire: () => (id: string) => {
		loads.push(id);
		return nativeExports.current;
	},
}));

const BLOCKDIFF_FUNCTIONS = [
	"blockdiffProbe",
	"blockdiffCreate",
	"blockdiffApply",
	"blockdiffCloneFile",
	"blockdiffMeasure",
	"blockdiffHashSegments",
	"blockdiffVerifySegmentHashes",
	"secretScanFind",
	"mountHelperRequest",
	"closeNativeFd",
	"syncVolume",
	"cloneFile",
	"renameNoReplaceAsync",
	"fileSystemTypeOfFd",
] as const;

function completeBinding(): Record<string, unknown> {
	return Object.fromEntries(BLOCKDIFF_FUNCTIONS.map((name) => [name, () => undefined]));
}

async function freshLoader() {
	vi.resetModules();
	return (await import("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js")).loadNativeBlockdiff;
}

describe("loading the native blockdiff module", () => {
	beforeEach(() => {
		loads.length = 0;
	});

	afterEach(() => {
		nativeExports.current = {};
	});

	test("loads the native package once and hands back the same functions on later calls", async () => {
		const binding = completeBinding();
		nativeExports.current = binding;
		const loadNativeBlockdiff = await freshLoader();

		const first = loadNativeBlockdiff();
		const second = loadNativeBlockdiff();

		assert.equal(first, binding);
		assert.equal(second, binding);
		assert.deepEqual(loads, ["@bastani/atomic-natives"]);
	});

	for (const missing of BLOCKDIFF_FUNCTIONS) {
		test(`an installed native module without ${missing} asks the user to rebuild or reinstall`, async () => {
			const binding = completeBinding();
			delete binding[missing];
			nativeExports.current = binding;
			const loadNativeBlockdiff = await freshLoader();

			assert.throws(() => loadNativeBlockdiff(), {
				message: "Atomic's native module does not export blockdiff bindings. Rebuild or reinstall Atomic.",
			});
		});
	}

	test("a failed load is not remembered, so a rebuilt module loads on the next call", async () => {
		nativeExports.current = {};
		const loadNativeBlockdiff = await freshLoader();
		assert.throws(() => loadNativeBlockdiff(), /Rebuild or reinstall Atomic/);

		const rebuilt = completeBinding();
		nativeExports.current = rebuilt;
		assert.equal(loadNativeBlockdiff(), rebuilt);
	});
});
