### Changed

- Each OpenAI Chat Completions request of a session reuses the encoding of the messages the session's previous request already sent, so a long conversation costs the engine less per request. The request body is unchanged, byte for byte ([#7295](https://github.com/bastani-inc/atomic/pull/7295)).
