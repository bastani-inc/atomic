import { observationWaitSchema, type WaitPolicy } from "@bastani/atomic";
import { Type } from "@bastani/atomic-ai";

/** #4751: an `ask`'s `wait`, with bash's field names and semantics. */
export const askWaitSchema = Type.Unsafe<WaitPolicy>({
	...observationWaitSchema,
	description: `For 'ask'. ${observationWaitSchema.description} The ask stays pending after a yield and its reply arrives later as a message.`,
});

export const askIdSchema = Type.String({
	description: "For 'cancel': the id (or a unique prefix) of one of your pending asks, as 'ask' or 'pending' reported it",
});

/** What the tool description says about `ask`, shared by the lightweight and loaded registrations. */
export const ASK_DESCRIPTION = `\`ask\` never blocks you: it returns once the question is delivered, with an ask id and whether the recipient is
idle or busy. Its \`wait\` object works like bash's \`wait\` parameter: omitted waits up to the automatic yield,
\`{ kind: "foreground", budgetMs }\` up to the budget, and \`{ kind: "background" }\` not at all. Intercom has no
action "wait" and no top-level budgetMs or timeout. A reply that comes within the wait is returned inline;
otherwise the ask stays pending with no expiry and its reply arrives later as a message starting
"Reply to your ask <id> from <name>", which starts a turn when you are idle or arrives after your current tool call.
A refusal or a recipient that ended arrives the same way as a failed-ask message. Do not re-ask while one is pending.`;

export const ASK_USAGE = `  intercom({ action: "ask", to: "session-name", message: "..." })   → Ask; reply inline if quick, else later as a message
  intercom({ action: "ask", to: "session-name", message: "...", wait: { kind: "background" } }) → Ask without waiting
  intercom({ action: "cancel", askId: "..." })                       → Cancel one of your pending asks
  intercom({ action: "cancel", replyTo: "..." })                     → Close an ask sent to you without replying`;

export const ASK_PROMPT_SNIPPET =
	'`ask` does not block: a reply that misses the wait arrives later as a message ("Reply to your ask <id> from <name>").';
