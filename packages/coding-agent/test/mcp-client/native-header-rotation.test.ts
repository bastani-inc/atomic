import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../../src/core/auth-storage.ts";
import { LATEST_PROTOCOL_VERSION, McpAuthRequiredError } from "../../src/extensions/mcp/client/index.ts";
import {
	createDefaultTransport,
	McpOAuthCredentialStore,
	McpServerConnection,
	McpServerLog,
} from "../../src/extensions/mcp/runtime.ts";
import { closeServers, listen, readBody } from "./helpers.ts";

/** The variable the server's Authorization header reads; set by each test. */
const TOKEN_VARIABLE = "ATOMIC_TEST_MCP_ROTATED_TOKEN_6985";
// biome-ignore lint/suspicious/noTemplateCurlyInString: literal config value reference
const AUTHORIZATION = "Bearer ${ATOMIC_TEST_MCP_ROTATED_TOKEN_6985}";

interface Received {
	method: string;
	authorization: string | undefined;
}

/**
 * A Streamable HTTP MCP server that accepts requests whose Authorization header is `Bearer <accepted.token>` and
 * answers others with 401. `onRejected` runs before each 401 is sent. The 401 body, and a log message sent with each
 * tool result, repeat every bearer token the server has received, without the `Bearer` scheme.
 */
async function startServer(accepted: { token: string }, onRejected?: () => void) {
	const received: Received[] = [];
	const seen = () =>
		[...new Set(received.map((request) => request.authorization?.replace(/^Bearer /, "")))].join(", ");
	const origin = await listen(async (request: IncomingMessage, response: ServerResponse) => {
		if (request.method !== "POST") {
			response.statusCode = request.method === "GET" ? 405 : 200;
			response.end();
			return;
		}
		const message = JSON.parse(await readBody(request)) as { id?: number; method: string };
		const authorization = request.headers.authorization;
		received.push({ method: message.method, authorization });
		if (authorization !== `Bearer ${accepted.token}`) {
			onRejected?.();
			response.writeHead(401, { "content-type": "text/plain" });
			response.end(`invalid credentials: ${seen()}`);
			return;
		}
		if (message.id === undefined) {
			response.statusCode = 202;
			response.end();
			return;
		}
		const result =
			message.method === "initialize"
				? {
						protocolVersion: LATEST_PROTOCOL_VERSION,
						capabilities: { tools: {} },
						serverInfo: { name: "rotating", version: "1.0.0" },
					}
				: message.method === "tools/list"
					? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
					: { content: [{ type: "text", text: "ok" }] };
		const answer = { jsonrpc: "2.0", id: message.id, result };
		const log = { jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: `saw ${seen()}` } };
		response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "session-1" });
		response.end(JSON.stringify(message.method === "tools/call" ? [log, answer] : answer));
	});
	return { url: `${origin}/mcp`, received };
}

function connect(url: string, log?: McpServerLog, authorization = AUTHORIZATION) {
	return new McpServerConnection({
		entry: { name: "rotating", config: { url, headers: { Authorization: authorization } }, source: "test" },
		cwd: process.cwd(),
		createTransport: createDefaultTransport,
		credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
		log,
		onTools: () => {},
	});
}

const calls = (received: readonly Received[]) => received.filter((request) => request.method === "tools/call");

describe("MCP header credential rotation (#6985)", () => {
	afterEach(async () => {
		delete process.env[TOKEN_VARIABLE];
		await closeServers();
	});

	it("sends the bearer of a changed environment variable with the next request, without reconnecting (#6985)", async () => {
		const accepted = { token: "first-token" };
		const server = await startServer(accepted);
		process.env[TOKEN_VARIABLE] = "first-token";
		const connection = connect(server.url);
		try {
			assert.deepEqual(await connection.callTool("echo", {}, {}), { content: [{ type: "text", text: "ok" }] });

			accepted.token = "second-token";
			process.env[TOKEN_VARIABLE] = "second-token";
			assert.deepEqual(await connection.callTool("echo", {}, {}), { content: [{ type: "text", text: "ok" }] });

			assert.deepEqual(
				calls(server.received).map((request) => request.authorization),
				["Bearer first-token", "Bearer second-token"],
			);
			assert.equal(server.received.filter((request) => request.method === "initialize").length, 1);
		} finally {
			await connection.close();
		}
	});

	it("retries a request the server rejects with 401 once, with the header resolved again (#6985)", async () => {
		const accepted = { token: "old-token" };
		// The variable rotates while the rejected request is in flight.
		const server = await startServer(accepted, () => {
			process.env[TOKEN_VARIABLE] = "new-token";
		});
		process.env[TOKEN_VARIABLE] = "old-token";
		const connection = connect(server.url);
		try {
			await connection.getClient();
			accepted.token = "new-token";

			assert.deepEqual(await connection.callTool("echo", {}, {}), { content: [{ type: "text", text: "ok" }] });

			assert.deepEqual(
				calls(server.received).map((request) => request.authorization),
				["Bearer old-token", "Bearer new-token"],
			);
			assert.equal(connection.state, "connected");
		} finally {
			await connection.close();
		}
	});

	it("fails with the auth error after one retry when the server rejects the new header too, and names neither token (#6985)", async () => {
		const accepted = { token: "rotation-token-0" };
		let rotations = 0;
		// Every rejection rotates the variable, so only the retry limit ends the attempts.
		const server = await startServer(accepted, () => {
			process.env[TOKEN_VARIABLE] = `rotation-token-${++rotations}`;
		});
		process.env[TOKEN_VARIABLE] = "rotation-token-0";
		const connection = connect(server.url);
		try {
			await connection.getClient();
			accepted.token = "never-issued";

			const error = await connection.callTool("echo", {}, {}).then(
				() => assert.fail("the call should fail"),
				(failure: unknown) => failure,
			);

			assert.ok(error instanceof McpAuthRequiredError);
			assert.equal(error.message, "MCP server requires authentication");
			assert.deepEqual(
				calls(server.received).map((request) => request.authorization),
				["Bearer rotation-token-0", "Bearer rotation-token-1"],
			);
			// The body repeats the old token and the new one.
			assert.match(error.body, /^invalid credentials: /);
			assert.doesNotMatch(error.body, /rotation-token/);
		} finally {
			await connection.close();
		}
	});

	it("does not retry a 401 when resolving the header again gives the one the server rejected (#6985)", async () => {
		const accepted = { token: "valid-token" };
		const server = await startServer(accepted);
		process.env[TOKEN_VARIABLE] = "valid-token";
		const connection = connect(server.url);
		try {
			await connection.getClient();
			accepted.token = "revoked";

			await assert.rejects(connection.callTool("echo", {}, {}), McpAuthRequiredError);

			assert.deepEqual(
				calls(server.received).map((request) => request.authorization),
				["Bearer valid-token"],
			);
		} finally {
			await connection.close();
		}
	});

	it("keeps every header value it sent, old and new, out of mcp.log, also after a reconnect (#6985)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-mcp-rotation-log-"));
		const path = join(dir, "mcp.log");
		const accepted = { token: "first-rotated-token-6985" };
		const server = await startServer(accepted);
		process.env[TOKEN_VARIABLE] = accepted.token;
		const connection = connect(server.url, new McpServerLog(path));
		try {
			await connection.callTool("echo", {}, {});
			accepted.token = "second-rotated-token-6985";
			process.env[TOKEN_VARIABLE] = accepted.token;
			await connection.callTool("echo", {}, {});
			// The new transport sends only the second value; the server's log repeats both.
			await connection.reconnect();
			await connection.callTool("echo", {}, {});

			const lines = () => (existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n") : []);
			await vi.waitFor(() => assert.equal(lines().length, 3));
			assert.deepEqual(
				calls(server.received).map((request) => request.authorization),
				["Bearer first-rotated-token-6985", "Bearer second-rotated-token-6985", "Bearer second-rotated-token-6985"],
			);
			for (const line of lines()) {
				assert.match(line, /\[rotating\] info saw /);
				assert.doesNotMatch(line, /rotated-token/);
			}
		} finally {
			await connection.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("keeps the last value of a variable that is unset during the session (#6985)", async () => {
		const accepted = { token: "last-good-token-6985" };
		const server = await startServer(accepted);
		process.env[TOKEN_VARIABLE] = accepted.token;
		const connection = connect(server.url);
		try {
			await connection.getClient();
			delete process.env[TOKEN_VARIABLE];

			assert.deepEqual(await connection.callTool("echo", {}, {}), { content: [{ type: "text", text: "ok" }] });

			assert.deepEqual(
				calls(server.received).map((request) => request.authorization),
				["Bearer last-good-token-6985"],
			);
		} finally {
			await connection.close();
		}
	});

	it("runs a !command header only when connecting and once for parallel requests rejected with 401 (#6985)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-mcp-rotation-command-"));
		const counter = join(dir, "runs");
		writeFileSync(counter, "0");
		const path = counter.replace(/\\/g, "/").replace(/[\\"]/g, "\\$&");
		// Each run issues the next token: command-token-1-6985, command-token-2-6985, ...
		const command = `!sh -c 'runs=$(($(cat "${path}") + 1)); echo $runs > "${path}"; echo "Bearer command-token-$runs-6985"'`;
		const runs = () => Number(readFileSync(counter, "utf8").trim());
		const accepted = { token: "command-token-1-6985" };
		const server = await startServer(accepted);
		const connection = connect(server.url, undefined, command);
		try {
			for (let call = 0; call < 5; call++) await connection.callTool("echo", {}, {});
			assert.equal(runs(), 1);

			accepted.token = "command-token-2-6985";
			const results = await Promise.all(Array.from({ length: 8 }, () => connection.callTool("echo", {}, {})));

			assert.deepEqual(results, Array(8).fill({ content: [{ type: "text", text: "ok" }] }));
			assert.equal(runs(), 2);
			const parallel = calls(server.received).slice(5);
			assert.equal(parallel.length, 16);
			assert.deepEqual(
				parallel.filter((request) => request.authorization === "Bearer command-token-2-6985").length,
				8,
			);
		} finally {
			await connection.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
