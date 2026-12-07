### Fixed

- A `setopt xtrace` or `setopt verbose` in your zsh startup files no longer stops Atomic from loading them: commands got none of your aliases, functions or `PATH` and a note said bash couldn't load what zsh defines. Commands now get everything else, without the tracing, as bash commands never get a `set -x` from `~/.bashrc`.
- An alias that would prompt is left out however its words are quoted, so `alias rm="r'm' -i"` or `alias rm='r\m -i'` no longer makes `rm` in a command silently remove nothing, as `alias rm='rm -i'` already didn't.
