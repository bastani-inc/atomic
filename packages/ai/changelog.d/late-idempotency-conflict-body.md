### Fixed

- For a model with `compat.sendIdempotencyKey`, the OpenAI Completions and Responses adapters treat an HTTP 409 whose error body came too late to read as an idempotency conflict: they don't retry it, and its `provider_response_failure` diagnostic carries `errorCode: "idempotency_conflict"` with `errorCodeInferred: true`, since the code comes from the status and the key rather than from the body. A 409 whose body was read is handled by what the body says, as before ([#6794](https://github.com/bastani-inc/atomic/issues/6794)).
