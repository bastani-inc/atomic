### Changed

- Shell commands start faster when your startup files define many helper functions, such as git's Tab completion or a prompt framework's: functions whose names start with `_` that no alias and no function without a leading `_` calls by name are defined on their first call. With bash-completion and git's completion loaded, each command now loads 24 KB before it runs instead of 166 KB, about 1 ms instead of 5 ms. Until such a function is first called, `type` and `declare -f` show a short stub for it.
