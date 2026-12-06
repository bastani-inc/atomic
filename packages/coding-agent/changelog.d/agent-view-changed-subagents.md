### Changed

- With many subagents running, a change to the task list makes the engine check only the subagents it can affect, instead of every subagent, before telling the host that one stopped, ended or was cleared ([#7333](https://github.com/bastani-inc/atomic/pull/7333)).
