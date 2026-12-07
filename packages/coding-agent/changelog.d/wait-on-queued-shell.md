### Fixed

- A `wait` on a shell command that still waits for a free command slot now reads "queued for a command slot" in the chat, instead of "still running" with the model's own sentence shown as the command's output ([#7396](https://github.com/bastani-inc/atomic/pull/7396)).
