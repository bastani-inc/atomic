### Changed

- An OpenAI Chat Completions request given a conversation's request body encoding (an internal stream option) sends the same body, but reuses the previous request's encoding of each message that has not changed, instead of serializing the whole conversation again, and hands the SDK the body's bytes so fetch does not encode it as text again ([#7295](https://github.com/bastani-inc/atomic/pull/7295)).
