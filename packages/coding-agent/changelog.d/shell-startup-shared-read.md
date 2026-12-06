### Changed

- Sessions that start together, such as a large fan-out of subagents, now share one read of your bash or zsh startup files instead of each starting your shell. With oh-my-bash, nvm and bash-completion, 200 sessions that started at once each waited about 2 seconds for their shells; sharing one read, all were ready in about half a second. A change to a startup file still reaches the next session right away, and a change to a file it sources can take up to 30 seconds. See [Sessions that start together](https://docs.bastani.ai/shell-aliases#sessions-that-start-together)
