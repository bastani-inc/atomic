### Added

- Subagents can delegate up to three layers below the main chat by default. Set `subagents.maxDepth` to `1` to turn nesting off. Each chat keeps its starting limit. Older chats keep one level. When you resume a stopped subagent from another open chat in the same workspace, the new run sends its updates to your chat.
