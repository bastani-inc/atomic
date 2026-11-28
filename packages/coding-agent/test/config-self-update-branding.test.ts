import { describe, expect, it } from "vitest";
import {
	getSelfUpdateUnavailableInstructionForRuntime,
	getUpdateInstructionForRuntime,
	type SelfUpdateRuntime,
} from "../src/config-self-update.ts";

const binaryRuntime: SelfUpdateRuntime = {
	isBunBinary: true,
	isBunRuntime: true,
	moduleDir: "C:\\Program Files\\Atomic",
	getPackageDir: () => "C:\\Program Files\\Atomic",
};

const expected = "Download from: https://github.com/bastani-inc/atomic/releases/latest";

describe("standalone Atomic update guidance", () => {
	it("suggests the binary self-update command and keeps the Atomic release link as a manual fallback (#6841)", () => {
		expect(getSelfUpdateUnavailableInstructionForRuntime(binaryRuntime, "@bastani/atomic")).toBe(expected);
		expect(getUpdateInstructionForRuntime(binaryRuntime, "@bastani/atomic")).toBe("Run: atomic update");
		expect(expected).not.toContain("pi-mono");
	});
});
