### Added

- `googleImagesProvider()` serves Google's Nano Banana image models over the Gemini Interactions API with `store: false`, sharing the `google` API key. `GoogleImagesOptions` maps `size`, `outputFormat`, `background`, and `complexity` to Google's fields; other options fail with `ImageGenerationConfigError` before anything is sent, and safety blocks return `ImageModerationBlockedError`.

### Changed

- The `quota-exceeded` image error hint no longer names OpenAI, since other providers return it too.
