import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, test, vi } from "vitest";
import {
	clearDeprecationWarningsForTests,
	setDeprecationWarningSink,
} from "../../packages/coding-agent/src/utils/deprecation.js";

const agentDir = mkdtempSync(join(tmpdir(), "intercom-ignored-config-"));
const previousAgentDir = process.env.ATOMIC_CODING_AGENT_DIR;
const previousLegacyAgentDir = process.env.PI_CODING_AGENT_DIR;
const configPath = join(agentDir, "intercom", "config.json");

beforeAll(() => {
	process.env.ATOMIC_CODING_AGENT_DIR = agentDir;
	delete process.env.PI_CODING_AGENT_DIR;
	mkdirSync(join(agentDir, "intercom"), { recursive: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	rmSync(configPath, { force: true });
	clearDeprecationWarningsForTests();
});

afterAll(() => {
	if (previousAgentDir === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
	else process.env.ATOMIC_CODING_AGENT_DIR = previousAgentDir;
	if (previousLegacyAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousLegacyAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

async function loadIntercomConfig() {
	vi.resetModules();
	const { loadConfig } = await import("../../packages/intercom/config.js");
	return loadConfig();
}

test("an Intercom config that is not valid JSON reaches the chat as an error that does not quote the file (#6977)", async () => {
	writeFileSync(configPath, '{"brokerCommand": "secret-capability-abc123", ');
	const shown: Array<[string, string | undefined]> = [];
	const restore = setDeprecationWarningSink((message, { level }) => shown.push([message, level]));
	try {
		const config = await loadIntercomConfig();
		assert.equal(config.confirmSend, false, "the defaults are used");
	} finally {
		restore();
	}
	assert.deepEqual(shown, [
		[
			`Intercom ignored its config at ${configPath} and uses its default settings: it is not valid JSON. Fix or remove the file.`,
			"error",
		],
	]);
});

test("an invalid Intercom setting is named, once, in the chat (#6977)", async () => {
	writeFileSync(configPath, JSON.stringify({ maxPendingAsks: 0 }));
	const shown: string[] = [];
	const restore = setDeprecationWarningSink((message) => shown.push(message));
	try {
		await loadIntercomConfig();
		await loadIntercomConfig();
	} finally {
		restore();
	}
	assert.deepEqual(shown, [
		`Intercom ignored its config at ${configPath} and uses its default settings: "maxPendingAsks" must be an integer greater than or equal to 1. Fix or remove the file.`,
	]);
});
