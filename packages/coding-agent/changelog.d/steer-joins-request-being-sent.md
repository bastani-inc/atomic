### Fixed

- A steer typed while a request is being prepared and saved, after its context was built and before it is sent, now goes in that request instead of the next one. Preparing a request took 0.02 to 1.4 seconds with 200 subagents, so a steer typed in that time missed the tool boundary it was typed for ([#7338](https://github.com/bastani-inc/atomic/pull/7338))
