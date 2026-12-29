import { Type } from "typebox";
import type { DeliveryBehavior, RoleName } from "../types.js";
import type { SessionToolDefinition } from "../session/types.js";
import type { VerifierSandboxRuntime } from "../core-interfaces.js";

export interface SpawnAgentParams {
  role: Exclude<RoleName, "lead">;
  title?: string;
  brief: string;
  factPaths?: string[];
  claimId?: string;
  runtimeProfile?: string;
  mode?: "async" | "wait";
  challengeMode?: boolean;
  expectedObservable?: string;
  stopCondition?: string;
}

export interface LeadToolsContext {
  spawnAgent: (params: SpawnAgentParams) => Promise<{
    agentId: string;
    status: "queued" | "running" | "completed" | "failed" | "cancelled";
    role: Exclude<RoleName, "lead">;
    model: string;
    family: string;
    summary?: string;
    error?: string;
  }>;
  sendAgentPrompt: (params: {
    agentId: string;
    message: string;
    behavior?: DeliveryBehavior;
  }) => Promise<{
    ok: boolean;
    agentId: string;
    behavior: DeliveryBehavior;
    delivered: string;
    note?: string;
  }>;
  inspectAgent: (params: {
    agentId: string;
    includeRecentEvents?: boolean;
  }) => Promise<Record<string, unknown>>;
  cancelAgent: (params: {
    agentId: string;
    reason: string;
    markEnvBlocked?: boolean;
    force?: boolean;
  }) => Promise<{
    ok: boolean;
    agentId: string;
    reason: string;
    envBlockedClaimId?: string;
    needsConfirmation?: boolean;
    liveSnapshot?: Record<string, unknown>;
  }>;
  supersedeFact?: (params: {
    factId: string;
    reason: string;
    supersededBy?: string;
  }) => Promise<{
    ok: boolean;
    factId: string;
    supersededBy?: string;
    reason?: string;
    error?: string;
  }>;
  markClaimDuplicate?: (params: {
    claimId: string;
    duplicateOf: string;
    reason: string;
  }) => Promise<{
    ok: boolean;
    claimId: string;
    duplicateOf?: string;
    reason?: string;
    error?: string;
  }>;
  getClaimsIndex: () => Promise<string>;
}

/**
 * Seam #3 (V1 -> V2):
 * Pure-logic Lead orchestration tool handlers with zero Pi/MCP framework lock-in.
 * V1 binds these into Pi `customTools`; V2 exposes the exact same handlers via Flint MCP Server.
 */
export function createLeadToolHandlers(ctx: LeadToolsContext): SessionToolDefinition[] {
  const spawnTool: SessionToolDefinition = {
    name: "spawn_agent",
    label: "Spawn Child Agent",
    description:
      "Spawn a specialized child agent (`investigator`, `adversary`, `provisioner`, or `verifier`). " +
      "Defaults to `mode: \"async\"` (`notifyOnFinish: true`): enqueue multiple concurrent children, " +
      "then END YOUR TURN cleanly to enter `waiting_for_children` and receive automatic completion notifications. " +
      "NEVER poll running children.",
    parameters: Type.Object({
      role: Type.Union([
        Type.Literal("investigator"),
        Type.Literal("adversary"),
        Type.Literal("provisioner"),
        Type.Literal("verifier"),
      ]),
      title: Type.Optional(Type.String({ description: "Short 2-6 word label for this child task." })),
      brief: Type.String({
        description:
          "Focused mission brief specifying exact trust boundary, security invariant, runtime profile to provision, or claim to examine.",
      }),
      factPaths: Type.Optional(
        Type.Array(Type.String(), {
          description: "Optional relevant `/audit/facts/...` paths for the child to read first.",
        }),
      ),
      claimId: Type.Optional(
        Type.String({
          description: "Required when spawning `adversary` or `verifier` (e.g. `C-001`). Do NOT pass for `provisioner`.",
        }),
      ),
      runtimeProfile: Type.Optional(
        Type.String({
          description:
            "Optional runtime profile name (default `\"default\"`) for `provisioner` (profile to build) or `verifier` (ready runtime profile to boot).",
        }),
      ),
      mode: Type.Optional(
        Type.Union([Type.Literal("async"), Type.Literal("wait")], {
          description: "Default `async` (recommended). Use `wait` only for single quick synchronous checks.",
        }),
      ),
      challengeMode: Type.Optional(
        Type.Boolean({
          description:
            "Optional (investigator only): enable Blindspot Challenger mode (zero shared history, notes/ hidden) to challenge prior 'safe/no-vuln' facts against raw source code.",
        }),
      ),
      expectedObservable: Type.Optional(
        Type.String({
          description:
            "Optional concise description of the concrete code path, mechanism, or exploit signal this child should establish.",
        }),
      ),
      stopCondition: Type.Optional(
        Type.String({
          description:
            "Optional clear bounded stop condition so the child wraps up cleanly once its focused question is settled.",
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const p = params as unknown as SpawnAgentParams;
      if ((p.role === "adversary" || p.role === "verifier") && !p.claimId) {
        return {
          content: [
            {
              type: "text",
              text: `Error: \`claimId\` is required when spawning \`${p.role}\` (e.g. "C-001").`,
            },
          ],
          details: { error: "missing_claim_id" },
        };
      }
      const res = await ctx.spawnAgent(p);
      const claimsIndex = await ctx.getClaimsIndex();
      const lines = [
        `Spawned ${res.agentId} [role=${res.role}, status=${res.status}, model=${res.model}, family=${res.family}].`,
      ];
      if (res.summary) lines.push(`Summary: ${res.summary}`);
      if (res.error) lines.push(`Error: ${res.error}`);
      if (p.mode !== "wait") {
        lines.push(
          "Next: dispatch any additional parallel agents now, then finish your turn to wait reactively for completion notifications.",
        );
      }
      if (claimsIndex && claimsIndex !== "(no claims submitted yet)") {
        lines.push(`\nCurrent Claims Index:\n${claimsIndex}`);
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: res as unknown as Record<string, unknown>,
      };
    },
  };

  const sendPromptTool: SessionToolDefinition = {
    name: "send_agent_prompt",
    label: "Send Prompt to Child Agent",
    description:
      "Send a runtime prompt to an active child agent (`investigator` or `verifier`). " +
      "`behavior`: `queue` (wait for current turn), `steer` (mid-turn course correction at next step), or `interrupt` (stop turn and restart). " +
      "Invariant: ALL prompt delivery (`queue`, `steer`, `interrupt`) is strictly FORBIDDEN on `adversary` to preserve independent falsification (use `cancel_agent` instead).",
    parameters: Type.Object({
      agentId: Type.String({ description: "Target child agent ID." }),
      message: Type.String({ description: "Concise guidance or course correction." }),
      behavior: Type.Optional(
        Type.Union([Type.Literal("queue"), Type.Literal("steer"), Type.Literal("interrupt")]),
      ),
    }),
    async execute(_toolCallId, params) {
      const res = await ctx.sendAgentPrompt({
        agentId: String(params.agentId),
        message: String(params.message),
        behavior: (params.behavior as DeliveryBehavior | undefined) ?? "steer",
      });
      return {
        content: [
          {
            type: "text",
            text: res.ok
              ? `Delivered [${res.behavior} -> ${res.delivered}] to ${res.agentId}.${res.note ? ` ${res.note}` : ""}`
              : `Rejected: ${res.note ?? "Unable to deliver prompt."}`,
          },
        ],
        details: res as unknown as Record<string, unknown>,
      };
    },
  };

  const inspectTool: SessionToolDefinition = {
    name: "inspect_agent",
    label: "Inspect Child Agent",
    description:
      "Inspect a child agent's live status, cost, turns, recent actions, and final summary. " +
      "Do NOT poll healthy running agents in a loop — wait for automatic reactive completion notifications instead.",
    parameters: Type.Object({
      agentId: Type.String({ description: "Child agent ID to inspect." }),
      includeRecentEvents: Type.Optional(
        Type.Boolean({ description: "Include recent tool/action breadcrumbs (default true)." }),
      ),
    }),
    async execute(_toolCallId, params) {
      const info = await ctx.inspectAgent({
        agentId: String(params.agentId),
        includeRecentEvents: params.includeRecentEvents !== false,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(info, null, 2) }],
        details: info,
      };
    },
  };

  const cancelTool: SessionToolDefinition = {
    name: "cancel_agent",
    label: "Cancel Child Agent",
    description:
      "Cancel a queued or running child agent (frees its concurrency slot and terminates sandbox subprocesses). " +
      "Safety guard: for a running agent not yet inspected in this turn (unless `force: true`), the first call returns its live progress and tool output tail for confirmation; call again to confirm cancellation. " +
      "When cancelling a stuck `verifier` without respawning it, set `markEnvBlocked: true` to record an honest `ENV_BLOCKED` verdict on its claim.",
    parameters: Type.Object({
      agentId: Type.String({ description: "Child agent ID to cancel." }),
      reason: Type.String({ description: "Clear reason for cancelling (e.g. out of scope per human Steer)." }),
      markEnvBlocked: Type.Optional(
        Type.Boolean({
          description:
            "Optional (verifier only): set true to record ENV_BLOCKED on the verifier's claim with `reason` when closing verification rather than respawning.",
        }),
      ),
      force: Type.Optional(
        Type.Boolean({
          description: "Set true to skip the live-progress confirmation check and cancel immediately.",
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const res = await ctx.cancelAgent({
        agentId: String(params.agentId),
        reason: String(params.reason || "Cancelled by Lead"),
        markEnvBlocked: Boolean(params.markEnvBlocked),
        force: Boolean(params.force),
      });
      if (res.needsConfirmation) {
        return {
          content: [
            {
              type: "text",
              text: [
                `Confirmation required before cancelling running agent ${res.agentId} (not yet inspected this turn).`,
                `Review its live progress below; call \`cancel_agent\` again (or pass \`force: true\`) to confirm termination, or let it continue:`,
                JSON.stringify(res.liveSnapshot ?? {}, null, 2),
              ].join("\n"),
            },
          ],
          details: res as unknown as Record<string, unknown>,
        };
      }
      const envNote = res.envBlockedClaimId
        ? ` Recorded ENV_BLOCKED on ${res.envBlockedClaimId}.`
        : "";
      return {
        content: [
          {
            type: "text",
            text: res.ok
              ? `Cancelled ${res.agentId} (${res.reason}).${envNote}`
              : `Agent ${res.agentId} could not be cancelled (not found or already terminal).`,
          },
        ],
        details: res as unknown as Record<string, unknown>,
      };
    },
  };

  const tools: SessionToolDefinition[] = [spawnTool, sendPromptTool, inspectTool, cancelTool];

  if (ctx.supersedeFact) {
    const supersedeFactFn = ctx.supersedeFact;
    tools.push({
      name: "supersede_fact",
      label: "Supersede Stale Fact",
      description:
        "Mark an earlier fact (`F-xxx`) as superseded/retired when subsequent source evidence disproves or narrows it. " +
        "The original file stays immutable on disk for auditability, while retired facts are excluded from active fact recommendations.",
      parameters: Type.Object({
        factId: Type.String({ description: "Fact ID to retire (e.g. `F-003`)." }),
        reason: Type.String({ description: "Source-grounded reason explaining why the earlier fact is stale or disproven." }),
        supersededBy: Type.Optional(
          Type.String({ description: "Optional replacement Fact ID (e.g. `F-009`) or actor label." }),
        ),
      }),
      async execute(_toolCallId, params) {
        const res = await supersedeFactFn({
          factId: String(params.factId),
          reason: String(params.reason || "Disproven by subsequent evidence"),
          supersededBy: params.supersededBy ? String(params.supersededBy) : undefined,
        });
        return {
          content: [
            {
              type: "text",
              text: res.ok
                ? `Superseded ${res.factId} (by ${res.supersededBy ?? "lead"}): ${res.reason ?? ""}`
                : `Failed to supersede ${res.factId}: ${res.error ?? "unknown error"}`,
            },
          ],
          details: res as unknown as Record<string, unknown>,
        };
      },
    });
  }

  if (ctx.markClaimDuplicate) {
    const markDuplicateFn = ctx.markClaimDuplicate;
    tools.push({
      name: "mark_claim_duplicate",
      label: "Mark Duplicate Claim",
      description:
        "Merge a concurrently filed duplicate claim into its canonical claim when both share the same root cause and entrypoint. " +
        "The original claim file stays immutable on disk; the canonical claim must exist and not be rejected/refuted/duplicate.",
      parameters: Type.Object({
        claimId: Type.String({ description: "Duplicate Claim ID to close (e.g. `C-005`)." }),
        duplicateOf: Type.String({ description: "Canonical Claim ID that subsumes it (e.g. `C-001`)." }),
        reason: Type.String({ description: "Concise reason explaining why both share the exact same root cause." }),
      }),
      async execute(_toolCallId, params) {
        const res = await markDuplicateFn({
          claimId: String(params.claimId),
          duplicateOf: String(params.duplicateOf),
          reason: String(params.reason || "Duplicate root cause"),
        });
        return {
          content: [
            {
              type: "text",
              text: res.ok
                ? `Merged ${res.claimId} as duplicate of ${res.duplicateOf}: ${res.reason ?? ""}`
                : `Failed to mark ${res.claimId} as duplicate: ${res.error ?? "unknown error"}`,
            },
          ],
          details: res as unknown as Record<string, unknown>,
        };
      },
    });
  }

  return tools;
}

/**
 * Investigator 1-level read-only context-folding probe (strictly depth <= 1; no recursive probes!).
 */
export function createInvestigatorProbeHandler(
  runProbe: (input: { question: string; scopePaths?: string[] }) => Promise<string>,
): SessionToolDefinition {
  return {
    name: "probe",
    label: "Read-Only Code Probe",
    description:
      "Spawn a single one-shot read-only sub-probe (depth 1 max) to answer a narrow helper/call-chain question " +
      "without bloating your main context window. Returns a concise factual answer with `file:line` citations.",
    parameters: Type.Object({
      question: Type.String({ description: "Specific factual code-flow question to answer." }),
      scopePaths: Type.Optional(
        Type.Array(Type.String(), { description: "Optional file/directory hints inside /repo." }),
      ),
    }),
    async execute(_toolCallId, params) {
      const answer = await runProbe({
        question: String(params.question),
        scopePaths: Array.isArray(params.scopePaths)
          ? params.scopePaths.map((p) => String(p))
          : undefined,
      });
      return {
        content: [{ type: "text", text: answer }],
        details: { ok: true },
      };
    },
  };
}

/**
 * Provisioner tools (`env_build` + `env_verify_boot`):
 * Seam #3 (V1 -> V2): pure-logic handlers with zero framework lock-in.
 * Builds an immutable target-service Docker image (preferring native `/repo` Dockerfile)
 * and verifies idempotent cold-boot in a brand-new offline non-root container.
 */
export function createProvisionerTools(
  sandboxRuntime: VerifierSandboxRuntime,
  agentId: string,
  defaultProfile = "default",
): SessionToolDefinition[] {
  const buildTool: SessionToolDefinition = {
    name: "env_build",
    label: "Build Target Service Runtime Image",
    description:
      "Build an immutable target-service runtime Docker image for offline real-service verification. " +
      "Mode 1 (preferred): provide `dockerfilePath` (relative to `/repo`, e.g. `Dockerfile` or `docker/Dockerfile`) to run `docker build` directly on the repo's native Dockerfile. " +
      "Mode 2 (fallback): provide `baseImage` + `setupScript` to compile/install dependencies under `/opt/flint` and commit a reusable snapshot image. " +
      "Mode 3: provide `baseImage` alone to select a stock image. " +
      "Next step after `env_build`: write `/audit/verified/_env/<profile>/boot.sh` and validate it with `env_verify_boot`.",
    parameters: Type.Object({
      profile: Type.Optional(
        Type.String({
          description: `Runtime profile name (default "${defaultProfile}", e.g. "default", "web", "worker").`,
        }),
      ),
      dockerfilePath: Type.Optional(
        Type.String({
          description: "Path to a native Dockerfile inside `/repo` (e.g. `Dockerfile` or `deploy/Dockerfile`).",
        }),
      ),
      buildContextSubdir: Type.Optional(
        Type.String({
          description: "Optional build context subdirectory inside `/repo` (default `.` = `/repo` root).",
        }),
      ),
      buildTarget: Type.Optional(
        Type.String({
          description: "Optional multi-stage Dockerfile `--target` stage name.",
        }),
      ),
      buildArgs: Type.Optional(
        Type.Record(Type.String(), Type.String(), {
          description: "Optional non-secret Docker `--build-arg` key-value pairs.",
        }),
      ),
      baseImage: Type.Optional(
        Type.String({
          description: "Fallback base image when no usable Dockerfile exists (e.g. `golang:1.24-bookworm`, `python:3.12-slim`, `node:22-slim`).",
        }),
      ),
      setupScript: Type.Optional(
        Type.String({
          description: "Fallback build/install shell script run inside `baseImage` with `/repo:ro` to persist artifacts under `/opt/flint`.",
        }),
      ),
      useInternalNetwork: Type.Optional(
        Type.Boolean({
          description: "Set true only if the runtime requires `--internal` (no-internet) networking.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      if (!sandboxRuntime.buildRuntimeImage) {
        throw new Error("Sandbox runtime does not support env_build.");
      }
      let bufferedChunk = "";
      let lastPushAt = 0;
      const pushProgress = (chunk: string, force = false) => {
        if (!onUpdate) return;
        bufferedChunk += chunk;
        const now = Date.now();
        if (force || now - lastPushAt >= 1000 || bufferedChunk.length >= 2048) {
          const text = bufferedChunk.slice(-2048);
          bufferedChunk = "";
          lastPushAt = now;
          try {
            onUpdate({ content: [{ type: "text", text }] });
          } catch {
            // ignore streaming callback errors
          }
        }
      };

      const profile = typeof params.profile === "string" && params.profile.trim()
        ? params.profile.trim()
        : defaultProfile;
      const rec = await sandboxRuntime.buildRuntimeImage({
        profile,
        dockerfilePath: typeof params.dockerfilePath === "string" ? params.dockerfilePath : undefined,
        buildContextSubdir: typeof params.buildContextSubdir === "string" ? params.buildContextSubdir : undefined,
        buildTarget: typeof params.buildTarget === "string" ? params.buildTarget : undefined,
        buildArgs:
          params.buildArgs && typeof params.buildArgs === "object" && !Array.isArray(params.buildArgs)
            ? (params.buildArgs as Record<string, string>)
            : undefined,
        baseImage: typeof params.baseImage === "string" ? params.baseImage : undefined,
        setupScript: typeof params.setupScript === "string" ? params.setupScript : undefined,
        useInternalNetwork: Boolean(params.useInternalNetwork),
        agentId,
        signal,
        onOutput: (chunk) => pushProgress(chunk),
      });
      if (bufferedChunk) pushProgress("", true);

      return {
        content: [
          {
            type: "text",
            text: [
              `Runtime image built: ${rec.image} (profile=${rec.profile}, kind=${rec.buildKind}${rec.sizeLabel ? `, size=${rec.sizeLabel}` : ""})`,
              `Status: ${rec.status} (offline cold-boot NOT yet verified)`,
              ...(rec.buildLogPath ? [`Build log: /audit/${rec.buildLogPath}`] : []),
              `Next: write an idempotent non-root cold-boot script at /audit/verified/_env/${rec.profile}/boot.sh (keeping default security settings intact and writing runtime state to /work), then call \`env_verify_boot\`.`,
            ].join("\n"),
          },
        ],
        details: rec as unknown as Record<string, unknown>,
      };
    },
  };

  const verifyBootTool: SessionToolDefinition = {
    name: "env_verify_boot",
    label: "Verify Offline Service Cold Boot",
    description:
      "Validate that your built runtime image + `/audit/verified/_env/<profile>/boot.sh` cold-boots the REAL target service " +
      "inside a brand-new offline (`--network none` or `--internal`), non-root (`--user uid:gid`, `--cap-drop=ALL`), read-only `/repo` container " +
      "with a fresh writable `/work` tmpfs, and passes `healthcheckCmd`. Only passing `env_verify_boot` promotes the profile to READY.",
    parameters: Type.Object({
      profile: Type.Optional(
        Type.String({
          description: `Runtime profile name previously built via env_build (default "${defaultProfile}").`,
        }),
      ),
      bootScriptPath: Type.String({
        description: `Path to the boot script under /audit/verified/_env/<profile>/ (e.g. \`verified/_env/${defaultProfile}/boot.sh\`).`,
      }),
      healthcheckCmd: Type.String({
        description:
          "Shell command executed inside the same offline container to prove the real target service is listening and serving requests (e.g. `curl -fsS http://127.0.0.1:8080/health` or a python/node socket+HTTP probe).",
      }),
      serviceUrl: Type.Optional(
        Type.String({
          description: "Base URL or address where the booted service listens (e.g. `http://127.0.0.1:8080`).",
        }),
      ),
      readinessTimeoutSec: Type.Optional(
        Type.Number({
          description: "Seconds to poll healthcheckCmd before failing (default 45, max 300).",
        }),
      ),
      useInternalNetwork: Type.Optional(
        Type.Boolean({
          description: "Optional override: true only if boot requires `--internal` (no-internet) networking.",
        }),
      ),
      summary: Type.Optional(
        Type.String({
          description: "Concise operator summary of what service/port/defaults this runtime boots.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      if (!sandboxRuntime.verifyRuntimeBoot) {
        throw new Error("Sandbox runtime does not support env_verify_boot.");
      }
      const profile = typeof params.profile === "string" && params.profile.trim()
        ? params.profile.trim()
        : defaultProfile;
      const res = await sandboxRuntime.verifyRuntimeBoot({
        profile,
        bootScriptRelPath: String(params.bootScriptPath ?? ""),
        healthcheckCmd: String(params.healthcheckCmd ?? ""),
        serviceUrl: typeof params.serviceUrl === "string" ? params.serviceUrl : undefined,
        readinessTimeoutSec: typeof params.readinessTimeoutSec === "number" ? params.readinessTimeoutSec : undefined,
        useInternalNetwork:
          typeof params.useInternalNetwork === "boolean" ? params.useInternalNetwork : undefined,
        summary: typeof params.summary === "string" ? params.summary : undefined,
        agentId,
        signal,
      });

      const sections = [
        res.passed
          ? `OFFLINE COLD-BOOT VERIFIED — RUNTIME PROFILE "${res.runtime.profile}" IS READY (${res.durationMs}ms)`
          : `OFFLINE COLD-BOOT FAILED for profile "${res.runtime.profile}" (${res.durationMs}ms)`,
        `Image: ${res.runtime.image}`,
        `Boot script: /audit/${res.runtime.bootScriptRelPath ?? params.bootScriptPath}`,
        ...(res.runtime.serviceUrl ? [`Service URL: ${res.runtime.serviceUrl}`] : []),
        `Boot log: /audit/${res.bootLogPath}`,
        res.passed
          ? "Shared runtime ledger updated (`/audit/verified/_env/_runtimes.md`). Write a concise `/audit/verified/_env/<profile>/README.md` if helpful, then output your final `STATUS: READY` summary."
          : "Diagnose the failure from STDOUT/STDERR below (common causes: hardcoded root-only write path instead of `/work`, missing env var, or wrong port), fix `boot.sh` or rebuild the image, and re-run `env_verify_boot`.",
        "",
        "## STDOUT",
        res.stdout || "(empty)",
        "",
        "## STDERR",
        res.stderr || "(empty)",
      ];

      return {
        content: [{ type: "text", text: sections.join("\n") }],
        details: {
          passed: res.passed,
          profile: res.runtime.profile,
          status: res.runtime.status,
          image: res.runtime.image,
          bootLogPath: res.bootLogPath,
          durationMs: res.durationMs,
        },
      };
    },
  };

  return [buildTool, verifyBootTool];
}

/**
 * Verifier on-demand L2 snapshot builder (only invoked when dependencies/service boot are truly needed).
 */
export function createVerifierPrepareHandler(
  sandboxRuntime: VerifierSandboxRuntime,
  claimId?: string,
): SessionToolDefinition {
  return {
    name: "sandbox_prepare",
    label: "Prepare Offline Verification Snapshot",
    description:
      "L2 on-demand build or base-image selection step. " +
      "To switch directly to an official stock Docker image (e.g. `golang:1.26-bookworm`, `python:3.12-slim`) OR reuse an existing peer `flint-snap-*` snapshot with ZERO commit overhead, pass `baseImage` and OMIT `setupScript`. " +
      "When extra dependencies/builds are truly required, provide `setupScript` to build once under `/opt/flint` with controlled network access, commit a reusable read-only snapshot, and switch subsequent `bash` executions strictly back to offline (`--network none` or `--internal`).",
    parameters: Type.Object({
      baseImage: Type.String({
        description:
          "Official base Docker image (e.g. `node:22-slim`, `python:3.12-slim`) OR an existing peer `flint-snap-*` snapshot from `/audit/verified/_env/_snapshots.md`.",
      }),
      setupScript: Type.Optional(
        Type.String({
          description:
            "Shell commands (runs under bash when available, else sh) to install/build dependencies under `/opt/flint` from read-only `/repo`. Omit to reuse an existing peer `flint-snap-*` snapshot directly.",
        }),
      ),
      useInternalNetwork: Type.Optional(
        Type.Boolean({
          description: "Set true only if target requires container-to-container `--internal` (no-internet) networking.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      let bufferedChunk = "";
      let lastPushAt = 0;
      const pushProgress = (chunk: string, force = false) => {
        if (!onUpdate) return;
        bufferedChunk += chunk;
        const now = Date.now();
        if (force || now - lastPushAt >= 1000 || bufferedChunk.length >= 2048) {
          const text = bufferedChunk.slice(-2048);
          bufferedChunk = "";
          lastPushAt = now;
          try {
            onUpdate({ content: [{ type: "text", text }] });
          } catch {
            // ignore streaming update callback errors
          }
        }
      };

      try {
        const res = await sandboxRuntime.prepareSnapshot({
          baseImage: String(params.baseImage),
          setupScript: params.setupScript !== undefined ? String(params.setupScript) : undefined,
          useInternalNetwork: Boolean(params.useInternalNetwork),
          claimId,
          signal,
          onOutput: (chunk) => pushProgress(chunk),
        });
        if (bufferedChunk) pushProgress("", true);
        const metaParts = [
          res.cached ? "reused snapshot" : "newly built",
          res.durationSec !== undefined ? `${res.durationSec}s` : null,
          res.sizeLabel || null,
        ].filter(Boolean);
        const isStockImageDirect = !res.logPath && res.snapshotImage === res.baseImage;
        return {
          content: [
            {
              type: "text",
              text: [
                `Snapshot ready: ${res.snapshotImage} (${isStockImageDirect ? "stock base image — no commit needed" : metaParts.join(", ")})`,
                `Base image: ${res.baseImage}`,
                `Persisted build directory inside container: /opt/flint (use /work for scratch files and /audit/verified/${claimId ?? "<claimId>"}/ for PoC scripts)`,
                `Network mode for subsequent bash/PoC runs: ${res.useInternalNetwork ? "--internal (no internet)" : "--network none"}`,
                ...(res.logPath ? [`Full build log: ${res.logPath}`] : []),
                `Shared snapshots ledger updated: /audit/verified/_env/_snapshots.md`,
              ].join("\n"),
            },
          ],
          details: res as unknown as Record<string, unknown>,
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        const baseErr = err instanceof Error ? err.message : String(err);
        const peerIndex = (await sandboxRuntime.formatPeerEnvIndex?.().catch(() => ""))?.trim();
        if (peerIndex) {
          throw new Error(`${baseErr}\n\n${peerIndex}`);
        }
        throw err;
      }
    },
  };
}

/**
 * Verifier live self-check tool (`verify_poc_replay`):
 * Runs the EXACT same offline deterministic replay contract that Flint enforces on completion
 * (`--network none|--internal`, `/repo:ro`, `/audit/verified/<CLAIM_ID>:ro`, fresh writable `/work`)
 * while the Verifier is still alive so it can catch `EROFS`, missing env vars, or dirty `/work`
 * assumptions and self-heal in 1 turn instead of failing after exit.
 * Never replaces the engine's final independent replay gate or overwrites `verified/<C>/replay.log`.
 */
export function createVerifierReplayCheckHandler(
  sandboxRuntime: VerifierSandboxRuntime,
  claimId?: string,
): SessionToolDefinition {
  return {
    name: "verify_poc_replay",
    label: "Self-Check PoC Deterministic Replay",
    description:
      "Dry-run your PoC inside a brand-new offline deterministic replay container matching Flint's final gate " +
      "(`/repo:ro`, `/audit/verified/<CLAIM_ID>:ro`, fresh writable `/work`, `--network none` or `--internal`). " +
      "Call this BEFORE returning `VERDICT: CONFIRMED` to verify your PoC does not depend on leftover `/work` files " +
      "or write into read-only `/audit/verified/<CLAIM_ID>/`. Flint still independently runs the final replay gate on completion.",
    parameters: Type.Object({
      pocPath: Type.String({
        description: "Path to the saved PoC script inside `/audit/verified/<CLAIM_ID>/` (e.g. `verified/C-001/poc.py`).",
      }),
      command: Type.String({
        description: "Exact shell command to execute (must invoke the saved PoC script, e.g. `python3 /audit/verified/C-001/poc.py`).",
      }),
      runtimeProfile: Type.Optional(
        Type.String({
          description:
            "Optional ready Provisioner runtime profile name (e.g. `default`) to run this replay against.",
        }),
      ),
      useInternalNetwork: Type.Optional(
        Type.Boolean({
          description: "Optional override: true only if PoC requires `--internal` (no-internet) networking.",
        }),
      ),
      timeoutSec: Type.Optional(
        Type.Number({
          description: "Optional timeout in seconds (default 300).",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      if (!claimId) {
        throw new Error("verify_poc_replay requires a bound claimId.");
      }
      const res = await sandboxRuntime.runDeterministicReplay({
        claimId,
        pocRelPath: String(params.pocPath ?? ""),
        command: String(params.command ?? ""),
        runtimeProfile: typeof params.runtimeProfile === "string" ? params.runtimeProfile : undefined,
        useInternalNetwork:
          typeof params.useInternalNetwork === "boolean" ? params.useInternalNetwork : undefined,
        timeoutSec: typeof params.timeoutSec === "number" ? params.timeoutSec : undefined,
        mode: "self_check",
        signal,
      });

      const statusLine = res.passed
        ? `REPLAY SELF-CHECK PASSED (exit=0, ${res.durationMs}ms${res.pocSha256 ? `, poc_sha256=${res.pocSha256.slice(0, 12)}` : ""})`
        : res.infraFailure
          ? `REPLAY SELF-CHECK INFRA ERROR (container failed to start, ${res.durationMs}ms — NOT a PoC failure)`
          : `REPLAY SELF-CHECK FAILED (exit=${res.exitCode}, ${res.durationMs}ms)`;

      const sections = [
        statusLine,
        res.passed
          ? "Your PoC succeeded in a clean offline replay container (`/audit/verified/<CLAIM_ID>` read-only, fresh `/work`). You may now return your final verdict."
          : res.infraFailure
            ? "The replay container failed to start due to temporary host Docker contention; your PoC was NOT executed. Retry `verify_poc_replay` without blaming or modifying working PoC logic."
            : "Fix the PoC or command (e.g., write runtime scratch/evidence files to `/work` or `/tmp`, NOT `/audit/verified/<CLAIM_ID>`, and include any needed `PYTHONPATH`/`NODE_PATH`) and re-run `verify_poc_replay`.",
        "",
        "## STDOUT",
        res.stdout || "(empty)",
        "",
        "## STDERR",
        res.stderr || "(empty)",
      ];

      return {
        content: [{ type: "text", text: sections.join("\n") }],
        details: {
          passed: res.passed,
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          pocSha256: res.pocSha256,
        },
      };
    },
  };
}
