### Fixed

- With many subagents searching session history at once, searches no longer all slow down together until each runs out of time. An Atomic process now runs at most 8 history searches at once. A later search waits for an earlier one to end and then starts, in the order they came, and its 2-minute limit starts when it starts. Its tool call moves to the background after its wait, as any slow call does. History reads don't wait for searches ([#7111](https://github.com/bastani-inc/atomic/issues/7111)).
