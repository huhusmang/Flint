export type RoleName = "lead" | "investigator" | "adversary" | "provisioner" | "verifier";

export type CoreRoleName = Exclude<RoleName, "provisioner">;

export type RolesConfigMap = Record<CoreRoleName, RoleConfig> & {
  provisioner?: RoleConfig;
};

export type AttackerClass =
  | "external_unauth"
  | "external_interaction"
  | "authenticated_low"
  | "privileged_or_local";

export type LeadWorkState =
  | "idle"
  | "working"
  | "waiting_for_children"
  | "completed"
  | "failed"
  | "aborted";

export type ChildTaskStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type DeliveryBehavior = "queue" | "steer" | "interrupt";

export type AdversaryVerdict = "PASS" | "REJECT" | "NEED_EVIDENCE";

export type VerificationVerdict = "CONFIRMED" | "REFUTED" | "ENV_BLOCKED";

export type Severity = "critical" | "high" | "medium" | "low";

export type ClaimStatus =
  | "pending"
  | "in_review"
  | "passed"
  | "rejected"
  | "need_evidence"
  | "verifying"
  | "confirmed"
  | "refuted"
  | "env_blocked"
  | "duplicate";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface ModelSpec {
  provider: string;
  model: string;
  family?: string;
  baseUrl?: string;
  api?: string;
  apiKeyEnv?: string;
  apiKey?: string;
  thinkingLevel?: ThinkingLevel;
  /** Optional native Pi SDK `Model.thinkingLevelMap` passthrough (e.g. `{ xhigh: "max" }`). */
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
  contextWindow?: number;
  maxTokens?: number;
  costPer1MInput?: number;
  costPer1MOutput?: number;
  costPer1MCacheRead?: number;
}

export interface RoleConfig {
  role: RoleName;
  model: ModelSpec;
  skills?: string[];
  customPrompt?: string;
}

export interface SkillInfo {
  name: string;
  description: string;
  dirPath: string;
  entryFile: string;
}

export interface ExternalReadOnlyMount {
  hostPath: string;
  containerPath: string;
}

export interface AuditConfig {
  runId: string;
  repoPath: string;
  auditDir: string;
  budgetUsd: number;
  wallClockMinutes: number;
  maxConcurrentAgents: number;
  childBudgetShare: number;
  roles: RolesConfigMap;
  businessContextPath?: string;
  businessContextText?: string;
  skillsDirs: string[];
  enableDynamicVerification: boolean;
  freshRound: boolean;
  unsafeHostBash: boolean;
  staticSandboxMode: "auto" | "bwrap" | "docker";
  dockerPrepareNetwork: string;
  verifyImage?: string;
  verifyNetwork?: string;
  verifyEnv?: Record<string, string>;
  verifyEnvFile?: string;
  extraRoMounts?: ExternalReadOnlyMount[];
  verifySeccompUnconfined?: boolean;
  verifyMemory?: string;
}

export interface FactRecord {
  id: string;
  slug: string;
  filePath: string;
  relPath: string;
  authorId: string;
  title: string;
  anchors: string[];
  createdAt: string;
  status?: "active" | "superseded";
  supersedes?: string[];
  supersededBy?: string;
  supersededReason?: string;
  content?: string;
}

export interface AdversaryResult {
  claimId: string;
  claimVersion: number;
  verdict: AdversaryVerdict;
  calibratedSeverity?: Severity;
  attackerClass?: AttackerClass;
  defaultConfig?: boolean;
  configPrecondition?: string;
  agentId: string;
  model: string;
  family: string;
  heterogeneous: boolean;
  sameFamilyWarning: boolean;
  summary: string;
  counterEvidenceAnchors: string[];
  reportPath: string;
  createdAt: string;
}

export type VerificationBlockReason = "target" | "platform" | "harness" | "infra" | "masked";
export type VerificationProofMode = "real_service" | "direct_import" | "extracted_harness";
export type VerificationSourceBasis = "original" | "after_local_fixes";

export interface RuntimeProfileRecord {
  profile: string;
  status: "building" | "ready" | "unbuildable";
  image: string;
  buildKind: "dockerfile" | "script" | "stock" | "external";
  dockerfilePath?: string;
  bootScriptRelPath?: string;
  healthcheckCmd?: string;
  serviceUrl?: string;
  useInternalNetwork: boolean;
  bootVerifiedOffline: boolean;
  bootDurationMs?: number;
  sizeLabel?: string;
  buildLogPath?: string;
  bootLogPath?: string;
  summary?: string;
  missingDependencies?: string[];
  agentId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface VerificationRecord {
  claimId: string;
  verdict: VerificationVerdict;
  blockReason?: VerificationBlockReason;
  proofMode?: VerificationProofMode;
  sourceBasis?: VerificationSourceBasis;
  maskedByClaimId?: string;
  localFixPatchPath?: string;
  localFixPatchSha256?: string;
  localFixPatchReviewSummary?: string;
  runtimeProfile?: string;
  defaultConfig?: boolean;
  configDiff?: string;
  observedImpact?: string;
  negativeControl?: string;
  agentId: string;
  model: string;
  tier: "L1" | "L2";
  pocPath?: string;
  pocCommand?: string;
  pocSha256?: string;
  pocBytes?: number;
  replayExitCode?: number;
  replayPassed?: boolean;
  replayLogPath?: string;
  replayLogSha256?: string;
  summary: string;
  missingDependencies?: string[];
  selfCheckCommands?: string[];
  reportPath: string;
  createdAt: string;
}

export interface AskEntry {
  id: string;
  question: string;
  role: "adversary" | "verifier";
  agentId: string;
  model: string;
  answer: string;
  createdAt: string;
}

export interface ClaimRecord {
  id: string;
  version: number;
  filePath: string;
  relPath: string;
  previousRelPaths?: string[];
  authorId: string;
  authorModelFamily?: string;
  title: string;
  severity: Severity;
  originalSeverity?: Severity;
  attackerClass?: AttackerClass;
  defaultConfig?: boolean;
  configPrecondition?: string;
  anchors: string[];
  status: ClaimStatus;
  duplicateOf?: string;
  duplicateReason?: string;
  withdrawnReason?: string;
  adversaryVerdict?: AdversaryResult;
  verification?: VerificationRecord;
  askHistory: AskEntry[];
  createdAt: string;
  updatedAt: string;
  content?: string;
}

export interface NoteRecord {
  agentId: string;
  relPath: string;
  filePath: string;
  updatedAt: string;
  sizeBytes: number;
}

export interface AgentAction {
  ts: string;
  kind: "tool_start" | "tool_end" | "note" | "fact" | "claim" | "env_note" | "steer" | "status";
  detail: string;
}

export interface AgentTaskRecord {
  agentId: string;
  parentId?: string;
  role: RoleName;
  title: string;
  brief: string;
  status: ChildTaskStatus;
  workState?: LeadWorkState;
  provider: string;
  model: string;
  family: string;
  claimId?: string;
  runtimeProfile?: string;
  factPaths?: string[];
  challengeMode?: boolean;
  expectedObservable?: string;
  stopCondition?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** Cumulative active runtime in seconds across waves (avoids counting overnight pause gaps on Lead). */
  activeDurationSec?: number;
  /** Start timestamp of the current active wave (used with activeDurationSec while live). */
  waveStartedAt?: string;
  costUsd: number;
  pricingKnown?: boolean;
  budgetLimitUsd?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  contextUsageRatio: number;
  turns: number;
  summary?: string;
  error?: string;
  recentActions: AgentAction[];
}

export interface TelemetrySnapshot {
  totalCostUsd: number;
  budgetUsd: number;
  elapsedSec: number;
  wallClockSec: number;
  cacheHitRate: number;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalCacheReadTokens?: number;
  totalCacheWriteTokens?: number;
  hasUnpricedUsage?: boolean;
  activeAgents: number;
  queuedAgents: number;
  touchedFilesCount: number;
  totalSourceFilesCount: number;
  untouchedDirs: string[];
  factsCount: number;
  claims: {
    total: number;
    passed: number;
    rejected: number;
    needEvidence: number;
    pending: number;
  };
  verified: {
    confirmed: number;
    refuted: number;
    envBlocked: number;
  };
  sameFamilyWarning: boolean;
  formatted: string;
}

export interface TokenUsageDelta {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  pricingKnown?: boolean;
  contextUsageRatio?: number;
}

export interface BaseEvent {
  seq: number;
  ts: string;
  runId: string;
}

export type FlintEvent =
  | (BaseEvent & {
      type: "run_started";
      repoPath: string;
      auditDir: string;
      freshRound: boolean;
      sameFamilyWarning: boolean;
      cumulativeTelemetry?: boolean;
    })
  | (BaseEvent & {
      type: "run_resumed";
      auditDir: string;
      existingFacts: number;
      existingClaims: number;
      cumulativeTelemetry?: boolean;
    })
  | (BaseEvent & {
      type: "run_completed";
      summary: string;
      reportPath: string;
      totalCostUsd: number;
      leadCostUsd?: number;
      leadInputTokens?: number;
      leadOutputTokens?: number;
      leadCacheReadTokens?: number;
      leadCacheWriteTokens?: number;
      leadPricingKnown?: boolean;
      waveElapsedSec?: number;
    })
  | (BaseEvent & {
      type: "run_failed";
      error: string;
      totalCostUsd?: number;
      leadCostUsd?: number;
      leadInputTokens?: number;
      leadOutputTokens?: number;
      leadCacheReadTokens?: number;
      leadCacheWriteTokens?: number;
      leadPricingKnown?: boolean;
      waveElapsedSec?: number;
    })
  | (BaseEvent & {
      type: "run_aborted";
      reason: string;
      totalCostUsd?: number;
      leadCostUsd?: number;
      leadInputTokens?: number;
      leadOutputTokens?: number;
      leadCacheReadTokens?: number;
      leadCacheWriteTokens?: number;
      leadPricingKnown?: boolean;
      waveElapsedSec?: number;
    })
  | (BaseEvent & { type: "lead_state_changed"; workState: LeadWorkState; reason?: string })
  | (BaseEvent & { type: "agent_queued"; agent: AgentTaskRecord })
  | (BaseEvent & { type: "agent_started"; agentId: string; role: RoleName; model: string; family: string })
  | (BaseEvent & { type: "agent_text_delta"; agentId: string; delta: string })
  | (BaseEvent & { type: "agent_thinking_delta"; agentId: string; delta: string })
  | (BaseEvent & { type: "agent_tool_start"; agentId: string; toolCallId?: string; toolName: string; argsPreview: string })
  | (BaseEvent & { type: "agent_tool_end"; agentId: string; toolCallId?: string; toolName: string; isError: boolean; resultPreview: string })
  | (BaseEvent & {
      type: "agent_completed";
      agentId: string;
      role: RoleName;
      summary: string;
      costUsd: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      pricingKnown?: boolean;
      turns?: number;
    })
  | (BaseEvent & {
      type: "agent_failed";
      agentId: string;
      role: RoleName;
      error: string;
      costUsd?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      pricingKnown?: boolean;
      turns?: number;
    })
  | (BaseEvent & {
      type: "agent_cancelled";
      agentId: string;
      role: RoleName;
      reason: string;
      costUsd?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      pricingKnown?: boolean;
      turns?: number;
    })
  | (BaseEvent & { type: "prompt_delivered"; targetAgentId: string; behavior: DeliveryBehavior; source: "human" | "lead"; message: string; fallbackToQueue?: boolean })
  | (BaseEvent & { type: "fact_written"; fact: FactRecord })
  | (BaseEvent & { type: "fact_superseded"; factId: string; supersededBy: string; reason: string })
  | (BaseEvent & { type: "claim_submitted"; claim: ClaimRecord })
  | (BaseEvent & { type: "claim_duplicated"; claimId: string; duplicateOf: string; reason: string })
  | (BaseEvent & { type: "note_written"; agentId: string; relPath: string })
  | (BaseEvent & { type: "adversary_verdict"; result: AdversaryResult })
  | (BaseEvent & { type: "verification_result"; result: VerificationRecord })
  | (BaseEvent & { type: "replay_check"; claimId: string; passed: boolean; exitCode: number; logPath: string })
  | (BaseEvent & { type: "runtime_ready"; runtime: RuntimeProfileRecord })
  | (BaseEvent & { type: "budget_warning"; scope: "global" | "agent"; agentId?: string; ratio: number; costUsd: number; limitUsd: number })
  | (BaseEvent & {
      type: "watchdog_alert";
      agentId: string;
      role: RoleName;
      reason: "failure_loop" | "tool_stall" | "idle_stall";
      detail: string;
    })
  | (BaseEvent & { type: "telemetry_updated"; telemetry: TelemetrySnapshot })
  | (BaseEvent & {
      type: "coverage_review";
      model: string;
      family: string;
      hasGaps: boolean;
      opinion: string;
    })
  | (BaseEvent & { type: "ask_completed"; claimId: string; entry: AskEntry });

export type FlintEventPayload = {
  [K in FlintEvent as K["type"]]: Omit<K, "seq" | "ts" | "runId">;
}[FlintEvent["type"]];

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "error";
  detail: string;
  remediation?: string;
}

export interface DoctorReport {
  timestamp: string;
  nodeVersion: string;
  staticSandboxBackend: "bwrap" | "docker" | "none";
  dockerAvailable: boolean;
  bwrapAvailable: boolean;
  rgAvailable: boolean;
  fdAvailable: boolean;
  gitAvailable: boolean;
  heterogeneousReady: boolean;
  configuredProviders: Array<{
    role: RoleName;
    provider: string;
    model: string;
    family: string;
    hasApiKey: boolean;
  }>;
  checks: DoctorCheck[];
}

export interface ResumeScanResult {
  auditDir: string;
  existingFacts: FactRecord[];
  existingClaims: ClaimRecord[];
  pendingReviewClaims: ClaimRecord[];
  passedUnverifiedClaims: ClaimRecord[];
  existingNotes: NoteRecord[];
  spentCostUsd: number;
  priorInputTokens?: number;
  priorOutputTokens?: number;
  priorCacheReadTokens?: number;
  priorCacheWriteTokens?: number;
  priorElapsedSec?: number;
  priorHasUnpricedUsage?: boolean;
  priorTouchedFiles?: string[];
  lastEventSeq: number;
  resumeBrief: string;
}

export interface SandboxPrepareResult {
  snapshotImage: string;
  baseImage: string;
  useInternalNetwork: boolean;
  logPath: string;
  cached: boolean;
  claimId?: string;
  durationSec?: number;
  sizeLabel?: string;
  createdAt?: string;
}

export interface ReplayCheckResult {
  passed: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  logPath: string;
  pocSha256?: string;
  pocBytes?: number;
  replayLogSha256?: string;
  durationMs: number;
  /** True when the failure was a Docker/host sandbox startup/daemon issue rather than a PoC failure. */
  infraFailure?: boolean;
}
