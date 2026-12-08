### Fixed

- Claude models on Amazon Bedrock no longer reject every request when a tool schema has a root `anyOf`, `oneOf`, or `allOf`. Bedrock gets the same tool schema as the Anthropic API, without the root union ([#8041](https://github.com/bastani-inc/atomic/issues/8041))
- The Anthropic API and Claude models on Bedrock no longer reject a strict tool with a root `anyOf`, `oneOf`, or `allOf`. They also accept a tool schema with a `$ref` into such a union. Atomic leaves the union and these references out of the schema that it sends. Local validation of tool arguments still uses the complete tool schema ([#8041](https://github.com/bastani-inc/atomic/issues/8041))
