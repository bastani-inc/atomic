### Fixed

- On Windows, synchronous work at the start of a console-close or sign-out shutdown no longer shifts the four-second emergency exit timer later; the timer now counts down to a fixed deadline from when Windows reported the close, and non-finite or negative elapsed values are clamped to zero.
