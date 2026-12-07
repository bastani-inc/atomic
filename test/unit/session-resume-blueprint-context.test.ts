import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	BLUEPRINT_CONTEXT_TYPE,
	continueSessionWhereItWorked,
	MemorySessionStore,
	prepareSessionResume,
	SessionManager,
	SettingsManager,
	sessionResumeOptions,
} from "@bastani/atomic";
import { afterEach, describe, test, vi } from "vitest";

let sandbox: string | undefined;

afterEach(() => {
	if (sandbox) rmSync(sandbox, { recursive: true, force: true });
	sandbox = undefined;
});

function write(file: string, content: string): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
}

/** A blueprint that applies on every platform, whose knowledge is `contents`. */
const blueprintKnowing = (name: string, contents: string): string =>
	`runs-on: [linux, macos, windows]\nknowledge:\n  - name: ${name}\n    contents: ${contents}\n`;

/** A repository whose blueprint knows how to test it, a session that works in it, and an agent folder. */
async function sessionInRepositoryWithBlueprint() {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "atomic-resume-blueprint-")));
	const repo = join(sandbox, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	write(join(repo, ".atomic", "blueprint.yaml"), blueprintKnowing("test", "npm run test:repo"));
	const agentDir = join(sandbox, "agent");
	mkdirSync(agentDir);
	const sessionManager = await SessionManager.create(new MemorySessionStore(), repo);
	return { repo, agentDir, sessionManager };
}

/** The blueprint context the session holds for the agent's next turn, if any. */
function recordedContexts(sessionManager: SessionManager): unknown[] {
	return sessionManager
		.getBranch()
		.flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === BLUEPRINT_CONTEXT_TYPE ? [entry.content] : [],
		);
}

describe("a resumed session is told about the blueprints of the checkout it works in", () => {
	test("preparing the resume describes the checkout's blueprint as not run here, and reports no notices", async () => {
		const { repo, agentDir, sessionManager } = await sessionInRepositoryWithBlueprint();

		const prepared = await prepareSessionResume(sessionManager, {
			entryPoint: "cli",
			launchCwd: repo,
			blueprint: { agentDir, trusted: () => false },
			storeDir: join(agentDir, "store"),
		});

		assert.equal(prepared.status, "ready");
		if (prepared.status !== "ready") return;
		assert.deepEqual([prepared.notices, prepared.blueprintNotices], [[], []]);
		assert.match(prepared.blueprintContext ?? "", /npm run test:repo/u);
		assert.match(prepared.blueprintContext ?? "", /NOT YET RUN on this machine: this checkout is used as it is/u);
		assert.deepEqual(recordedContexts(sessionManager), [prepared.blueprintContext]);
	});

	test("a woken session continuing where it worked is told the same, without a store folder given", async () => {
		const { repo, agentDir, sessionManager } = await sessionInRepositoryWithBlueprint();

		const continued = await continueSessionWhereItWorked(sessionManager, {
			entryPoint: "cli",
			launchCwd: repo,
			blueprint: { agentDir, trusted: () => false },
		});

		assert.equal(continued, sessionManager);
		const [context] = recordedContexts(sessionManager);
		assert.match(String(context), /npm run test:repo/u);
	});

	test("the CLI's resume options read the global blueprint from the agent folder they are given", async () => {
		const { repo, agentDir, sessionManager } = await sessionInRepositoryWithBlueprint();
		write(join(agentDir, "blueprint.yaml"), blueprintKnowing("everywhere", "echo global-knowledge"));

		const prepared = await prepareSessionResume(
			sessionManager,
			sessionResumeOptions("cli", repo, agentDir, SettingsManager.inMemory(), () => false),
		);

		assert.equal(prepared.status, "ready");
		assert.match(prepared.status === "ready" ? (prepared.blueprintContext ?? "") : "", /echo global-knowledge/u);
	});

	test("with a startup trace, the resume timings name the step that describes the blueprints", async () => {
		const { repo, agentDir, sessionManager } = await sessionInRepositoryWithBlueprint();
		const trace = join(dirname(agentDir), "startup.jsonl");
		vi.stubEnv("ATOMIC_STARTUP_TRACE", trace);
		vi.resetModules();
		try {
			// Timings read the trace setting when their module loads, so the resume code is loaded again after it is set.
			const fresh = await import("../../packages/coding-agent/src/core/resume/session-resume.ts");
			await fresh.prepareSessionResume(sessionManager, {
				entryPoint: "cli",
				launchCwd: repo,
				blueprint: { agentDir, trusted: () => false },
				storeDir: join(agentDir, "store"),
			});
			const steps = await vi.waitFor(() => {
				const lines = readFileSync(trace, "utf8").trim().split("\n");
				const parsed = lines.map((line) => JSON.parse(line) as { timing: string; namespace: string });
				assert.ok(parsed.length > 0);
				return parsed.map(({ namespace, timing }) => `${namespace}: ${timing}`);
			});
			assert.deepEqual(steps, ["resume: blueprints"]);
		} finally {
			vi.unstubAllEnvs();
			vi.resetModules();
		}
	});
});
