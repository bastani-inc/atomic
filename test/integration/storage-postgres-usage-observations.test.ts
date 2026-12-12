import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import type { SubscriptionUsageAccount } from "@bastani/atomic";
import { test } from "vitest";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { getFixtureModel } from "../helpers/catalog-model-fixtures.ts";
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
const directAccount = "openai-2";
const codexAccount = "openai-codex-2";
const directAccess = "fixture-openai-opaque-login";
const codexClaims = Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-codex-workspace" } }),
).toString("base64url");
const codexAccess = `fixture.${codexClaims}.signature`;
const refresh = "fixture-openai-private-refresh";
const newestAt = Date.parse("2025-02-01T10:00:00Z");
const staleAt = Date.parse("2025-02-01T09:00:00Z");
const expiredReset = Date.parse("2025-02-02T10:00:00Z") / 1000;
const nextReset = Date.parse("2099-01-01T00:00:00Z") / 1000;
const childCode = `
import assert from 'node:assert/strict';
import { createAgentSession, ModelRuntime, AuthStorage } from '@bastani/atomic';
const [directory, provider, percent, observedAt, reset, transport] = process.argv.slice(1);
const isCodex = provider === '${codexAccount}';
const runtime = await ModelRuntime.create({ credentials: await AuthStorage.createAsync(), allowModelNetwork: false });
runtime.registerProvider(provider, { aliasOf: isCodex ? 'openai-codex' : 'openai' });
const fixture = isCodex
  ? ${JSON.stringify(getFixtureModel("openai-codex", "gpt-5.6-sol"))}
  : ${JSON.stringify(getFixtureModel("openai", "gpt-5"))};
const model = { ...fixture, provider };
const { session } = await createAgentSession({ cwd: directory, modelRuntime: runtime, model, noTools: true, builtins: {intercom:false} });
const clock = Date.now;
try {
  Date.now = () => Number(observedAt);
  const authorization = 'Bearer ' + (isCodex ? '${codexAccess}' : '${directAccess}');
  const completed = { type: 'response.completed', response: { status: 'completed', output: [] } };
  const usage = { type: 'codex.rate_limits', rate_limits: {
    primary: { used_percent: Number(percent), window_minutes: 300, reset_at: Number(reset) },
  } };
  if (transport === 'websocket') {
    globalThis.WebSocket = class extends EventTarget {
      readyState = 1;
      constructor(url, options) {
        super();
        assert.equal(url, 'wss://chatgpt.com/backend-api/codex/responses');
        assert.equal(new Headers(options.headers).get('authorization'), authorization);
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }
      send() {
        queueMicrotask(() => {
          for (const event of [usage, completed])
            this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
        });
      }
      close() { this.readyState = 3; }
    };
  }
  const fetch = async (input, init) => {
    assert.equal(transport, 'sse', 'WebSocket should not fall back to HTTP');
    assert.equal(String(input), isCodex ? 'https://chatgpt.com/backend-api/codex/responses' : 'https://api.openai.com/v1/responses');
    assert.equal(new Headers(init.headers).get('authorization'), authorization);
    const events = isCodex ? [usage, completed] : [completed];
    return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\\n\\n').join(''), {
      headers: { 'content-type': 'text/event-stream', 'x-fixture-secret': '${refresh}',
        ...(isCodex ? {} : { 'x-codex-primary-used-percent': percent,
          'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': reset }) },
    });
  };
  const reply = await runtime.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] }, { fetch, transport }).result();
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
			[directAccount]: { type: "oauth", access: directAccess, refresh, expires: Date.parse("2100-01-01") },
			[codexAccount]: { type: "oauth", access: codexAccess, refresh, expires: Date.parse("2100-01-01") },
		}),
	);
	await writeFileEnsuringDir(
		join(agentDir, "extensions", "usage-accounts.ts"),
		`export default function (api) {
			api.registerProvider('${directAccount}', { aliasOf: 'openai' });
			api.registerProvider('${codexAccount}', { aliasOf: 'openai-codex' });
		}`,
	);
	const env = {
		...process.env,
		ATOMIC_CODING_AGENT_DIR: agentDir,
		ATOMIC_STORAGE: selection,
		ATOMIC_OFFLINE: "1",
		ATOMIC_TEST_POSTGRES_PASSWORD: postgresTestPassword,
	};
	const observe = (provider: string, percent: number, timestamp: number, reset: number, transport = "sse") => {
		const result = spawnSyncCollect(
			[
				process.execPath,
				"--input-type=module",
				"-e",
				childCode,
				root,
				provider,
				String(percent),
				String(timestamp),
				String(reset),
				transport,
			],
			{
				cwd: dirname(dirname(cli)),
				env,
			},
		);
		assert.equal(result.exitCode, 0, result.stderr.toString());
	};
	const readReport = (): SubscriptionUsageAccount[] => {
		const result = spawnSyncCollect([process.execPath, cli, "usage", "--offline", "--json"], { cwd: root, env });
		assert.equal(result.exitCode, 0, result.stderr.toString());
		const { accounts } = JSON.parse(result.stdout.toString()) as { accounts: SubscriptionUsageAccount[] };
		return [directAccount, codexAccount].map((provider) => {
			const account = accounts.find((entry) => entry.provider === provider);
			assert.ok(account, provider);
			return account;
		});
	};
	const [directBefore, codexBefore] = readReport();
	assert.equal(directBefore?.status, "unavailable");
	assert.equal(directBefore.availability, "unavailable");
	assert.equal(directBefore.usageUrl, "https://chatgpt.com/settings/usage");
	assert.equal(codexBefore?.status, "unavailable");
	assert.equal(codexBefore.reason, "offline");
	assert.equal(codexBefore.usageUrl, undefined);
	observe(directAccount, 37, newestAt, expiredReset);
	observe(codexAccount, 62, newestAt, nextReset, "websocket");
	observe(codexAccount, 99, staleAt, nextReset);
	const windows = readReport().map((account) => {
		assert.equal(account.status, "ready", account.provider);
		assert.equal(account.source, "stored");
		assert.equal(account.availability, "available");
		assert.equal(account.observedAt, "2025-02-01T10:00:00.000Z");
		return account.windows;
	});
	assert.deepEqual(windows, [
		[{ label: "Session", usedPercent: 0, durationSeconds: 18000, resetsAt: null }],
		[{ label: "Session", usedPercent: 62, durationSeconds: 18000, resetsAt: "2099-01-01T00:00:00.000Z" }],
	]);
	const db = await open();
	try {
		const rows = await db.all("SELECT account_key, details FROM session_usage_observations");
		assert.equal(rows.length, 2);
		const storedPercents = rows.map((row) => {
			assert.match(String(row.account_key), /^[a-f0-9]{64}$/);
			const details = String(row.details);
			assert.doesNotMatch(details, /fixture-/);
			return JSON.parse(details).windows[0].usedPercent;
		});
		assert.deepEqual(storedPercents.sort(), [37, 62]);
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
}, 60_000);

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
	60_000,
);
