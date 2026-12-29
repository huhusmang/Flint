import type {
  AgentTaskRecord,
  AskEntry,
  AuditConfig,
  ClaimRecord,
  DeliveryBehavior,
  DoctorReport,
  ExternalReadOnlyMount,
  FactRecord,
  FlintEvent,
  LeadWorkState,
  NoteRecord,
  RoleConfig,
  RoleName,
  RolesConfigMap,
  SkillInfo,
  TelemetrySnapshot,
  ThinkingLevel,
} from "../types.js";

export interface ProviderCatalogItem {
  provider: string;
  family: string;
  defaultApiKeyEnv: string;
  hasApiKey: boolean;
  suggestedModels: string[];
  supportsBaseUrl: boolean;
}

export interface ProviderProfile {
  id: string;
  name: string;
  provider: string;
  api?: "openai-completions" | "anthropic-messages";
  baseUrl?: string;
  apiKeyEnv: string;
  models: string[];
  family?: string;
  enabled: boolean;
}

export interface ModelThinkingCapabilities {
  reasoning: boolean | "unknown";
  thinkingLevels: ThinkingLevel[];
  source: "pi" | "models.dev" | "unknown";
}

export interface ProviderProfileWithStatus extends ProviderProfile {
  hasApiKey: boolean;
  apiKeySource: "vault" | "env" | "none";
  apiKeyMasked?: string;
  modelCapabilities?: Record<string, ModelThinkingCapabilities>;
}

export interface SaveProviderProfileInput extends ProviderProfile {
  /** Optional raw key submitted from Web UI; persisted ONLY to 0600 ~/.flint/secrets.json, never config.yaml */
  apiKey?: string;
  /** Set true to clear any key stored in ~/.flint/secrets.json for this provider */
  clearStoredApiKey?: boolean;
}

export interface ProviderTestRequest {
  providerId?: string;
  provider: string;
  model: string;
  api?: "openai-completions" | "anthropic-messages";
  baseUrl?: string;
  apiKeyEnv?: string;
  apiKey?: string;
}

export interface ProviderTestResponse {
  ok: boolean;
  latencyMs: number;
  status?: number;
  detail: string;
}

export interface ProviderFetchModelsRequest {
  providerId?: string;
  provider: string;
  api?: "openai-completions" | "anthropic-messages";
  baseUrl?: string;
  apiKeyEnv?: string;
  apiKey?: string;
}

export interface ProviderFetchModelsResponse {
  ok: boolean;
  models: string[];
  detail?: string;
}

export interface ProvidersResponse {
  providers: ProviderProfileWithStatus[];
  catalog: ProviderCatalogItem[];
}

export type ProjectSourceType = "git" | "archive" | "upload" | "local";

export interface ProjectRecord {
  id: string;
  name: string;
  repoPath: string;
  aliasRepoPaths?: string[];
  aliasProjectIds?: string[];
  /** Internal persisted branch -> managed workspace path map (stripped by webJson before HTTP/WS). */
  branchWorkspaces?: Record<string, string>;
  /** Internal persisted ref (tag/commit) -> managed workspace path map (stripped by webJson before HTTP/WS). */
  refWorkspaces?: Record<string, string>;
  sourceType?: ProjectSourceType;
  sourceLabel?: string;
  repoUrl?: string;
  fileCount?: number;
  description?: string;
  businessContextText?: string;
  defaultBudgetUsd?: number;
  defaultWallClockMinutes?: number;
  defaultEnableDynamicVerification?: boolean;
  createdAt: string;
  updatedAt: string;
  // Computed live stats (never persisted blindly as stale truth)
  isGitRepo?: boolean;
  gitBranch?: string;
  gitCommit?: string;
  cachedBranches?: string[];
  runsCount?: number;
  lastRunId?: string;
  lastRunAt?: string;
  lastStatus?: LeadWorkState;
  confirmedCount?: number;
  envBlockedCount?: number;
}

export interface CreateProjectRequest {
  name?: string;
  repoPath: string;
  description?: string;
  businessContextText?: string;
  defaultBudgetUsd?: number;
  defaultWallClockMinutes?: number;
  defaultEnableDynamicVerification?: boolean;
}

export interface ImportGitProjectRequest {
  repoUrl: string;
  branch?: string;
  name?: string;
  /** Optional PAT for private repos — used only during clone, NEVER persisted or returned */
  token?: string;
  description?: string;
  businessContextText?: string;
}

export interface ImportGitProjectResponse {
  project: ProjectRecord;
  alreadyExisted?: boolean;
  branch?: string;
  switched?: boolean;
  updated?: boolean;
  previousCommit?: string;
  currentCommit?: string;
}

export interface ProjectCommitSnapshot {
  commit: string;
  fullCommit?: string;
  branch?: string;
  cached: boolean;
  lastRunAt?: string;
}

export interface ProjectBranchesResponse {
  currentBranch?: string;
  currentCommit?: string;
  branches: string[];
  cachedBranches: string[];
  branchCommits: Record<string, string>;
  commits: ProjectCommitSnapshot[];
  remoteReachable: boolean;
}

export interface SyncGitProjectRequest {
  /** Optional branch to switch/checkout and sync in place */
  branch?: string;
  /** Optional PAT for private repos — used only during fetch, NEVER persisted or returned */
  token?: string;
}

export interface SyncGitProjectResponse {
  project: ProjectRecord;
  branch?: string;
  switched?: boolean;
  updated: boolean;
  previousCommit?: string;
  currentCommit?: string;
}

export interface UpdateProjectRequest {
  name?: string;
  description?: string;
  businessContextText?: string;
  defaultBudgetUsd?: number | null;
  defaultWallClockMinutes?: number | null;
  defaultEnableDynamicVerification?: boolean;
}

export interface SkillDetailItem extends SkillInfo {
  id: string;
  slug: string;
  source: "managed" | "external";
  enabled: boolean;
  editable: boolean;
  files: string[];
  sizeBytes: number;
  updatedAt: string;
}

export interface SkillsResponse {
  skillsDirs: string[];
  managedSkillsDir: string;
  disabledSkills: string[];
  skills: SkillDetailItem[];
}

export interface SaveSkillRequest {
  slug: string;
  content: string;
}

export interface ImportSkillUrlRequest {
  url: string;
  slug?: string;
}

export interface UpdateSkillsSettingsRequest {
  skillsDirs?: string[];
  disabledSkills?: string[];
}

export interface ChatToolTrace {
  toolName: string;
  argsPreview: string;
  resultPreview?: string;
  isError?: boolean;
}

export interface ChatMessageRecord {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  agentRole?: RoleName;
  thinkingLevel?: ThinkingLevel;
  model?: string;
  provider?: string;
  costUsd?: number;
  anchors?: string[];
  toolTraces?: ChatToolTrace[];
}

export interface ChatSessionSummary {
  id: string;
  title: string;
  agentRole: RoleName;
  thinkingLevel?: ThinkingLevel;
  projectId?: string;
  runId?: string;
  focusAgentId?: string;
  focusClaimId?: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  lastMessagePreview?: string;
}

export interface ChatSessionDetail extends ChatSessionSummary {
  messages: ChatMessageRecord[];
}

export interface CreateChatRequest {
  title?: string;
  agentRole?: RoleName;
  thinkingLevel?: ThinkingLevel;
  projectId?: string;
  runId?: string;
  focusAgentId?: string;
  focusClaimId?: string;
}

export interface SendChatMessageRequest {
  content: string;
  agentRole?: RoleName;
  thinkingLevel?: ThinkingLevel;
  projectId?: string;
  runId?: string;
  focusAgentId?: string;
  focusClaimId?: string;
  excerpt?: string;
  provider?: string;
  model?: string;
}

export interface SendChatMessageResponse {
  session: ChatSessionDetail;
  reply: ChatMessageRecord;
}

export interface FlintSavedConfig {
  budgetUsd: number;
  wallClockMinutes: number;
  maxConcurrentAgents: number;
  childBudgetShare: number;
  enableDynamicVerification: boolean;
  staticSandboxMode: "auto" | "bwrap" | "docker";
  skillsDirs: string[];
  disabledSkills?: string[];
  providers?: ProviderProfile[];
  roles: RolesConfigMap;
}

export interface ConfigResponse {
  config: FlintSavedConfig;
  availableProviders: ProviderCatalogItem[];
  detectedSkills: SkillInfo[];
}

export interface StartRunRequest {
  repoPath: string;
  projectId?: string;
  branch?: string;
  ref?: string;
  auditDir?: string;
  budgetUsd?: number;
  wallClockMinutes?: number;
  maxConcurrentAgents?: number;
  enableDynamicVerification?: boolean;
  businessContextPath?: string;
  businessContextText?: string;
  skillsDirs?: string[];
  roles?: Partial<Record<RoleName, Partial<RoleConfig>>>;
  freshRound?: boolean;
  unsafeHostBash?: boolean;
  verifyImage?: string;
  verifyNetwork?: string;
  verifyEnv?: Record<string, string>;
  verifyEnvFile?: string;
  extraRoMounts?: ExternalReadOnlyMount[];
  verifySeccompUnconfined?: boolean;
  verifyMemory?: string;
}

export interface StartRunResponse {
  runId: string;
  auditDir: string;
  status: LeadWorkState;
}

export interface ResumeRunRequest {
  instruction?: string;
}

export interface RunSummary {
  runId: string;
  repoPath: string;
  repoGitHead?: string;
  repoGitBranch?: string;
  auditDir: string;
  status: LeadWorkState;
  error?: string;
  startedAt: string;
  updatedAt: string;
  freshRound: boolean;
  sameFamilyWarning: boolean;
  totalCostUsd: number;
  budgetUsd: number;
  totalTokens?: number;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalCacheReadTokens?: number;
  totalCacheWriteTokens?: number;
  hasUnpricedUsage?: boolean;
  factsCount: number;
  claimsCount: number;
  staticPassCount?: number;
  confirmedCount: number;
  refutedCount: number;
  envBlockedCount: number;
  elapsedSec?: number;
  activeAgents: number;
  queuedAgents: number;
  isLive: boolean;
}

export interface RunDetail {
  summary: RunSummary;
  config?: Partial<AuditConfig>;
  telemetry: TelemetrySnapshot;
  agents: AgentTaskRecord[];
  facts: FactRecord[];
  claims: ClaimRecord[];
  notes: NoteRecord[];
  reportMarkdown: string;
  eventsCount: number;
}

export interface SteerRequest {
  targetAgentId?: string;
  message: string;
  behavior?: DeliveryBehavior;
}

export interface SteerResponse {
  ok: boolean;
  targetAgentId: string;
  behavior: DeliveryBehavior;
  delivered: "immediate_steer" | "queued" | "interrupted" | "woke_lead";
}

export interface CancelAgentRequest {
  reason?: string;
}

export interface AskClaimRequest {
  question: string;
  role?: "adversary" | "verifier";
}

export interface AskClaimResponse {
  claimId: string;
  entry: AskEntry;
}

export type WsClientMessage =
  | { type: "subscribe"; runId: string }
  | { type: "unsubscribe"; runId: string }
  | { type: "ping" };

export type WsServerMessage =
  | { type: "hello"; version: string }
  | { type: "pong" }
  | { type: "snapshot"; runId: string; detail: RunDetail }
  | { type: "event"; runId: string; event: FlintEvent }
  | { type: "runs_updated"; runs: RunSummary[] }
  | { type: "error"; message: string };

export type AgentTraceItemKind = "thinking" | "text" | "tool" | "milestone";

export interface AgentTraceItem {
  id: string;
  turnIndex: number;
  kind: AgentTraceItemKind;
  ts: string;
  text?: string;
  toolCallId?: string;
  toolName?: string;
  argsPreview?: string;
  resultPreview?: string;
  isError?: boolean;
  done?: boolean;
  title?: string;
  detail?: string;
  anchors?: string[];
  relPath?: string;
}

export interface AgentTraceResponse {
  runId: string;
  agentId: string;
  totalItems: number;
  items: AgentTraceItem[];
}

export type DoctorApiResponse = DoctorReport;
