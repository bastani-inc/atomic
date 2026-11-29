# Atomic

<!-- impeccable:product-schema 1 -->

## Users

Developers and engineering teams use Atomic to delegate coding work in a repository, follow what agents are doing, and review the results. The interactive interface is keyboard-first.

## Product Purpose

Atomic is a coding-agent runtime. It helps engineers carry work from investigation through implementation and verification, with a record they can inspect and resume.

## Positioning

Engineers can encode their process as explicit, checkable workflow graphs rather than relying on a single prompt to imply the process. Atomic supports delegated work, review steps, and recorded session history.

## Operating Context

Atomic runs in the terminal on macOS, Linux, and Windows, including WSL. Engineers start in a repository and can run a foreground session or delegate long-running tasks. The [documentation site](packages/coding-agent/docs/index.md) covers onboarding, guides, and reference material; its web design is separate from the [terminal design system](DESIGN.md).

## Capabilities and Constraints

Atomic can inspect and edit files, run commands, and delegate to subagents. Sessions can be resumed or branched. Project trust controls what project configuration loads automatically; it is not a sandbox.

## Brand Commitments

Reliable, minimal, and powerful. Use direct, precise language. Show what happened without filler or hype.

## Evidence on Hand

The [README](README.md) includes recordings of real sessions. The [quickstart](packages/coding-agent/docs/quickstart.md) shows installation, provider setup, and a first task.

## Product Principles

- **Make work verifiable.** Show what agents are doing, what needs attention, and what happened.
- **Keep the next action clear.** Make useful information easy to scan without crowding out the task.
- **Keep keyboard control primary.** Mouse support must not be the only way to interact.

## Accessibility & Inclusion

Make terminal states readable without color and respect `NO_COLOR`. Honor `ATOMIC_REDUCED_MOTION=1` for the working indicator.
