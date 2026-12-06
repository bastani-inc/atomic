### Fixed

- Temporary subagent worktrees no longer ask the `origin` remote for its default branch on every launch. Atomic reads it from `origin/HEAD` as before; when that isn't set, it asks the remote once per repository while it runs and keeps the answer, and a remote it couldn't reach is asked again on the next launch. A repository without an `origin` remote no longer starts a remote query at all: `git remote show origin` used to read `origin` as a local path there.
