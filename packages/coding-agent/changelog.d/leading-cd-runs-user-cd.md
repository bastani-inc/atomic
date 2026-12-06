### Fixed

- A `bash` or `powershell` tool command that starts with `cd DIR &&` now runs your own `cd` when your startup files define one as an alias or function, as your terminal does. For example, nvm's `alias cd='cdnvm'` switches Node to the version in `DIR/.nvmrc`. Before, Atomic ran the rest of the command in `DIR` without calling your `cd` ([#7353](https://github.com/bastani-inc/atomic/pull/7353))
