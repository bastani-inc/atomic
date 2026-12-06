### Added

- `Component.renderOffscreen?(width)` gives the rows a `WindowedContainer` measures a component with while it is out of view, without asking for new content. The background sweep uses it when a child has it; a child in view is always drawn with `render()` ([#7320](https://github.com/bastani-inc/atomic/pull/7320)).
