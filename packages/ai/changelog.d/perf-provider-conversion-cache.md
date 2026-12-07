### Fixed

- Provider message conversion in `openai-completions`, `anthropic-messages`, and `openai-responses` now reuses immutable converted prefix chunks across turns and forked subagent sessions instead of re-transforming and re-converting unchanged history on every request, while keeping cache-control placement copy-on-write and isolating mutating `onPayload` / `before_provider_request` hooks
