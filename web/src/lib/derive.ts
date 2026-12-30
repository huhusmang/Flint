/** Domain vocabulary, honest evidence tiers and derived views over run state. */

import type {
  AdversaryVerdict,
  AgentTaskRecord,
  AttackerClass,
  ChildTaskStatus,
  ClaimRecord,
  ClaimStatus,
  DeliveryBehavior,
  LeadWorkState,
  RoleConfig,
  RoleName,
  RolesConfigMap,
  Severity,
  VerificationProofMode,
  VerificationVerdict,
} from "../types/domain";
import type { RunDetail, RunSummary } from "../types/contract";

export const ROLE_ORDER: RoleName[] = ["lead", "investigator", "adversary", "provisioner", "verifier"];

export const ROLE_LABELS: Record<RoleName, string> = {
  lead: "主控调度",
  investigator: "代码分析",
  adversary: "独立复核",
  provisioner: "环境构建",
  verifier: "漏洞验证",
};

export const ATTACKER_CLASS_LABELS: Record<AttackerClass, string> = {
  external_unauth: "外部未认证",
  external_interaction: "外部需交互",
  authenticated_low: "低权已认证",
  privileged_or_local: "高权/内部",
};

/**
 * Resolves a role config safely, defaulting `provisioner` from `verifier`
 * when reading older 4-role saved configs.
 */
export function resolveWebRoleConfig(
  roles: RolesConfigMap | undefined,
  role: RoleName,
): RoleConfig | undefined {
  if (!roles) return undefined;
  if (role === "provisioner") {
    return (
      roles.provisioner ?? {
        role: "provisioner",
        model: { ...roles.verifier.model },
        skills: roles.verifier.skills ? [...roles.verifier.skills] : [],
      }
    );
  }
  return roles[role];
}

export const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low"];

export const SEVERITY_LABELS: Record<Severity, string> = {
  critical: "严重",
  high: "高危",
  medium: "中危",
  low: "低危",
};

export const LEAD_STATE_LABELS: Record<LeadWorkState, string> = {
  idle: "空闲",
  working: "执行中",
  waiting_for_children: "等待子代理",
  completed: "已完成",
  failed: "失败",
  aborted: "已中止",
};

export const CHILD_STATUS_LABELS: Record<ChildTaskStatus, string> = {
  queued: "排队",
  running: "运行中",
  completed: "完成",
  failed: "失败",
  cancelled: "已取消",
};

export const CLAIM_STATUS_LABELS: Record<ClaimStatus, string> = {
  pending: "未复核",
  in_review: "复核中",
  passed: "静态通过",
  rejected: "已驳回",
  need_evidence: "证据不足",
  verifying: "验证中",
  confirmed: "已确认",
  refuted: "已推翻",
  env_blocked: "环境受限",
  duplicate: "已合并",
};

export const ADVERSARY_VERDICT_LABELS: Record<AdversaryVerdict, string> = {
  PASS: "通过",
  REJECT: "驳回",
  NEED_EVIDENCE: "证据不足",
};

export const VERIFICATION_LABELS: Record<VerificationVerdict, string> = {
  CONFIRMED: "已确认",
  REFUTED: "已推翻",
  ENV_BLOCKED: "环境受限",
};

/** Verification depth: L1 runs the PoC offline as-is, L2 builds a snapshot first. */
export const VERIFICATION_TIER_LABELS: Record<"L1" | "L2", string> = {
  L1: "L1 离线执行",
  L2: "L2 按需构建",
};

/** Honest proof fidelity for dynamically verified claims. */
export const VERIFICATION_PROOF_MODE_LABELS: Record<VerificationProofMode, string> = {
  real_service: "真实服务",
  direct_import: "直接导入",
  extracted_harness: "源码抽取验证",
};

export const DELIVERY_LABELS: Record<DeliveryBehavior, string> = {
  steer: "转向",
  queue: "排队",
  interrupt: "打断",
};

export const DELIVERY_HINTS: Record<DeliveryBehavior, string> = {
  steer: "下一次工具调用结束后插入",
  queue: "本轮结束后送达",
  interrupt: "立即打断并开新轮",
};

export const DELIVERED_LABELS: Record<
  "immediate_steer" | "queued" | "interrupted" | "woke_lead",
  string
> = {
  immediate_steer: "已转向",
  queued: "已排队",
  interrupted: "已打断",
  woke_lead: "已唤醒主控",
};

/**
 * Honest evidence certainty. A claim only reaches `confirmed` through a
 * deterministic replay; `env_blocked` is never silently downgraded to a miss.
 */
export type EvidenceTier = "confirmed" | "env_blocked" | "static_pass" | "pending" | "excluded";

export const EVIDENCE_TIER_LABELS: Record<EvidenceTier, string> = {
  confirmed: "已确认",
  env_blocked: "环境受限",
  static_pass: "静态通过",
  pending: "未复核",
  excluded: "已排除",
};

export const MATRIX_COLUMNS: EvidenceTier[] = ["confirmed", "env_blocked", "static_pass", "pending"];

export function evidenceTier(claim: ClaimRecord): EvidenceTier {
  const verification = claim.verification;
  if (verification) {
    if (verification.verdict === "CONFIRMED") return "confirmed";
    if (verification.verdict === "ENV_BLOCKED") return "env_blocked";
    return "excluded";
  }
  switch (claim.status) {
    case "confirmed":
      return "confirmed";
    case "env_blocked":
      return "env_blocked";
    case "rejected":
    case "refuted":
    case "duplicate":
      return "excluded";
    case "passed":
    case "verifying":
      return "static_pass";
    default:
      return claim.adversaryVerdict?.verdict === "PASS" ? "static_pass" : "pending";
  }
}

export function isRealServiceConfirmed(claim: ClaimRecord): boolean {
  return evidenceTier(claim) === "confirmed" && claim.verification?.proofMode === "real_service";
}

export function isLocalReproduced(claim: ClaimRecord): boolean {
  return (
    evidenceTier(claim) === "confirmed" &&
    (claim.verification?.proofMode === "direct_import" ||
      claim.verification?.proofMode === "extracted_harness")
  );
}

/**
 * Honest human-readable badge for a claim, aware of whether the run is still live:
 * - Distinguishes real-service E2E proofs (`真实实例实锤`) from local module reproductions (`局部复现`).
 * - Merged duplicates explicitly point to their canonical claim (`并入 C-001`).
 * - Unreviewed claims never claim to be "分析中" after the run has already ended.
 */
export function claimStatusLabel(claim: ClaimRecord, runLive: boolean): string {
  if (claim.status === "duplicate") {
    return claim.duplicateOf ? `并入 ${claim.duplicateOf}` : "已合并";
  }
  const tier = evidenceTier(claim);
  if (tier === "confirmed") {
    if (claim.verification?.proofMode === "real_service") return "真实实例实锤";
    if (
      claim.verification?.proofMode === "direct_import" ||
      claim.verification?.proofMode === "extracted_harness"
    ) {
      return "局部复现";
    }
    return EVIDENCE_TIER_LABELS[tier];
  }
  if (tier === "env_blocked" && claim.verification?.blockReason === "masked") {
    return "前置遮蔽";
  }
  if (tier === "pending") {
    if (claim.status === "in_review" && runLive) return "复核中";
    return runLive ? "待复核" : "未复核";
  }
  return EVIDENCE_TIER_LABELS[tier];
}

export type InboxTab =
  | "high"
  | "confirmed"
  | "env_blocked"
  | "static_pass"
  | "pending"
  | "excluded";

export const INBOX_TABS: Array<{ id: InboxTab; label: string; hint: string }> = [
  { id: "high", label: "高确定性", hint: "已确认 + 环境受限 + 静态通过" },
  { id: "confirmed", label: "已确认", hint: "独立复跑通过" },
  { id: "env_blocked", label: "环境受限", hint: "静态成立但环境跑不通" },
  { id: "static_pass", label: "静态通过", hint: "已通过独立复核，尚未动态验证" },
  { id: "pending", label: "未复核", hint: "尚未完成独立复核" },
  { id: "excluded", label: "已排除", hint: "已驳回、复跑推翻或已合并去重" },
];

export function matchesInboxTab(claim: ClaimRecord, tab: InboxTab): boolean {
  const tier = evidenceTier(claim);
  if (tab === "high") return tier === "confirmed" || tier === "env_blocked" || tier === "static_pass";
  return tier === tab;
}

export function claimKey(claim: Pick<ClaimRecord, "id" | "version">): string {
  return `${claim.id}:${claim.version}`;
}

export function findClaim(
  claims: ClaimRecord[],
  claimId: string,
  version?: number,
): ClaimRecord | undefined {
  if (version !== undefined) {
    const exact = claims.find((claim) => claim.id === claimId && claim.version === version);
    if (exact) return exact;
  }
  return claims.find((claim) => claim.id === claimId);
}

const SEVERITY_RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const TIER_RANK: Record<EvidenceTier, number> = {
  confirmed: 0,
  env_blocked: 1,
  static_pass: 2,
  pending: 3,
  excluded: 4,
};

const ATTACKER_RANK: Record<AttackerClass, number> = {
  external_unauth: 0,
  external_interaction: 1,
  authenticated_low: 2,
  privileged_or_local: 3,
};

export function sortClaims(claims: ClaimRecord[]): ClaimRecord[] {
  return [...claims].sort((a, b) => {
    const tierA = evidenceTier(a);
    const tierB = evidenceTier(b);
    const tier = TIER_RANK[tierA] - TIER_RANK[tierB];
    if (tier !== 0) return tier;
    if (tierA === "confirmed" && tierB === "confirmed") {
      const proofDiff = (isRealServiceConfirmed(a) ? 0 : 1) - (isRealServiceConfirmed(b) ? 0 : 1);
      if (proofDiff !== 0) return proofDiff;
    }
    const atkA = a.attackerClass ? ATTACKER_RANK[a.attackerClass] : 2;
    const atkB = b.attackerClass ? ATTACKER_RANK[b.attackerClass] : 2;
    if (atkA !== atkB) return atkA - atkB;
    const defA = a.defaultConfig === false ? 1 : 0;
    const defB = b.defaultConfig === false ? 1 : 0;
    if (defA !== defB) return defA - defB;
    const severity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (severity !== 0) return severity;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export type MatrixCounts = Record<Severity, Record<EvidenceTier, number>>;

export function emptyMatrix(): MatrixCounts {
  const row = (): Record<EvidenceTier, number> => ({
    confirmed: 0,
    env_blocked: 0,
    static_pass: 0,
    pending: 0,
    excluded: 0,
  });
  return { critical: row(), high: row(), medium: row(), low: row() };
}

export function matrixCounts(claims: ClaimRecord[]): MatrixCounts {
  const matrix = emptyMatrix();
  for (const claim of claims) {
    matrix[claim.severity][evidenceTier(claim)] += 1;
  }
  return matrix;
}

export function countByTier(claims: ClaimRecord[]): Record<EvidenceTier, number> {
  const counts: Record<EvidenceTier, number> = {
    confirmed: 0,
    env_blocked: 0,
    static_pass: 0,
    pending: 0,
    excluded: 0,
  };
  for (const claim of claims) counts[evidenceTier(claim)] += 1;
  return counts;
}

/**
 * Only the server-reported `summary.isLive` counts: a crashed run can keep a stale
 * `status: "working"`, and it must stay resumable.
 */
export function isRunLive(summary: RunSummary): boolean {
  return Boolean(summary.isLive);
}

function leadStateToChildStatus(state: LeadWorkState): ChildTaskStatus {
  switch (state) {
    case "working":
    case "waiting_for_children":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "aborted":
      return "cancelled";
    default:
      return "queued";
  }
}

export function leadAgent(detail: RunDetail): AgentTaskRecord | undefined {
  return detail.agents.find((agent) => agent.role === "lead");
}

export function childAgents(detail: RunDetail): AgentTaskRecord[] {
  return detail.agents.filter((agent) => agent.role !== "lead");
}

/** Lead node for the agent tree; synthesized when the backend reports no lead record. */
export function leadNode(detail: RunDetail): AgentTaskRecord {
  const existing = leadAgent(detail);
  const terminalError =
    detail.summary.status === "failed" || detail.summary.status === "aborted"
      ? detail.summary.error
      : undefined;
  if (existing) {
    if (!existing.error && terminalError) {
      return { ...existing, error: terminalError };
    }
    return existing;
  }
  const spec = detail.config?.roles?.lead?.model;
  return {
    agentId: "lead",
    role: "lead",
    title: ROLE_LABELS.lead,
    brief: "",
    status: leadStateToChildStatus(detail.summary.status),
    workState: detail.summary.status,
    provider: spec?.provider ?? "",
    model: spec?.model ?? "",
    family: spec?.family ?? "",
    createdAt: detail.summary.startedAt,
    costUsd: detail.summary.totalCostUsd,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    contextUsageRatio: 0,
    turns: 0,
    error: terminalError,
    recentActions: [],
  };
}

export function sortAgents(agents: AgentTaskRecord[]): AgentTaskRecord[] {
  const roleRank: Record<RoleName, number> = {
    lead: 0,
    investigator: 1,
    adversary: 2,
    provisioner: 3,
    verifier: 4,
  };
  const statusRank: Record<ChildTaskStatus, number> = {
    running: 0,
    queued: 1,
    completed: 2,
    failed: 3,
    cancelled: 4,
  };
  return [...agents].sort((a, b) => {
    const status = statusRank[a.status] - statusRank[b.status];
    if (status !== 0) return status;
    const role = roleRank[a.role] - roleRank[b.role];
    if (role !== 0) return role;
    return b.createdAt.localeCompare(a.createdAt);
  });
}

/** Keeps run counters honest when blackboard events land before the next telemetry tick. */
export function recomputeSummary(detail: RunDetail): RunSummary {
  const tiers = countByTier(detail.claims);
  return {
    ...detail.summary,
    factsCount: detail.facts.length,
    claimsCount: detail.claims.length,
    confirmedCount: tiers.confirmed,
    envBlockedCount: tiers.env_blocked,
    refutedCount: detail.claims.filter((claim) => claim.verification?.verdict === "REFUTED").length,
    activeAgents: detail.agents.filter((agent) => agent.status === "running").length,
    queuedAgents: detail.agents.filter((agent) => agent.status === "queued").length,
  };
}

export function isAdversary(agent: AgentTaskRecord | undefined): boolean {
  return agent?.role === "adversary";
}

/** Backend titles for review/verify nodes are bare `adversary C-001`; the UI always speaks ROLE_LABELS. */
const BARE_ROLE_TITLE_RE = /^(?:lead|investigator|adversary|provisioner|verifier)\s+(\S+)$/i;

export function agentDisplayTitle(agent: Pick<AgentTaskRecord, "role" | "title">): string {
  const title = (agent.title ?? "").trim();
  const bare = BARE_ROLE_TITLE_RE.exec(title);
  if (bare) return `${ROLE_LABELS[agent.role]} · ${bare[1]}`;
  return title || ROLE_LABELS[agent.role];
}

/**
 * Records may carry absolute `/audit` paths while the safe reader only accepts
 * blackboard-relative ones. Never escapes the audit dir: unknown shapes fall
 * back to the raw path and the server-side `readSafeFile` guard rejects them.
 */
export function relativeToAudit(path: string | undefined | null, auditDir: string | undefined): string {
  if (!path) return "";
  const root = (auditDir ?? "").replace(/[\\/]+$/, "");
  if (root) {
    if (path.startsWith(`${root}/`) || path.startsWith(`${root}\\`)) {
      return path.slice(root.length + 1);
    }
  }
  return path.replace(/^[/\\]+/, "");
}
