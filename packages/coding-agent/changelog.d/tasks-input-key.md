### Changed

- In `/tasks`, press `i` to type a line into an interactive (`pty: true`) shell. `app.tasks.input` now has `i` as its default key, and a pty shell's detail page lists it as `i input` in its keys and `?` help. A shell run without `pty: true` takes no input, so its detail doesn't offer it.
