### Fixed

- Event-loop stall reports (`ATOMIC_EVENT_LOOP_BLOCK_MS`) on a busy machine no longer show a few samples of the code that ran just after a stall in that stall's stacks. The monitor mapped the CPU profile's timestamps to wall time from the moment it asked the profiler to start, so a main thread delayed before the profiler started moved every sample later by that delay. On Linux and Windows it now maps them through the monotonic clock the profiler and the process share. On macOS, where those two clocks drift apart while the machine sleeps, it keeps mapping them from the start
