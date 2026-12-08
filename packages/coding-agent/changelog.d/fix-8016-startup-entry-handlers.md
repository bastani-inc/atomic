### Fixed

- An uncaught exception or unhandled promise rejection while an interactive `atomic` starts, before the early editor shows, is now reported the way a failed startup is: redacted, with exit status 1, instead of by the runtime ([#8016](https://github.com/bastani-inc/atomic/issues/8016))
