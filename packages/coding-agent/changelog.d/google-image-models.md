### Added

- Generate and edit images with Google's Nano Banana models. Call `google-images` models from codemode `models.generateImages()` or `ctx.modelRegistry.generateImages()` with your Gemini API key. Six models are available, from `gemini-nano-banana-3` to `gemini-2.5-flash-image`. Each model accepts `size`, `outputFormat`, `background`, and `complexity` within its own limits, and Atomic refuses an unsupported option before it sends the request ([#8124](https://github.com/bastani-inc/atomic/pull/8124)).
