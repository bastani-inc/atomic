import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import type { SubscriptionUsageAccount } from "@bastani/atomic";
import { test } from "vitest";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import {
	postgresSkipReason,
	postgresStorageSelection,
	postgresTestPassword,
	withPostgresDatabase,
} from "../helpers/postgres-database.js";
import {
	makeTempDirectory,
	moduleDir,
	removeTempDirectory,
	spawnSyncCollect,
	writeFileEnsuringDir,
} from "../helpers/runtime.js";

const cli = join(moduleDir(import.meta.url), "../../packages/coding-agent/dist/cli.js");
const access = "fixture-openai-opaque-login";
const refresh = "fixture-openai-private-refresh";
const newestAt = Date.parse("2025-02-01T10:00:00Z");
const staleAt = Date.parse("2025-02-01T09:00:00Z");
const expiredReset = Date.parse("2025-02-02T10:00:00Z") / 1000;
const nextReset = Date.parse("2099-01-01T00:00:00Z") / 1000;
const childCode = `
import assert from 'node:assert/strict';
import { createAgentSession, ModelRuntime, AuthStorage } from '@bastani/atomic';
const [directory, percent, observedAt, reset] = process.argv.slice(1);
const runtime = await ModelRuntime.create({ credentials: await AuthStorage.createAsync(), allowModelNetwork: false });
const model = runtime.getModel('openai', 'gpt-5');
assert(model);
const { session } = await createAgentSession({ cwd: directory, modelRuntime: runtime, model, noTools: true, builtins: {intercom:false} });
const clock = Date.now;
try {
  Date.now = () => Number(observedAt);
  const fetch = async (_input, init) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ${access}');
    return new Response('data: {"type":"response.completed","response":{"status":"completed","output":[]}}\\n\\n', {
      headers: { 'content-type': 'text/event-stream', 'x-codex-primary-used-percent': percent,
        'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': reset, 'x-fixture-secret': '${refresh}' },
    });
  };
  const reply = await runtime.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] }, { fetch }).result();
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
} finally {
  Date.now = clock;
  await session.dispose();
}
`;

async function exerciseStorage(root: string, selection: string, open: () => Promise<SqliteDatabase>): Promise<void> {
	const agentDir = join(root, "agent");
	await writeFileEnsuringDir(
		join(agentDir, "auth.json"),
		JSON.stringify({
			openai: { type: "oauth", access, refresh, expires: Date.parse("2100-01-01") },
		}),
	);
	const env = {
		...process.env,
		ATOMIC_CODING_AGENT_DIR: agentDir,
		ATOMIC_STORAGE: selection,
		ATOMIC_OFFLINE: "1",
		ATOMIC_TEST_POSTGRES_PASSWORD: postgresTestPassword,
	};
	const observe = (percent: number, timestamp: number, reset: number) => {
		const result = spawnSyncCollect(
			[
				process.execPath,
				"--input-type=module",
				"-e",
				childCode,
				root,
				String(percent),
				String(timestamp),
				String(reset),
			],
			{
				cwd: dirname(dirname(cli)),
				env,
			},
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
	};
	const readReport = (): SubscriptionUsageAccount => {
		const result = spawnSyncCollect([process.execPath, cli, "usage", "--offline", "--json"], { cwd: root, env });
		assert.equal(result.exitCode, 0, result.stderr.toString());
		const { accounts } = JSON.parse(result.stdout.toString()) as { accounts: SubscriptionUsageAccount[] };
		const account = accounts.find((entry) => entry.provider === "openai");
		assert.ok(account);
		return account;
	};
	assert.equal(readReport().availability, "unavailable");
	observe(37, newestAt, expiredReset);
	observe(99, staleAt, nextReset);
	const account = readReport();
	assert.equal(account.status, "ready");
	assert.equal(account.source, "stored");
	assert.equal(account.availability, "available");
	assert.equal(account.observedAt, "2025-02-01T10:00:00.000Z");
	assert.deepEqual(account.windows, [{ label: "Session", usedPercent: 0, durationSeconds: 18000, resetsAt: null }]);
	const db = await open();
	try {
		const rows = await db.all("SELECT account_key, details FROM session_usage_observations");
		assert.equal(rows.length, 1);
		assert.match(String(rows[0]?.account_key), /^[a-f0-9]{64}$/);
		const details = String(rows[0]?.details);
		assert.doesNotMatch(details, /fixture-openai/);
		assert.equal(JSON.parse(details).windows[0].usedPercent, 37);
	} finally {
		await db.close();
	}
}

test("SQLite usage survives a writer restart and ignores an older process's observation (#6849)", async () => {
	const root = makeTempDirectory("usage-observation-sqlite-");
	try {
		const path = join(root, "shared.sqlite");
		await exerciseStorage(root, JSON.stringify({ path }), () => openNodeSqliteDatabase(path));
	} finally {
		removeTempDirectory(root);
	}
});

test.skipIf(postgresSkipReason !== undefined)(
	"PostgreSQL usage survives a writer restart and ignores an older process's observation (#6849)",
	async () => {
		const root = makeTempDirectory("usage-observation-postgres-");
		try {
			await withPostgresDatabase(async ({ url, open }) => {
				await exerciseStorage(root, postgresStorageSelection(url), open);
			});
		} finally {
			removeTempDirectory(root);
		}
	},
);
