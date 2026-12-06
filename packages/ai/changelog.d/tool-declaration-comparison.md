### Changed

- `declarationsEqual()` compares two tools without copying their parameter schemas: it serializes each schema once per call, where it used to copy and serialize both. Its answers are unchanged ([#7273](https://github.com/bastani-inc/atomic/pull/7273)).
