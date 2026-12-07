### Fixed

- A background subagent released while it waits on `contact_supervisor` or an Intercom `ask` now stays released until its answer, the question's deadline, another message or a `resume` arrives. Before, the end of its session at release came back as the error `intercom initialization was invalidated by session shutdown`, which woke it at once as a new task and could leave its question unanswered ([#7373](https://github.com/bastani-inc/atomic/issues/7373)).
