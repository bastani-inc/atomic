### Fixed

- On Windows, when `diskpart` leaves a restored or forked copy's VHDX log in place, Atomic waits the 15 seconds Microsoft asks between `diskpart` scripts and plays it back once more before refusing, if Windows still says the copy is detached and its disk identity is unchanged. A refusal now quotes what `diskpart` said after its version banner. A copy that a stopped or non-elevated command moved aside is put back or removed, unless Windows says it may still be attached; then the refusal says where it is ([#7820](https://github.com/bastani-inc/atomic/pull/7820)).
