# Security Policy & Responsible Use

## Authorized Defensive Use Only

Flint is designed for **defensive source-code security auditing, vulnerability validation, and security research** on repositories and environments that you own or have explicit written authorization to test.

- **Never** run Flint against third-party systems or live production environments without authorization.
- **Follow coordinated disclosure**: when Flint uncovers previously unknown vulnerabilities in open-source projects, report them privately to the upstream maintainers before publishing exploit details or PoC artifacts.
- **Review outputs before sharing**: audit blackboards (`/audit`), reports (`REPORT.md`), and verification logs contain excerpts of target source code and reproduction commands.

## Flint's Sandbox & Isolation Security Model

Flint treats every audited repository (`/repo`) as **100% untrusted data**:

- **Zero untrusted repo config loading**: Flint never executes or auto-loads `AGENTS.md`, `CLAUDE.md`, hooks, skills, or git hooks from the target repository.
- **Virtual workspace & symlink containment**: All agents operate in a virtual namespace (`/repo`, `/audit`, `/work`, `/skills/<slug>`) with `fs.realpath()` symlink escape checks; host filesystem paths are scrubbed from Web API responses and diagnostics.
- **Credential boundary**: Model API keys stay exclusively in the host process. Tool subprocesses run with `--clearenv` (Linux `bwrap`) or inside isolated Docker containers (`--network none` by default during PoC execution and deterministic replay) with zero host credentials injected.
- **No silent host fallback**: If neither `bwrap` nor Docker is available, Flint fails closed unless the operator explicitly opts in via `--unsafe-host-bash`.
- **Controlled local fixes (`after_local_fixes`)**: `/repo` remains strictly read-only. Local patches for shadowed-vulnerability verification must pass four gates (confirmed upstream `MASKED_BY`, unified-diff file-scope & symlink lock, zero-tool independent Adversary diff audit, and clean-room offline replay).

## Reporting a Security Vulnerability in Flint

If you discover a sandbox escape, credential leak, symlink traversal, or other security vulnerability in **Flint itself**, please **do not** open a public issue.

1. Use **GitHub Private Vulnerability Reporting** (Security tab -> *Report a vulnerability*) on this repository, or contact the maintainers privately.
2. Include a concise description of the boundary violated, minimal reproduction steps, and affected commit SHA or version.
3. We aim to acknowledge reports promptly and coordinate a fix before public disclosure.
