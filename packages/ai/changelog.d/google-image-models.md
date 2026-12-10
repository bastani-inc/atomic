### Added

- `googleImagesProvider()` serves Google's Nano Banana image models over the Gemini Interactions API with `store: false`. It shares the `google` API key. `GoogleImagesOptions` maps `size`, `outputFormat`, `background`, and `complexity` to Google's fields within each model's limits. Other options fail with `ImageGenerationConfigError` before the request is sent ([#8124](https://github.com/bastani-inc/atomic/pull/8124)).

### Changed

- The `quota-exceeded` image error hint no longer names OpenAI, because other providers return it too ([#8124](https://github.com/bastani-inc/atomic/pull/8124)).

### Security

- Requests that send the Gemini API key in `x-goog-api-key` no longer follow redirects. This applies to Gemini Decisions and Gemini Images. Fetch removes only `authorization` on a cross-origin redirect, so a redirect could otherwise send the key to another origin ([#8124](https://github.com/bastani-inc/atomic/pull/8124)).
