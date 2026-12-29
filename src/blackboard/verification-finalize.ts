import type { IAuditEventBus, IBlackboardStore, VerifierSandboxRuntime } from "../core-interfaces.js";
import type { VerificationBlockReason, VerificationRecord } from "../types.js";
import { derivePocPathFromCommand, parseVerificationReport } from "./store.js";

export interface FinalizeClaimVerificationInput {
  blackboard: IBlackboardStore;
  eventBus: IAuditEventBus;
  sandboxRuntime?: VerifierSandboxRuntime;
  claimId: string;
  agentId: string;
  model: string;
  rawText: string;
  emptyReceipt?: string;
  /** Claim version captured when the verifier was dispatched; rejects stale v1 results on v2 claims. */
  expectedClaimVersion?: number;
  /** True when the verifier encountered typed `[Flint Sandbox Infra: ...]` errors during execution. */
  recentHasInfraError?: boolean;
  signal?: AbortSignal;
  /** Optional engine observability hooks around clean-room replay execution. */
  onReplayStart?: (command: string) => void;
  onReplayEnd?: () => void;
  /** When true (orchestrator), replay infra outage leaves claim `passed` instead of recording terminal ENV_BLOCKED. */
  keepPassedOnReplayInfraFailure?: boolean;
}

export type FinalizeClaimVerificationOutcome =
  | { kind: "missing"; summary: string }
  | { kind: "stale_version"; summary: string }
  | { kind: "infra_retryable"; summary: string }
  | { kind: "recorded"; record: VerificationRecord; summary: string };

/**
 * Pure, framework-independent verification finalization pipeline shared by BOTH
 * `AuditOrchestrator` and on-demand `FlintRunner.verifyClaim` (eliminates drift & aligns with V1->V2 Seam #1):
 * - Enforces claim version parity (`expectedClaimVersion === claim.version`);
 * - Releases the Verifier's dev persistent lease BEFORE clean-room `final_gate` replay (zero TOCTOU / crosstalk);
 * - Derives omitted `POC_PATH` from `POC_COMMAND` when unambiguously present;
 * - Classifies `blockReason` strictly from physical facts (`infra` / `harness` / `target`) with zero keyword regexes;
 * - Propagates Verifier self-declared `proofMode` (`real_service` | `direct_import` | `extracted_harness`).
 */
export async function finalizeClaimVerification(
  input: FinalizeClaimVerificationInput,
): Promise<FinalizeClaimVerificationOutcome> {
  if (input.signal?.aborted) {
    throw new Error("aborted");
  }

  const claim = await input.blackboard.getClaim(input.claimId, false);
  if (!claim) {
    return { kind: "missing", summary: input.rawText || input.emptyReceipt || "" };
  }

  if (
    input.expectedClaimVersion !== undefined &&
    claim.version !== input.expectedClaimVersion
  ) {
    return {
      kind: "stale_version",
      summary: `Verification for ${input.claimId} (v${input.expectedClaimVersion}) superseded because ${input.claimId} is now at v${claim.version}.`,
    };
  }

  let parsed;
  try {
    parsed = parseVerificationReport(input.rawText);
  } catch {
    parsed = {
      verdict: "ENV_BLOCKED" as const,
      tier: "L1" as const,
      proofMode: undefined,
      runtimeProfile: undefined,
      defaultConfig: undefined,
      configDiff: undefined,
      observedImpact: undefined,
      negativeControl: undefined,
      summary:
        input.rawText.replace(/\s+/g, " ").trim() ||
        input.emptyReceipt ||
        "Verifier output lacked explicit verdict header.",
      pocPath: undefined,
      pocCommand: undefined,
      missingDependencies: ["unstructured verifier response"],
      selfCheckCommands: undefined,
    };
  }

  const resolvedPocPath =
    parsed.pocPath || derivePocPathFromCommand(parsed.pocCommand, input.claimId);

  let finalVerdict = parsed.verdict;
  let finalSummary = parsed.summary;
  let blockReason: VerificationBlockReason | undefined;
  let replayExitCode: number | undefined;
  let replayPassed: boolean | undefined;
  let replayLogPath: string | undefined;
  let pocSha256: string | undefined;
  let pocBytes: number | undefined;
  let replayLogSha256: string | undefined;

  if (finalVerdict === "CONFIRMED") {
    if (!input.sandboxRuntime) {
      finalVerdict = "ENV_BLOCKED";
      blockReason = "infra";
      replayPassed = false;
      finalSummary = `Downgraded from CONFIRMED to ENV_BLOCKED: dynamic sandbox runtime is unavailable for independent replay. Original summary: ${parsed.summary}`;
    } else if (!resolvedPocPath || !parsed.pocCommand) {
      finalVerdict = "ENV_BLOCKED";
      blockReason = "harness";
      replayPassed = false;
      finalSummary = `Downgraded from CONFIRMED to ENV_BLOCKED: missing reproducible POC_PATH or POC_COMMAND. Original summary: ${parsed.summary}`;
    } else {
      // Tear down the Verifier's dev persistent container lease BEFORE hashing/running clean-room replay
      // so background processes in dev cannot mutate PoC files (TOCTOU) or answer over `--internal`!
      if (input.sandboxRuntime.releaseClaimContainer) {
        await input.sandboxRuntime
          .releaseClaimContainer(input.claimId, input.agentId)
          .catch(() => {});
      }
      if (input.signal?.aborted) {
        throw new Error("aborted");
      }

      const resolvedRuntimeProfile =
        parsed.runtimeProfile &&
        input.sandboxRuntime.getRuntimeProfile?.(parsed.runtimeProfile)?.status === "ready"
          ? parsed.runtimeProfile
          : undefined;
      const runtimeImage = resolvedRuntimeProfile
        ? input.sandboxRuntime.getRuntimeProfile?.(resolvedRuntimeProfile)?.image
        : undefined;

      input.onReplayStart?.(parsed.pocCommand);
      let replay;
      try {
        replay = await input.sandboxRuntime.runDeterministicReplay({
          claimId: input.claimId,
          pocRelPath: resolvedPocPath,
          command: parsed.pocCommand,
          ...(runtimeImage ? { image: runtimeImage } : {}),
          ...(resolvedRuntimeProfile ? { runtimeProfile: resolvedRuntimeProfile } : {}),
          mode: "final_gate",
          signal: input.signal,
        });
      } finally {
        input.onReplayEnd?.();
      }

      if (input.signal?.aborted) {
        throw new Error("aborted");
      }

      replayExitCode = replay.exitCode;
      replayPassed = replay.passed;
      replayLogPath = replay.logPath;
      pocSha256 = replay.pocSha256;
      pocBytes = replay.pocBytes;
      replayLogSha256 = replay.replayLogSha256;

      input.eventBus.emit({
        type: "replay_check",
        claimId: input.claimId,
        passed: replay.passed,
        exitCode: replay.exitCode,
        logPath: replay.logPath,
      });

      if (!replay.passed && replay.infraFailure && input.keepPassedOnReplayInfraFailure) {
        return {
          kind: "infra_retryable",
          summary: `Verifier Infra Failure for ${input.claimId}: clean-room replay container failed to start under host Docker congestion (NOT a PoC or target failure; see ${replay.logPath}). Claim remains \`passed\` (unverified) — respawn verifier once Docker pressure clears.`,
        };
      }

      if (!replay.passed) {
        finalVerdict = "ENV_BLOCKED";
        blockReason = replay.infraFailure ? "infra" : "harness";
        finalSummary = replay.infraFailure
          ? `Deterministic Replay container failed to start (infra error, NOT a PoC failure; see ${replay.logPath}). Original summary: ${parsed.summary}`
          : `Deterministic Replay FAILED (exit=${replay.exitCode}) — cannot promote to CONFIRMED. Inspect ${replay.logPath}. Original summary: ${parsed.summary}`;
      }
    }
  } else if (finalVerdict === "ENV_BLOCKED") {
    // Strictly physical classification (zero keyword regex heuristics!)
    if (input.recentHasInfraError || parsed.summary.includes("[Flint Sandbox Infra:")) {
      blockReason = "infra";
    } else if ((parsed.missingDependencies ?? []).includes("unstructured verifier response")) {
      blockReason = "harness";
    } else {
      blockReason = "target";
    }
  }

  const resolvedDefaultConfig =
    parsed.configDiff
      ? false
      : typeof parsed.defaultConfig === "boolean"
        ? parsed.defaultConfig
        : undefined;

  const record = await input.blackboard.recordVerificationResult({
    claimId: input.claimId,
    verdict: finalVerdict,
    blockReason,
    proofMode: finalVerdict === "CONFIRMED" ? parsed.proofMode : undefined,
    runtimeProfile: parsed.runtimeProfile,
    defaultConfig: resolvedDefaultConfig,
    configDiff: parsed.configDiff,
    observedImpact: parsed.observedImpact,
    negativeControl: parsed.negativeControl,
    agentId: input.agentId,
    model: input.model,
    tier: parsed.tier,
    pocPath: resolvedPocPath,
    pocCommand: parsed.pocCommand,
    pocSha256,
    pocBytes,
    replayExitCode,
    replayPassed,
    replayLogPath,
    replayLogSha256,
    summary: finalSummary,
    missingDependencies: parsed.missingDependencies,
    selfCheckCommands: parsed.selfCheckCommands,
    reportMarkdown: input.rawText,
  });

  const proofTag = record.proofMode ? `/${record.proofMode}` : "";
  const cfgTag =
    record.defaultConfig === false
      ? ` [non-default${record.configDiff ? `: ${record.configDiff}` : ""}]`
      : "";
  const summary = `Verifier Result for ${input.claimId}: ${record.verdict}${record.blockReason ? ` (${record.blockReason})` : ""} [${record.tier}${proofTag}]${cfgTag}${replayPassed !== undefined ? ` (replay=${replayPassed ? "PASS" : "FAIL"})` : ""} — ${record.summary}`;
  return { kind: "recorded", record, summary };
}
