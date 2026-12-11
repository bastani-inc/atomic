### Changed

- Folded notices for resumed subagents name each subagent and what woke it, such as `▸ builder-6cdcd805-1 resumed — message from build-bot`, instead of `▸ 2 resumed — latest: builder runs again as task-1-0-2041`. Their task IDs are in the expanded view, and other folded notices drop the `N agent updates` and `latest:` words. Notices name a subagent by its Intercom name without the `subagent-` prefix, such as `builder-6cdcd805-1`, instead of `subagent-builder-…-1` ([#8151](https://github.com/bastani-inc/atomic/pull/8151)).
