import fs from "node:fs";
import path from "node:path";
import type { ITelemetryTracker } from "./core-interfaces.js";
import type { ClaimRecord, TelemetrySnapshot, TokenUsageDelta } from "./types.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "vendor",
  ".next",
  ".nuxt",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  "coverage",
  ".turbo",
  ".cache",
  ".idea",
  ".vscode",
]);

export interface TelemetryTrackerOptions {
  repoPath: string;
  budgetUsd: number;
  wallClockMinutes: number;
  initialCostUsd?: number;
  startedAtMs?: number;
}

interface AgentUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  hasUnpriced: boolean;
}

/**
 * Lightweight, zero-AST-scaffolding telemetry tracker:
 * - Tracks touched files via a simple Set<string> fed by FlintReadOperations.
 * - Computes untouched top/second-level source directories so Lead spots coverage blind spots.
 * - Produces the compact 3-line [Telemetry]/[Coverage]/[Board] block injected at message tail.
 */
export class TelemetryTracker implements ITelemetryTracker {
  private readonly repoReal: string;
  private readonly budgetUsd: number;
  private readonly wallClockSec: number;
  private readonly startedAtMs: number;
  private readonly initialCostUsd: number;

  private readonly candidateDirs = new Set<string>();
  private totalSourceFiles = 0;
  private readonly touchedFiles = new Set<string>();
  private readonly touchedDirs = new Set<string>();
  private readonly perAgent = new Map<string, AgentUsageTotals>();

  constructor(opts: TelemetryTrackerOptions) {
    this.repoReal = fs.existsSync(opts.repoPath)
      ? fs.realpathSync(opts.repoPath)
      : path.resolve(opts.repoPath);
    this.budgetUsd = Math.max(0, opts.budgetUsd);
    this.wallClockSec = Math.max(0, opts.wallClockMinutes * 60);
    this.initialCostUsd = opts.initialCostUsd ?? 0;
    this.startedAtMs = opts.startedAtMs ?? Date.now();
    this.scanRepoStructure();
  }

  private scanRepoStructure(): void {
    if (!fs.existsSync(this.repoReal)) return;

    const walk = (dir: string, depth: number): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }

      let hasDirectFiles = false;
      for (const entry of entries) {
        if (entry.name.startsWith(".") && entry.name !== ".github") continue;
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          const childAbs = path.join(dir, entry.name);
          const relDir = path.relative(this.repoReal, childAbs).replace(/\\/g, "/");
          if (depth < 2) {
            this.candidateDirs.add(`${relDir}/`);
          }
          walk(childAbs, depth + 1);
        } else if (entry.isFile()) {
          hasDirectFiles = true;
          this.totalSourceFiles += 1;
        }
      }

      if (depth === 0 && hasDirectFiles && this.candidateDirs.size === 0) {
        this.candidateDirs.add("./");
      }
    };

    walk(this.repoReal, 0);
  }

  recordFileTouched(absPath: string): void {
    let real: string;
    try {
      real = fs.realpathSync(absPath);
    } catch {
      real = path.resolve(absPath);
    }

    if (real !== this.repoReal && !real.startsWith(this.repoReal + path.sep)) return;

    const rel = path.relative(this.repoReal, real).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..")) return;

    try {
      if (fs.statSync(real).isFile()) {
        this.touchedFiles.add(rel);
      }
    } catch {
      this.touchedFiles.add(rel);
    }

    const parts = rel.split("/");
    if (parts.length === 1) {
      this.touchedDirs.add("./");
    } else {
      this.touchedDirs.add(`${parts[0]}/`);
      if (parts.length >= 3) {
        this.touchedDirs.add(`${parts[0]}/${parts[1]}/`);
      }
    }
  }

  recordUsage(agentId: string, usage: TokenUsageDelta): void {
    const cur = this.perAgent.get(agentId) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      hasUnpriced: false,
    };
    const inTok = Math.max(0, usage.inputTokens);
    const outTok = Math.max(0, usage.outputTokens);
    const cacheRead = Math.max(0, usage.cacheReadTokens);
    const cacheWrite = Math.max(0, usage.cacheWriteTokens);
    cur.inputTokens += inTok;
    cur.outputTokens += outTok;
    cur.cacheReadTokens += cacheRead;
    cur.cacheWriteTokens += cacheWrite;
    cur.costUsd += Math.max(0, usage.costUsd);
    if (usage.pricingKnown === false && inTok + outTok + cacheRead + cacheWrite > 0) {
      cur.hasUnpriced = true;
    }
    this.perAgent.set(agentId, cur);
  }

  getAgentCostUsd(agentId: string): number {
    return this.perAgent.get(agentId)?.costUsd ?? 0;
  }

  getTotalCostUsd(): number {
    let sum = this.initialCostUsd;
    for (const u of this.perAgent.values()) {
      sum += u.costUsd;
    }
    return sum;
  }

  getSnapshot(input: {
    activeAgents: number;
    queuedAgents: number;
    factsCount: number;
    claims: ClaimRecord[];
    sameFamilyWarning: boolean;
  }): TelemetrySnapshot {
    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let hasUnpricedUsage = false;
    for (const u of this.perAgent.values()) {
      totalInput += u.inputTokens;
      totalOutput += u.outputTokens;
      totalCacheRead += u.cacheReadTokens;
      totalCacheWrite += u.cacheWriteTokens;
      if (u.hasUnpriced) hasUnpricedUsage = true;
    }

    const totalCostUsd = this.getTotalCostUsd();
    const elapsedSec = Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000));
    const cacheHitRate = totalInput + totalCacheRead > 0 ? totalCacheRead / (totalInput + totalCacheRead) : 0;

    // Prefer leaf-most untouched directories (if top-level dir is completely untouched, show it without listing every subdir)
    const allUntouched = [...this.candidateDirs].filter((d) => !this.touchedDirs.has(d)).sort();
    const untouchedDirs = allUntouched.filter((dir) => {
      const parts = dir.replace(/\/$/, "").split("/");
      if (parts.length <= 1) return true;
      const parent = `${parts[0]}/`;
      return !allUntouched.includes(parent);
    });

    const claimsSummary = {
      total: input.claims.length,
      passed: input.claims.filter((c) => c.status === "passed" || c.status === "verifying").length,
      rejected: input.claims.filter((c) => c.status === "rejected").length,
      needEvidence: input.claims.filter((c) => c.status === "need_evidence").length,
      pending: input.claims.filter((c) => c.status === "pending" || c.status === "in_review").length,
    };

    const verifiedSummary = {
      confirmed: input.claims.filter((c) => c.status === "confirmed").length,
      refuted: input.claims.filter((c) => c.status === "refuted").length,
      envBlocked: input.claims.filter((c) => c.status === "env_blocked").length,
    };

    const mins = Math.floor(elapsedSec / 60);
    const secs = elapsedSec % 60;
    const costLabel = hasUnpricedUsage
      ? totalCostUsd > 0
        ? `$${totalCostUsd.toFixed(2)}+unpriced`
        : "unpriced"
      : `$${totalCostUsd.toFixed(2)}`;
    const costStr =
      this.budgetUsd > 0
        ? `${costLabel}/$${this.budgetUsd.toFixed(2)}`
        : costLabel;
    const elapsedStr =
      this.wallClockSec > 0
        ? `${mins}m${String(secs).padStart(2, "0")}s/${Math.round(this.wallClockSec / 60)}m`
        : `${mins}m${String(secs).padStart(2, "0")}s`;
    const dirPreview = untouchedDirs.join(", ");

    const warnSuffix = input.sameFamilyWarning ? " | WARN: same-family review" : "";
    const formatted = [
      `[Telemetry] cost=${costStr} | elapsed=${elapsedStr} | cache=${Math.round(cacheHitRate * 100)}% | active=${input.activeAgents} queued=${input.queuedAgents}${warnSuffix}`,
      `[Coverage] touched=${this.touchedFiles.size}/${this.totalSourceFiles} files | untouched_dirs=[${dirPreview}]`,
      `[Board] facts=${input.factsCount} | claims=${claimsSummary.total}(pass=${claimsSummary.passed}, reject=${claimsSummary.rejected}, need_ev=${claimsSummary.needEvidence}, pending=${claimsSummary.pending}) | verified=${verifiedSummary.confirmed + verifiedSummary.refuted + verifiedSummary.envBlocked}(confirmed=${verifiedSummary.confirmed}, refuted=${verifiedSummary.refuted}, env_blocked=${verifiedSummary.envBlocked})`,
    ].join("\n");

    return {
      totalCostUsd,
      budgetUsd: this.budgetUsd,
      elapsedSec,
      wallClockSec: this.wallClockSec,
      cacheHitRate,
      totalInputTokens: totalInput,
      totalOutputTokens: totalOutput,
      totalCacheReadTokens: totalCacheRead,
      totalCacheWriteTokens: totalCacheWrite,
      hasUnpricedUsage,
      activeAgents: input.activeAgents,
      queuedAgents: input.queuedAgents,
      touchedFilesCount: this.touchedFiles.size,
      totalSourceFilesCount: this.totalSourceFiles,
      untouchedDirs,
      factsCount: input.factsCount,
      claims: claimsSummary,
      verified: verifiedSummary,
      sameFamilyWarning: input.sameFamilyWarning,
      formatted,
    };
  }
}
