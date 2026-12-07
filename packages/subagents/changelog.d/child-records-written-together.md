### Fixed

- A main session running many subagents saves its record of each subagent within about one write of a change, not up to half a minute later behind every earlier record: the records that a busy session observes while it writes are saved together in its next write. Before, an Atomic engine stopped in that window lost the record of subagents it had just launched, so they were never resumed after the restart ([#7728](https://github.com/bastani-inc/atomic/pull/7728))
