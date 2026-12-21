### Changed

- The bundled `tmux` skill's prompt check filters captured pane output with `grep -E` instead of `rg`, so it works where ripgrep isn't installed.
