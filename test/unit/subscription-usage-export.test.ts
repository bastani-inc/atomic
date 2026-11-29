import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "vitest";
import type { SubscriptionUsageReport } from "../../packages/coding-agent/src/index.js";
import {
	makeTempDirectory,
	moduleDir,
	readJson,
	removeTempDirectory,
	spawnSyncCollect,
	writeFileEnsuringDir,
} from "../helpers/runtime.js";

const codingAgent = join(moduleDir(import.meta.url), "../../packages/coding-agent");

test("extension, installed SDK, CLI JSON, and RPC agree on account availability (#6849)", async () => {
	const agentDir = makeTempDirectory("atomic-usage-export-");
	const provider = "openai-codex";
	try {
		await writeFileEnsuringDir(
			join(agentDir, "auth.json"),
			JSON.stringify({
				"anthropic-api": { type: "api_key", key: "fake-api-key" },
				[provider]: {
					type: "oauth",
					access: "fake-access",
					refresh: "fake-refresh",
					expires: Date.now() + 3_600_000,
				},
			}),
		);
		await writeFileEnsuringDir(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: provider }));
		const extension = join(agentDir, "usage-fixture.mjs");
		const extensionReport = join(agentDir, "extension-report.json");
		await writeFileEnsuringDir(
			extension,
			`
			import { writeFile } from 'node:fs/promises';
			export default (atomic) => atomic.on('session_start', async (_event, ctx) => {
			  await writeFile(${JSON.stringify(extensionReport)}, JSON.stringify(await ctx.getSubscriptionUsage()));
			});
		`,
		);
		const options = { cwd: codingAgent, env: { ATOMIC_CODING_AGENT_DIR: agentDir, ATOMIC_OFFLINE: "1" } };
		const sdkAndRpc = spawnSyncCollect(
			[
				process.execPath,
				"--input-type=module",
				"-e",
				`
			import { resolve } from 'node:path';
			import { getSubscriptionUsage, RpcClient } from '@bastani/atomic';
			const client = new RpcClient({
			  cliPath: resolve('dist/cli.js'), runtimeExecutable: process.execPath,
			  provider: 'openai-codex', model: 'gpt-6.2-sol', args: ['--no-session', '--no-mcp', '-e', ${JSON.stringify(extension)}],
			});
			await client.start();
			try {
			  console.log(JSON.stringify({ sdk: await getSubscriptionUsage(), rpc: { accounts: await client.getUsage() } }));
			} finally {
			  await client.stop();
			}
		`,
			],
			options,
		);
		const cli = spawnSyncCollect([process.execPath, "dist/cli.js", "usage", "--json"], options);
		for (const result of [cli, sdkAndRpc]) {
			assert.equal(result.exitCode, 0, result.stderr.toString());
			assert.doesNotMatch(result.stdout.toString(), /fake-(?:access|refresh|api-key)/);
		}
		const report = JSON.parse(cli.stdout.toString());
		const { sdk, rpc } = JSON.parse(sdkAndRpc.stdout.toString());
		assert.deepEqual(report, sdk);
		assert.deepEqual(report, rpc);
		assert.deepEqual(report, await readJson<SubscriptionUsageReport>(extensionReport));
		assert.deepEqual(
			report.accounts.find((entry: { provider: string }) => entry.provider === provider),
			{
				provider,
				name: "OpenAI Codex",
				current: true,
				status: "unavailable",
				availability: "unavailable",
				reason: "offline",
				message: "Usage checks are off in offline mode.",
			},
		);
		assert.deepEqual(
			report.accounts.find((entry: { provider: string }) => entry.provider === "anthropic-api"),
			{
				provider: "anthropic-api",
				name: "Anthropic (API key)",
				current: false,
				status: "unavailable",
				availability: "available",
				reason: "api_key",
				message: "API key: billed per token.",
			},
		);
	} finally {
		removeTempDirectory(agentDir);
	}
});
