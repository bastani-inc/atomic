import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_NAME } from "../src/index.ts";
import { getPiUserAgent } from "../src/utils/pi-user-agent.ts";

describe("getPiUserAgent", () => {
	afterEach(() => {
		vi.doUnmock("../src/config.js");
		vi.resetModules();
	});

	it(`formats the user agent expected by ${APP_NAME}`, () => {
		const runtime = process.versions.bun ? `bun/${process.versions.bun}` : `node/${process.version}`;
		const userAgent = getPiUserAgent("1.2.3");

		expect(userAgent).toBe(`${APP_NAME}/1.2.3 (${process.platform}; ${runtime}; ${process.arch})`);
		expect(userAgent).toMatch(new RegExp(`^${APP_NAME}/[^\\s()]+ \\([^;()]+;\\s*[^;()]+;\\s*[^()]+\\)$`));
		expect(getPiUserAgent("0.11.0-alpha.2+build.7")).toBe(
			`${APP_NAME}/0.11.0-alpha.2+build.7 (${process.platform}; ${runtime}; ${process.arch})`,
		);
	});

	it.each([
		"1.2.3\r\nX-Injected: 1",
		"1.2.3\n",
		"1.2.3 (fake)",
		"1.2.3/evil",
		"1.2.3;foo=bar",
		" 1.2.3 ",
		"",
		"1".repeat(65),
		"1.2.3-\u03c0",
	])("falls back to 0.0.0 when version is not a safe header token (%j)", (badVersion) => {
		const runtime = process.versions.bun ? `bun/${process.versions.bun}` : `node/${process.version}`;
		expect(getPiUserAgent(badVersion)).toBe(`${APP_NAME}/0.0.0 (${process.platform}; ${runtime}; ${process.arch})`);
	});

	it("preserves valid custom APP_NAME tokens and falls back to pi for invalid APP_NAME values", async () => {
		const runtime = process.versions.bun ? `bun/${process.versions.bun}` : `node/${process.version}`;

		vi.resetModules();
		vi.doMock("../src/config.js", () => ({ APP_NAME: "my-agent_2.0" }));
		const { getPiUserAgent: getCustomUserAgent } = await import("../src/utils/pi-user-agent.ts");
		expect(getCustomUserAgent("1.2.3+abc")).toBe(
			`my-agent_2.0/1.2.3+abc (${process.platform}; ${runtime}; ${process.arch})`,
		);

		for (const badAppName of ["evil\r\nX-Injected: 1", "evil/1.0 (fake)", "bad name", "", "a".repeat(65), "\u03c0"]) {
			vi.resetModules();
			vi.doMock("../src/config.js", () => ({ APP_NAME: badAppName }));
			const { getPiUserAgent: getSanitizedUserAgent } = await import("../src/utils/pi-user-agent.ts");
			expect(getSanitizedUserAgent("1.2.3")).toBe(`pi/1.2.3 (${process.platform}; ${runtime}; ${process.arch})`);
		}
	});
});
