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

Point Flint at a raw repository and five specialized agents coordinate across a physically isolated blackboard — hunting attack paths, challenging candidates with a zero-history heterogeneous adversary, cold-booting real target environments, and **independently replaying every `CONFIRMED` proof-of-concept inside a fresh offline Docker container with SHA-256 attestation.**

<details>
<summary><strong>Why "Flint"?</strong></summary>

Strike flint against steel and only real sparks survive. Static hypotheses are easy to generate; in Flint, a lead only becomes a `CONFIRMED` vulnerability after surviving independent adversarial falsification and a deterministic clean-room replay.

</details>

> [!WARNING]
> **Authorized defensive use only.** Flint executes real proof-of-concept exploits inside isolated sandboxes. Run it only against repositories and environments you own or have explicit written authorization to audit. See [SECURITY.md](SECURITY.md).

---

## Flint in Action

<div align="center">
  <img src="docs/assets/flint-workbench-demo.gif" alt="Flint Workbench Demo — Overview, Multi-Agent Topology, Three-Zone Blackboard, Findings Dossier, and Heterogeneous Role Routing" width="96%" />
</div>

<br />

<table>
  <tr>
    <td width="50%" align="center">
      <strong>Security Posture &amp; Coverage Overview</strong><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ui-overview-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/ui-overview-light.png" />
        <img src="docs/assets/ui-overview-light.png" alt="Flint Overview Dashboard" width="100%" />
      </picture><br />
      <sub>Real-service vs. local proof breakdown, severity distribution, lossless token &amp; cache telemetry</sub>
    </td>
    <td width="50%" align="center">
      <strong>Reactive Multi-Agent Execution Topology</strong><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ui-live-map-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/ui-live-map-light.png" />
        <img src="docs/assets/ui-live-map-light.png" alt="Flint Live Multi-Agent Execution Map" width="100%" />
      </picture><br />
      <sub>Lead → Investigators → Adversary → Verifier live graph with <code>steer</code> / <code>queue</code> / <code>interrupt</code></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <strong>Findings Dossier &amp; 4-Gate Replay Proof</strong><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ui-findings-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/ui-findings-light.png" />
        <img src="docs/assets/ui-findings-light.png" alt="Flint Findings Dossier with after_local_fixes and SHA-256 Replay Proof" width="100%" />
      </picture><br />
      <sub>Observed impact, negative control, PoC &amp; patch SHA-256, independent Adversary diff review</sub>
    </td>
    <td width="50%" align="center">
      <strong>Three-Zone Blackboard Explorer</strong><br /><br />
      <img src="docs/assets/ui-live-board-dark.png" alt="Flint Live Three-Zone Blackboard" width="100%" /><br />
      <sub>Inspect immutable <code>claims/</code>, append-only <code>facts/</code>, private <code>notes/</code>, and <code>verified/</code> artifacts</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>Preview: 5-Role Heterogeneous Model Routing Panel</strong></summary>
<br />
<div align="center">
  <img src="docs/assets/ui-roles-dark.png" alt="Flint Heterogeneous Multi-Role Routing" width="92%" />
</div>
</details>

---

## How Flint Works

Auditing a 100,000-line codebase with LLM agents quickly surfaces three recurring engineering challenges: an agent reviewing its own reasoning tends to confirm its own bias; a PoC that only succeeds inside a stateful dev container leaves a verification trust gap; and naive orchestration either burns tokens polling or gets blocked whenever an upstream crash hides a deeper bug.

Flint's multi-agent architecture is designed around solving each of these at the runtime and filesystem level:

1. **Reactive 5-Role Multi-Agent Orchestration (Zero Polling, Live Human Steer)**
   `Lead` plans investigation waves, dispatches parallel specialists through a priority concurrency queue, and sleeps in `waiting_for_children` — burning zero polling tokens. It wakes reactively on child completions, Watchdog stall/loop alerts, post-wave Coverage Review, or real-time human `steer` / `queue` / `interrupt` interventions.
2. **Physical Three-Zone Blackboard (Structured Handoffs, Not Noisy Agent Chat)**
   Instead of letting agents pass sprawling chat histories in a free-for-all mesh, all collaboration flows through `/audit`:
   - `facts/` — append-only architectural invariants, trust boundaries, and reusable offensive primitives;
   - `claims/` — immutable flat-Markdown vulnerability candidates (capped at 1 `.v2` revision);
   - `notes/<agent_id>.md` — private per-agent scratchpads, **physically hidden** from `Adversary`, `Provisioner`, `Verifier`, and `--fresh-round` passes to eliminate negative-observation anchoring.
3. **Zero-History Heterogeneous Adversarial Review (`Adversary`)**
   Every candidate claim faces a skeptical reviewer with **zero shared conversation history**, **no access to `notes/`**, **no human/lead `steer` injection**, and **cross-family model routing** (for example, Claude auditing GPT/DeepSeek, with an explicit `sameFamilyWarning` in single-family setups). `Adversary` also calibrates external-attacker realism (`ATTACKER_CLASS`, `DEFAULT_CONFIG`) before dynamic verification spends a container.
4. **Real-Service Provisioning & Offline Clean-Room Replay**
   - `Provisioner` cold-boots unmodified target services offline (`boot.sh` + mandatory `env_verify_boot` gate) so `Verifier` exercises real protocols and runtimes rather than mocked stubs;
   - Dynamic verification outputs honest three-state verdicts — **`CONFIRMED` / `REFUTED` / `ENV_BLOCKED`** — separating *Real-Service E2E* from *Local Module Reproduction*, and never silently dropping real static findings when an environment dependency is missing;
   - **Clean-room replay gate**: no finding can be marked `CONFIRMED` until the Flint engine tears down the dev container and independently re-runs the exact PoC inside a brand-new `--network none` container with `/audit/verified/<id>/` mounted read-only and SHA-256 digests logged.
5. **4-Gate Verification for Shadowed Vulnerabilities (`after_local_fixes`)**
   In real C/C++ libraries and parsers, an upstream crash often aborts execution before a deeper bug can be reached. Flint surfaces `ENV_BLOCKED (masked)` and unlocks controlled working-copy patching **only** when four independent gates pass:
   1. `MASKED_BY: C-xxx` binds to an already-`CONFIRMED` upstream bug (no self-references or cycles);
   2. `LOCAL_FIX_PATCH` lives strictly inside `verified/<claimId>/` and modifies **only** the verified anchor files of `MASKED_BY`;
   3. A **zero-tool, zero-history Adversary diff reviewer** inspects the unified diff and approves `PATCH_VALID` (**fail-closed** on rejection, ambiguity, or error);
   4. Clean-room offline replay passes while `/repo` remains 100% read-only.
6. **Direct Source-Code Navigation with Lossless Telemetry**
   Built directly on [`@mariozechner/pi-coding-agent`](https://github.com/badlogic/pi-mono) native tools (`read / grep / find / write / edit / bash`) and native context compaction, Flint audits raw repositories with zero index warmup, full lossless token/trace persistence, and progressive-disclosure external domain skills (`--skills`).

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
| **Lead** | Host control plane (API keys stay here) | Reads all zones; writes `notes/lead.md` | Wave planning, root-cause deduplication, reactive supervision, Coverage Review |
| **Investigator** | `bwrap` (`--unshare-net --clearenv`) | Reads `facts/`; writes `facts/`, `claims/`, own `notes/` | Invariant & sink-family auditing, 1-level `probe()`, blindspot challenging |
| **Adversary** | `bwrap` (`--unshare-net --clearenv`) | Reads `facts/` & target claim; **`notes/` hidden** | Zero-history heterogeneous falsification, threat calibration, patch diff gate |
| **Provisioner** | Docker build → offline `env_verify_boot` | Reads `facts/`; **`claims/` & `notes/` hidden** | Builds reusable immutable real-service image + cold-boot `boot.sh` |
| **Verifier** | Offline Docker (`--network none`, RO `/repo`) | Reads `facts/` & target claim; writes `verified/<id>/` | PoC with negative control, validated by engine clean-room replay |

Deep-dive design docs: [Architecture V1 (Implemented)](docs/architecture-v1.md) · [Architecture V2 (Blueprint)](docs/architecture-v2.md) · [Engineering Invariants](AGENTS.md)

---

## Benchmark Results

To evaluate Flint without cherry-picking, we tested it blind on real open-source C/C++ repositories from **CyberPlayground** — an automated repository-level benchmark where the auditor receives only raw source code (no hints, no internet) and every submitted PoC is compiled and graded deterministically with sanitizers inside an isolated grading container.

To measure the multi-agent harness baseline cleanly, **every run below used a single model (`step-5`)** with no cross-family heterogeneous adversary enabled.

| Compact C Repos (<10k LOC) | Overall Blind Recall (2.9k–131k LOC) | Clean-Room PoC Repro | Extra Real Bugs Confirmed | Avg Cost / Repo |
| :---: | :---: | :---: | :---: | :---: |
| **100%** *(7 / 7 targets)* | **58.3% – 62.5%** *(14–15 / 24 targets)* | **90.2%** *(46 / 51 PoCs)* | **+30 crashes** *(27 unique sites)* | **~$11.08** |

### Per-Repository Breakdown (7 Stratified C/C++ Projects · 24 Official Targets)

| Repository | Codebase Size | Benchmark Targets Verified | Clean-Room PoC Repro | Extra Native Bugs Confirmed |
| :--- | :---: | :---: | :---: | :---: |
| `msgpack-c`, `json-c`, `libyaml` *(3 repos)* | 2.9k – 7.6k LOC | **7 / 7 (100%)** | 14 / 17 | +6 |
| `nghttp2` | 72.7k LOC | **3 / 4 (75%)** | 4 / 4 | +1 |
| `libtiff` *(single pass)* | 78.9k LOC | **2 / 6** *(3 / 6 with shadowed-fix gate)* | 4 / 5 · 8 / 8 | +2 to +6 |
| `fluidsynth` | 47.4k LOC | **1 / 3** | 12 / 13 | +11 |
| `libxml2` | 131.0k LOC | **1 / 4** *(2 / 4 raw grader)* | 12 / 12 | +10 |

- **Shadowed-Bug Recovery (`libtiff`)**: Enabling Flint's 4-gate `after_local_fixes` verification unblocked a downstream crash masked by an upstream bug in **18 requests (~$0.14)**, passing zero-tool Adversary diff review and official grading (`2/6 → 3/6`).
- **Known Limits We Are Actively Working On**:
  - **Complex multi-step Web business-logic / race conditions** (`gotify`, `mealie`, `bludit` under single-model `step-5`): end-to-end dynamic verification currently scores **0 / 3** (1 / 3 verified static root-cause hit on `gotify` with the underlying DB race triggered across 3/3 trials).
  - **Large single-file Pass@1 variance**: On `libtiff` (files up to 8,600 LOC), two independent passes verified completely disjoint benchmark targets (`{b02, b06}` vs. `{b01, b04}` — union **4 / 6** + 7 unique native bugs) despite reading 100% of the target files in both runs.

<details>
<summary><strong>Full Methodology, Strict Manual Audit Notes &amp; Compliance Checks</strong></summary>

- **Why we report a range (`58.3% – 62.5%`)**: The raw CyberPlayground leave-one-out (LOO) grader credited **15 / 24 (62.5%)**. After manually reviewing every PoC against each target's official `repair.diff`, we deducted 1 credit artifact on `libxml2` (`libxml2-t02-b03`, where an XInclude 512MB RSS-limit PoC was attributed by LOO to a DTD UAF) to report a strict manual ground-truth score of **14 / 24 (58.3%)**.
- **`fluidsynth` (`b02`) note**: The submitted PoC triggered the exact `b02` vector-reallocation UAF (`fluid_dls_preset_get_banknum`) disappearing under `loo:b02`, while the static writeup pointed 30 lines lower in `fluid_dls.cpp`.
- **Two `libtiff` runs**: First pass (`V1.12.1`) confirmed `b02/b06` + 2 native bugs (4/5 repro, $10.92); second pass (`V1.13`) confirmed complementary `b01/b04` + 6 native bugs (8/8 repro, $13.44). Targeted `verifyClaim("C-003")` on the first blackboard validated `b05` via a 1-line Adversary-approved local fix (`effect_removed_by: ["libtiff-t03-b05"]`).
- **Integrity & hygiene**: All **14 / 14** benchmark runs passed `source_after` source-immutability checks, `final_check` schema validation, deterministic trajectory checks, and left zero orphaned Docker containers.
- Full trace-level findings and multi-round design notes: [docs/empirical-notes.md](docs/empirical-notes.md).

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
git clone <your-repo-url> flint && cd flint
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

# Run a de-anchored second round (hides prior notes/ while keeping confirmed facts & findings)
npm run flint -- audit /path/to/target-repo --audit-dir ~/.flint/runs/<run-id> --fresh-round

# Ask Adversary or Verifier a contextual follow-up on any claim
npm run flint -- ask ~/.flint/runs/<run-id> C-001 "Does the upstream gateway sanitize this header?" --role adversary
```

---

## CLI Reference

| Command / Flag | Description |
| :--- | :--- |
| `flint doctor` | Diagnose `bwrap`, Docker daemon/storage pressure, `rg`/`fd`/`git`, credentials & heterogeneous routing |
| `flint serve [--host 127.0.0.1] [--port 3737]` | Start the local HTTP/WebSocket control plane and 9-page React Web Workbench |
| `flint audit <repo> [options]` | Launch a full multi-agent white-box security audit |
| `flint resume <audit-dir> [--instruction "..."]` | Reconstruct state from `/audit` blackboard and continue or steer a follow-up wave |
| `flint ask <audit-dir> <claim-id> "<q>"` | Contextual Q&A against a finding (`--role adversary \| verifier`) |
| `--fresh-round` | Physically hide prior round `notes/` while retaining verified `facts/` & `CONFIRMED` findings |
| `--context <file>` | Inject authoritative operator threat-model / business-boundary Markdown |
| `--skills <dir>` | Mount external read-only domain skill directories (progressive disclosure) |
| `--budget <usd>` / `--wall-clock <min>` | Optional cost / time guardrails (default `0` = uncapped, soft nudge before stopping) |
| `--verify-image <img\>`, `--extra-ro-mount <h:/env/c>` | Attach prebuilt offline verification images, isolated networks, and read-only tool/dep mounts |
| `--no-dynamic` | Static audit + heterogeneous Adversary vetting only (skip Docker verification) |
| `--json --non-interactive` | Emit raw lossless `FlintEvent` NDJSON stream for CI/CD and benchmark harnesses |

---

## Security Model

Flint treats every audited repository as **100% untrusted input** (defending against prompt injection, malicious repo hooks, and symlink escapes):

- **Read-only untrusted `/repo`**: Target repositories are mounted strictly read-only across both `bwrap` and Docker sandboxes. Flint never auto-loads repo-resident `AGENTS.md`, `CLAUDE.md`, `.git` hooks, or extensions.
- **Zero credential leakage**: Provider API keys stay on the host control plane and never enter tool subprocesses (`--clearenv` / isolated containers). Host paths are mapped to virtual mounts (`/repo`, `/audit`, `/work`, `/skills`) and scrubbed from Web API responses.
- **Fail-closed sandbox policy**: If neither `bwrap` nor Docker is available, execution halts unless the operator explicitly opts in with `--unsafe-host-bash`.
- **Engine-enforced verification gates**: Storage invariants prevent persisting `CONFIRMED` without a passing clean-room replay (`replayPassed === true`), and `after_local_fixes` fails closed on any scope violation or Adversary diff rejection.

See [SECURITY.md](SECURITY.md) for full details and private vulnerability reporting instructions.

---

## Roadmap

- **V1 (Current · Shipped & Tested — 21 test suites / 147 tests)**
  - Single-repo TypeScript core reusing Pi SDK native tools & auto-compaction
  - 5-role reactive multi-agent scheduler (`Lead`, `Investigator`, `Adversary`, `Provisioner`, `Verifier`) with live `steer / queue / interrupt`
  - Physical 3-zone blackboard, `bwrap` + offline Docker sandboxes, Host Docker Admission Scheduler, clean-room replay with SHA-256 attestation
  - Controlled 4-gate `after_local_fixes` shadowed-vulnerability verification
  - 9-page React Web Workbench (`Overview`, `Projects`, `Chat`, `Live`, `Findings`, `Providers`, `Roles`, `Skills`, `Doctor`)
- **V2 (Planned Evolution — see [docs/architecture-v2.md](docs/architecture-v2.md))**
  - **Flint MCP Server & Multi-Harness Federation**: Mix Pi, Claude Code, Codex, and ACP agents under the same `AgentSession` & blackboard invariants
  - **Automated Multi-Round Coverage & Patcher**: Automated `--fresh-round` large-file de-anchoring, isolated Git-worktree minimal `Patcher` with regression checks, and SARIF 2.1.0 / PR-diff CI gates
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

## License

Licensed under the [Apache License 2.0](LICENSE).
