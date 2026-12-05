# Visible peer sessions and workflow examples

## Spawn a visible peer session (`cmux`, `tmux`, or `psmux`)

Spawn a new visible `atomic` session only when all of these hold:

- No existing Intercom-connected session fits the need.
- The user benefits from watching a long-lived side-by-side conversation.
- The peer runs in the same codebase or an intentional reference codebase.
- `cmux` is installed, or `tmux` / `psmux` (Windows tmux equivalent) is available as a fallback.

Skip this path for unrelated repositories, trivial questions, or work that fits cleanly in the current session.

### Preferred: `cmux` split

Prefer `cmux new-split right` over new surfaces or workspaces so both sessions stay visible side by side. Its `--command` option types the command and Enter into the new split's shell:

```bash
cmux new-split right --command 'cd /path/to/repo && atomic'
```

### Fallback: isolated `tmux` session

Use a private socket so the spawned peer stays isolated and easy to observe:

```bash
SOCKET_DIR=${TMPDIR:-/tmp}/atomic-tmux-sockets
mkdir -p "$SOCKET_DIR"
SOCKET="$SOCKET_DIR/atomic.sock"
SESSION=atomic-worker
tmux -S "$SOCKET" new -d -s "$SESSION" -c "/path/to/repo" 'atomic'
```

Tell the user how to attach: `tmux -S "$SOCKET" attach -t "$SESSION"`. Name each session with `/name <role>` (for example `/name worker` or `/name reference-auth`) before sending messages.

## Worked examples

### Research → implementation handoff

Send the finding with the code it refers to as a snippet attachment:

```typescript
intercom({
  action: "send",
  to: "impl-session",
  message: "Found the bug in validateUser(): missing null check before reading user.email.",
  attachments: [{
    type: "snippet",
    name: "validate.ts",
    language: "typescript",
    content: "function validateUser(user: User | null) {\n  return user.email?.includes(\"@\");\n}"
  }]
})
```

### Parallel fan-out without waiting

Ask several peers at once and keep working while they answer:

```typescript
intercom({ action: "ask", to: "architect", message: "Review the API contract", wait: { kind: "background" } });
intercom({ action: "ask", to: "qa", message: "Review edge-case coverage", wait: { kind: "background" } });
// Replies arrive independently as "Reply to your ask <id> from <name>" messages.
```

### Pair debugging with reply hint

End the message with the call the peer should use to answer:

```typescript
intercom({
  action: "send",
  to: "worker",
  message: "Found the issue in auth.ts:142. Use getUserById() instead of getUser().\n\nReply with: intercom({ action: \"reply\", message: \"...\" })"
})
```
