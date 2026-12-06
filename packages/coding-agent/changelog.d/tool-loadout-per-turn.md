### Changed

- Preparing the tools before each request costs less per turn: comparing each tool's declaration with the transcript no longer copies its schemas, and codemode reuses a nested tool's rendered description while the tool's name, description, schemas and guidelines are unchanged ([#7273](https://github.com/bastani-inc/atomic/pull/7273)).
