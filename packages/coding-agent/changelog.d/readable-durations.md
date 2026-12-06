### Changed

- Rate-limit and timeout errors say how long in words. A rate limit over the retry limit now reads `The 5d 11h wait exceeds the configured 1 minute retry limit.` instead of `The 469366s wait exceeds the configured 60s retry limit.`, and a shorter one says `try again in 45 seconds`. The same applies to provider cooldowns, provider admission timeouts and Hugging Face rate limits ([#7467](https://github.com/bastani-inc/atomic/issues/7467)).
