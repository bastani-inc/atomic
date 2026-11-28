import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "vitest";
import {
	makeTempDirectory,
	moduleDir,
	removeTempDirectory,
	spawnSyncCollect,
	writeFileEnsuringDir,
} from "../helpers/runtime.js";

const codingAgent = join(moduleDir(import.meta.url), "../../packages/coding-agent");

test("the installed SDK export and CLI agree on the subscription usage report (#6849)", async () => {
	const agentDir = makeTempDirectory("atomic-usage-export-");
	const provider = "openai-codex";
	try {
		await writeFileEnsuringDir(
			join(agentDir, "auth.json"),
			JSON.stringify({
				[provider]: {
					type: "oauth",
					access: "fake-access",
					refresh: "fake-refresh",
					expires: Date.now() + 3_600_000,
				},
			}),
		);
		await writeFileEnsuringDir(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: provider }));
		const options = { cwd: codingAgent, env: { ATOMIC_CODING_AGENT_DIR: agentDir, ATOMIC_OFFLINE: "1" } };
		const sdk = spawnSyncCollect(
			[
				process.execPath,
				"--input-type=module",
				"-e",
				`
			import { getSubscriptionUsage } from '@bastani/atomic';
			console.log(JSON.stringify(await getSubscriptionUsage()));
		`,
			],
			options,
		);
		const cli = spawnSyncCollect([process.execPath, "dist/cli.js", "usage", "--json"], options);
		for (const result of [cli, sdk]) {
			assert.equal(result.exitCode, 0, result.stderr.toString());
			assert.doesNotMatch(result.stdout.toString(), /fake-(?:access|refresh)/);
		}
		const report = JSON.parse(cli.stdout.toString());
		assert.deepEqual(report, JSON.parse(sdk.stdout.toString()));
		assert.deepEqual(
			report.accounts.find((entry: { provider: string }) => entry.provider === provider),
			{
				provider,
				name: "OpenAI Codex",
				current: true,
				status: "unavailable",
				reason: "offline",
				message: "Usage checks are off in offline mode.",
			},
		);
	} finally {
		removeTempDirectory(agentDir);
	}
});
