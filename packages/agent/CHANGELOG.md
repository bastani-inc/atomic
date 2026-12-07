# Changelog

This package is Atomic's fork of `@earendil-works/pi-agent-core`. Its history up to the fork point, pi `v1.5.2`, lives in [earendil-works/pi](https://github.com/earendil-works/pi/blob/v1.5.2/packages/agent/CHANGELOG.md).

## [Unreleased]

## [0.11.0] - 2026-12-07

### Added

- After 25 identical failed calls in a row (same tool, arguments and error, with no other tool result or user message between them), the loop ends the run once that response's tool calls finish, even when its other calls succeed or `finishTurn` asks to continue, and the failed result's line says the agent stopped and what to change. The loop still handles the 25th call normally, so a poll that succeeds on its 25th try isn't stopped
- When the model repeats a tool call that already failed (same tool, same arguments as sorted-key JSON, same error text) within the transcript's latest 64 tool results, the loop adds one line to the end of the failed result: "This exact call failed the same way N times." followed by what to do. A call whose arguments `prepareArguments` or schema validation rejected is told not to repeat the call unchanged, and from the fifth identical failure that it was not run. Any other failure is told to repeat the call unchanged only if something it depends on has changed. Every call is still prepared, validated and run as before. `afterToolCall` sees the result without the line; `tool_execution_end` and the tool result message include it
- `redactErrorText` (an `AgentOptions` field and an `Agent` property) rewrites the error text of an assistant message, its `errorMessage` and the error messages, stacks, and text details of its `diagnostics`, before the agent's state takes the message and before any listener sees it. `Agent.redactReplyErrorText(message)` applies it to one reply. `@bastani/atomic` uses them to remove credentials a provider repeats in an error ([#7062](https://github.com/bastani-inc/atomic/pull/7062))
- `queuedBatchLimit` (an `AgentOptions` field and an `Agent` property) caps how many queued messages of one batch a turn takes, at its boundary and while its request is prepared; the rest of the batch waits for the turns after it, in order. Without it, a turn takes the whole batch as before ([#7669](https://github.com/bastani-inc/atomic/pull/7669))
- `followUpAfterSteeredTurns` (an `AgentOptions` field and an `Agent` property): after this many turns that queued steering started while a follow-up waited, the next turn boundary delivers the queued follow-ups before more steering, unless a prioritized steering message is queued. Without it, a follow-up waits until the run would stop, as before ([#7669](https://github.com/bastani-inc/atomic/pull/7669))
- `queuedMessageBatch` (an `AgentOptions` field and an `Agent` property) names the batch a queued message belongs to. A one-at-a-time steering or follow-up queue delivers the message at its head together with the queued messages right after it from the same batch, so a batch queued at once costs one turn; messages without a batch are delivered one at a time as before ([#7259](https://github.com/bastani-inc/atomic/pull/7259))
- `AgentLoopConfig.getSteeringMessagesBeforeRequest` takes steering messages queued after a request's context was built, just before it is sent: they join that request, and `prepareRequest` runs again for it with `again: true`, at most 3 times per request. An `Agent` takes every such steer in `"all"` steering mode, and in one-at-a-time mode one when the boundary took no message; steering the boundary held back waits for the next one, as before ([#7338](https://github.com/bastani-inc/atomic/pull/7338))

## [0.11.0-alpha.1] - 2026-12-07

### Added

- After 25 identical failed calls in a row (same tool, arguments and error, with no other tool result or user message between them), the loop ends the run once that response's tool calls finish, even when its other calls succeed or `finishTurn` asks to continue, and the failed result's line says the agent stopped and what to change. The loop still handles the 25th call normally, so a poll that succeeds on its 25th try isn't stopped
- When the model repeats a tool call that already failed (same tool, same arguments as sorted-key JSON, same error text) within the transcript's latest 64 tool results, the loop adds one line to the end of the failed result: "This exact call failed the same way N times." followed by what to do. A call whose arguments `prepareArguments` or schema validation rejected is told not to repeat the call unchanged, and from the fifth identical failure that it was not run. Any other failure is told to repeat the call unchanged only if something it depends on has changed. Every call is still prepared, validated and run as before. `afterToolCall` sees the result without the line; `tool_execution_end` and the tool result message include it
- `redactErrorText` (an `AgentOptions` field and an `Agent` property) rewrites the error text of an assistant message, its `errorMessage` and the error messages, stacks, and text details of its `diagnostics`, before the agent's state takes the message and before any listener sees it. `Agent.redactReplyErrorText(message)` applies it to one reply. `@bastani/atomic` uses them to remove credentials a provider repeats in an error ([#7062](https://github.com/bastani-inc/atomic/pull/7062))
- `queuedMessageBatch` (an `AgentOptions` field and an `Agent` property) names the batch a queued message belongs to. A one-at-a-time steering or follow-up queue delivers the message at its head together with the queued messages right after it from the same batch, so a batch queued at once costs one turn; messages without a batch are delivered one at a time as before ([#7259](https://github.com/bastani-inc/atomic/pull/7259))
- `AgentLoopConfig.getSteeringMessagesBeforeRequest` takes steering messages queued after a request's context was built, just before it is sent: they join that request, and `prepareRequest` runs again for it with `again: true`, at most 3 times per request. An `Agent` takes every such steer in `"all"` steering mode, and in one-at-a-time mode one when the boundary took no message; steering the boundary held back waits for the next one, as before ([#7338](https://github.com/bastani-inc/atomic/pull/7338))

## [0.10.26] - 2026-12-01

### Added

- `prioritizeQueuedMessage` (an `AgentOptions` field and an `Agent` property) delivers the queued messages it returns true for ahead of every other queued message, first in, first out among themselves: first in their own lane, and a queued priority follow-up holds other steering until it is delivered. Without it both lanes stay first in, first out. `Agent.peekSteeringMessages()` previews what a run's next steering poll takes ([#6967](https://github.com/bastani-inc/atomic/pull/6967))

## [0.10.26-alpha.1] - 2026-12-01

### Added

- `prioritizeQueuedMessage` (an `AgentOptions` field and an `Agent` property) delivers the queued messages it returns true for ahead of every other queued message, first in, first out among themselves: first in their own lane, and a queued priority follow-up holds other steering until it is delivered. Without it both lanes stay first in, first out. `Agent.peekSteeringMessages()` previews what a run's next steering poll takes ([#6967](https://github.com/bastani-inc/atomic/pull/6967))

## [0.10.11] - 2026-11-27

### Breaking Changes

- This package now needs Node.js 24.20.0 or newer, in the Node.js 24 LTS line (`engines.node` is `>=24.20.0`, up from `>=22.19.0`). Check with `node --version`, and upgrade from [nodejs.org](https://nodejs.org/en/download) or with `nvm install 24`, `fnm install 24`, or `mise use -g node@24`. Node.js releases before 24.15.0 bundle a SQLite version with a [bug that can corrupt](https://www.sqlite.org/wal.html#walresetbug) a database opened by a writer and a reader at once, and Node.js 24.17.0 through 24.19.0 reject valid certificates for IPv6 addresses ([nodejs/node#64145](https://github.com/nodejs/node/pull/64145)) ([#6579](https://github.com/bastani-inc/atomic/pull/6579)).

## [0.10.11-alpha.1] - 2026-11-25

### Breaking Changes

- This package now needs Node.js 24.20.0 or newer, in the Node.js 24 LTS line (`engines.node` is `>=24.20.0`, up from `>=22.19.0`). Check with `node --version`, and upgrade from [nodejs.org](https://nodejs.org/en/download) or with `nvm install 24`, `fnm install 24`, or `mise use -g node@24`. Node.js releases before 24.15.0 bundle a SQLite version with a [bug that can corrupt](https://www.sqlite.org/wal.html#walresetbug) a database opened by a writer and a reader at once, and Node.js 24.17.0 through 24.19.0 reject valid certificates for IPv6 addresses ([nodejs/node#64145](https://github.com/nodejs/node/pull/64145)) ([#6579](https://github.com/bastani-inc/atomic/pull/6579)).

## [0.10.4] - 2026-11-22

### Changed

- The package no longer includes declaration maps (`.d.ts.map`). They pointed at TypeScript sources that the package does not include, so editors could not follow them. The declarations themselves are unchanged.

## [0.10.4-alpha.1] - 2026-11-22

### Changed

- The package no longer includes declaration maps (`.d.ts.map`). They pointed at TypeScript sources that the package does not include, so editors could not follow them. The declarations themselves are unchanged.

## [0.10.3] - 2026-11-21

### Added

- `Agent.onQueuedMessagesTaken` is called with the steering or follow-up messages a run takes from its queue, as it takes them, before their `message_start`.

## [0.10.3-alpha.1] - 2026-11-21

### Added

- `Agent.onQueuedMessagesTaken` is called with the steering or follow-up messages a run takes from its queue, as it takes them, before their `message_start`.

## [0.10.2] - 2026-11-20

### Added

- Assistant messages record `requestedThinkingBudget`, the thinking budget in tokens the request's thinking level resolved to with the agent's `thinkingBudgets` ([#6092](https://github.com/bastani-inc/atomic/pull/6092)).
- `unknownToolMessage` on `Agent` and `AgentLoopConfig` sets the error a call to a tool the agent does not have returns, instead of `Tool <name> not found` ([#6093](https://github.com/bastani-inc/atomic/pull/6093)).

## [0.10.2-alpha.1] - 2026-11-20

### Added

- Assistant messages record `requestedThinkingBudget`, the thinking budget in tokens the request's thinking level resolved to with the agent's `thinkingBudgets` ([#6092](https://github.com/bastani-inc/atomic/pull/6092)).
- `unknownToolMessage` on `Agent` and `AgentLoopConfig` sets the error a call to a tool the agent does not have returns, instead of `Tool <name> not found` ([#6093](https://github.com/bastani-inc/atomic/pull/6093)).

## [0.9.89] - 2026-11-18

### Added

- `Agent.promptQueuedMessages()` starts a turn from the queued steering or follow-up messages whatever the transcript ends with, as `continue()` does after an assistant reply, and resolves `false` when nothing is queued

## [0.9.89-alpha.1] - 2026-11-18

### Added

- `Agent.promptQueuedMessages()` starts a turn from the queued steering or follow-up messages whatever the transcript ends with, as `continue()` does after an assistant reply, and resolves `false` when nothing is queued

## [0.9.88] - 2026-11-16

### Changed

- Forked `@earendil-works/pi-agent-core` 1.5.2 as `@bastani/atomic-agent-core`, published with every Atomic release at Atomic's version. Atomic's extension loader still resolves `@earendil-works/pi-agent-core` and `@mariozechner/pi-agent-core` imports to this package ([#5174](https://github.com/bastani-inc/atomic/issues/5174))
- Agent loops attribute requests to Atomic by default: `DEFAULT_AGENT_IDENTITY` uses `ATOMIC_ATTRIBUTION` instead of pi's attribution ([#5174](https://github.com/bastani-inc/atomic/issues/5174))

## [0.9.88-alpha.1] - 2026-11-16

### Changed

- Forked `@earendil-works/pi-agent-core` 1.5.2 as `@bastani/atomic-agent-core`, published with every Atomic release at Atomic's version. Atomic's extension loader still resolves `@earendil-works/pi-agent-core` and `@mariozechner/pi-agent-core` imports to this package ([#5174](https://github.com/bastani-inc/atomic/issues/5174))
- Agent loops attribute requests to Atomic by default: `DEFAULT_AGENT_IDENTITY` uses `ATOMIC_ATTRIBUTION` instead of pi's attribution ([#5174](https://github.com/bastani-inc/atomic/issues/5174))
