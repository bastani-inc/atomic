### Fixed

- On Node.js 24.24.0 and 26.15.0, Amazon Bedrock requests through an `https://` proxy, and requests to an HTTPS endpoint through a proxy tunnel, no longer fail at random with `socket hang up (ECONNRESET)` when the event loop is busy. The proxy agents now give the request a TLS connection only after its handshake finishes ([#8133](https://github.com/bastani-inc/atomic/pull/8133)).
