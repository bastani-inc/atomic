import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "vitest";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { UsageObservationStore } from "../../packages/coding-agent/src/core/storage/session/usage-observations.js";
import { usageAccountKey } from "../../packages/coding-agent/src/core/subscription-usage-identity.js";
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
/** How long the SDK script waits for the extension's report before it fails: far longer than writing it takes. */
const EXTENSION_REPORT_WAIT_MS = 20_000;

/**
 * An extension that writes what `getSubscriptionUsage()` reports at session start to `report`. It writes a scratch file
 * and renames it into place, so the report never exists half written.
 */
function usageReportExtension(report: string): string {
	return `
			import { rename, writeFile } from 'node:fs/promises';
			export default (atomic) => atomic.on('session_start', async (_event, ctx) => {
			  await writeFile(${JSON.stringify(`${report}.partial`)}, JSON.stringify(await ctx.getSubscriptionUsage()));
			  await rename(${JSON.stringify(`${report}.partial`)}, ${JSON.stringify(report)});
			});
		`;
}

/**
 * SDK script lines that wait for the extension's report before the script stops its client. The extension writes it
 * from session_start, which nothing orders before the script's own calls: stopping the client first could end the
 * write half done.
 */
function waitForReport(report: string): string {
	return `
			  for (const deadline = Date.now() + ${EXTENSION_REPORT_WAIT_MS}; !existsSync(${JSON.stringify(report)}); ) {
			    if (Date.now() > deadline) throw new Error('The extension wrote no report within ${EXTENSION_REPORT_WAIT_MS} ms');
			    await new Promise((resolve) => setTimeout(resolve, 20));
			  }`;
}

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
		await writeFileEnsuringDir(extension, usageReportExtension(extensionReport));
		const options = { cwd: codingAgent, env: { ATOMIC_CODING_AGENT_DIR: agentDir, ATOMIC_OFFLINE: "1" } };
		const sdkAndRpc = spawnSyncCollect(
			[
				process.execPath,
				"--input-type=module",
				"-e",
				`
			import { existsSync } from 'node:fs';
			import { resolve } from 'node:path';
			import { getSubscriptionUsage, RpcClient } from '@bastani/atomic';
			const client = new RpcClient({
			  cliPath: resolve('dist/cli.js'), runtimeExecutable: process.execPath,
			  provider: 'openai-codex', model: 'gpt-6.2-sol', args: ['--no-session', '--no-mcp', '-e', ${JSON.stringify(extension)}],
			});
			await client.start();
			try {
			  console.log(JSON.stringify({ sdk: await getSubscriptionUsage(), rpc: { accounts: await client.getUsage() } }));${waitForReport(extensionReport)}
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
		const { usageAccount: codexAccount, ...codex } =
			report.accounts.find((entry: { provider: string }) => entry.provider === provider) ?? {};
		assert.match(String(codexAccount), /^[0-9a-f]{64}$/);
		assert.deepEqual(codex, {
			provider,
			name: "OpenAI Codex",
			current: true,
			status: "unavailable",
			availability: "unavailable",
			reason: "offline",
			message: "Usage checks are off in offline mode.",
		});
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

test("extension, installed SDK, CLI JSON, and RPC agree on remembered ChatGPT limitReached and token-login subscriptions", async () => {
	const agentDir = makeTempDirectory("atomic-usage-export-limit-");
	const sessionPath = join(agentDir, "sessions.sqlite");
	const uuid = "11111111-2222-3333-4444-555555555555";
	try {
		const openaiCred = {
			type: "oauth" as const,
			access: "fake-openai-direct-access",
			refresh: "fake-openai-direct-refresh",
			expires: Date.now() + 3_600_000,
			usageObservationId: uuid,
		};
		await writeFileEnsuringDir(
			join(agentDir, "auth.json"),
			JSON.stringify({
				openai: openaiCred,
				"github-copilot": { type: "api_key", key: "github_pat_export_private" },
				"kimi-coding": { type: "api_key", key: "sk-kimi-export-private" },
				zai: { type: "api_key", key: "zai-export-private" },
			}),
		);
		await writeFileEnsuringDir(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "openai" }));
		const db = await openNodeSqliteDatabase(sessionPath);
		try {
			const store = new UsageObservationStore(db);
			const key = usageAccountKey("openai-direct", openaiCred);
			assert(key);
			await store.write(key, {
				observedAt: Date.parse("2030-01-01T12:00:00.000Z"),
				details: {
					windows: [],
					limitReached: {
						code: "subscription_sharing_usage_limit_exceeded",
						actionLabel: "Manage usage",
						actionUrl: "https://chatgpt.com/settings/usage",
					},
				},
			});
		} finally {
			await db.close();
		}

		const extension = join(agentDir, "usage-limit-fixture.mjs");
		const extensionReport = join(agentDir, "extension-limit-report.json");
		await writeFileEnsuringDir(extension, usageReportExtension(extensionReport));
		const options = {
			cwd: codingAgent,
			env: {
				ATOMIC_CODING_AGENT_DIR: agentDir,
				ATOMIC_OFFLINE: "1",
				ATOMIC_SESSIONS_STORAGE: JSON.stringify({ path: sessionPath }),
			},
		};
		const sdkAndRpc = spawnSyncCollect(
			[
				process.execPath,
				"--input-type=module",
				"-e",
				`
			import { existsSync } from 'node:fs';
			import { resolve } from 'node:path';
			import { getSubscriptionUsage, RpcClient } from '@bastani/atomic';
			const client = new RpcClient({
			  cliPath: resolve('dist/cli.js'), runtimeExecutable: process.execPath,
			  provider: 'openai', model: 'gpt-6.2-sol', args: ['--no-mcp', '-e', ${JSON.stringify(extension)}],
			});
			await client.start();
			try {
			  console.log(JSON.stringify({ sdk: await getSubscriptionUsage(), rpc: { accounts: await client.getUsage() } }));${waitForReport(extensionReport)}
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
			assert.doesNotMatch(
				result.stdout.toString(),
				/fake-openai-direct|github_pat_export_private|sk-kimi-export-private|zai-export-private/,
			);
		}
		const report = JSON.parse(cli.stdout.toString()) as SubscriptionUsageReport;
		const { sdk, rpc } = JSON.parse(sdkAndRpc.stdout.toString()) as {
			sdk: SubscriptionUsageReport;
			rpc: SubscriptionUsageReport;
		};
		assert.deepEqual(report, sdk);
		assert.deepEqual(report, rpc);
		assert.deepEqual(report, await readJson<SubscriptionUsageReport>(extensionReport));

		const { usageAccount: openaiAccount, ...openai } =
			report.accounts.find((entry) => entry.provider === "openai") ?? {};
		assert.match(String(openaiAccount), /^[0-9a-f]{64}$/);
		assert.deepEqual(openai, {
			provider: "openai",
			name: "OpenAI",
			current: true,
			status: "ready",
			availability: "available",
			source: "stored",
			observedAt: "2030-01-01T12:00:00.000Z",
			windows: [],
			limitReached: {
				code: "subscription_sharing_usage_limit_exceeded",
				actionLabel: "Manage usage",
				actionUrl: "https://chatgpt.com/settings/usage",
			},
			usageUrl: "https://chatgpt.com/settings/usage",
		});
		for (const provider of ["github-copilot", "kimi-coding", "zai"]) {
			const entry = report.accounts.find((account) => account.provider === provider);
			assert(entry?.status === "unavailable" && entry.reason === "offline", JSON.stringify(entry));
		}
	} finally {
		removeTempDirectory(agentDir);
	}
});
