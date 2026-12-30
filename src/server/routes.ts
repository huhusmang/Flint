import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type {
  ConfigResponse,
  CreateChatRequest,
  CreateProjectRequest,
  FlintSavedConfig,
  ImportGitProjectRequest,
  ImportSkillUrlRequest,
  ProviderFetchModelsRequest,
  ProviderTestRequest,
  RunSummary,
  SaveProviderProfileInput,
  SaveSkillRequest,
  SendChatMessageRequest,
  StartRunRequest,
  SteerRequest,
  SyncGitProjectRequest,
  UpdateProjectRequest,
  UpdateSkillsSettingsRequest,
} from "../api/contract.js";
import {
  ALL_ROLE_NAMES,
  CORE_ROLE_NAMES,
  fetchProviderModels,
  getProviderCatalog,
  resolveProviderProfiles,
  resolveRoleConfig,
  saveProvidersWithSecrets,
  testProviderConnection,
} from "../config.js";
import type { IFlintRunner } from "../core-interfaces.js";
import { getPricingCatalogStatus, syncModelsCatalog } from "../pricing.js";
import type { RoleName, SkillInfo, ThinkingLevel } from "../types.js";
import { RunManager, RunManagerError } from "./run-manager.js";
import { directoryRef, skillRef, webJson } from "./web-json.js";
import { WorkspaceStore } from "./workspace-store.js";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;
const ROLE_NAMES: RoleName[] = ALL_ROLE_NAMES;
const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const LOOPBACK_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

export function isLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  return LOOPBACK_ORIGIN_RE.test(origin);
}

export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  return LOOPBACK_HOST_RE.test(host.trim());
}

export interface ApiHandlerOptions {
  runManager: RunManager;
  runner: IFlintRunner;
  staticDir?: string;
  skillsDetector?: (dirs: string[]) => Promise<SkillInfo[]>;
}

class HttpError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function createApiHandler(opts: ApiHandlerOptions) {
  const { runManager, runner } = opts;

  return async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // P0-1 FIX: Block DNS rebinding & cross-site requests from non-loopback Origins/Hosts!
    if (req.headers.host && !isLoopbackHost(req.headers.host)) {
      sendJson(res, 403, { error: "Forbidden host header: Flint control plane only accepts loopback requests." });
      return;
    }
    if (req.headers.origin && !isLoopbackOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: "Forbidden origin: cross-site access to Flint control plane is blocked." });
      return;
    }

    setCorsHeaders(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (await handleApiRequest(req, res, url, segments, opts)) return;

      if (
        opts.staticDir &&
        (req.method === "GET" || req.method === "HEAD") &&
        segments[0] !== "api" &&
        segments[0] !== "ws"
      ) {
        await serveStatic(req, res, url.pathname, opts.staticDir);
        return;
      }
      throw new HttpError("Not found", 404);
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof URIError) {
        sendJson(res, 400, { error: "Malformed URL encoding" });
        return;
      }
      if (error instanceof HttpError || error instanceof RunManagerError) {
        sendJson(res, error.statusCode, { error: error.message });
        return;
      }
      sendJson(res, 500, { error: "Internal server error" });
    }
  };

  async function handleApiRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    segments: string[],
    options: ApiHandlerOptions,
  ): Promise<boolean> {
    if (segments[0] !== "api") return false;
    const method = req.method ?? "GET";

    if (method === "GET" && segments.length === 2 && segments[1] === "health") {
      sendJson(res, 200, { ok: true, version: "0.1.0" });
      return true;
    }
    if (method === "GET" && segments.length === 2 && segments[1] === "doctor") {
      sendJson(res, 200, await runner.getDoctor());
      return true;
    }
    if (segments[1] === "pricing") {
      const { configPath } = await runner.getSavedConfig();
      const baseDir = path.dirname(path.resolve(configPath));
      if (segments.length === 3 && segments[2] === "status" && method === "GET") {
        sendJson(res, 200, getPricingCatalogStatus(baseDir));
        return true;
      }
      if (segments.length === 3 && segments[2] === "sync" && method === "POST") {
        try {
          const status = await syncModelsCatalog({ baseDir });
          sendJson(res, 200, status);
        } catch (err) {
          throw new HttpError(
            `Failed to sync models.dev pricing catalog: ${err instanceof Error ? err.message : String(err)}`,
            502,
          );
        }
        return true;
      }
    }
    if (segments.length === 2 && segments[1] === "config") {
      if (method === "GET") {
        sendJson(res, 200, await buildConfigResponse(options));
        return true;
      }
      if (method === "PUT") {
        const body = await readJsonObject(req);
        assertSavedConfig(body);
        const existing = await runner.getSavedConfig();
        const mergedRoles = {
          ...body.roles,
          provisioner:
            body.roles.provisioner ??
            existing.config.roles.provisioner ??
            resolveRoleConfig(body.roles, "provisioner"),
        };
        const merged: FlintSavedConfig = {
          ...body,
          roles: mergedRoles,
          providers: body.providers ?? existing.config.providers,
          skillsDirs: resolveDirectories(body.skillsDirs, existing.config.skillsDirs),
          disabledSkills: existing.config.disabledSkills,
        };
        const saved = await runner.saveConfig(merged);
        sendJson(res, 200, await buildConfigResponse(options, saved));
        return true;
      }
    }

    if (segments[1] === "runs") {
      if (segments.length === 2 && method === "GET") {
        sendJson(res, 200, { runs: await runManager.listRuns() });
        return true;
      }
      if (segments.length === 2 && method === "POST") {
        const body = await readJsonObject(req);
        let repoPath: string;
        const projectId = optionalString(body.projectId, "projectId");
        const branch = optionalString(body.branch, "branch");
        const ref = optionalString(body.ref, "ref");
        if (projectId) {
          const { configPath } = await runner.getSavedConfig();
          const ws = new WorkspaceStore(() => path.dirname(path.resolve(configPath)));
          const currentRuns = await runManager.listRuns();
          if (ref) {
            repoPath = await validateRepoPath(await ws.prepareRefForRun(projectId, ref, currentRuns));
          } else if (branch) {
            repoPath = await validateRepoPath(await ws.prepareBranchForRun(projectId, branch, currentRuns));
          } else {
            const allProjects = await ws.listProjects(currentRuns);
            const matched = allProjects.find((p) => p.id === projectId || p.aliasProjectIds?.includes(projectId));
            if (!matched) throw new HttpError("Project not found", 404);
            repoPath = await validateRepoPath(matched.repoPath);
          }
        } else {
          repoPath = await validateRepoPath(body.repoPath);
        }
        // P0-1 FIX: Never honor unsafeHostBash over HTTP!
        const { unsafeHostBash: _ignored, ...safeBody } = body;
        const response = await runManager.startRun({ ...safeBody, repoPath, unsafeHostBash: false } as StartRunRequest);
        sendJson(res, 201, response);
        return true;
      }
      if (segments.length < 3) throw new HttpError("Not found", 404);
      const runId = requiredSegment(segments[2], "runId");

      if (segments.length === 3 && method === "GET") {
        const detail = await runManager.getRunDetail(runId);
        if (!detail) throw new HttpError("Run not found", 404);
        sendJson(res, 200, detail, detail.summary);
        return true;
      }
      if (segments.length === 4 && segments[3] === "events" && method === "GET") {
        const offset = parseNonNegativeInteger(url.searchParams.get("offset"), 0, "offset");
        const limit = parseNonNegativeInteger(url.searchParams.get("limit"), 500, "limit");
        const excludeDeltasParam = url.searchParams.get("excludeDeltas");
        const excludeDeltas = excludeDeltasParam === "1" || excludeDeltasParam === "true";
        const excludeTelemetryParam = url.searchParams.get("excludeTelemetry");
        const excludeTelemetry = excludeTelemetryParam === "1" || excludeTelemetryParam === "true";
        const result = await runManager.getRunEvents(runId, offset, limit, excludeDeltas, excludeTelemetry);
        if (!result) throw new HttpError("Run not found", 404);
        sendJson(res, 200, result);
        return true;
      }
      if (
        segments.length === 6 &&
        segments[3] === "agents" &&
        segments[5] === "trace" &&
        method === "GET"
      ) {
        const agentId = requiredSegment(segments[4], "agentId");
        const trace = await runManager.getAgentTrace(runId, agentId);
        if (!trace) throw new HttpError("Run not found", 404);
        sendJson(res, 200, trace);
        return true;
      }
      if (segments.length === 4 && segments[3] === "resume" && method === "POST") {
        const body = await readOptionalJsonObject(req);
        const instruction = optionalString(body.instruction, "instruction");
        sendJson(res, 200, await runManager.resumeRun(runId, instruction ? { instruction } : undefined));
        return true;
      }
      if (segments.length === 4 && segments[3] === "fresh-round" && method === "POST") {
        const body = await readOptionalJsonObject(req);
        const { unsafeHostBash: _ignored, ...safeBody } = body;
        sendJson(res, 200, await runManager.freshRoundRun(runId, safeBody as Partial<StartRunRequest>));
        return true;
      }
      if (segments.length === 4 && segments[3] === "abort" && method === "POST") {
        const body = await readOptionalJsonObject(req);
        const ok = await runManager.abortRun(runId, optionalString(body.reason, "reason"));
        if (!ok) throw new HttpError("Run not found or is not live", 404);
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (segments.length === 4 && segments[3] === "steer" && method === "POST") {
        const body = await readJsonObject(req);
        const message = requiredString(body.message, "message");
        const behavior = body.behavior ?? "steer";
        if (behavior !== "queue" && behavior !== "steer" && behavior !== "interrupt") {
          throw new HttpError("behavior must be queue, steer, or interrupt", 400);
        }
        const request: SteerRequest = {
          message,
          behavior,
          targetAgentId: optionalString(body.targetAgentId, "targetAgentId"),
        };
        sendJson(res, 200, await runManager.steerRun(runId, request));
        return true;
      }
      if (
        segments.length === 6 &&
        segments[3] === "agents" &&
        segments[5] === "cancel" &&
        method === "POST"
      ) {
        const body = await readOptionalJsonObject(req);
        const agentId = requiredSegment(segments[4], "agentId");
        const ok = await runManager.cancelAgent(runId, agentId, optionalString(body.reason, "reason"));
        sendJson(res, 200, { ok });
        return true;
      }
      if (segments.length === 5 && segments[3] === "blackboard" && segments[4] === "file" && method === "GET") {
        const relPath = url.searchParams.get("path");
        if (!relPath) throw new HttpError("path query parameter is required", 400);
        const file = await runManager.readBlackboardFile(runId, relPath);
        if (!file) throw new HttpError("File not found", 404);
        sendJson(res, 200, file);
        return true;
      }
      if (
        segments.length === 6 &&
        segments[3] === "claims" &&
        segments[5] === "ask" &&
        method === "POST"
      ) {
        const body = await readJsonObject(req);
        const question = requiredString(body.question, "question");
        const role = body.role;
        if (role !== undefined && role !== "adversary" && role !== "verifier") {
          throw new HttpError("role must be adversary or verifier", 400);
        }
        const claimId = requiredSegment(segments[4], "claimId");
        sendJson(res, 200, await runManager.askClaim(runId, claimId, { question, role }));
        return true;
      }
      if (
        segments.length === 6 &&
        segments[3] === "claims" &&
        segments[5] === "verify" &&
        method === "POST"
      ) {
        const claimId = requiredSegment(segments[4], "claimId");
        sendJson(res, 200, { verification: await runManager.verifyClaim(runId, claimId) });
        return true;
      }
      if (segments.length === 4 && segments[3] === "report" && method === "GET") {
        const detail = await runManager.getRunDetail(runId);
        if (!detail) throw new HttpError("Run not found", 404);
        sendJson(res, 200, { markdown: detail.reportMarkdown }, detail.summary);
        return true;
      }
    }

    // ---- Projects API (Git clone, Zip/Tar/Folder upload, and managed CRUD — NO host fs browse!) ----
    if (segments[1] === "projects") {
      const { configPath } = await runner.getSavedConfig();
      const ws = new WorkspaceStore(() => path.dirname(path.resolve(configPath)));
      const runs = await runManager.listRuns();
      if (segments.length === 2 && method === "GET") {
        sendJson(res, 200, { projects: await ws.listProjects(runs) });
        return true;
      }
      if (segments.length === 3 && segments[2] === "import-git" && method === "POST") {
        const body = await readJsonObject(req);
        const result = await ws.importGitProject(
          {
            repoUrl: requiredString(body.repoUrl, "repoUrl"),
            branch: optionalString(body.branch, "branch"),
            name: optionalString(body.name, "name"),
            token: optionalString(body.token, "token"),
            description: optionalString(body.description, "description"),
            businessContextText: optionalString(body.businessContextText, "businessContextText"),
          } satisfies ImportGitProjectRequest,
          runs,
        );
        sendJson(res, 201, result);
        return true;
      }
      if (segments.length === 3 && segments[2] === "import-archive" && method === "POST") {
        const ct = (req.headers["content-type"] ?? "").toLowerCase();
        if (
          !ct.startsWith("application/octet-stream") &&
          !ct.startsWith("application/zip") &&
          !ct.startsWith("application/x-zip-compressed") &&
          !ct.startsWith("application/gzip") &&
          !ct.startsWith("application/x-gzip") &&
          !ct.startsWith("application/x-tar")
        ) {
          throw new HttpError("Content-Type must be application/octet-stream, application/zip, or application/gzip", 415);
        }
        const filename = url.searchParams.get("filename")?.trim() || "project.zip";
        const name = url.searchParams.get("name")?.trim() || undefined;
        const rawSource = url.searchParams.get("sourceType")?.trim();
        const sourceType = rawSource === "upload" ? "upload" : "archive";
        const description = url.searchParams.get("description")?.trim() || undefined;

        const tmpArchive = path.join(
          os.tmpdir(),
          `flint-upload-${crypto.randomBytes(6).toString("hex")}-${path.basename(filename).replace(/[^A-Za-z0-9._-]/g, "_")}`,
        );
        try {
          await streamRequestToFile(req, tmpArchive, MAX_ARCHIVE_BYTES);
          const project = await ws.importArchiveProject(
            { archiveFilePath: tmpArchive, filename, name, sourceType, description },
            runs,
          );
          sendJson(res, 201, { project });
          return true;
        } finally {
          await fs.rm(tmpArchive, { force: true }).catch(() => {});
        }
      }
      if (segments.length === 2 && method === "POST") {
        const body = await readJsonObject(req);
        const repoPath = await validateRepoPath(body.repoPath);
        const project = await ws.createProject(
          {
            repoPath,
            name: optionalString(body.name, "name"),
            description: optionalString(body.description, "description"),
            businessContextText: optionalString(body.businessContextText, "businessContextText"),
            defaultBudgetUsd:
              typeof body.defaultBudgetUsd === "number" ? body.defaultBudgetUsd : undefined,
            defaultWallClockMinutes:
              typeof body.defaultWallClockMinutes === "number"
                ? body.defaultWallClockMinutes
                : undefined,
            defaultEnableDynamicVerification:
              typeof body.defaultEnableDynamicVerification === "boolean"
                ? body.defaultEnableDynamicVerification
                : undefined,
          } satisfies CreateProjectRequest,
          runs,
        );
        sendJson(res, 201, { project });
        return true;
      }
      if (segments.length === 4 && segments[3] === "branches" && method === "GET") {
        const id = requiredSegment(segments[2], "projectId");
        sendJson(res, 200, await ws.listProjectBranches(id, runs));
        return true;
      }
      if (segments.length === 4 && segments[3] === "sync" && method === "POST") {
        const id = requiredSegment(segments[2], "projectId");
        const body = await readOptionalJsonObject(req);
        const result = await ws.syncGitProject(
          id,
          {
            branch: optionalString(body.branch, "branch"),
            token: optionalString(body.token, "token"),
          } satisfies SyncGitProjectRequest,
          runs,
        );
        sendJson(res, 200, result);
        return true;
      }
      if (segments.length === 3) {
        const id = requiredSegment(segments[2], "projectId");
        if (method === "PUT") {
          const body = await readJsonObject(req);
          const project = await ws.updateProject(
            id,
            {
              name: optionalString(body.name, "name"),
              description: optionalString(body.description, "description"),
              businessContextText: optionalString(body.businessContextText, "businessContextText"),
              defaultBudgetUsd: projectLimit(body.defaultBudgetUsd),
              defaultWallClockMinutes: projectLimit(body.defaultWallClockMinutes),
              defaultEnableDynamicVerification:
                typeof body.defaultEnableDynamicVerification === "boolean"
                  ? body.defaultEnableDynamicVerification
                  : undefined,
            } satisfies UpdateProjectRequest,
            runs,
          );
          sendJson(res, 200, { project });
          return true;
        }
        if (method === "DELETE") {
          const ok = await ws.deleteProject(id, runs);
          if (!ok) throw new HttpError("Project not found", 404);
          sendJson(res, 200, { ok: true });
          return true;
        }
      }
    }

    // ---- Model Providers API (Cherry Studio / LobeHub paradigm) ----
    if (segments[1] === "providers") {
      const { configPath, config } = await runner.getSavedConfig();
      if (segments.length === 2 && method === "GET") {
        sendJson(res, 200, {
          providers: resolveProviderProfiles(config, configPath),
          catalog: getProviderCatalog(),
        });
        return true;
      }
      if (segments.length === 2 && method === "PUT") {
        const body = await readJsonObject(req);
        if (!Array.isArray(body.providers)) {
          throw new HttpError("providers must be an array", 400);
        }
        const updated = await saveProvidersWithSecrets(
          body.providers as SaveProviderProfileInput[],
          configPath,
          (next) => runner.saveConfig(next),
          config,
        );
        sendJson(res, 200, {
          providers: updated,
          catalog: getProviderCatalog(),
        });
        return true;
      }
      if (segments.length === 3 && segments[2] === "test" && method === "POST") {
        const body = await readJsonObject(req);
        const testReq: ProviderTestRequest = {
          providerId: optionalString(body.providerId, "providerId"),
          provider: requiredString(body.provider, "provider"),
          model: requiredString(body.model, "model"),
          api:
            body.api === "anthropic-messages" || body.api === "openai-completions"
              ? body.api
              : undefined,
          baseUrl: optionalString(body.baseUrl, "baseUrl"),
          apiKeyEnv: optionalString(body.apiKeyEnv, "apiKeyEnv"),
          apiKey: optionalString(body.apiKey, "apiKey"),
        };
        sendJson(res, 200, await testProviderConnection(testReq, configPath));
        return true;
      }
      if (segments.length === 3 && segments[2] === "fetch-models" && method === "POST") {
        const body = await readJsonObject(req);
        const fetchReq: ProviderFetchModelsRequest = {
          providerId: optionalString(body.providerId, "providerId"),
          provider: requiredString(body.provider, "provider"),
          api:
            body.api === "anthropic-messages" || body.api === "openai-completions"
              ? body.api
              : undefined,
          baseUrl: optionalString(body.baseUrl, "baseUrl"),
          apiKeyEnv: optionalString(body.apiKeyEnv, "apiKeyEnv"),
          apiKey: optionalString(body.apiKey, "apiKey"),
        };
        sendJson(res, 200, await fetchProviderModels(fetchReq, configPath));
        return true;
      }
    }

    // ---- Agent Skills API ----
    if (segments[1] === "skills") {
      const { configPath, config } = await runner.getSavedConfig();
      const ws = new WorkspaceStore(() => path.dirname(path.resolve(configPath)));
      if (segments.length === 2 && method === "GET") {
        sendJson(res, 200, await ws.listSkills(config));
        return true;
      }
      if (segments.length === 2 && method === "POST") {
        const body = await readJsonObject(req);
        const saveReq: SaveSkillRequest = {
          slug: requiredString(body.slug, "slug"),
          content: requiredString(body.content, "content"),
        };
        sendJson(res, 201, await ws.saveManagedSkill(saveReq, config));
        return true;
      }
      if (segments.length === 3 && segments[2] === "file" && method === "GET") {
        const filePath = url.searchParams.get("path");
        if (!filePath) throw new HttpError("path query parameter is required", 400);
        sendJson(res, 200, await ws.readSkillFile(filePath, config));
        return true;
      }
      if (segments.length === 3 && segments[2] === "import-url" && method === "POST") {
        const body = await readJsonObject(req);
        const importReq: ImportSkillUrlRequest = {
          url: requiredString(body.url, "url"),
          slug: optionalString(body.slug, "slug"),
        };
        sendJson(res, 201, await ws.importSkillFromUrl(importReq, config));
        return true;
      }
      if (segments.length === 3 && segments[2] === "settings" && method === "PUT") {
        const body = await readJsonObject(req);
        const patch: UpdateSkillsSettingsRequest = {
          skillsDirs: Array.isArray(body.skillsDirs)
            ? body.skillsDirs.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
            : undefined,
          disabledSkills: Array.isArray(body.disabledSkills)
            ? body.disabledSkills.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
            : undefined,
        };
        const ids = new Map<string, string>();
        if (patch.disabledSkills) {
          for (const { id } of (await ws.listSkills(config)).skills) ids.set(skillRef(id), id);
          for (const id of config.disabledSkills ?? []) if (path.isAbsolute(id)) ids.set(skillRef(id), id);
        }
        const nextSaved = await runner.saveConfig({
          ...config,
          skillsDirs: patch.skillsDirs ? resolveDirectories(patch.skillsDirs, config.skillsDirs) : config.skillsDirs,
          disabledSkills: patch.disabledSkills?.map((id) => ids.get(id) ?? id) ?? config.disabledSkills ?? [],
        });
        sendJson(res, 200, await ws.listSkills(nextSaved));
        return true;
      }
      if (segments.length === 3 && method === "DELETE") {
        const slug = requiredSegment(segments[2], "slug");
        sendJson(res, 200, await ws.deleteManagedSkill(slug, config));
        return true;
      }
    }

    // ---- Agent Chat API ----
    if (segments[1] === "chats") {
      const { configPath, config } = await runner.getSavedConfig();
      const ws = new WorkspaceStore(() => path.dirname(path.resolve(configPath)));
      if (segments.length === 2 && method === "GET") {
        sendJson(res, 200, { sessions: await ws.listChats() });
        return true;
      }
      if (segments.length === 2 && method === "POST") {
        const body = await readOptionalJsonObject(req);
        const createReq: CreateChatRequest = {
          title: optionalString(body.title, "title"),
          agentRole: optionalRoleName(body.agentRole, "agentRole"),
          thinkingLevel: optionalThinkingLevel(body.thinkingLevel, "thinkingLevel"),
          projectId: optionalString(body.projectId, "projectId"),
          runId: optionalString(body.runId, "runId"),
          focusAgentId: optionalString(body.focusAgentId, "focusAgentId"),
          focusClaimId: optionalString(body.focusClaimId, "focusClaimId"),
        };
        sendJson(res, 201, { session: await ws.createChat(createReq) });
        return true;
      }
      if (segments.length === 3) {
        const chatId = requiredSegment(segments[2], "chatId");
        if (method === "GET") {
          const session = await ws.getChat(chatId);
          if (!session) throw new HttpError("Chat session not found", 404);
          sendJson(res, 200, { session });
          return true;
        }
        if (method === "DELETE") {
          const ok = await ws.deleteChat(chatId);
          if (!ok) throw new HttpError("Chat session not found", 404);
          sendJson(res, 200, { ok: true });
          return true;
        }
      }
      if (segments.length === 4 && segments[3] === "messages" && method === "POST") {
        const chatId = requiredSegment(segments[2], "chatId");
        const body = await readJsonObject(req);
        const msgReq: SendChatMessageRequest = {
          content: requiredString(body.content, "content"),
          agentRole: optionalRoleName(body.agentRole, "agentRole"),
          thinkingLevel: optionalThinkingLevel(body.thinkingLevel, "thinkingLevel"),
          projectId: optionalString(body.projectId, "projectId"),
          runId: optionalString(body.runId, "runId"),
          focusAgentId: optionalString(body.focusAgentId, "focusAgentId"),
          focusClaimId: optionalString(body.focusClaimId, "focusClaimId"),
          excerpt: optionalString(body.excerpt, "excerpt"),
          provider: optionalString(body.provider, "provider"),
          model: optionalString(body.model, "model"),
        };
        const runs = await runManager.listRuns();
        const result = await ws.sendChatMessage(chatId, msgReq, {
          config,
          configPath,
          runs,
          getRunDetail: (runId) => runManager.getRunDetail(runId),
        });
        sendJson(res, 200, result);
        return true;
      }
    }

    if (
      segments[1] === "runs" ||
      segments[1] === "config" ||
      segments[1] === "health" ||
      segments[1] === "doctor" ||
      segments[1] === "projects" ||
      segments[1] === "providers" ||
      segments[1] === "skills" ||
      segments[1] === "chats"
    ) {
      throw new HttpError("Not found", 404);
    }
    return false;
  }
}

async function buildConfigResponse(
  opts: ApiHandlerOptions,
  savedConfig?: FlintSavedConfig,
): Promise<ConfigResponse> {
  const config = savedConfig ?? (await opts.runner.getSavedConfig()).config;
  const detectedSkills = opts.skillsDetector ? await opts.skillsDetector(config.skillsDirs) : [];
  return {
    config,
    availableProviders: getProviderCatalog(),
    detectedSkills,
  };
}

function setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (origin && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "600");
}

function sendJson(res: ServerResponse, status: number, body: unknown, run?: RunSummary): void {
  const data = webJson(body, run);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

function assertJsonContentType(req: IncomingMessage, hasBody: boolean): void {
  const ct = req.headers["content-type"];
  if (!hasBody && !ct) return;
  if (!ct || !/^application\/json\b/i.test(ct.trim())) {
    throw new HttpError("Content-Type must be application/json", 415);
  }
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  assertJsonContentType(req, true);
  if (!raw.trim()) throw new HttpError("JSON request body is required", 400);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError("Invalid JSON request body", 400);
  }
  return asObject(parsed);
}

async function readOptionalJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  const hasBody = raw.trim().length > 0;
  assertJsonContentType(req, hasBody);
  if (!hasBody) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError("Invalid JSON request body", 400);
  }
  return asObject(parsed);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      tooLarge = true;
    } else if (!tooLarge) {
      chunks.push(buffer);
    }
  }
  if (tooLarge) throw new HttpError("Request body exceeds 2MB", 413);
  return Buffer.concat(chunks).toString("utf8");
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError("Request body must be a JSON object", 400);
  }
  return value as Record<string, unknown>;
}

async function validateRepoPath(value: unknown): Promise<string> {
  const repoPath = requiredString(value, "repoPath");
  try {
    const realPath = await fs.realpath(path.resolve(repoPath));
    const stat = await fs.stat(realPath);
    if (!stat.isDirectory()) throw new Error("not a directory");
    return realPath;
  } catch {
    throw new HttpError("repoPath must exist and be a directory", 400);
  }
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(`${name} is required`, 400);
  return value;
}

function resolveDirectories(values: string[], configured: string[]): string[] {
  const known = new Map(configured.map((dir) => [directoryRef(dir), dir]));
  return [...new Set(values.map((value) => {
    if (!value.startsWith("directory:")) return value;
    const dir = known.get(value);
    if (!dir) throw new HttpError("Directory configuration changed. Refresh and try again.", 409);
    return dir;
  }))];
}

function projectLimit(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return value;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new HttpError("budgetUsd and wallClockMinutes must be non-negative numbers or omitted", 400);
  }
  return value;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new HttpError(`${name} must be a string`, 400);
  return value;
}

function optionalRoleName(value: unknown, name: string): RoleName | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !ROLE_NAMES.includes(value as RoleName)) {
    throw new HttpError(`${name} must be one of ${ROLE_NAMES.join(", ")}`, 400);
  }
  return value as RoleName;
}

function optionalThinkingLevel(value: unknown, name: string): ThinkingLevel | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !THINKING_LEVELS.includes(value as ThinkingLevel)) {
    throw new HttpError(`${name} must be one of ${THINKING_LEVELS.join(", ")}`, 400);
  }
  return value as ThinkingLevel;
}

function requiredSegment(value: string | undefined, name: string): string {
  if (!value) throw new HttpError(`${name} is required`, 400);
  return value;
}

function parseNonNegativeInteger(value: string | null, fallback: number, name: string): number {
  if (value === null || value === "") return fallback;
  if (!/^\d+$/.test(value)) throw new HttpError(`${name} must be a non-negative integer`, 400);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new HttpError(`${name} is too large`, 400);
  return parsed;
}

function assertSavedConfig(value: Record<string, unknown>): asserts value is Record<string, unknown> & FlintSavedConfig {
  if (!isNonNegativeNumber(value.budgetUsd)) throw new HttpError("budgetUsd must be a non-negative number (0 = unlimited)", 400);
  if (!isNonNegativeNumber(value.wallClockMinutes)) throw new HttpError("wallClockMinutes must be a non-negative number (0 = unlimited)", 400);
  if (!Number.isInteger(value.maxConcurrentAgents) || (value.maxConcurrentAgents as number) < 1) {
    throw new HttpError("maxConcurrentAgents must be a positive integer", 400);
  }
  if (typeof value.childBudgetShare !== "number" || value.childBudgetShare < 0 || value.childBudgetShare > 1) {
    throw new HttpError("childBudgetShare must be between 0 and 1", 400);
  }
  if (typeof value.enableDynamicVerification !== "boolean") {
    throw new HttpError("enableDynamicVerification must be a boolean", 400);
  }
  if (value.staticSandboxMode !== "auto" && value.staticSandboxMode !== "bwrap" && value.staticSandboxMode !== "docker") {
    throw new HttpError("staticSandboxMode must be auto, bwrap, or docker", 400);
  }
  if (!Array.isArray(value.skillsDirs) || !value.skillsDirs.every((entry) => typeof entry === "string")) {
    throw new HttpError("skillsDirs must be an array of strings", 400);
  }
  if (typeof value.roles !== "object" || value.roles === null || Array.isArray(value.roles)) {
    throw new HttpError("roles is required", 400);
  }
  const roles = value.roles as Record<string, unknown>;
  for (const roleName of CORE_ROLE_NAMES) {
    validateRoleEntry(roles[roleName], roleName);
  }
  if (roles.provisioner !== undefined) {
    validateRoleEntry(roles.provisioner, "provisioner");
  }
}

function validateRoleEntry(role: unknown, roleName: RoleName): void {
  if (typeof role !== "object" || role === null || Array.isArray(role)) {
    throw new HttpError(`roles.${roleName} is required`, 400);
  }
  const record = role as Record<string, unknown>;
  if (record.role !== roleName) throw new HttpError(`roles.${roleName}.role must be ${roleName}`, 400);
  if (typeof record.model !== "object" || record.model === null || Array.isArray(record.model)) {
    throw new HttpError(`roles.${roleName}.model is required`, 400);
  }
  const model = record.model as Record<string, unknown>;
  if (typeof model.provider !== "string" || !model.provider.trim() || typeof model.model !== "string" || !model.model.trim()) {
    throw new HttpError(`roles.${roleName}.model requires provider and model`, 400);
  }
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

async function streamRequestToFile(
  req: IncomingMessage,
  destPath: string,
  maxBytes: number,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const out = createWriteStream(destPath, { mode: 0o600 });
    let bytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      out.destroy();
      reject(err);
    };

    out.on("error", fail);
    req.on("error", fail);
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        fail(new HttpError(`Uploaded file exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit`, 413));
        return;
      }
      if (!out.write(chunk)) {
        req.pause();
        out.once("drain", () => req.resume());
      }
    });
    req.on("end", () => {
      if (settled) return;
      out.end(() => {
        if (settled) return;
        if (bytes === 0) {
          settled = true;
          reject(new HttpError("Uploaded file is empty", 400));
          return;
        }
        settled = true;
        resolve(bytes);
      });
    });
  });
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string, staticDir: string): Promise<void> {
  let root: string;
  try {
    root = await fs.realpath(staticDir);
  } catch (error) {
    if (isErrorCode(error, "ENOENT")) throw new HttpError("Not found", 404);
    throw error;
  }
  const decodedPath = decodeURIComponent(pathname);
  const candidate = path.resolve(root, `.${decodedPath}`);
  assertStaticContained(root, candidate);

  let target = candidate;
  try {
    target = await fs.realpath(target);
    assertStaticContained(root, target);
    if ((await fs.stat(target)).isDirectory()) {
      target = await fs.realpath(path.join(target, "index.html"));
      assertStaticContained(root, target);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (!isErrorCode(error, "ENOENT")) throw error;
    target = await fs.realpath(path.join(root, "index.html")).catch(() => {
      throw new HttpError("Not found", 404);
    });
    assertStaticContained(root, target);
  }

  const data = await fs.readFile(target);
  const contentType = MIME_TYPES[path.extname(target).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": data.length,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(req.method === "HEAD" ? undefined : data);
}

function assertStaticContained(root: string, target: string): void {
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new HttpError("Path escapes the static directory", 403);
  }
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
