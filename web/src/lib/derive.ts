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
import { liveRecord, t } from "./i18n";

export const ROLE_ORDER: RoleName[] = ["lead", "investigator", "adversary", "provisioner", "verifier"];

export const ROLE_LABELS: Record<RoleName, string> = liveRecord(
  (role) => t(`role.${role}` as const),
  ROLE_ORDER,
);

const ATTACKER_CLASSES: readonly AttackerClass[] = [
  "external_unauth",
  "external_interaction",
  "authenticated_low",
  "privileged_or_local",
];

export const ATTACKER_CLASS_LABELS: Record<AttackerClass, string> = liveRecord(
  (cls) => t(`attacker.${cls}` as const),
  ATTACKER_CLASSES,
);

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

export const SEVERITY_LABELS: Record<Severity, string> = liveRecord(
  (sev) => t(`severity.${sev}` as const),
  SEVERITY_ORDER,
);

const LEAD_STATES: readonly LeadWorkState[] = [
  "idle",
  "working",
  "waiting_for_children",
  "completed",
  "failed",
  "aborted",
];

export const LEAD_STATE_LABELS: Record<LeadWorkState, string> = liveRecord(
  (state) => t(`leadState.${state}` as const),
  LEAD_STATES,
);

const CHILD_STATUSES: readonly ChildTaskStatus[] = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
];

export const CHILD_STATUS_LABELS: Record<ChildTaskStatus, string> = liveRecord(
  (status) => t(`childStatus.${status}` as const),
  CHILD_STATUSES,
);

const CLAIM_STATUSES: readonly ClaimStatus[] = [
  "pending",
  "in_review",
  "passed",
  "rejected",
  "need_evidence",
  "verifying",
  "confirmed",
  "refuted",
  "env_blocked",
  "duplicate",
];

export const CLAIM_STATUS_LABELS: Record<ClaimStatus, string> = liveRecord(
  (status) => t(`claimStatus.${status}` as const),
  CLAIM_STATUSES,
);

const ADVERSARY_VERDICTS: readonly AdversaryVerdict[] = ["PASS", "REJECT", "NEED_EVIDENCE"];

export const ADVERSARY_VERDICT_LABELS: Record<AdversaryVerdict, string> = liveRecord(
  (verdict) => t(`adversaryVerdict.${verdict}` as const),
  ADVERSARY_VERDICTS,
);

const VERIFICATION_VERDICTS: readonly VerificationVerdict[] = ["CONFIRMED", "REFUTED", "ENV_BLOCKED"];

export const VERIFICATION_LABELS: Record<VerificationVerdict, string> = liveRecord(
  (verdict) => t(`verification.${verdict}` as const),
  VERIFICATION_VERDICTS,
);

/** Verification depth: L1 runs the PoC offline as-is, L2 builds a snapshot first. */
export const VERIFICATION_TIER_LABELS: Record<"L1" | "L2", string> = liveRecord(
  (tier) => t(`verificationTier.${tier}` as const),
  ["L1", "L2"] as const,
);

const PROOF_MODES: readonly VerificationProofMode[] = [
  "real_service",
  "direct_import",
  "extracted_harness",
];

/** Honest proof fidelity for dynamically verified claims. */
export const VERIFICATION_PROOF_MODE_LABELS: Record<VerificationProofMode, string> = liveRecord(
  (mode) => t(`proofMode.${mode}` as const),
  PROOF_MODES,
);

const DELIVERY_MODES: readonly DeliveryBehavior[] = ["steer", "queue", "interrupt"];

export const DELIVERY_LABELS: Record<DeliveryBehavior, string> = liveRecord(
  (mode) => t(`delivery.${mode}` as const),
  DELIVERY_MODES,
);

export const DELIVERY_HINTS: Record<DeliveryBehavior, string> = liveRecord(
  (mode) => t(`delivery.hint.${mode}` as const),
  DELIVERY_MODES,
);

const DELIVERED_KINDS = ["immediate_steer", "queued", "interrupted", "woke_lead"] as const;

export const DELIVERED_LABELS: Record<(typeof DELIVERED_KINDS)[number], string> = liveRecord(
  (kind) => t(`delivered.${kind}` as const),
  DELIVERED_KINDS,
);

/**
 * Honest evidence certainty. A claim only reaches `confirmed` through a
 * deterministic replay; `env_blocked` is never silently downgraded to a miss.
 */
export type EvidenceTier = "confirmed" | "env_blocked" | "static_pass" | "pending" | "excluded";

const EVIDENCE_TIERS: readonly EvidenceTier[] = [
  "confirmed",
  "env_blocked",
  "static_pass",
  "pending",
  "excluded",
];

export const EVIDENCE_TIER_LABELS: Record<EvidenceTier, string> = liveRecord(
  (tier) => t(`tier.${tier}` as const),
  EVIDENCE_TIERS,
);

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
 * Honest human-readable badge for a claim, aware of whether the run is still live.
 */
export function claimStatusLabel(claim: ClaimRecord, runLive: boolean): string {
  if (claim.status === "duplicate") {
    return claim.duplicateOf
      ? t("claimStatus.mergedInto", { id: claim.duplicateOf })
      : t("claimStatus.duplicate");
  }
  const tier = evidenceTier(claim);
  if (tier === "confirmed") {
    if (claim.verification?.proofMode === "real_service") return t("claimStatus.realServiceConfirmed");
    if (
      claim.verification?.proofMode === "direct_import" ||
      claim.verification?.proofMode === "extracted_harness"
    ) {
      return t("claimStatus.localReproduced");
    }
    return EVIDENCE_TIER_LABELS[tier];
  }
  if (tier === "env_blocked" && claim.verification?.blockReason === "masked") {
    return t("claimStatus.masked");
  }
  if (tier === "pending") {
    if (claim.status === "in_review" && runLive) return t("claimStatus.in_review");
    return runLive ? t("claimStatus.awaitingReview") : t("claimStatus.pending");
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

const INBOX_TAB_IDS: readonly InboxTab[] = [
  "high",
  "confirmed",
  "env_blocked",
  "static_pass",
  "pending",
  "excluded",
];

export const INBOX_TABS: Array<{ id: InboxTab; readonly label: string; readonly hint: string }> =
  INBOX_TAB_IDS.map((id) => ({
    id,
    get label() {
      return t(`inboxTab.${id}` as const);
    },
    get hint() {
      return t(`inboxTab.${id}.hint` as const);
    },
  }));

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
