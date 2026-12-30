import crypto from "node:crypto";
import path from "node:path";
import type { IAuditEventBus, IBlackboardStore, VerifierSandboxRuntime } from "../core-interfaces.js";
import type { AgentSessionFactory } from "../session/types.js";
import type {
  ModelSpec,
  TokenUsageDelta,
  VerificationBlockReason,
  VerificationRecord,
  VerificationSourceBasis,
} from "../types.js";
import { derivePocPathFromCommand, parseVerificationReport } from "./store.js";

export interface LocalFixPatchReviewInput {
  claimId: string;
  claimTitle: string;
  claimAnchors: string[];
  maskedByClaimId: string;
  maskedByTitle: string;
  maskedBySummary: string;
  maskedByAnchors: string[];
  patchRelPath: string;
  patchContent: string;
  pocCommand: string;
}

export interface LocalFixPatchReviewResult {
  approved: boolean;
  summary: string;
  model?: string;
}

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
  /**
   * Independent zero-history Adversary diff reviewer invoked ONLY when `SOURCE_BASIS: after_local_fixes`
   * is declared. Fail-closed: if provided and `!approved`, promotion to `CONFIRMED` is rejected.
   */
  reviewLocalFixPatch?: (input: LocalFixPatchReviewInput) => Promise<LocalFixPatchReviewResult>;
}

export type FinalizeClaimVerificationOutcome =
  | { kind: "missing"; summary: string }
  | { kind: "stale_version"; summary: string }
  | { kind: "infra_retryable"; summary: string }
  | { kind: "recorded"; record: VerificationRecord; summary: string };

const SAFE_CLAIM_DIR_RE = /[^A-Za-z0-9._-]/g;
const RESERVED_CLAIM_META_FILES = new Set(["adversary.md", "verification.md", "verdict.md", "replay.log"]);

function sanitizeClaimDir(claimId: string): string {
  return claimId.replace(SAFE_CLAIM_DIR_RE, "-").slice(0, 64) || "claim";
}

function normalizeRepoFilePath(raw: string): string | null {
  let s = raw.trim().replace(/^['"`]+|['"`]+$/g, "");
  if (!s || s === "/dev/null") return null;
  // Strip optional tab timestamp suffix from unified diff headers (`--- a/foo.c\t2026-...`)
  const tabIdx = s.indexOf("\t");
  if (tabIdx >= 0) s = s.slice(0, tabIdx).trim();
  // Strip optional `:line(-end)?` suffix from code anchors
  s = s.replace(/:\d+(?:-\d+)?$/, "");
  // Strip unified diff a/ or b/ prefix, then optional /repo/ or repo/ or ./
  if (s.startsWith("a/") || s.startsWith("b/")) s = s.slice(2);
  if (s.startsWith("/repo/")) s = s.slice("/repo/".length);
  else if (s.startsWith("repo/")) s = s.slice("repo/".length);
  while (s.startsWith("./")) s = s.slice(2);
  if (!s || s.includes("\0") || s.includes("\\")) return null;
  if (s.startsWith("/")) return null;
  const normalized = path.posix.normalize(s);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    return null;
  }
  return normalized;
}

export interface ParsedUnifiedDiffResult {
  ok: boolean;
  files: string[];
  error?: string;
}

/**
 * Pure deterministic validator for a unified diff patch (`masking-fix.patch`):
 * - Rejects empty files, binary patches, symlink mode changes, and absolute/traversal paths;
 * - Requires at least one valid modified repo path, one `@@` hunk, and one added/removed line.
 */
export function parseUnifiedDiffFiles(patchText: string): ParsedUnifiedDiffResult {
  if (!patchText || !patchText.trim()) {
    return { ok: false, files: [], error: "local fix patch is empty" };
  }
  const lines = patchText.split(/\r?\n/);
  const files = new Set<string>();
  let hasHunk = false;
  let hasChangeLine = false;
  let oldRemaining = 0;
  let newRemaining = 0;

  for (const line of lines) {
    const inHunk = oldRemaining > 0 || newRemaining > 0;
    if (inHunk) {
      if (line.startsWith("\\")) {
        continue;
      }
      if (line.startsWith("-")) {
        if (oldRemaining > 0) {
          oldRemaining -= 1;
          hasChangeLine = true;
          continue;
        }
      } else if (line.startsWith("+")) {
        if (newRemaining > 0) {
          newRemaining -= 1;
          hasChangeLine = true;
          continue;
        }
      } else if (line.startsWith(" ") || line === "") {
        if (oldRemaining > 0) oldRemaining -= 1;
        if (newRemaining > 0) newRemaining -= 1;
        continue;
      } else {
        // Non-hunk header encountered before counts reached zero; exit hunk state and parse header below.
        oldRemaining = 0;
        newRemaining = 0;
      }
    }

    if (/^GIT binary patch\b/.test(line) || /^Binary files .+ differ$/.test(line)) {
      return { ok: false, files: [], error: "binary patches are forbidden in local_fix_patch" };
    }
    if (/^(?:old mode|new mode|new file mode|deleted file mode)\s+120000\b/.test(line)) {
      return { ok: false, files: [], error: "symlink mode changes are forbidden in local_fix_patch" };
    }
    const gitMatch = line.match(/^diff --git\s+(\S+)\s+(\S+)$/);
    if (gitMatch) {
      for (const raw of [gitMatch[1], gitMatch[2]]) {
        const norm = normalizeRepoFilePath(raw);
        if (!norm) {
          return { ok: false, files: [], error: `invalid or escaping file path in diff header: "${raw}"` };
        }
        files.add(norm);
      }
      continue;
    }
    const renameCopyMatch = line.match(/^(?:rename|copy)\s+(?:from|to)\s+(.+)$/);
    if (renameCopyMatch) {
      const norm = normalizeRepoFilePath(renameCopyMatch[1]);
      if (!norm) {
        return {
          ok: false,
          files: [],
          error: `invalid or escaping file path in rename/copy header: "${renameCopyMatch[1]}"`,
        };
      }
      files.add(norm);
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      const raw = line.slice(4).trim();
      const tabCut = raw.includes("\t") ? raw.slice(0, raw.indexOf("\t")).trim() : raw;
      if (tabCut === "/dev/null") continue;
      const norm = normalizeRepoFilePath(raw);
      if (!norm) {
        return { ok: false, files: [], error: `invalid or escaping file path in unified diff header: "${raw}"` };
      }
      files.add(norm);
      continue;
    }
    const hunkMatch = line.match(/^@@\s+-\d+(?:,(\d+))?\s+\+\d+(?:,(\d+))?\s+@@/);
    if (hunkMatch) {
      hasHunk = true;
      oldRemaining = hunkMatch[1] !== undefined ? Number(hunkMatch[1]) : 1;
      newRemaining = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      continue;
    }
  }

  if (files.size === 0) {
    return { ok: false, files: [], error: "local fix patch contains no valid unified diff file headers" };
  }
  if (!hasHunk || !hasChangeLine) {
    return { ok: false, files: [], error: "local fix patch contains no valid unified diff hunks/changes" };
  }
  return { ok: true, files: [...files].sort() };
}

function fileMatchesAllowedAnchors(diffFile: string, allowedAnchors: Set<string>): boolean {
  if (allowedAnchors.has(diffFile)) return true;
  for (const allowed of allowedAnchors) {
    // Allow matching bare basename anchor (e.g. `tif_color.c`) against full repo relative path (`libtiff/tif_color.c`),
    // while strictly preventing substring collisions like `color.c` matching `tif_color.c`.
    if (!allowed.includes("/") && diffFile.endsWith(`/${allowed}`)) {
      return true;
    }
  }
  return false;
}

export interface LocalFixPatchValidationResult {
  ok: boolean;
  error?: string;
  maskedByClaimId?: string;
  maskedByTitle?: string;
  maskedBySummary?: string;
  maskedByAnchors?: string[];
  patchRelPath?: string;
  patchContent?: string;
  patchSha256?: string;
  touchedFiles?: string[];
}

/**
 * Deterministic physical-fact validation of an `after_local_fixes` verification claim:
 * 1. `maskedByClaimId` must name an existing, distinct, already-CONFIRMED claim (no cycles).
 * 2. `localFixPatchPath` must reside inside `verified/<claimId>/`, exist, and be a valid unified diff.
 * 3. Every file modified by the patch must lie within the verified anchor files of `maskedByClaimId`.
 */
export async function validateLocalFixPatch(input: {
  blackboard: IBlackboardStore;
  claimId: string;
  maskedByClaimId?: string;
  localFixPatchPath?: string;
}): Promise<LocalFixPatchValidationResult> {
  const maskedById = input.maskedByClaimId?.trim().toUpperCase();
  if (!maskedById || !/^C-\d+$/.test(maskedById)) {
    return {
      ok: false,
      error: "after_local_fixes verification requires a valid MASKED_BY: C-xxx claim ID pointing to an already-CONFIRMED upstream masking vulnerability.",
    };
  }
  if (maskedById === input.claimId.toUpperCase()) {
    return {
      ok: false,
      error: `MASKED_BY cannot reference the same claim (${input.claimId}).`,
    };
  }

  const maskedBy = await input.blackboard.getClaim(maskedById, false);
  if (!maskedBy) {
    return {
      ok: false,
      error: `MASKED_BY claim ${maskedById} does not exist on the blackboard.`,
    };
  }
  if (maskedBy.status !== "confirmed" || maskedBy.verification?.verdict !== "CONFIRMED") {
    return {
      ok: false,
      error: `MASKED_BY claim ${maskedById} is not yet CONFIRMED (current status=${maskedBy.status}). Confirm the masking bug first before verifying downstream ${input.claimId} with after_local_fixes.`,
    };
  }
  if (maskedBy.verification?.maskedByClaimId?.toUpperCase() === input.claimId.toUpperCase()) {
    return {
      ok: false,
      error: `Cyclic MASKED_BY relationship between ${input.claimId} and ${maskedById}.`,
    };
  }

  const rawPatch = input.localFixPatchPath?.trim();
  if (!rawPatch) {
    return {
      ok: false,
      error: "after_local_fixes verification requires LOCAL_FIX_PATCH pointing to a unified diff inside verified/<CLAIM_ID>/.",
    };
  }
  const normPatch = path.posix.normalize(rawPatch.replace(/\\/g, "/").replace(/^\/audit\//i, "").replace(/^\.\//, ""));
  const safeClaimDir = sanitizeClaimDir(input.claimId);
  const expectedPrefix = `verified/${safeClaimDir}/`;
  if (
    !normPatch.startsWith(expectedPrefix) ||
    normPatch === expectedPrefix ||
    normPatch.includes("/../") ||
    normPatch.startsWith("../")
  ) {
    return {
      ok: false,
      error: `LOCAL_FIX_PATCH must reside strictly inside "${expectedPrefix}" (got "${rawPatch}").`,
    };
  }
  if (RESERVED_CLAIM_META_FILES.has(path.posix.basename(normPatch).toLowerCase())) {
    return {
      ok: false,
      error: `LOCAL_FIX_PATCH cannot point to reserved report/log file "${normPatch}".`,
    };
  }

  let patchContent: string;
  try {
    const read = await input.blackboard.readSafeFile(normPatch);
    const resolvedRel = read.relPath.replace(/\\/g, "/");
    if (!resolvedRel.startsWith(expectedPrefix) || resolvedRel === expectedPrefix) {
      return {
        ok: false,
        error: `LOCAL_FIX_PATCH "${normPatch}" resolves outside "${expectedPrefix}" (resolved to "${resolvedRel}").`,
      };
    }
    patchContent = read.content;
  } catch (err) {
    return {
      ok: false,
      error: `LOCAL_FIX_PATCH "${normPatch}" could not be read: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const parsedDiff = parseUnifiedDiffFiles(patchContent);
  if (!parsedDiff.ok) {
    return {
      ok: false,
      error: `Invalid LOCAL_FIX_PATCH "${normPatch}": ${parsedDiff.error}`,
    };
  }

  const rawAllowedAnchors = [
    ...(maskedBy.anchors ?? []),
    ...(maskedBy.adversaryVerdict?.counterEvidenceAnchors ?? []),
  ];
  const allowedFiles = new Set<string>();
  for (const a of rawAllowedAnchors) {
    const norm = normalizeRepoFilePath(a);
    if (norm) allowedFiles.add(norm);
  }
  if (allowedFiles.size === 0) {
    return {
      ok: false,
      error: `MASKED_BY claim ${maskedById} has no verified source file anchors to bound LOCAL_FIX_PATCH scope.`,
    };
  }

  const outOfScopeFiles = parsedDiff.files.filter((f) => !fileMatchesAllowedAnchors(f, allowedFiles));
  if (outOfScopeFiles.length > 0) {
    return {
      ok: false,
      error: `LOCAL_FIX_PATCH modifies file(s) outside confirmed MASKED_BY ${maskedById} anchors (${outOfScopeFiles.join(", ")} not in [${[...allowedFiles].sort().join(", ")}]).`,
    };
  }

  const patchSha256 = crypto.createHash("sha256").update(patchContent, "utf8").digest("hex");
  return {
    ok: true,
    maskedByClaimId: maskedBy.id,
    maskedByTitle: maskedBy.title,
    maskedBySummary: maskedBy.verification?.summary || maskedBy.adversaryVerdict?.summary || maskedBy.title,
    maskedByAnchors: rawAllowedAnchors,
    patchRelPath: normPatch,
    patchContent,
    patchSha256,
    touchedFiles: parsedDiff.files,
  };
}

/**
 * Shared, zero-tool, zero-shared-history Adversary diff reviewer for `after_local_fixes` patches.
 * Ensures the patch ONLY fixes the confirmed upstream masking vulnerability and does NOT weaken
 * unrelated security checks, mock target logic, or fabricate/modify the downstream vulnerability.
 * Fail-closed on ambiguous output or session error.
 */
export async function reviewLocalFixPatchWithAdversary(input: {
  sessionFactory: AgentSessionFactory;
  repoPath: string;
  auditDir: string;
  adversaryModel: ModelSpec;
  review: LocalFixPatchReviewInput;
  onUsage?: (agentId: string, usage: TokenUsageDelta) => void;
}): Promise<LocalFixPatchReviewResult> {
  const safeClaim = sanitizeClaimDir(input.review.claimId);
  const agentId = `patch-review-${safeClaim}-${crypto.randomBytes(2).toString("hex")}`;
  const systemPrompt = [
    "You are a **Flint Independent Patch Integrity Reviewer (Adversary)**.",
    "You operate with ZERO shared history and NO access to investigator/verifier notes.",
    "A Verifier claims that a downstream vulnerability cannot be reached on the unmodified repository because an already-CONFIRMED upstream vulnerability crashes/aborts first, so it applied a local unified diff patch to a working copy before running its PoC.",
    "Your ONLY task is to audit the unified diff below and decide strictly whether the patch is a legitimate, minimal fix for the upstream masking vulnerability:",
    "- Approve (`VERDICT: PATCH_VALID`) ONLY if the diff narrowly fixes the confirmed upstream masking bug without weakening unrelated security/bounds/auth checks, without mocking/stubbing target business logic, and without injecting, widening, or modifying the downstream target vulnerability.",
    "- Reject (`VERDICT: PATCH_INVALID`) if the diff alters the downstream target function/vulnerability, relaxes authentication/authorization/validation checks, introduces a bug to force a crash, or makes unrelated edits beyond fixing the masking bug.",
    "Begin your reply with EXACTLY these two lines:",
    "VERDICT: PATCH_VALID | PATCH_INVALID",
    "SUMMARY: One concise factual sentence justifying your decision.",
  ].join("\n");

  const prompt = [
    "## Confirmed Upstream Masking Vulnerability (Allowed Fix Target)",
    `- Claim ID: ${input.review.maskedByClaimId}`,
    `- Title: ${input.review.maskedByTitle}`,
    `- Verified Anchors: ${input.review.maskedByAnchors.join(", ") || "(none)"}`,
    `- Verified Summary: ${input.review.maskedBySummary}`,
    "",
    "## Downstream Target Vulnerability Being Verified",
    `- Claim ID: ${input.review.claimId}`,
    `- Title: ${input.review.claimTitle}`,
    `- Claim Anchors: ${input.review.claimAnchors.join(", ") || "(none)"}`,
    `- PoC Command: ${input.review.pocCommand}`,
    "",
    `## Proposed Local Fix Patch (${input.review.patchRelPath})`,
    "```diff",
    input.review.patchContent.trim(),
    "```",
  ].join("\n");

  let session: Awaited<ReturnType<AgentSessionFactory>> | null = null;
  let unsub: (() => void) | null = null;
  try {
    session = await input.sessionFactory({
      agentId,
      role: "adversary",
      repoPath: input.repoPath,
      auditDir: input.auditDir,
      model: input.adversaryModel,
      systemPrompt,
      skills: [],
      customTools: [],
      sandboxMode: "static",
      hideNotesDir: true,
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: false,
      disableNativeTools: true,
    });
    unsub = session.subscribe((ev) => {
      if (ev.type === "usage") {
        input.onUsage?.(agentId, ev.usage);
      }
    });
    const reply = (await session.prompt(prompt)).trim();
    const head = reply.split(/\r?\n/).slice(0, 12).join("\n");
    const verdictMatch = head.match(/^\s*(?:[*#`>-]\s*)*VERDICT\s*[:：]\s*(PATCH_VALID|PATCH_INVALID)\b/im);
    const summaryMatch = head.match(/^\s*(?:[*#`>-]\s*)*SUMMARY\s*[:：]\s*(.+)$/im);
    const summary =
      summaryMatch?.[1]?.trim() ||
      reply.replace(/\s+/g, " ").trim().slice(0, 240) ||
      "Adversary patch review returned empty output.";
    if (!verdictMatch) {
      return {
        approved: false,
        summary: `Ambiguous Adversary patch review output (fail-closed): ${summary}`,
        model: input.adversaryModel.model,
      };
    }
    return {
      approved: verdictMatch[1].toUpperCase() === "PATCH_VALID",
      summary,
      model: input.adversaryModel.model,
    };
  } catch (err) {
    return {
      approved: false,
      summary: `Adversary patch review failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
      model: input.adversaryModel.model,
    };
  } finally {
    unsub?.();
    await session?.dispose().catch(() => {});
  }
}

/**
 * Pure, framework-independent verification finalization pipeline shared by BOTH
 * `AuditOrchestrator` and on-demand `FlintRunner.verifyClaim` (eliminates drift & aligns with V1->V2 Seam #1):
 * - Enforces claim version parity (`expectedClaimVersion === claim.version`);
 * - Releases the Verifier's dev persistent lease BEFORE clean-room `final_gate` replay (zero TOCTOU / crosstalk);
 * - Derives omitted `POC_PATH` from `POC_COMMAND` when unambiguously present;
 * - Enforces multi-gate anti-cheat verification whenever `SOURCE_BASIS: after_local_fixes` is declared
 *   (confirmed upstream `MASKED_BY` binding + unified diff file-scope lock + independent Adversary diff review + offline replay);
 * - Classifies `blockReason` strictly from physical/structured facts (`infra` / `harness` / `masked` / `target`) with zero keyword regexes;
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
      sourceBasis: undefined,
      maskedByClaimId: undefined,
      localFixPatchPath: undefined,
      blockReason: undefined,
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
  let sourceBasis: VerificationSourceBasis | undefined =
    parsed.sourceBasis === "after_local_fixes" || parsed.localFixPatchPath
      ? "after_local_fixes"
      : parsed.sourceBasis;
  let maskedByClaimId: string | undefined = parsed.maskedByClaimId;
  let localFixPatchPath: string | undefined = parsed.localFixPatchPath;
  let localFixPatchSha256: string | undefined;
  let localFixPatchReviewSummary: string | undefined;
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
      // Tear down the Verifier's dev persistent container lease BEFORE hashing/validating/replaying
      // so background processes in dev cannot mutate PoC or patch files (TOCTOU) or answer over `--internal`!
      if (input.sandboxRuntime.releaseClaimContainer) {
        await input.sandboxRuntime
          .releaseClaimContainer(input.claimId, input.agentId)
          .catch(() => {});
      }
      if (input.signal?.aborted) {
        throw new Error("aborted");
      }

      // Multi-gate anti-cheat validation whenever `after_local_fixes` is used:
      let patchGateFailed = false;
      if (sourceBasis === "after_local_fixes") {
        const patchValidation = await validateLocalFixPatch({
          blackboard: input.blackboard,
          claimId: input.claimId,
          maskedByClaimId: parsed.maskedByClaimId,
          localFixPatchPath: parsed.localFixPatchPath,
        });
        if (!patchValidation.ok) {
          patchGateFailed = true;
          finalVerdict = "ENV_BLOCKED";
          blockReason = "harness";
          replayPassed = false;
          finalSummary = `Downgraded from CONFIRMED (after_local_fixes) to ENV_BLOCKED: ${patchValidation.error} Original summary: ${parsed.summary}`;
        } else {
          maskedByClaimId = patchValidation.maskedByClaimId;
          localFixPatchPath = patchValidation.patchRelPath;
          localFixPatchSha256 = patchValidation.patchSha256;

          if (input.reviewLocalFixPatch) {
            const review = await input.reviewLocalFixPatch({
              claimId: input.claimId,
              claimTitle: claim.title,
              claimAnchors: claim.anchors ?? [],
              maskedByClaimId: patchValidation.maskedByClaimId!,
              maskedByTitle: patchValidation.maskedByTitle!,
              maskedBySummary: patchValidation.maskedBySummary!,
              maskedByAnchors: patchValidation.maskedByAnchors!,
              patchRelPath: patchValidation.patchRelPath!,
              patchContent: patchValidation.patchContent!,
              pocCommand: parsed.pocCommand,
            });
            localFixPatchReviewSummary = review.summary;
            if (!review.approved) {
              patchGateFailed = true;
              finalVerdict = "ENV_BLOCKED";
              blockReason = "harness";
              replayPassed = false;
              finalSummary = `Downgraded from CONFIRMED (after_local_fixes) to ENV_BLOCKED: independent Adversary rejected local fix patch (${review.summary}). Original summary: ${parsed.summary}`;
            }
          }
        }
      }

      if (!patchGateFailed) {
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
    }
  } else if (finalVerdict === "ENV_BLOCKED") {
    // Strictly physical / structured classification (zero keyword regex heuristics!)
    if (input.recentHasInfraError || parsed.summary.includes("[Flint Sandbox Infra:")) {
      blockReason = "infra";
    } else if ((parsed.missingDependencies ?? []).includes("unstructured verifier response")) {
      blockReason = "harness";
    } else if (parsed.blockReason === "masked" || parsed.maskedByClaimId) {
      blockReason = "masked";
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

  const finalSourceBasis: VerificationSourceBasis | undefined =
    finalVerdict === "CONFIRMED" ? sourceBasis ?? "original" : undefined;

  const record = await input.blackboard.recordVerificationResult({
    claimId: input.claimId,
    verdict: finalVerdict,
    blockReason,
    proofMode: finalVerdict === "CONFIRMED" ? parsed.proofMode : undefined,
    sourceBasis: finalSourceBasis,
    maskedByClaimId:
      finalSourceBasis === "after_local_fixes" || blockReason === "masked"
        ? maskedByClaimId
        : undefined,
    localFixPatchPath: finalSourceBasis === "after_local_fixes" ? localFixPatchPath : undefined,
    localFixPatchSha256: finalSourceBasis === "after_local_fixes" ? localFixPatchSha256 : undefined,
    localFixPatchReviewSummary:
      finalSourceBasis === "after_local_fixes" ? localFixPatchReviewSummary : undefined,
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
  const basisTag =
    record.sourceBasis === "after_local_fixes"
      ? ` [after_local_fixes: masked by ${record.maskedByClaimId}]`
      : record.blockReason === "masked" && record.maskedByClaimId
        ? ` [masked by ${record.maskedByClaimId}]`
        : "";
  const cfgTag =
    record.defaultConfig === false
      ? ` [non-default${record.configDiff ? `: ${record.configDiff}` : ""}]`
      : "";
  const summary = `Verifier Result for ${input.claimId}: ${record.verdict}${record.blockReason ? ` (${record.blockReason})` : ""} [${record.tier}${proofTag}]${basisTag}${cfgTag}${replayPassed !== undefined ? ` (replay=${replayPassed ? "PASS" : "FAIL"})` : ""} — ${record.summary}`;
  return { kind: "recorded", record, summary };
}
