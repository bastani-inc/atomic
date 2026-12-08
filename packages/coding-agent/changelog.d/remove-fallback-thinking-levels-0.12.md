### Breaking Changes

- Atomic no longer reads `fallbackThinkingLevels` in agent files or in `subagents.agentOverrides`. If an agent file still has the field, Atomic does not load that agent and records a diagnostic. If a settings override still has the field, the settings fail to load with an error. Both messages name the replacement. Write the level of each fallback on its `fallbackModels` entry. An entry that already has a level keeps it ([#8054](https://github.com/bastani-inc/atomic/pull/8054)):
  ```diff
  -fallbackModels: openai/gpt-5, anthropic/claude-haiku-4-5
  -fallbackThinkingLevels: high, low
  +fallbackModels: openai/gpt-5:high, anthropic/claude-haiku-4-5:low
  ```

### Changed

- The `thinking` field of agent files and overrides is no longer marked as deprecated. It sets the level when an agent has no `model`, or when `model` is `auto`. A model string cannot express these cases ([#8054](https://github.com/bastani-inc/atomic/pull/8054)).
