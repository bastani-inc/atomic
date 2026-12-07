### Fixed

- On Windows, when `diskpart` leaves a restored or forked copy's VHDX log in place, Atomic waits the 15 seconds Microsoft asks between `diskpart` scripts and plays it back once more before refusing. A refusal now quotes what `diskpart` said after its version banner, and a copy a stopped or non-elevated command moved aside is put back or removed instead of left behind ([#7820](https://github.com/bastani-inc/atomic/pull/7820)).
