# Security policy

This policy is for security researchers and users reporting vulnerabilities in Atomic. It states which versions receive fixes, how to submit a private report, and what falls inside the security boundary.

## Supported versions

Security fixes apply to the latest released version of Atomic. Before reporting a vulnerability, confirm that you can reproduce it on the latest release. The following table lists version support:

| Version | Supported |
| --- | --- |
| Latest release | Yes |
| Older releases | No |

## Report a vulnerability

Don't report security vulnerabilities through public GitHub issues, discussions, or pull requests.

Use GitHub's [private vulnerability reporting form](https://github.com/bastani-inc/atomic/security/advisories/new) to submit a report confidentially. Include as much of the following information as possible:

- The affected Atomic version and platform.
- A description of the vulnerability and its potential impact.
- Reproducible steps or a minimal reproduction.
- Relevant logs, configuration, or screenshots with secrets removed.
- Any known mitigations or workarounds.

We acknowledge the report, investigate it, and provide status updates through the private advisory. Please allow time for a fix to be developed and released before publicly disclosing the vulnerability.

## Scope

Reports should demonstrate a security boundary violation, unauthorized access, or another concrete security impact. Atomic is a local coding agent that runs with the invoking user's permissions. Expected tool execution, access explicitly granted by the user, prompt injection from untrusted content without a privilege-boundary bypass, and behavior introduced by user-installed extensions or skills are generally outside the security boundary.

Thank you for helping keep Atomic and its users safe.
