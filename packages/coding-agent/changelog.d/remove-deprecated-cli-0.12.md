### Breaking Changes

- Atomic no longer reads five old settings names. If a file keeps an old name, Atomic ignores that key, as it ignores any unknown key. Use the current names: `steeringMode` replaces `queueMode`, and `transport` replaces the `websockets` boolean. `retry.provider.maxRetryDelayMs` replaces `retry.maxDelayMs`, and `decisionModel` replaces `routerModel`. The `skills` list and the top-level `enableSkillCommands` replace the `skills` object ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
  ```json
  {
    "steeringMode": "one-at-a-time",
    "transport": "websocket",
    "skills": ["~/my-skills"],
    "enableSkillCommands": true,
    "retry": { "provider": { "maxRetryDelayMs": 30000 } },
    "decisionModel": "openai/gpt-6.1-sol"
  }
  ```
- Atomic no longer shows a notice for settings that earlier releases removed. Startup also no longer deletes these settings from the settings files. This applies to `modelRouting`, and to `taskNeeds` and `modelConstraints` in `subagents.agentOverrides`. It also applies to the 0.10 `snapshots.enabled` key, to `resume.setupCommand`, and to the `snapshots.*` keys that 0.11.0 removed. To enable worktree snapshots, run `atomic snapshots on` ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
  ```bash
  atomic snapshots on --storage s3://my-bucket/snapshots
  ```
- The text and `--json` output of `atomic snapshots status` no longer list the removed settings. `atomic snapshots on` and `atomic snapshots off` keep a `snapshots.enabled` key in the file. The SDK no longer has `SnapshotStatusReport.removedSettings` or the `SnapshotRemovedSettingNotice` type. If your code reads `removedSettings`, remove that code ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
  ```typescript
  const report = await snapshotStatus({ cwd });
  console.log(report.on, report.active); // report.removedSettings is gone
  ```
- Startup no longer migrates files from older layouts. Use the current action names in `keybindings.json`. Keep prompt templates in `prompts/`, not in `commands/`. Keep extensions in `extensions/`, because Atomic no longer shows a startup screen about `hooks/` and `tools/` folders. Atomic also no longer moves fd and rg from `tools/` to `bin/` ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
  ```json
  { "tui.editor.cursorUp": ["up", "alt+k"] }
  ```
- Keep credentials in `auth.json`, because Atomic does not read `oauth.json` or `apiKeys` in `settings.json`. In `auth.json` and `models.json`, write an environment variable name with the `$` prefix. Atomic no longer moves sessions from the agent directory into `sessions/`. The SDK no longer has `InteractiveModeOptions.migratedProviders` ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
  ```json
  { "anthropic": { "type": "api_key", "key": "$ANTHROPIC_API_KEY" } }
  ```
- `atomic` no longer names the replacement when you use one of the removed flags `--snapshots-storage`, `--snapshots-credential-file`, `--snapshots-base-storage`, `--snapshots-base-credential-file`, and `--snapshots-chain`. The run stops with `Unknown option` before Atomic opens a store or reads an `@file`. To set these values for one run, use the `ATOMIC_SNAPSHOTS_*` environment variables ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
  ```bash
  ATOMIC_SNAPSHOTS_STORAGE=s3://my-bucket/snapshots ATOMIC_SNAPSHOTS_CHAIN=main atomic
  ```
- The subagent tool no longer accepts `runId`, `sessionDir`, `share`, `taskNeeds`, or `modelConstraints`. If a call sends one of these parameters at the top level, the tool refuses the call. In a `tasks` entry, the tool ignores `taskNeeds` and `modelConstraints`, as it ignores any unknown field. Use `id` instead of `runId`. Remove the other parameters ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
  ```typescript
  subagent({ action: "status", id: "a1b2c3d4:0" }); // was { action: "status", runId: "a1b2c3d4:0" }
  ```
- Subagent `config.json` no longer reads `defaultSessionDir`. Atomic no longer shows a notice for `taskNeeds` or `modelConstraints` in agent files and saved overrides. A subagent keeps its session in the storage of the session that started it, as before. Remove `defaultSessionDir` from `config.json` ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
  ```json
  { "parallel": { "concurrency": 4 } }
  ```

### Changed

- Startup does less work. It no longer runs the old layout and settings migrations that 0.12.0 removes. It also no longer reads or writes `shown-notices.json` in the agent directory. That file recorded the removed-setting notices that Atomic already showed ([#8040](https://github.com/bastani-inc/atomic/pull/8040))
