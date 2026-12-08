### Breaking Changes

- Five old settings names are no longer read or rewritten on load. Use the current names: `queueMode` is `steeringMode`, the `websockets` boolean is `transport`, the `skills` object is the `skills` list plus top-level `enableSkillCommands`, `retry.maxDelayMs` is `retry.provider.maxRetryDelayMs`, and `routerModel` is `decisionModel`. A file that still uses an old name keeps it, and Atomic ignores it like any unknown key ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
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
- Settings that earlier releases removed are now ignored without a notice, and startup no longer rewrites a settings file to delete them. This covers `modelRouting`, `taskNeeds` and `modelConstraints` in `subagents.agentOverrides`, the 0.10 `snapshots.enabled` switch, `resume.setupCommand`, and the `snapshots.*` keys removed in 0.11.0. `atomic snapshots status` no longer lists them, in text or `--json`, and `atomic snapshots on` and `off` leave a `snapshots.enabled` key in place. In the SDK, `SnapshotStatusReport.removedSettings` and the `SnapshotRemovedSettingNotice` type are removed. To turn worktree snapshots on, write `snapshots.on` ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
  ```bash
  atomic snapshots on --storage s3://my-bucket/snapshots
  ```
- Startup no longer migrates files from older layouts. Keybindings use current action names only. Prompt templates are read from `prompts/`, not `commands/`. Extensions go in `extensions/`, so the startup screen that warned about `hooks/` and `tools/` folders is gone. Credentials are read from `auth.json`, not `oauth.json` or `apiKeys` in `settings.json`. A credential in `auth.json` or `models.json` that names an environment variable needs the `$` prefix. Atomic also no longer moves fd and rg from `tools/` to `bin/`, or moves sessions saved in the agent directory itself into `sessions/`. In the SDK, `InteractiveModeOptions.migratedProviders` is removed ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
  ```json
  { "anthropic": { "type": "api_key", "key": "$ANTHROPIC_API_KEY" } }
  ```
- `atomic --snapshots-storage`, `--snapshots-credential-file`, `--snapshots-base-storage`, `--snapshots-base-credential-file` and `--snapshots-chain` are now plain unknown options. They stop the run with `Unknown option` and no longer suggest the variable to use. Set the variable for one run ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
  ```bash
  ATOMIC_SNAPSHOTS_STORAGE=s3://my-bucket/snapshots ATOMIC_SNAPSHOTS_CHAIN=main atomic
  ```
- The subagent tool no longer takes `runId`, `sessionDir`, `share`, `taskNeeds` or `modelConstraints`. A call that passes one at the top level is refused, and in a `tasks` entry `taskNeeds` and `modelConstraints` are ignored like any unknown field. Pass `id` where you passed `runId`, and leave the others out. Subagent `config.json` no longer reads `defaultSessionDir`, and agent files and saved overrides that set `taskNeeds` or `modelConstraints` no longer get a notice. A subagent's session is kept in its launching session's storage, as before ([#8040](https://github.com/bastani-inc/atomic/pull/8040)):
  ```typescript
  subagent({ action: "status", id: "a1b2c3d4:0" }); // was { action: "status", runId: "a1b2c3d4:0" }
  ```

### Changed

- Startup does less work: it no longer runs the legacy layout and settings migrations removed in 0.12.0, and no longer reads or writes `shown-notices.json` in the agent directory, which recorded the removed-setting notices already shown ([#8040](https://github.com/bastani-inc/atomic/pull/8040))
