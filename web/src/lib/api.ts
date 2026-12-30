/**
 * Typed HTTP client for the Flint control plane.
 * Every route here mirrors `src/api/contract.ts`; response shapes are normalized
 * at the boundary so a partial payload degrades instead of crashing the UI.
 */

import { t } from "./i18n";
import type {
  AskEntry,
  DoctorReport,
  FlintEvent,
  RoleName,
  TelemetrySnapshot,
  VerificationRecord,
} from "../types/domain";
import type {
  AgentTraceItem,
  AgentTraceResponse,
  AskClaimRequest,
  AskClaimResponse,
  BlackboardFileResponse,
  ChatSessionDetail,
  ChatSessionSummary,
  ConfigResponse,
  CreateChatRequest,
  FlintSavedConfig,
  ImportGitProjectRequest,
  ImportGitProjectResponse,
  ImportSkillUrlRequest,
  PricingCatalogStatus,
  ProjectBranchesResponse,
  ProjectRecord,
  ProviderFetchModelsRequest,
  ProviderFetchModelsResponse,
  ProviderProfileWithStatus,
  ProvidersResponse,
  ProviderTestRequest,
  ProviderTestResponse,
  ResumeRunRequest,
  RunDetail,
  RunSummary,
  SaveProviderProfileInput,
  SaveSkillRequest,
  SendChatMessageRequest,
  SendChatMessageResponse,
  SkillsResponse,
  StartRunRequest,
  StartRunResponse,
  SteerRequest,
  SteerResponse,
  SyncGitProjectRequest,
  SyncGitProjectResponse,
  UpdateProjectRequest,
  UpdateSkillsSettingsRequest,
} from "../types/contract";

const API_BASE = "/api";

export class ApiError extends Error {
  readonly status: number;
  readonly path: string;
  readonly body: unknown;

  constructor(status: number, path: string, message: string, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.path = path;
    this.body = body;
  }
}

export const EMPTY_TELEMETRY: TelemetrySnapshot = {
  totalCostUsd: 0,
  budgetUsd: 0,
  elapsedSec: 0,
  wallClockSec: 0,
  cacheHitRate: 0,
  activeAgents: 0,
  queuedAgents: 0,
  touchedFilesCount: 0,
  totalSourceFilesCount: 0,
  untouchedDirs: [],
  factsCount: 0,
  claims: { total: 0, passed: 0, rejected: 0, needEvidence: 0, pending: 0 },
  verified: { confirmed: 0, refuted: 0, envBlocked: 0 },
  sameFamilyWarning: false,
  formatted: "",
};

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageFromBody(body: unknown, fallback: string): string {
  if (typeof body === "string" && body.trim()) return body.trim().slice(0, 400);
  if (isRecord(body)) {
    for (const key of ["error", "message", "detail"]) {
      const value = body[key];
      if (typeof value === "string" && value.trim()) return value.trim().slice(0, 400);
    }
  }
  return fallback;
}

async function request(path: string, options: RequestOptions = {}): Promise<unknown> {
  const { method = "GET", body, signal } = options;
  const init: RequestInit = {
    method,
    signal,
    headers: { Accept: "application/json" },
  };
  if (body !== undefined) {
    init.headers = { ...init.headers, "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, init);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(0, path, t("api.cannotConnect"), error);
  }

  const text = await response.text();
  let parsed: unknown;
  if (text) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = text;
    }
  }

  if (!response.ok) {
    throw new ApiError(
      response.status,
      path,
      messageFromBody(parsed, `${response.status} ${response.statusText}`),
      parsed,
    );
  }
  return parsed;
}

function expectRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ApiError(200, path, t("api.invalidContract"), value);
  return value;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function mergeTelemetry(raw: unknown): TelemetrySnapshot {
  const t = isRecord(raw) ? raw : {};
  const claims = isRecord(t.claims) ? t.claims : {};
  const verified = isRecord(t.verified) ? t.verified : {};
  return {
    ...EMPTY_TELEMETRY,
    ...(t as Partial<TelemetrySnapshot>),
    untouchedDirs: Array.isArray(t.untouchedDirs) ? (t.untouchedDirs as string[]) : [],
    claims: { ...EMPTY_TELEMETRY.claims, ...(claims as Partial<TelemetrySnapshot["claims"]>) },
    verified: {
      ...EMPTY_TELEMETRY.verified,
      ...(verified as Partial<TelemetrySnapshot["verified"]>),
    },
  };
}

export function normalizeRunDetail(raw: unknown, path: string): RunDetail {
  const record = expectRecord(raw, path);
  const summary = record.summary;
  if (!isRecord(summary) || typeof summary.runId !== "string") {
    throw new ApiError(200, path, t("api.missingField", { field: "summary" }), raw);
  }
  return {
    summary: summary as unknown as RunSummary,
    config: isRecord(record.config) ? (record.config as RunDetail["config"]) : undefined,
    telemetry: mergeTelemetry(record.telemetry),
    agents: Array.isArray(record.agents) ? (record.agents as RunDetail["agents"]) : [],
    facts: Array.isArray(record.facts) ? (record.facts as RunDetail["facts"]) : [],
    claims: Array.isArray(record.claims) ? (record.claims as RunDetail["claims"]) : [],
    notes: Array.isArray(record.notes) ? (record.notes as RunDetail["notes"]) : [],
    reportMarkdown: typeof record.reportMarkdown === "string" ? record.reportMarkdown : "",
    eventsCount: typeof record.eventsCount === "number" ? record.eventsCount : 0,
  };
}

export function normalizeRuns(raw: unknown): RunSummary[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.runs)
      ? raw.runs
      : [];
  return list.filter(isRecord) as unknown as RunSummary[];
}

function normalizeStartRun(raw: unknown, path: string): StartRunResponse {
  const record = expectRecord(raw, path);
  if (typeof record.runId !== "string" || !record.runId) {
    throw new ApiError(200, path, t("api.missingField", { field: "runId" }), raw);
  }
  return {
    runId: record.runId,
    auditDir: typeof record.auditDir === "string" ? record.auditDir : "",
    status: (record.status as StartRunResponse["status"]) ?? "working",
  };
}

function normalizeVerification(raw: unknown, path: string): VerificationRecord {
  const record = expectRecord(raw, path);
  // The server wraps the record: `{ verification: VerificationRecord }`.
  const inner = isRecord(record.verification)
    ? record.verification
    : isRecord(record.result)
      ? record.result
      : record;
  if (typeof inner.verdict !== "string") {
    throw new ApiError(200, path, t("api.missingField", { field: "verdict" }), raw);
  }
  return inner as unknown as VerificationRecord;
}

function normalizeAsk(raw: unknown, path: string, claimId: string): AskClaimResponse {
  const record = expectRecord(raw, path);
  const entry = (isRecord(record.entry) ? record.entry : record) as unknown as AskEntry;
  if (typeof entry.answer !== "string") {
    throw new ApiError(200, path, t("api.missingField", { field: "answer" }), raw);
  }
  return {
    claimId: typeof record.claimId === "string" ? record.claimId : claimId,
    entry,
  };
}

function normalizeBlackboardFile(raw: unknown, relPath: string, path: string): BlackboardFileResponse {
  if (typeof raw === "string") return { relPath, content: raw };
  const record = expectRecord(raw, path);
  const content =
    typeof record.content === "string"
      ? record.content
      : typeof record.text === "string"
        ? record.text
        : null;
  if (content === null) throw new ApiError(200, path, t("api.missingField", { field: "content" }), raw);
  return {
    relPath: typeof record.relPath === "string" ? record.relPath : relPath,
    content,
  };
}

function normalizeConfig(raw: unknown, path: string): ConfigResponse {
  const record = expectRecord(raw, path);
  const config = record.config;
  if (!isRecord(config) || !isRecord(config.roles)) {
    throw new ApiError(200, path, t("api.missingField", { field: "roles" }), raw);
  }
  const roles = config.roles as Record<string, unknown>;
  for (const role of ["lead", "investigator", "adversary", "verifier"] satisfies RoleName[]) {
    if (!isRecord(roles[role])) {
      throw new ApiError(200, path, t("api.missingField", { field: `roles.${role}` }), raw);
    }
  }
  return {
    config: config as unknown as FlintSavedConfig,
    availableProviders: Array.isArray(record.availableProviders)
      ? (record.availableProviders as ConfigResponse["availableProviders"])
      : [],
    detectedSkills: Array.isArray(record.detectedSkills)
      ? (record.detectedSkills as ConfigResponse["detectedSkills"])
      : [],
  };
}

function normalizeProviders(raw: unknown, path: string): ProvidersResponse {
  const record = expectRecord(raw, path);
  return {
    providers: asArray<ProviderProfileWithStatus>(record.providers).filter(isRecord) as ProviderProfileWithStatus[],
    catalog: asArray<ProvidersResponse["catalog"][number]>(record.catalog).filter(
      isRecord,
    ) as ProvidersResponse["catalog"],
  };
}

function normalizeSkills(raw: unknown, path: string): SkillsResponse {
  const record = expectRecord(raw, path);
  return {
    skillsDirs: asArray<string>(record.skillsDirs).filter((d): d is string => typeof d === "string"),
    managedSkillsDir: typeof record.managedSkillsDir === "string" ? record.managedSkillsDir : "",
    disabledSkills: asArray<string>(record.disabledSkills).filter(
      (d): d is string => typeof d === "string",
    ),
    skills: asArray<SkillsResponse["skills"][number]>(record.skills).filter(
      isRecord,
    ) as SkillsResponse["skills"],
  };
}

function normalizeChatSession(raw: unknown, path: string): ChatSessionDetail {
  const record = expectRecord(raw, path);
  if (typeof record.id !== "string") throw new ApiError(200, path, t("api.missingField", { field: "id" }), raw);
  return {
    ...(record as unknown as ChatSessionDetail),
    title: typeof record.title === "string" ? record.title : t("api.newChatDefault"),
    createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date().toISOString(),
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date().toISOString(),
    messageCount: typeof record.messageCount === "number" ? record.messageCount : 0,
    messages: asArray<ChatSessionDetail["messages"][number]>(record.messages).filter(
      isRecord,
    ) as ChatSessionDetail["messages"],
  };
}

function normalizePricingStatus(raw: unknown, path: string): PricingCatalogStatus {
  const record = expectRecord(raw, path);
  return {
    cached: record.cached === true,
    syncedAt: typeof record.syncedAt === "string" ? record.syncedAt : null,
    providerCount: typeof record.providerCount === "number" ? record.providerCount : 0,
    modelCount: typeof record.modelCount === "number" ? record.modelCount : 0,
    sourceUrl: typeof record.sourceUrl === "string" ? record.sourceUrl : "",
    stale: record.stale === true,
  };
}

function normalizeTrace(raw: unknown, path: string): AgentTraceResponse {
  const record = expectRecord(raw, path);
  return {
    runId: typeof record.runId === "string" ? record.runId : "",
    agentId: typeof record.agentId === "string" ? record.agentId : "",
    totalItems: typeof record.totalItems === "number" ? record.totalItems : 0,
    items: asArray<AgentTraceItem>(record.items).filter(isRecord) as AgentTraceItem[],
  };
}

function okFromBody(raw: unknown): boolean {
  if (isRecord(raw) && "ok" in raw) return raw.ok !== false;
  return true;
}

/* ------------------------------- endpoints ------------------------------- */

export const api = {
  async getConfig(signal?: AbortSignal): Promise<ConfigResponse> {
    const path = "/config";
    return normalizeConfig(await request(path, { signal }), path);
  },

  /** `PUT /api/config` then re-read, so the returned shape is always the contract shape. */
  async saveConfig(config: FlintSavedConfig): Promise<ConfigResponse> {
    await request("/config", { method: "PUT", body: config });
    return api.getConfig();
  },

  async getDoctor(signal?: AbortSignal): Promise<DoctorReport> {
    const path = "/doctor";
    const raw = await request(path, { signal });
    const record = expectRecord(raw, path);
    return {
      ...(record as unknown as DoctorReport),
      checks: Array.isArray(record.checks) ? (record.checks as DoctorReport["checks"]) : [],
      configuredProviders: Array.isArray(record.configuredProviders)
        ? (record.configuredProviders as DoctorReport["configuredProviders"])
        : [],
    };
  },

  async listRuns(signal?: AbortSignal): Promise<RunSummary[]> {
    return normalizeRuns(await request("/runs", { signal }));
  },

  async startRun(body: StartRunRequest): Promise<StartRunResponse> {
    const path = "/runs";
    return normalizeStartRun(await request(path, { method: "POST", body }), path);
  },

  async getRun(runId: string, signal?: AbortSignal): Promise<RunDetail> {
    const path = `/runs/${encodeURIComponent(runId)}`;
    return normalizeRunDetail(await request(path, { signal }), path);
  },

  async getRunEvents(
    runId: string,
    offset = 0,
    limit = 500,
    signal?: AbortSignal,
    options: { excludeDeltas?: boolean; excludeTelemetry?: boolean } = {},
  ): Promise<{ events: FlintEvent[]; nextOffset: number; total: number }> {
    const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
    if (options.excludeDeltas) params.set("excludeDeltas", "1");
    if (options.excludeTelemetry) params.set("excludeTelemetry", "1");
    const path = `/runs/${encodeURIComponent(runId)}/events?${params.toString()}`;
    const record = expectRecord(await request(path, { signal }), path);
    const events = Array.isArray(record.events) ? (record.events as FlintEvent[]) : [];
    const nextOffset = typeof record.nextOffset === "number" ? record.nextOffset : offset + events.length;
    const total = typeof record.total === "number" ? record.total : nextOffset;
    return { events, nextOffset, total };
  },

  /** Full turn-indexed execution trace for one node — the Node Execution Inspector's data source. */
  async getAgentTrace(
    runId: string,
    agentId: string,
    signal?: AbortSignal,
  ): Promise<AgentTraceResponse> {
    const path = `/runs/${encodeURIComponent(runId)}/agents/${encodeURIComponent(agentId)}/trace`;
    return normalizeTrace(await request(path, { signal }), path);
  },

  async resumeRun(runId: string, body: ResumeRunRequest = {}): Promise<StartRunResponse> {
    const path = `/runs/${encodeURIComponent(runId)}/resume`;
    const payload = body.instruction?.trim() ? { instruction: body.instruction.trim() } : {};
    return normalizeStartRun(await request(path, { method: "POST", body: payload }), path);
  },

  async startFreshRound(runId: string, overrides: Partial<StartRunRequest> = {}): Promise<StartRunResponse> {
    const path = `/runs/${encodeURIComponent(runId)}/fresh-round`;
    return normalizeStartRun(await request(path, { method: "POST", body: overrides }), path);
  },

  async abortRun(runId: string, reason?: string): Promise<boolean> {
    const path = `/runs/${encodeURIComponent(runId)}/abort`;
    return okFromBody(await request(path, { method: "POST", body: { reason } }));
  },

  async steer(runId: string, body: SteerRequest): Promise<SteerResponse> {
    const path = `/runs/${encodeURIComponent(runId)}/steer`;
    const record = expectRecord(await request(path, { method: "POST", body }), path);
    if (typeof record.delivered !== "string") {
      throw new ApiError(200, path, t("api.missingField", { field: "delivered" }), record);
    }
    return record as unknown as SteerResponse;
  },

  async cancelAgent(runId: string, agentId: string, reason?: string): Promise<boolean> {
    const path = `/runs/${encodeURIComponent(runId)}/agents/${encodeURIComponent(agentId)}/cancel`;
    return okFromBody(await request(path, { method: "POST", body: { reason } }));
  },

  async verifyClaim(runId: string, claimId: string): Promise<VerificationRecord> {
    const path = `/runs/${encodeURIComponent(runId)}/claims/${encodeURIComponent(claimId)}/verify`;
    return normalizeVerification(await request(path, { method: "POST", body: {} }), path);
  },

  async askClaim(runId: string, claimId: string, body: AskClaimRequest): Promise<AskClaimResponse> {
    const path = `/runs/${encodeURIComponent(runId)}/claims/${encodeURIComponent(claimId)}/ask`;
    return normalizeAsk(await request(path, { method: "POST", body }), path, claimId);
  },

  async readBlackboardFile(
    runId: string,
    relPath: string,
    signal?: AbortSignal,
  ): Promise<BlackboardFileResponse> {
    const path = `/runs/${encodeURIComponent(runId)}/blackboard/file`;
    const query = `?path=${encodeURIComponent(relPath)}`;
    return normalizeBlackboardFile(await request(`${path}${query}`, { signal }), relPath, path);
  },

  /* -------------------------------- projects ------------------------------- */

  async listProjects(signal?: AbortSignal): Promise<ProjectRecord[]> {
    const path = "/projects";
    const record = expectRecord(await request(path, { signal }), path);
    return asArray<ProjectRecord>(record.projects).filter(isRecord) as ProjectRecord[];
  },

  async importGitProject(body: ImportGitProjectRequest): Promise<ImportGitProjectResponse> {
    const path = "/projects/import-git";
    const record = expectRecord(await request(path, { method: "POST", body }), path);
    if (!isRecord(record.project)) throw new ApiError(200, path, t("api.missingField", { field: "project" }), record);
    return {
      project: record.project as unknown as ProjectRecord,
      alreadyExisted: record.alreadyExisted === true,
      branch: typeof record.branch === "string" ? record.branch : undefined,
      switched: record.switched === true,
      updated: typeof record.updated === "boolean" ? record.updated : undefined,
      previousCommit: typeof record.previousCommit === "string" ? record.previousCommit : undefined,
      currentCommit: typeof record.currentCommit === "string" ? record.currentCommit : undefined,
    };
  },

  async listProjectBranches(id: string, signal?: AbortSignal): Promise<ProjectBranchesResponse> {
    const path = `/projects/${encodeURIComponent(id)}/branches`;
    const record = expectRecord(await request(path, { signal }), path);
    const rawBranchCommits = isRecord(record.branchCommits) ? record.branchCommits : {};
    const branchCommits: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawBranchCommits)) {
      if (typeof v === "string") branchCommits[k] = v;
    }
    return {
      currentBranch: typeof record.currentBranch === "string" ? record.currentBranch : undefined,
      currentCommit: typeof record.currentCommit === "string" ? record.currentCommit : undefined,
      branches: asArray<string>(record.branches).filter((b): b is string => typeof b === "string"),
      cachedBranches: asArray<string>(record.cachedBranches).filter((b): b is string => typeof b === "string"),
      branchCommits,
      commits: asArray<ProjectBranchesResponse["commits"][number]>(record.commits).filter(
        isRecord,
      ) as ProjectBranchesResponse["commits"],
      remoteReachable: record.remoteReachable === true,
    };
  },

  async syncProject(id: string, body: SyncGitProjectRequest = {}): Promise<SyncGitProjectResponse> {
    const path = `/projects/${encodeURIComponent(id)}/sync`;
    const record = expectRecord(await request(path, { method: "POST", body }), path);
    if (!isRecord(record.project)) throw new ApiError(200, path, t("api.missingField", { field: "project" }), record);
    return {
      project: record.project as unknown as ProjectRecord,
      branch: typeof record.branch === "string" ? record.branch : undefined,
      switched: record.switched === true,
      updated: record.updated === true,
      previousCommit: typeof record.previousCommit === "string" ? record.previousCommit : undefined,
      currentCommit: typeof record.currentCommit === "string" ? record.currentCommit : undefined,
    };
  },

  async importArchiveProject(input: {
    file: Blob;
    filename: string;
    name?: string;
    sourceType: "archive" | "upload";
    description?: string;
    onProgress?: (percent: number) => void;
  }): Promise<ProjectRecord> {
    const params = new URLSearchParams();
    params.set("filename", input.filename);
    params.set("sourceType", input.sourceType);
    if (input.name?.trim()) params.set("name", input.name.trim());
    if (input.description?.trim()) params.set("description", input.description.trim());
    const route = `/projects/import-archive?${params.toString()}`;

    const parsed = await new Promise<unknown>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${API_BASE}${route}`, true);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("Accept", "application/json");
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && input.onProgress) {
          input.onProgress(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onerror = () => reject(new ApiError(0, route, t("api.uploadFailed")));
      xhr.onabort = () => reject(new DOMException("Upload aborted", "AbortError"));
      xhr.onload = () => {
        let body: unknown;
        if (xhr.responseText) {
          try {
            body = JSON.parse(xhr.responseText) as unknown;
          } catch {
            body = xhr.responseText;
          }
        }
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new ApiError(xhr.status, route, messageFromBody(body, `${xhr.status} ${xhr.statusText}`), body));
          return;
        }
        input.onProgress?.(100);
        resolve(body);
      };
      xhr.send(input.file);
    });

    const record = expectRecord(parsed, route);
    if (!isRecord(record.project)) throw new ApiError(200, route, t("api.missingField", { field: "project" }), record);
    return record.project as unknown as ProjectRecord;
  },

  async updateProject(id: string, body: UpdateProjectRequest): Promise<ProjectRecord> {
    const path = `/projects/${encodeURIComponent(id)}`;
    const record = expectRecord(await request(path, { method: "PUT", body }), path);
    if (!isRecord(record.project)) throw new ApiError(200, path, t("api.missingField", { field: "project" }), record);
    return record.project as unknown as ProjectRecord;
  },

  async deleteProject(id: string): Promise<boolean> {
    const path = `/projects/${encodeURIComponent(id)}`;
    return okFromBody(await request(path, { method: "DELETE" }));
  },

  /* ------------------------------- providers ------------------------------- */

  async getProviders(signal?: AbortSignal): Promise<ProvidersResponse> {
    const path = "/providers";
    return normalizeProviders(await request(path, { signal }), path);
  },

  async saveProviders(providers: SaveProviderProfileInput[]): Promise<ProvidersResponse> {
    const path = "/providers";
    return normalizeProviders(await request(path, { method: "PUT", body: { providers } }), path);
  },

  async testProvider(body: ProviderTestRequest): Promise<ProviderTestResponse> {
    const path = "/providers/test";
    const record = expectRecord(await request(path, { method: "POST", body }), path);
    return {
      ok: record.ok === true,
      latencyMs: typeof record.latencyMs === "number" ? record.latencyMs : 0,
      status: typeof record.status === "number" ? record.status : undefined,
      detail: typeof record.detail === "string" ? record.detail : "",
    };
  },

  async fetchProviderModels(body: ProviderFetchModelsRequest): Promise<ProviderFetchModelsResponse> {
    const path = "/providers/fetch-models";
    const record = expectRecord(await request(path, { method: "POST", body }), path);
    return {
      ok: record.ok === true,
      models: asArray<string>(record.models).filter((m): m is string => typeof m === "string"),
      detail: typeof record.detail === "string" ? record.detail : undefined,
    };
  },

  /* --------------------------------- pricing -------------------------------- */

  async getPricingStatus(signal?: AbortSignal): Promise<PricingCatalogStatus> {
    const path = "/pricing/status";
    return normalizePricingStatus(await request(path, { signal }), path);
  },

  async syncPricing(): Promise<PricingCatalogStatus> {
    const path = "/pricing/sync";
    return normalizePricingStatus(await request(path, { method: "POST", body: {} }), path);
  },

  /* --------------------------------- skills -------------------------------- */

  async getSkills(signal?: AbortSignal): Promise<SkillsResponse> {
    const path = "/skills";
    return normalizeSkills(await request(path, { signal }), path);
  },

  async saveSkill(body: SaveSkillRequest): Promise<SkillsResponse> {
    const path = "/skills";
    return normalizeSkills(await request(path, { method: "POST", body }), path);
  },

  async readSkillFile(filePath: string, signal?: AbortSignal): Promise<{ path: string; content: string }> {
    const path = "/skills/file";
    const query = `?path=${encodeURIComponent(filePath)}`;
    const record = expectRecord(await request(`${path}${query}`, { signal }), path);
    if (typeof record.content !== "string") {
      throw new ApiError(200, path, t("api.missingField", { field: "content" }), record);
    }
    return {
      path: typeof record.path === "string" ? record.path : filePath,
      content: record.content,
    };
  },

  async importSkillUrl(body: ImportSkillUrlRequest): Promise<SkillsResponse> {
    const path = "/skills/import-url";
    return normalizeSkills(await request(path, { method: "POST", body }), path);
  },

  async updateSkillsSettings(body: UpdateSkillsSettingsRequest): Promise<SkillsResponse> {
    const path = "/skills/settings";
    return normalizeSkills(await request(path, { method: "PUT", body }), path);
  },

  async deleteSkill(slug: string): Promise<SkillsResponse> {
    const path = `/skills/${encodeURIComponent(slug)}`;
    return normalizeSkills(await request(path, { method: "DELETE" }), path);
  },

  /* --------------------------------- chats --------------------------------- */

  async listChats(signal?: AbortSignal): Promise<ChatSessionSummary[]> {
    const path = "/chats";
    const record = expectRecord(await request(path, { signal }), path);
    return asArray<ChatSessionSummary>(record.sessions).filter(isRecord) as ChatSessionSummary[];
  },

  async createChat(body: CreateChatRequest = {}): Promise<ChatSessionDetail> {
    const path = "/chats";
    const record = expectRecord(await request(path, { method: "POST", body }), path);
    return normalizeChatSession(record.session, path);
  },

  async getChat(id: string, signal?: AbortSignal): Promise<ChatSessionDetail> {
    const path = `/chats/${encodeURIComponent(id)}`;
    const record = expectRecord(await request(path, { signal }), path);
    return normalizeChatSession(record.session, path);
  },

  async deleteChat(id: string): Promise<boolean> {
    const path = `/chats/${encodeURIComponent(id)}`;
    return okFromBody(await request(path, { method: "DELETE" }));
  },

  async sendChatMessage(id: string, body: SendChatMessageRequest): Promise<SendChatMessageResponse> {
    const path = `/chats/${encodeURIComponent(id)}/messages`;
    const record = expectRecord(await request(path, { method: "POST", body }), path);
    const session = normalizeChatSession(record.session, path);
    if (!isRecord(record.reply)) throw new ApiError(200, path, t("api.missingField", { field: "reply" }), record);
    return { session, reply: record.reply as unknown as SendChatMessageResponse["reply"] };
  },
};
