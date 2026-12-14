### Breaking Changes

- Subagents now contact their parent through `intercom({ action: "supervisor", reason, ... })` instead of `contact_supervisor`. Call the action directly, not through codemode. It still selects the immediate parent automatically, including across groups. Resuming an older session keeps past calls and replies without advertising the retired tool.
