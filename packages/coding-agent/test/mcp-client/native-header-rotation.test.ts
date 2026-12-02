import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, it } from "vitest";
import { InMemoryAuthStorageBackend } from "../../src/core/auth-storage.ts";
import { LATEST_PROTOCOL_VERSION, McpAuthRequiredError } from "../../src/extensions/mcp/client/index.ts";
import {
	createDefaultTransport,
	McpOAuthCredentialStore,
	McpServerConnection,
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
 * answers others with 401, whose body repeats the header it got. `onRejected` runs before each 401 is sent.
 */
async function startServer(accepted: { token: string }, onRejected?: () => void) {
	const received: Received[] = [];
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
			response.end(`invalid credential: ${authorization}`);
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
		response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "session-1" });
		response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
	});
	return { url: `${origin}/mcp`, received };
}

function connect(url: string) {
	return new McpServerConnection({
		entry: { name: "rotating", config: { url, headers: { Authorization: AUTHORIZATION } }, source: "test" },
		cwd: process.cwd(),
		createTransport: createDefaultTransport,
		credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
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

	it("fails with the auth error after one retry when the server rejects the new header too, without logging either token (#6985)", async () => {
		const accepted = { token: "token-0" };
		let rotations = 0;
		// Every rejection rotates the variable, so only the retry limit ends the attempts.
		const server = await startServer(accepted, () => {
			process.env[TOKEN_VARIABLE] = `token-${++rotations}`;
		});
		process.env[TOKEN_VARIABLE] = "token-0";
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
				["Bearer token-0", "Bearer token-1"],
			);
			assert.doesNotMatch(error.body, /token-\d/);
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
});
