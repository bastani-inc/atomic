### Fixed

- `atomic -p` and `atomic --mode json` no longer start a turn for a message, task notice or task heartbeat that arrives after the run has finished its prompts: a saved session records it. A turn that such a message started a moment earlier, even one still being prepared, ends before the answer is printed, and an interrupt that was still on its way starts nothing. `atomic -p` prints the reply to your prompts, not the reply of a turn that such a message started on its own; `--mode json` streams that turn too and exits `1` when the last message it streamed is a model error.
