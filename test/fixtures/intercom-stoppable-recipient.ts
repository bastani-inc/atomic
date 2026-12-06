/**
 * An Intercom recipient in its own process, which a test can stop and continue as an engine whose main thread is
 * blocked (#7111). Usage: `<jiti> intercom-stoppable-recipient.ts <name>`. Prints `{ "ready": <session id> }` once
 * registered, then `{ "arrived": <message id>, "text": <text> }` for each message it receives, which it then
 * acknowledges as received at once. It saves nothing.
 */
import { IntercomClient } from "../../packages/intercom/broker/client.js";
import type { Message, SessionInfo } from "../../packages/intercom/types.js";

const [name] = process.argv.slice(2) as [string];
const client = new IntercomClient(`${name}-home`, { acknowledgesReceipt: true });
client.on("error", () => {});
client.on("message", (_from: SessionInfo, message: Message) => {
	process.stdout.write(`${JSON.stringify({ arrived: message.id, text: message.content.text })}\n`);
	client.acknowledgeReceived(message.id);
});
await client.connect({ cwd: "/tmp/stoppable-recipient", model: "test", pid: process.pid, startedAt: 1, lastActivity: 1, name });
process.stdout.write(`${JSON.stringify({ ready: client.sessionId })}\n`);
setInterval(() => {}, 60_000);
