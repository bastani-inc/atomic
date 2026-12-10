### Fixed

- On Node.js 24.24.0 and 26.15.0, Amazon Bedrock requests through a proxy no longer fail at random with `socket hang up (ECONNRESET)` when Atomic is busy ([#8133](https://github.com/bastani-inc/atomic/pull/8133)).
