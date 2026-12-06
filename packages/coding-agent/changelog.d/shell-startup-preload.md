### Changed

- Your shell's startup files now start loading during the first model turn that runs for a quarter of a second, so they usually load while the model answers. The model's first command waits only for what is left of the load, instead of all of it. What commands get from the files is unchanged ([#7357](https://github.com/bastani-inc/atomic/pull/7357))
