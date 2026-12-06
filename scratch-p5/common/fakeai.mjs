// fakeai.mjs PORT LOGFILE : OpenAI-compatible streaming chat server for CLI/RPC turns.
// A user turn gets one `write` tool call (p5-turn-<n>.txt, relative to the session cwd), the tool result gets "done".
import http from "node:http";
import { appendFileSync } from "node:fs";

const port = Number(process.argv[2] || 18999);
const log = process.argv[3] || "fakeai.log";
let n = 0;
http
	.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			let j = {};
			try {
				j = JSON.parse(body);
			} catch {}
			const tools = (j.tools || []).map((t) => t.function?.name);
			const msgs = j.messages || [];
			const last = msgs[msgs.length - 1] || {};
			appendFileSync(log, `${new Date().toISOString()} ${req.method} ${req.url} tools=${tools.length} last=${last.role}\n`);
			if (req.method === "GET") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ object: "list", data: [{ id: "m1", object: "model" }] }));
				return;
			}
			const id = "chatcmpl-p5";
			const created = Math.floor(Date.now() / 1000);
			res.writeHead(200, { "content-type": "text/event-stream" });
			const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
			const chunk = (delta, finish) => send({ id, object: "chat.completion.chunk", created, model: "m1", choices: [{ index: 0, delta, finish_reason: finish }] });
			if (tools.includes("write") && last.role === "user") {
				n += 1;
				const text = typeof last.content === "string" ? last.content : (last.content || []).map((c) => c.text || "").join(" ");
				const m = /WRITE (\S+) (.+)/.exec(text);
				const args = m ? JSON.stringify({ path: m[1], content: `${m[2].trim()}\n` }) : JSON.stringify({ path: `p5-turn-${process.pid}-${n}.txt`, content: `turn ${n} ${new Date().toISOString()}\n` });
				chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name: "write", arguments: args } }] }, null);
				chunk({}, "tool_calls");
			} else {
				chunk({ role: "assistant", content: `done ${n}` }, null);
				chunk({}, "stop");
			}
			send({ id, object: "chat.completion.chunk", created, model: "m1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
			res.write("data: [DONE]\n\n");
			res.end();
		});
	})
	.listen(port, "127.0.0.1", () => appendFileSync(log, `listening ${port}\n`));
