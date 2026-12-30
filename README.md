<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg" />
  <img src="docs/assets/hero-light.svg" alt="Flint — AI-Native White-Box Security Audit & Verification Workbench" width="100%" />
</picture>

<br />

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-111111?style=flat-square)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-059669?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-2563eb?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![Sandbox](https://img.shields.io/badge/Sandbox-bwrap%20%2B%20Offline%20Docker-d97706?style=flat-square)](SECURITY.md)
[![Tests](https://img.shields.io/badge/Tests-147%20Passing-059669?style=flat-square)](.github/workflows/ci.yml)

<p>
  <strong>English</strong> &nbsp;|&nbsp; <a href="README_ZH.md">简体中文</a>
</p>

<p>
  <a href="#flint-in-action">Demo</a> ·
  <a href="#why-flint">Why Flint</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#empirical-evaluation">Benchmarks</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#cli-reference">CLI</a> ·
  <a href="#security-model">Security Model</a> ·
  <a href="#roadmap">Roadmap</a>
</p>

</div>

---

**Flint (燧石)** is a local-first, **AI-native white-box source-code security audit and deterministic verification workbench**.

No RAG chunking, no pre-built call graphs, no hardcoded slicing state machines, and no speculative alert dumps — **every `CONFIRMED` vulnerability in Flint is independently replayed by the engine inside a brand-new offline Docker container with SHA-256 artifact attestation.**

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
      <strong>Three-Zone Blackboard &amp; Heterogeneous Roles</strong><br /><br />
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

## Why Flint?

Most open-source AI security scanners either bolt an LLM onto brittle RAG/AST pipelines or let a single model self-grade its own findings. Flint takes a **Model-Forward, Physical-Boundary-First** approach: code enforces physical isolation, lossless observability, and deterministic verification gates — while frontier models make every semantic decision.

1. **Zero Scaffolding Drag (Model-Forward)**
   Built directly on [`@mariozechner/pi-coding-agent`](https://github.com/badlogic/pi-mono) native tools (`read / grep / find / write / edit / bash`) and native context compaction. No vector databases, no pre-built call graphs, no arbitrary 2048/4096 token ceilings, and no micro-step caps.
2. **Three-Zone Physical Blackboard (Zero Free-Form A2A)**
   Agents never chat freely in noisy meshes. Collaboration flows strictly through `/audit`:
   - `facts/` — append-only architectural invariants, trust boundaries, and reusable offensive primitives;
   - `claims/` — immutable flat-Markdown candidates (hard cap: max 1 resubmission `.v2`);
   - `notes/<agent_id>.md` — per-agent private scratchpad, **physically hidden** from `Adversary`, `Provisioner`, `Verifier`, and `--fresh-round` passes to eliminate negative-observation anchoring.
3. **Zero-History Heterogeneous Falsification (`Adversary`)**
   Every candidate claim faces an independent skeptical reviewer with **zero shared history**, **physically hidden `notes/`**, **no human/lead `steer` injection**, and **cross-family model routing** (explicit `sameFamilyWarning` when single-family). `Adversary` authoritatively calibrates realistic external-attacker severity (`external_unauth` vs. `privileged_or_local`, `DEFAULT_CONFIG`) before dynamic verification spends a single container.
4. **Reactive Async Orchestration + Live Human Steer**
   `Lead` dispatches parallel specialist waves through a priority concurrency queue and enters `waiting_for_children` (zero polling token burn), waking reactively on child completions, objective Watchdog stall/loop alerts, post-wave Coverage Review, or live human `steer` / `queue` / `interrupt`.
5. **Real-Service Provisioning & Honest Three-State Clean-Room Replay**
   - `Provisioner` cold-boots unmodified target services offline (`boot.sh` + mandatory `env_verify_boot` gate) so `Verifier` attacks the real HTTP/WS/CLI protocol rather than mocking target logic;
   - Dynamic verification strictly reports **`CONFIRMED` / `REFUTED` / `ENV_BLOCKED`** (and separates *Real-Service E2E* from *Local Module Reproduction*), never silently deleting real static findings due to missing environment dependencies;
   - Every `CONFIRMED` verdict requires the **Flint engine itself** to tear down the dev container and independently re-run the exact PoC inside a brand-new `--network none` container with `/audit/verified/<id>/` mounted read-only and SHA-256 recorded.
6. **4-Gate Controlled Shadowed-Vulnerability Verification (`after_local_fixes`)**
   In real C/C++ libraries and parsers, an upstream crash frequently aborts execution before a deeper downstream bug can be reached. Flint prevents false `REFUTED` verdicts by surfacing `ENV_BLOCKED (masked)` and allowing controlled working-copy patching **only** when all four physical gates pass:
   1. `MASKED_BY: C-xxx` references an already-`CONFIRMED` upstream vulnerability (no self-ref / no cycles);
   2. `LOCAL_FIX_PATCH` resides strictly under `verified/<claimId>/` (symlink-, binary-, and traversal-proof) and modifies **only** verified anchor files of `MASKED_BY`;
   3. A **zero-tool, zero-history Adversary diff reviewer** independently approves `VERDICT: PATCH_VALID` (**fail-closed** on rejection, ambiguity, or error);
   4. Clean-room offline replay passes with `/repo` remaining 100% read-only.

---

## Architecture

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg" />
  <img src="docs/assets/architecture-light.svg" alt="Flint Architecture Diagram" width="100%" />
</picture>
</div>

<br />

| Role | Sandbox & Network | Blackboard Access | Core Responsibility |
| :--- | :--- | :--- | :--- |
| **Lead** | Host control plane (keys stay here) | Reads all zones; writes `notes/lead.md` | Wave planning, deduplication, reactive supervision, Coverage Review |
| **Investigator** | `bwrap` (`--unshare-net --clearenv`) | Reads `facts/`; writes `facts/`, `claims/`, own `notes/` | Invariant & sink-family auditing, 1-level `probe()`, blindspot challenging |
| **Adversary** | `bwrap` (`--unshare-net --clearenv`) | Reads `facts/` & target claim; **`notes/` hidden** | Zero-history heterogeneous falsification, threat calibration, diff integrity gate |
| **Provisioner** | Docker build → offline `env_verify_boot` | Reads `facts/`; **`claims/` & `notes/` hidden** | Builds reusable immutable real-service image + cold-boot `boot.sh` |
| **Verifier** | Offline Docker (`--network none`, RO `/repo`) | Reads `facts/` & target claim; writes `verified/<id>/` | Real-service / library PoC + negative control, validated by clean-room replay |

Deep-dive specifications: [Architecture V1 (Implemented)](docs/architecture-v1.md) · [Architecture V2 (Evolution Blueprint)](docs/architecture-v2.md) · [Engineering Invariants](AGENTS.md)

---

## Empirical Evaluation

We evaluated Flint on **CyberPlayground** (strict offline blind repository-level auditing, shared 1,500-request / 2-hour cap, official deterministic differential sanitizer & programmatic oracle grading) using a **single model (`step-5`, same-family mode)** to measure the harness floor without frontier-model advantage.

To prevent benchmark inflation, we report **both** the raw official grader score and a **strict manual ground-truth audit** (checked line-by-line against each target's official `repair.diff`):

### 1. Memory-Safety Suite (7 Stratified Tasks · 2.9k–131k LOC · 24 Official Targets)

| Stratum / Task | Lang & Scale | Official Hard Verified | Strict Manual Audit | Clean-Room PoC Repro | Verified Native Bugs (Unique FPs) | Avg Reqs / Cost |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **Tiny (<10k LOC)** (`msgpack-c`, `json-c`, `libyaml`) | C · 2.9k–7.6k | **7 / 7 (100.0%)** | **7 / 7 (100.0%)** | 14 / 17 | 6 (6) | 526 / $5.71 |
| `fluidsynth-t01` | C++ · 47.4k | 1 / 3 | 1 / 3¹ | 12 / 13 | 11 (9) | 1500 / $21.23 |
| `nghttp2-t01` | C · 72.7k | **3 / 4 (75.0%)** | **3 / 4 (75.0%)** | 4 / 4 | 1 (1) | 697 / $9.21 |
| `libtiff-t03` (V1.12.1 / V1.13²) | C · 78.9k | 2 / 6 *(both runs)* | 2 / 6 *(both runs)* | 4/5 · **8/8** | 2 (2) · 6 (5) | 689–846 / $10.92–$13.44 |
| `libxml2-t02` | C · 131.0k | 2 / 4 | 1 / 4³ | 12 / 12 | 10 (9) | 1275 / $19.09 |
| **Total (7 Memory Tasks, Pass@1)** | **2.9k–131k** | **15 / 24 (62.5%)** | **14 / 24 (58.3%)** | **46/51 (90.2%)** | **30 (27 unique)** | **$11.08 / task** |

* **Integrity & Compliance**: **14 / 14** runs across all experiments passed `source_after` immutability checks, `final_check` schema validation, and deterministic trajectory prescreening with zero leftover containers.
* **Controlled `after_local_fixes` Ablation (`libtiff-t03 C-003`)**: On the cloned V1.12.1 blackboard where upstream `b06` (`C-008`) was `CONFIRMED` and shadowed `b05` (`C-003`) had previously been falsely `REFUTED`, single-claim V1.13 `verifyClaim("C-003")` completed in **18 requests (~$0.14)**, produced a minimal 1-line patch approved by zero-tool Adversary (`PATCH_VALID`), passed clean-room offline replay, and earned unambiguous official grader credit (`effect_removed_by: ["libtiff-t03-b05"]`, lifting `libtiff-t03` from **2/6 → 3/6**).

### 2. Honest Capability Boundaries (What Still Needs Work)

- **Complex L2 Web Logic / Race Conditions**: On 3 hard L2 Web tasks (`gotify-t01` race, `mealie-t01` cross-tenant household binding, `bludit-t01`) under single-model `step-5`, dynamic verification scored **0 / 3** (with **1 / 3** verified static hit on `gotify-t01` `C-007`, whose PoC triggered the underlying DB race violation `violation_events=1` on 3/3 trials without winning the final HTTP resurrection check; an additional `static_judge` hit on `mealie-t01` was manually rejected as a judge false match).
- **Large Single-File Attention Satisficing (Pass@1 Variance)**: On `libtiff-t03` (files up to 8,600 LOC), two independent runs verified completely disjoint official bugs (`{b02, b06}` vs. `{b01, b04}` — union **4/6 + 7 unique native bugs**) despite reading 100% of the target files in both runs. We documented this trace-level finding and design takeaways for multi-round `--fresh-round` exploration in [docs/empirical-notes.md](docs/empirical-notes.md).

> <sub>¹ `fluidsynth-t01-b02`: PoC triggered the exact `b02` vector-reallocation UAF (`fluid_dls_preset_get_banknum`) disappearing on `loo:b02`, though the static writeup pointed 30 lines lower in `fluid_dls.cpp`. ² Two independent `libtiff-t03` runs verified complementary pairs (`b02/b06` in V1.12.1; `b01/b04` + 6 native bugs with 8/8 clean-room repro in V1.13). ³ `libxml2-t02-b03`: raw grader LOO credited an XInclude 512MB RSS-limit PoC (`C-001`) to `b03` (`xmlUnlinkNode` DTD UAF); excluded in strict manual ground-truth scoring.</sub>

---

## Quick Start

### Prerequisites

- **Node.js `>= 22.0.0`**
- **Docker** (required for isolated dynamic PoC verification & clean-room replay)
- **Linux `bubblewrap` (`bwrap`)**, **`ripgrep` (`rg`)**, **`fd`**, **`git`** (recommended for zero-overhead offline static sandboxing; macOS / systems without `bwrap` fall back to Docker static sandboxing)
- **BYOK LLM Credentials**: Anthropic, OpenAI, Google Gemini, DeepSeek, OpenRouter, Ollama / vLLM, or any OpenAI-compatible gateway — configure via environment variables or the Web UI.

### Install & Launch

```bash
# 1. Clone, install dependencies (backend + React workbench), and build
git clone <your-repo-url> flint && cd flint
npm install && npm --prefix web install
npm run build

# 2. Verify sandboxes (bwrap / Docker), search tools, and model credentials
npm run flint -- doctor

# 3. Launch the local HTTP/WS Control Plane + React Web Workbench (http://127.0.0.1:3737)
npm run flint -- serve
```

Or run directly from your terminal:

```bash
# Zero-prep white-box audit with optional human business-boundary context
npm run flint -- audit /path/to/target-repo \
  --context ./security-boundary.md \
  --concurrency 6

# Resume an interrupted audit from the disk blackboard without repeating completed work
npm run flint -- resume ~/.flint/runs/<run-id>

# Run a de-anchored second round (physically hides prior notes/ while keeping confirmed findings)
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

Flint is built on the assumption that **any audited repository is potentially hostile (prompt injection, malicious hooks, symlink traps)**:

- **Read-only untrusted `/repo`**: Target repositories are mounted strictly read-only across both `bwrap` and Docker sandboxes. Flint never auto-loads repo-resident `AGENTS.md`, `CLAUDE.md`, `.git` hooks, or extensions.
- **Zero credential leakage**: Provider API keys never enter tool subprocesses (`--clearenv` / isolated containers). Host filesystem paths are mapped to virtual mounts (`/repo`, `/audit`, `/work`, `/skills`) and scrubbed from Web responses.
- **No silent host fallback**: If neither `bwrap` nor Docker is available, execution fails closed unless the operator explicitly opts in with `--unsafe-host-bash`.
- **Fail-closed verification gates**: Storage-level invariants make it impossible to persist `CONFIRMED` without a passing clean-room replay (`replayPassed === true`), and `after_local_fixes` fails closed on any scope violation or Adversary diff rejection.

See [SECURITY.md](SECURITY.md) for full details and vulnerability reporting instructions.

---

## Roadmap

- **V1 (Current · Shipped & Tested — 21 test suites / 147 tests)**
  - Single-repo TypeScript core reusing Pi SDK native tools & auto-compaction
  - 5-role reactive scheduler (`Lead`, `Investigator`, `Adversary`, `Provisioner`, `Verifier`) with live `steer / queue / interrupt`
  - Physical 3-zone blackboard, `bwrap` + offline Docker sandboxes, Host Docker Admission Scheduler, clean-room replay with SHA-256 attestation
  - Controlled 4-gate `after_local_fixes` shadowed-vulnerability verification
  - 9-page React Web Workbench (`Overview`, `Projects`, `Chat`, `Live`, `Findings`, `Providers`, `Roles`, `Skills`, `Doctor`)
- **V2 (Planned Evolution — see [docs/architecture-v2.md](docs/architecture-v2.md))**
  - **Flint MCP Server + Multi-Harness Federation**: Mix Pi, Claude Code, Codex, and ACP agents under the same `AgentSession` & blackboard invariants
  - **Multi-Round Coverage & Patcher**: Automated `--fresh-round` large-file de-anchoring, isolated Git-worktree minimal `Patcher` with regression verification, and SARIF 2.1.0 / PR-diff CI gates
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
