### Fixed

- For a model with `compat.sendIdempotencyKey`, the OpenAI Completions and Responses adapters treat an HTTP 409 whose error body came too late to read, or was cut short, as an idempotency conflict: they don't retry it, and its `provider_response_failure` diagnostic carries `errorCode: "idempotency_conflict"`, as for a body that names that code. A 409 whose body names another error is unchanged ([#6794](https://github.com/bastani-inc/atomic/issues/6794)).
