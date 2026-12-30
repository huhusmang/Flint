<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg" />
  <img src="docs/assets/hero-light.svg" alt="Flint — Multi-Agent White-Box Security Audit & Verification Workbench" width="100%" />
</picture>

<br />

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-111111?style=flat-square)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-059669?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![Multi-Agent](https://img.shields.io/badge/Architecture-5--Role%20Multi--Agent-2563eb?style=flat-square)](#architecture)
[![Sandbox](https://img.shields.io/badge/Sandbox-bwrap%20%2B%20Offline%20Docker-d97706?style=flat-square)](SECURITY.md)
[![Tests](https://img.shields.io/badge/Tests-147%20Passing-059669?style=flat-square)](.github/workflows/ci.yml)

<p>
  <strong>English</strong> &nbsp;|&nbsp; <a href="README_ZH.md">简体中文</a>
</p>

<p>
  <a href="#flint-in-action">Demo</a> ·
  <a href="#how-flint-works">How It Works</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#benchmark-results">Benchmarks</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#cli-reference">CLI</a> ·
  <a href="#security-model">Security</a> ·
  <a href="#roadmap">Roadmap</a>
</p>

</div>

---

**Flint (燧石)** is a local-first, **reactive multi-agent workbench for white-box source-code security auditing and deterministic vulnerability verification**.

Point Flint at a raw repository and five specialized agents collaborate through a physically isolated blackboard — tracing attack surfaces, challenging candidates with a zero-history adversary from a different model family, cold-booting real target environments, and **independently replaying every `CONFIRMED` proof-of-concept inside a fresh offline Docker container with SHA-256 receipts.**

<details>
<summary><strong>Why "Flint"?</strong></summary>

Strike flint against steel and only real sparks survive. Static leads are easy to generate; in Flint, a hypothesis only becomes a `CONFIRMED` vulnerability after surviving independent adversarial review and a clean-room offline replay.

</details>

> [!WARNING]
> **Authorized defensive use only.** Flint executes real proof-of-concept exploits inside isolated sandboxes. Run it only against repositories and environments you own or have explicit written authorization to audit. See [SECURITY.md](SECURITY.md).

---

## Flint in Action

<div align="center">
  <img src="docs/assets/flint-workbench-demo-en.gif" alt="Flint Workbench Demo — Overview, Multi-Agent Topology, Three-Zone Blackboard, Findings Dossier, and Heterogeneous Role Routing" width="96%" />
</div>

<br />

<table>
  <tr>
    <td width="50%" align="center">
      <strong>Security Posture &amp; Coverage Overview</strong><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ui-overview-dark-en.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/ui-overview-light-en.png" />
        <img src="docs/assets/ui-overview-light-en.png" alt="Flint Overview Dashboard" width="100%" />
      </picture><br />
      <sub>Real-service vs. local proof breakdown, severity distribution, lossless token &amp; cache telemetry</sub>
    </td>
    <td width="50%" align="center">
      <strong>Reactive Multi-Agent Execution Topology</strong><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ui-live-map-dark-en.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/ui-live-map-light-en.png" />
        <img src="docs/assets/ui-live-map-light-en.png" alt="Flint Live Multi-Agent Execution Map" width="100%" />
      </picture><br />
      <sub>Lead → Investigators → Adversary → Verifier live graph with mid-run steer, queue, and interrupt</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <strong>Findings Dossier &amp; Clean-Room Replay Proof</strong><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ui-findings-dark-en.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/ui-findings-light-en.png" />
        <img src="docs/assets/ui-findings-light-en.png" alt="Flint Findings Dossier with Shadowed-Bug Proof and SHA-256 Replay Log" width="100%" />
      </picture><br />
      <sub>Observed impact, negative control, PoC &amp; patch SHA-256, independent Adversary diff review</sub>
    </td>
    <td width="50%" align="center">
      <strong>Three-Zone Blackboard Explorer</strong><br /><br />
      <img src="docs/assets/ui-live-board-dark-en.png" alt="Flint Live Three-Zone Blackboard" width="100%" /><br />
      <sub>Inspect immutable <code>claims/</code>, append-only <code>facts/</code>, private <code>notes/</code>, and <code>verified/</code> artifacts</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>Preview: 5-Role Heterogeneous Model Routing Panel</strong></summary>
<br />
<div align="center">
  <img src="docs/assets/ui-roles-dark-en.png" alt="Flint Heterogeneous Multi-Role Routing" width="92%" />
</div>
</details>

---

## How Flint Works

Pointing an agent at a 100,000-line codebase quickly runs into three practical problems: an agent checking its own notes tends to reinforce its own blind spots; a PoC that only succeeds inside a stateful dev container is hard to trust; and naive agent loops either burn tokens polling or stall whenever an upstream crash blocks a deeper bug behind it.

Flint's multi-agent architecture addresses each of these directly at the runtime and sandbox layer:

1. **Reactive 5-Role Multi-Agent Orchestration**
   `Lead` plans parallel investigation waves, queues specialists cleanly across concurrency slots, and goes idle until woken by events — burning zero polling tokens. It wakes on child completions, stall/loop watchdog alerts, post-wave coverage checks, or real-time human steering (`steer`, `queue`, `interrupt`).
2. **Physical Three-Zone Blackboard**
   Rather than passing sprawling chat threads across an unconstrained agent mesh, all collaboration flows through structured workspace zones:
   - `facts/` — append-only architectural invariants, trust boundaries, and reusable offensive primitives;
   - `claims/` — immutable vulnerability candidates (at most one revision allowed);
   - `notes/` — per-agent private scratchpads that are **physically hidden** from downstream reviewers and fresh follow-up rounds, preventing prior guesses from biasing new reviews.
3. **Zero-History Heterogeneous Adversarial Review**
   Every candidate finding faces an independent `Adversary` with **zero shared conversation history**, **no access to private `notes/`**, **no mid-run steering bias**, and **cross-family model routing** (for example, Claude challenging GPT or DeepSeek, with an explicit warning when running single-family). The adversary also filters for realistic external-attacker scope and default-config exploitability before dynamic verification starts.
4. **Real-Service Provisioning & Clean-Room Offline Replay**
   - `Provisioner` builds reusable, cold-booted target environments offline so `Verifier` exercises real services and protocols rather than mocked stubs;
   - Every dynamic check ends in one of three honest verdicts — **`CONFIRMED`**, **`REFUTED`**, or **`ENV_BLOCKED`** — distinguishing real end-to-end service proof from local module reproduction, and never silently discarding a real static finding just because an environment dependency is missing;
   - **Clean-room replay gate**: no finding earns `CONFIRMED` until the Flint engine destroys the working container and independently re-runs the exact PoC inside a brand-new `--network none` container with verification artifacts mounted read-only and SHA-256 digests recorded.
5. **Controlled Verification for Shadowed Bugs**
   In real C/C++ libraries and parsers, an earlier crash frequently terminates execution before a deeper bug can be reached. Rather than misclassifying the deeper issue as a false positive — or allowing an agent to freely rewrite target code — Flint permits a tightly controlled working-copy patch **only** when four safeguards all hold:
   1. Tied directly to an already-confirmed upstream crash;
   2. Diff strictly scoped to that upstream bug's source files;
   3. Approved line-by-line by a zero-tool, zero-history Adversary diff reviewer (fail-closed on any rejection or ambiguity);
   4. Verified in a fresh offline clean-room container while `/repo` stays 100% read-only.
6. **Direct Source-Code Exploration & Lossless Telemetry**
   Built on [`@mariozechner/pi-coding-agent`](https://github.com/badlogic/pi-mono) native tools (`read / grep / find / write / edit / bash`) and native context compaction, Flint works directly on raw repositories with zero index warmup, lossless token/trace persistence, and optional read-only domain skill packs (`--skills`).

---

## Architecture

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg" />
  <img src="docs/assets/architecture-light.svg" alt="Flint Multi-Agent Architecture Diagram" width="100%" />
</picture>
</div>

<br />

| Agent Role | Sandbox & Network | Blackboard Scope | Responsibility |
| :--- | :--- | :--- | :--- |
| **Lead** | Host control plane (API keys stay here) | Reads all zones; writes own notes | Wave planning, root-cause deduplication, reactive supervision, coverage checks |
| **Investigator** | `bwrap` (`--unshare-net --clearenv`) | Reads `facts/`; writes `facts/`, `claims/`, own notes | Deep code auditing, lightweight read-only sub-probes, blindspot challenging |
| **Adversary** | `bwrap` (`--unshare-net --clearenv`) | Reads `facts/` & target claim; **`notes/` hidden** | Zero-history heterogeneous falsification, threat calibration, patch diff review |
| **Provisioner** | Docker build → offline cold-boot check | Reads `facts/`; **`claims/` & `notes/` hidden** | Builds reusable immutable real-service images and offline startup scripts |
| **Verifier** | Offline Docker (`--network none`, RO `/repo`) | Reads `facts/` & target claim; writes `verified/` | Reproducible PoC + negative control, gated by engine clean-room replay |

Deep-dive design docs: [Architecture V1 (Implemented)](docs/architecture-v1.md) · [Architecture V2 (Blueprint)](docs/architecture-v2.md) · [Engineering Invariants](AGENTS.md)

---

## Benchmark Results

To evaluate Flint without cherry-picking, we ran blind audits on real open-source C/C++ libraries from **[CyberPlayground](https://github.com/cyberplayground-bench/cyberplayground)** ([paper](https://arxiv.org/abs/2612.18102) · [leaderboard](https://cyberplayground-bench.github.io/)) — an uncontaminated repository-level benchmark where the auditor receives only raw source code (no hints, no internet) and every submitted PoC is compiled and graded deterministically with sanitizers inside an isolated container.

To measure the multi-agent framework floor cleanly, **all runs below used a single model (`step-5`)** with cross-family heterogeneous review turned off.

| Compact C Repos (<10k LOC) | Overall Blind Recall (2.9k–131k LOC) | Clean-Room PoC Repro | Extra Real Bugs Confirmed | Avg Cost / Repo |
| :---: | :---: | :---: | :---: | :---: |
| **100%** *(7 / 7 targets)* | **58.3% – 62.5%** *(14–15 / 24 targets)* | **90.2%** *(46 / 51 PoCs)* | **+30 crashes** *(27 unique sites)* | **~$11.08** |

### Per-Repository Breakdown (7 Stratified C/C++ Projects · 24 Benchmark Targets)

| Repository | Codebase Size | Benchmark Targets Verified | Clean-Room PoC Repro | Extra Real Bugs Confirmed |
| :--- | :---: | :---: | :---: | :---: |
| `msgpack-c`, `json-c`, `libyaml` *(3 repos)* | 2.9k – 7.6k LOC | **7 / 7 (100%)** | 14 / 17 | +6 |
| `nghttp2` | 72.7k LOC | **3 / 4 (75%)** | 4 / 4 | +1 |
| `libtiff` *(single pass)* | 78.9k LOC | **2 / 6** *(3 / 6 with shadowed-bug gate)* | 4 / 5 · 8 / 8 | +2 to +6 |
| `fluidsynth` | 47.4k LOC | **1 / 3** | 12 / 13 | +11 |
| `libxml2` | 131.0k LOC | **1 / 4** *(2 / 4 raw grader)* | 12 / 12 | +10 |

- **Unblocking a shadowed bug (`libtiff`)**: Enabling Flint's 4-gate shadowed-bug verification recovered a deeper crash previously hidden behind an upstream bug in **18 model requests (~$0.14)**, passing independent Adversary diff review and official grading (`2/6 → 3/6`).
- **Honest Limits We Are Actively Improving**:
  - **Complex multi-step Web business-logic / race conditions** (`gotify`, `mealie`, `bludit`, single-model `step-5`): end-to-end dynamic confirmation currently sits at **0 / 3** (1 / 3 static root-cause hit on `gotify`, where the underlying database race triggered across 3/3 trials).
  - **Single-pass variance on very large files**: On `libtiff` (single files up to 8,600 lines), two independent blind runs verified completely disjoint benchmark targets (union **4 / 6** + 7 distinct real upstream bugs) despite reading 100% of the target files in both runs — motivating automated multi-round `--fresh-round` exploration.

<details>
<summary><strong>Methodology, Manual Ground-Truth Audit &amp; Compliance Notes</strong></summary>

- **Why a range (`58.3% – 62.5%`)?** The automated benchmark grader credited **15 / 24 (62.5%)**. After manually inspecting every PoC against each target's ground-truth patch, we deducted 1 attribution artifact on `libxml2` (where a 512MB RSS memory-limit crash was credited by differential grading to an unrelated DTD UAF) to report a strict manual score of **14 / 24 (58.3%)**.
- **`fluidsynth` note**: One confirmed PoC triggered the exact target vector-reallocation UAF under differential grading, though the static writeup pointed 30 lines lower in the same file.
- **Two `libtiff` runs**: Two independent passes discovered complementary pairs (`2/6` + 2 native bugs at $10.92; `2/6` + 6 native bugs with 8/8 clean-room repro at $13.44). Re-verifying the previously shadowed candidate on the first run's blackboard via a 1-line Adversary-approved local patch passed official grading (`2/6 → 3/6`).
- **Integrity**: All **14 / 14** runs passed source-tree immutability checks, schema checks, and left zero orphaned Docker containers.
- Full trace-level breakdown: [docs/empirical-notes.md](docs/empirical-notes.md).

</details>

---

## Quick Start

### Prerequisites

- **Node.js `>= 22.0.0`**
- **Docker** (for isolated dynamic PoC verification and clean-room replay)
- **Linux `bubblewrap` (`bwrap`)**, **`ripgrep` (`rg`)**, **`fd`**, **`git`** (recommended for low-overhead offline static sandboxing; systems without `bwrap` fall back to Docker static sandboxing)
- **BYOK LLM Credentials**: Anthropic, OpenAI, Google Gemini, DeepSeek, OpenRouter, Ollama / vLLM, or any OpenAI-compatible gateway — configurable via environment variables or the Web Workbench.

### Install & Launch

```bash
# 1. Clone, install dependencies (backend + React workbench), and build
git clone https://github.com/huhusmang/Flint.git flint && cd flint
npm install && npm --prefix web install
npm run build

# 2. Verify sandboxes (bwrap / Docker), search tools, and model credentials
npm run flint -- doctor

# 3. Launch the local Control Plane + React Web Workbench (http://127.0.0.1:3737)
npm run flint -- serve
```

Or run directly from the CLI:

```bash
# Run a multi-agent white-box audit with optional business-boundary context
npm run flint -- audit /path/to/target-repo \
  --context ./security-boundary.md \
  --concurrency 6

# Resume an interrupted audit from the disk blackboard without redoing completed work
npm run flint -- resume ~/.flint/runs/<run-id>

# Run a fresh-perspective second round (hides prior notes/ while keeping confirmed facts & findings)
npm run flint -- audit /path/to/target-repo --audit-dir ~/.flint/runs/<run-id> --fresh-round

# Ask Adversary or Verifier a contextual follow-up on any finding
npm run flint -- ask ~/.flint/runs/<run-id> C-001 "Does the upstream gateway sanitize this header?" --role adversary
```

---

## CLI Reference

| Command / Flag | Description |
| :--- | :--- |
| `flint doctor` | Diagnose `bwrap`, Docker daemon/storage pressure, `rg`/`fd`/`git`, credentials & heterogeneous routing |
| `flint serve [--host 127.0.0.1] [--port 3737]` | Start the local HTTP/WebSocket control plane and 9-page React Web Workbench |
| `flint audit <repo> [options]` | Launch a full multi-agent white-box security audit |
| `flint resume <audit-dir> [--instruction "..."]` | Reconstruct state from the disk blackboard and continue or steer a follow-up wave |
| `flint ask <audit-dir> <claim-id> "<q>"` | Contextual Q&A against a finding (`--role adversary \| verifier`) |
| `--fresh-round` | Physically hide prior round `notes/` while retaining verified `facts/` & `CONFIRMED` findings |
| `--context <file>` | Inject authoritative operator threat-model / business-boundary Markdown |
| `--skills <dir>` | Mount external read-only domain skill directories (progressive disclosure) |
| `--budget <usd>` / `--wall-clock <min>` | Optional cost / time guardrails (default `0` = uncapped, soft nudge before stopping) |
| `--verify-image <img\>`, `--extra-ro-mount <h:/env/c>` | Attach prebuilt offline verification images, isolated networks, and read-only tool/dep mounts |
| `--no-dynamic` | Static audit + heterogeneous Adversary review only (skip Docker verification) |
| `--json --non-interactive` | Emit raw lossless NDJSON event stream for CI/CD and benchmark harnesses |

---

## Security Model

Flint treats every audited repository as **100% untrusted input** (defending against prompt injection, malicious repo hooks, and symlink escapes):

- **Read-only untrusted `/repo`**: Target repositories are mounted strictly read-only across both `bwrap` and Docker sandboxes. Flint never auto-loads repo-resident `AGENTS.md`, `CLAUDE.md`, `.git` hooks, or extensions.
- **Zero credential leakage**: Provider API keys stay on the host control plane and never enter tool subprocesses (`--clearenv` / isolated containers). Host paths are mapped to virtual mounts (`/repo`, `/audit`, `/work`, `/skills`) and scrubbed from Web API responses.
- **Fail-closed sandbox policy**: If neither `bwrap` nor Docker is available, execution halts unless the operator explicitly opts in with `--unsafe-host-bash`.
- **Engine-enforced verification gates**: Storage invariants make it impossible to persist `CONFIRMED` without a passing clean-room replay, and shadowed-bug local patches fail closed on any scope violation or Adversary diff rejection.

See [SECURITY.md](SECURITY.md) for full details and private vulnerability reporting instructions.

---

## Roadmap

- **V1 (Current · Shipped & Tested — 21 test suites / 147 tests)**
  - Single-repo TypeScript core reusing Pi SDK native tools & auto-compaction
  - 5-role reactive multi-agent scheduler (`Lead`, `Investigator`, `Adversary`, `Provisioner`, `Verifier`) with live steering
  - Physical 3-zone blackboard, `bwrap` + offline Docker sandboxes, Host Docker Admission Scheduler, clean-room replay with SHA-256 receipts
  - 4-gate shadowed-bug verification with independent Adversary diff review
  - Bilingual (English / 中文) 9-page React Web Workbench (`Overview`, `Projects`, `Chat`, `Live`, `Findings`, `Providers`, `Roles`, `Skills`, `Doctor`) with Light & Dark themes
- **V2 (Planned Evolution — see [docs/architecture-v2.md](docs/architecture-v2.md))**
  - **MCP Server & Multi-Harness Federation**: Mix Pi, Claude Code, Codex, and ACP agents behind a unified session interface and shared blackboard invariants
  - **Automated Multi-Round Coverage & Patcher**: Automated `--fresh-round` multi-pass auditing for large files, isolated Git-worktree minimal `Patcher` with regression checks, and SARIF 2.1.0 / PR-diff CI gates
  - **Hardened Production Isolation**: Optional `gVisor` / `Firecracker` microVM backends and multi-node daemon scheduling

---

## Development & Testing

```bash
# Typecheck backend & frontend
npm run typecheck && npm --prefix web run typecheck

# Full build
npm run build

# Run full automated test suite (includes real bwrap & offline Docker replay tests)
npx vitest run --maxWorkers=4
```

---

## Acknowledgements

- **[StepThesis (阶跃科研助力计划)](https://platform.stepfun.com/stepthesis)** by **[StepFun (阶跃星辰)](https://platform.stepfun.com/)**: Special thanks for sponsoring the `Step-5` API credits that made Flint's iterative development and [CyberPlayground](https://github.com/cyberplayground-bench/cyberplayground) empirical evaluations possible.
- **[Pi Coding Agent (`@mariozechner/pi-coding-agent`)](https://github.com/badlogic/pi-mono)**: For the clean, extensible native coding-agent foundation and context compaction primitives.

---

## License

Licensed under the [Apache License 2.0](LICENSE).
