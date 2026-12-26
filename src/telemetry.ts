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

/**
 * Max effective branching depth when drilling into partially-touched subtrees.
 * Single-child pass-through chains (e.g. `src/main/java/com/acme/`) do NOT consume depth.
 */
const MAX_REPORT_DEPTH = 3;

export interface TelemetryTrackerOptions {
  repoPath: string;
  budgetUsd: number;
  wallClockMinutes: number;
  initialCostUsd?: number;
  initialInputTokens?: number;
  initialOutputTokens?: number;
  initialCacheReadTokens?: number;
  initialCacheWriteTokens?: number;
  initialElapsedSec?: number;
  initialHasUnpricedUsage?: boolean;
  initialTouchedFiles?: readonly string[];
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

interface DirCoverageNode {
  relDir: string;
  depth: number;
  directFiles: number;
  totalFiles: number;
  touchedFiles: number;
  children: Map<string, DirCoverageNode>;
}

/**
 * Lightweight, zero-AST-scaffolding telemetry tracker:
 * - Tracks touched files via a simple Set<string> fed by FlintReadOperations.
 * - Maintains an honest recursive directory coverage tree (never hides partially-touched deep subtrees
 *   behind a depth<2 cutoff, never applies hardcoded business/docs blacklists, never regex-parses bash).
 * - Produces the compact 3-line [Telemetry]/[Coverage]/[Board] block injected at message tail.
 */
export class TelemetryTracker implements ITelemetryTracker {
  private readonly repoReal: string;
  private readonly budgetUsd: number;
  private readonly wallClockSec: number;
  private readonly startedAtMs: number;
  private readonly initialCostUsd: number;
  private readonly initialInputTokens: number;
  private readonly initialOutputTokens: number;
  private readonly initialCacheReadTokens: number;
  private readonly initialCacheWriteTokens: number;
  private readonly initialElapsedSec: number;
  private readonly initialHasUnpricedUsage: boolean;

  private readonly rootDirNode: DirCoverageNode = {
    relDir: "",
    depth: 0,
    directFiles: 0,
    totalFiles: 0,
    touchedFiles: 0,
    children: new Map(),
  };
  private readonly scannedFiles = new Set<string>();
  private totalSourceFiles = 0;
  private readonly touchedFiles = new Set<string>();
  private readonly perAgent = new Map<string, AgentUsageTotals>();

  constructor(opts: TelemetryTrackerOptions) {
    this.repoReal = fs.existsSync(opts.repoPath)
      ? fs.realpathSync(opts.repoPath)
      : path.resolve(opts.repoPath);
    this.budgetUsd = Math.max(0, opts.budgetUsd);
    this.wallClockSec = Math.max(0, opts.wallClockMinutes * 60);
    this.initialCostUsd = Math.max(0, opts.initialCostUsd ?? 0);
    this.initialInputTokens = Math.max(0, opts.initialInputTokens ?? 0);
    this.initialOutputTokens = Math.max(0, opts.initialOutputTokens ?? 0);
    this.initialCacheReadTokens = Math.max(0, opts.initialCacheReadTokens ?? 0);
    this.initialCacheWriteTokens = Math.max(0, opts.initialCacheWriteTokens ?? 0);
    this.initialElapsedSec = Math.max(0, Math.floor(opts.initialElapsedSec ?? 0));
    this.initialHasUnpricedUsage = Boolean(opts.initialHasUnpricedUsage);
    this.startedAtMs = opts.startedAtMs ?? Date.now();
    this.scanRepoStructure();
    if (opts.initialTouchedFiles && opts.initialTouchedFiles.length > 0) {
      for (const rel of opts.initialTouchedFiles) {
        this.recordRelativeTouched(rel);
      }
    }
  }

  private scanRepoStructure(): void {
    if (!fs.existsSync(this.repoReal)) return;

    const walk = (absDir: string, node: DirCoverageNode): number => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return 0;
      }

      let direct = 0;
      let subtreeTotal = 0;

      for (const entry of entries) {
        if (entry.name.startsWith(".") && entry.name !== ".github") continue;
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          const childAbs = path.join(absDir, entry.name);
          const relDir = `${path.relative(this.repoReal, childAbs).replace(/\\/g, "/")}/`;
          const childNode: DirCoverageNode = {
            relDir,
            depth: node.depth + 1,
            directFiles: 0,
            totalFiles: 0,
            touchedFiles: 0,
            children: new Map(),
          };
          const childTotal = walk(childAbs, childNode);
          if (childTotal > 0) {
            node.children.set(entry.name, childNode);
            subtreeTotal += childTotal;
          }
        } else if (entry.isFile()) {
          const relFile = path.relative(this.repoReal, path.join(absDir, entry.name)).replace(/\\/g, "/");
          this.scannedFiles.add(relFile);
          direct += 1;
        }
      }

      node.directFiles = direct;
      node.totalFiles = direct + subtreeTotal;
      return node.totalFiles;
    };

    this.totalSourceFiles = walk(this.repoReal, this.rootDirNode);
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
    if (this.touchedFiles.has(rel)) return;

    try {
      if (!fs.statSync(real).isFile()) return;
    } catch {
      // Allow recording synthetic paths in unit tests if scanned
    }

    this.recordRelativeTouched(rel);
  }

  private recordRelativeTouched(rawRel: string): void {
    const rel = rawRel.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rel || rel.startsWith("..") || rel.includes("\0")) return;
    if (this.touchedFiles.has(rel)) return;

    this.touchedFiles.add(rel);

    // Only increment tree counters for files in the scanned tree so touchedFiles <= totalFiles always holds.
    if (!this.scannedFiles.has(rel)) return;

    const parts = rel.split("/");
    let cur = this.rootDirNode;
    cur.touchedFiles += 1;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const next = cur.children.get(parts[i]);
      if (!next) break;
      next.touchedFiles += 1;
      cur = next;
    }
  }

  getTouchedFiles(): string[] {
    return [...this.touchedFiles].sort();
  }

  getWaveElapsedSec(): number {
    return Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000));
  }

  private collectUntouchedDirs(): string[] {
    const out: string[] = [];
    const visit = (node: DirCoverageNode, effDepth: number): void => {
      if (node.totalFiles === 0) return;
      if (node.depth === 0) {
        if (node.children.size === 0) {
          if (node.touchedFiles === 0) out.push("./");
          return;
        }
        const sortedChildren = [...node.children.values()].sort((a, b) => a.relDir.localeCompare(b.relDir));
        for (const child of sortedChildren) visit(child, 1);
        return;
      }

      if (node.touchedFiles === 0) {
        out.push(node.relDir);
        return;
      }
      const isPassThrough = node.directFiles === 0 && node.children.size === 1;
      if (node.touchedFiles < node.totalFiles && (isPassThrough || effDepth < MAX_REPORT_DEPTH)) {
        const nextDepth = isPassThrough ? effDepth : effDepth + 1;
        const sortedChildren = [...node.children.values()].sort((a, b) => a.relDir.localeCompare(b.relDir));
        for (const child of sortedChildren) visit(child, nextDepth);
      }
    };
    visit(this.rootDirNode, 0);
    return out;
  }

  getLowCoverageDirs(limit = 0): Array<{ dir: string; touched: number; total: number }> {
    const entries: Array<{ dir: string; touched: number; total: number }> = [];

    const visit = (node: DirCoverageNode, effDepth: number): void => {
      if (node.totalFiles === 0 || node.touchedFiles >= node.totalFiles) return;

      if (node.depth === 0) {
        if (node.children.size === 0) {
          entries.push({ dir: "./", touched: node.touchedFiles, total: node.totalFiles });
          return;
        }
        let childrenTouched = 0;
        for (const child of node.children.values()) {
          childrenTouched += child.touchedFiles;
          visit(child, 1);
        }
        const directTouched = Math.max(0, node.touchedFiles - childrenTouched);
        if (node.directFiles > 0 && directTouched < node.directFiles) {
          entries.push({ dir: "./", touched: directTouched, total: node.directFiles });
        }
        return;
      }

      if (node.touchedFiles === 0) {
        entries.push({ dir: node.relDir, touched: 0, total: node.totalFiles });
        return;
      }

      const isPassThrough = node.directFiles === 0 && node.children.size === 1;
      if (node.children.size === 0 || (!isPassThrough && effDepth >= MAX_REPORT_DEPTH)) {
        entries.push({ dir: node.relDir, touched: node.touchedFiles, total: node.totalFiles });
        return;
      }

      const nextDepth = isPassThrough ? effDepth : effDepth + 1;
      let childrenTouched = 0;
      for (const child of node.children.values()) {
        childrenTouched += child.touchedFiles;
        visit(child, nextDepth);
      }
      const directTouched = Math.max(0, node.touchedFiles - childrenTouched);
      if (node.directFiles > 0 && directTouched < node.directFiles) {
        entries.push({ dir: node.relDir, touched: directTouched, total: node.directFiles });
      }
    };

    visit(this.rootDirNode, 0);
    entries.sort((a, b) => b.total - b.touched - (a.total - a.touched) || a.dir.localeCompare(b.dir));
    return limit > 0 ? entries.slice(0, limit) : entries;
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
    let totalInput = this.initialInputTokens;
    let totalOutput = this.initialOutputTokens;
    let totalCacheRead = this.initialCacheReadTokens;
    let totalCacheWrite = this.initialCacheWriteTokens;
    let hasUnpricedUsage = this.initialHasUnpricedUsage;
    for (const u of this.perAgent.values()) {
      totalInput += u.inputTokens;
      totalOutput += u.outputTokens;
      totalCacheRead += u.cacheReadTokens;
      totalCacheWrite += u.cacheWriteTokens;
      if (u.hasUnpriced) hasUnpricedUsage = true;
    }

    const totalCostUsd = this.getTotalCostUsd();
    const elapsedSec = this.initialElapsedSec + this.getWaveElapsedSec();
    const cacheHitRate = totalInput + totalCacheRead > 0 ? totalCacheRead / (totalInput + totalCacheRead) : 0;

    const untouchedDirs = this.collectUntouchedDirs();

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

    const warnSuffix = input.sameFamilyWarning ? " | WARN: same-family review" : "";
    const formatted = [
      `[Telemetry] cost=${costStr} | elapsed=${elapsedStr} | cache=${Math.round(cacheHitRate * 100)}% | active=${input.activeAgents} queued=${input.queuedAgents}${warnSuffix}`,
      `[Coverage] read_touched=${this.touchedFiles.size}/${this.totalSourceFiles} files | untouched_dirs=${untouchedDirs.length}`,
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
