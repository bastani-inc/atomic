### Added

- `googleImagesProvider()` serves Google's Nano Banana image models over the Gemini Interactions API with `store: false`, sharing the `google` API key. `GoogleImagesOptions` maps `size`, `outputFormat`, `background`, and `complexity` to Google's fields; other options fail with `ImageGenerationConfigError` before anything is sent, and safety blocks return `ImageModerationBlockedError` ([#8124](https://github.com/bastani-inc/atomic/pull/8124)).

### Changed

- The `quota-exceeded` image error hint no longer names OpenAI, since other providers return it too ([#8124](https://github.com/bastani-inc/atomic/pull/8124)).
