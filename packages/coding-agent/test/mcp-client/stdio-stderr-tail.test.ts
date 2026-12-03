import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it, vi } from "vitest";
import { InMemoryAuthStorageBackend } from "../../src/core/auth-storage.js";
import {
	createDefaultTransport,
	McpOAuthCredentialStore,
	McpServerConnection,
} from "../../src/extensions/mcp/runtime.js";

const fixture = fileURLToPath(new URL("./fixtures/stderr-server.mjs", import.meta.url));

describe("the stderr of an MCP stdio server in its connection status", () => {
	const connections: McpServerConnection[] = [];

	afterEach(async () => {
		await Promise.all(connections.splice(0).map((connection) => connection.close()));
	});

	function connectTo(
		mode: "fail" | "die",
		stderr: string,
		options: { readonly repeat?: number; readonly env?: Record<string, string> } = {},
	): McpServerConnection {
		const connection = new McpServerConnection({
			entry: {
				name: "stderr-server",
				config: {
					command: process.execPath,
					args: [fixture, mode, JSON.stringify(stderr), String(options.repeat ?? 1)],
					...(options.env ? { env: options.env } : {}),
				},
				source: "test",
			},
			cwd: tmpdir(),
			createTransport: createDefaultTransport,
			credentials: new McpOAuthCredentialStore(new InMemoryAuthStorageBackend()),
			onTools: () => {},
		});
		connections.push(connection);
		return connection;
	}

	it("appends the trimmed stderr of a server that failed to start", async () => {
		const connection = connectTo("fail", "\n  boom reason  \n\n");
		await assert.rejects(connection.getClient(), /failed to connect/);
		assert.equal(connection.state, "failed");
		assert.match(connection.error ?? "", /^[^\n]+\nboom reason$/);
	});

	it("appends nothing for a server that failed to start with only whitespace on stderr", async () => {
		const connection = connectTo("fail", "  \n\n");
		await assert.rejects(connection.getClient(), /failed to connect/);
		assert.equal(connection.state, "failed");
		assert.doesNotMatch(connection.error ?? "", /\n/);
	});

	it("appends the trimmed stderr of a server that exited after connecting", async () => {
		const connection = connectTo("die", "\n  bye bye  \n\n");
		await connection.getClient();
		await assert.rejects(connection.callTool("die", {}, {}));
		await vi.waitFor(() => assert.equal(connection.state, "disconnected"));
		assert.equal(connection.error, "Connection closed\nbye bye");
	});

	it("appends nothing for a server that exited after connecting with only whitespace on stderr", async () => {
		const connection = connectTo("die", "  \n\n");
		await connection.getClient();
		await assert.rejects(connection.callTool("die", {}, {}));
		await vi.waitFor(() => assert.equal(connection.state, "disconnected"));
		assert.equal(connection.error, "Connection closed");
	});

	it("shows a stderr line longer than the tail as a marker instead of nothing (#4833)", async () => {
		const connection = connectTo("fail", "x", { repeat: 70 * 1024 });
		await assert.rejects(connection.getClient(), /failed to connect/);
		assert.match(connection.error ?? "", /^[^\n]+\n\[stderr line longer than 64 KiB omitted\]$/u);
	});

	it("shows no part of a configured secret that the stderr tail's cut splits (#4833)", async () => {
		const secret = Array.from({ length: 120 }, (_, index) => `word${index}`).join(" ");
		const connection = connectTo("fail", `${secret}\n`, { repeat: 80, env: { MCP_PASSWORD: secret } });
		await assert.rejects(connection.getClient(), /failed to connect/);
		const error = connection.error ?? "";
		assert.match(error, /\[redacted\]$/);
		for (let start = 0; start + 12 <= secret.length; start++) {
			const fragment = secret.slice(start, start + 12);
			assert.equal(error.includes(fragment), false, `the error shows ${JSON.stringify(fragment)}`);
		}
	});

	it("shows no line of a multi-line configured secret, whole or cut by the stderr tail (#4833)", async () => {
		const lines = Array.from({ length: 4 }, (_, line) =>
			Array.from({ length: 30 }, (_, word) => `w${line}x${word}`).join(" "),
		);
		const secret = ["-----BEGIN TEST KEY-----", ...lines, "-----END TEST KEY-----"].join("\n");
		const cases: (readonly [string, number])[] = [[`  ${lines[1]}\r\n${lines[2]}\n`, 1]];
		for (let pad = 0; pad < 8; pad++) {
			const unit = `${secret}\n${"p".repeat(pad)}\n`;
			cases.push([unit, Math.ceil((64 * 1024) / unit.length) + 1]);
		}
		for (const [stderr, repeat] of cases) {
			const connection = connectTo("fail", stderr, { repeat, env: { MCP_KEY: secret } });
			await assert.rejects(connection.getClient(), /failed to connect/);
			const error = connection.error ?? "";
			assert.match(error, /\[redacted\]/);
			for (const line of lines) {
				for (let start = 0; start + 12 <= line.length; start++) {
					const fragment = line.slice(start, start + 12);
					assert.equal(error.includes(fragment), false, `the error shows ${JSON.stringify(fragment)}`);
				}
			}
		}
	});
});
