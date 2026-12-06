### Changed

- With many subagents working, tool rows in the main chat that are out of view no longer make the engine render them again every second: a row out of view is measured from its last frame, and asks the engine for a new one when it is drawn ([#7320](https://github.com/bastani-inc/atomic/pull/7320)).
