### Breaking Changes

- TypeScript SDK only, with no runtime change: `createBashToolDefinition`, `createPowerShellToolDefinition`, and `createEditToolDefinition` now return a `ToolDefinition` whose render state type is `unknown`. The old type described renderers these definitions never used, so fields such as `context.state.startedAt` were always `undefined`. If your own `renderCall` or `renderResult` keeps state, declare its type and pass it as `ToolDefinition`'s third type argument. See [Render state of built-in tool definitions](/sdk/reference#render-state-of-built-in-tool-definitions) ([#7340](https://github.com/bastani-inc/atomic/pull/7340)):
  ```typescript
  interface BashRenderState {
    startedAt?: number;
  }
  const builtin = createBashToolDefinition(process.cwd());
  const bash: ToolDefinition<typeof builtin.parameters, BashToolDetails | undefined, BashRenderState> = {
    ...builtin,
    renderCall(_args, theme, context) {
      context.state.startedAt ??= Date.now();
      return new Text(theme.fg("toolTitle", "bash"), 0, 0);
    },
  };
  ```
