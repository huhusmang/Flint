import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  ChatMessageRecord,
  ChatSessionDetail,
  ChatSessionSummary,
  ChatToolTrace,
  CreateChatRequest,
  CreateProjectRequest,
  ImportGitProjectRequest,
  ImportGitProjectResponse,
  ImportSkillUrlRequest,
  ProjectBranchesResponse,
  ProjectCommitSnapshot,
  ProjectRecord,
  ProjectSourceType,
  RunDetail,
  RunSummary,
  SaveSkillRequest,
  SendChatMessageRequest,
  SendChatMessageResponse,
  SkillDetailItem,
  SkillsResponse,
  SyncGitProjectRequest,
  SyncGitProjectResponse,
  UpdateProjectRequest,
} from "../api/contract.js";
import type { FlintSavedConfig } from "../api/contract.js";
import type { ModelSpec, RoleName, ThinkingLevel } from "../types.js";
import {
  inferModelFamily,
  resolveApiKeyForModel,
  resolveFlintHome,
  resolveProviderProfiles,
  resolveRoleConfig,
} from "../config.js";
import { completeSimple, type Message as PiMessage } from "@mariozechner/pi-ai";
import { AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";
import { buildRoleSystemPrompt } from "../roles/contracts.js";
import { piClampThinkingLevel } from "../model-capabilities.js";
import { calculateUsageCostUsd, resolveModelPricing } from "../pricing.js";
import { readAgentTraceFromFile } from "../blackboard/events.js";
import { discoverSkillsFromDirs } from "../roles/skills.js";
import { extractAnchors } from "../blackboard/store.js";
import { createPiAgentSessionFactory, resolvePiModel } from "../session/pi-session.js";
import type { SessionStreamEvent } from "../session/types.js";
import { detectStaticSandboxBackend } from "../sandbox/static.js";
import { DockerVerifierRuntime } from "../sandbox/docker.js";
import { createVerifierPrepareHandler } from "../tools/handlers.js";
import { skillRef } from "./web-json.js";
import { RunManagerError } from "./run-manager.js";

const execFileAsync = promisify(execFile);

const SLUG_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;
const CHAT_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

interface PersistedProjectsFile {
  projects: ProjectRecord[];
  dismissedRepoPaths?: string[];
}

function gitIdentity(raw: string | undefined): URL | undefined {
  if (!raw || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  url.username = url.password = url.search = url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
  return url;
}

function projectPaths(project: ProjectRecord): string[] {
  return [
    ...new Set(
      [
        project.repoPath,
        ...(project.aliasRepoPaths ?? []),
        ...Object.values(project.branchWorkspaces ?? {}),
        ...Object.values(project.refWorkspaces ?? {}),
      ].filter(Boolean),
    ),
  ];
}

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

function commitsMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x.length < 7 || y.length < 7) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}

function assertValidGitRef(raw: string, label = "ref"): string {
  const ref = raw.trim();
  if (
    !ref ||
    ref === "HEAD" ||
    ref.startsWith("-") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".lock") ||
    ref.includes("..") ||
    ref.includes("@{") ||
    /[\s\0~^:?*[\]\\]/.test(ref)
  ) {
    throw new RunManagerError(`Invalid Git ref (${label})`, 400);
  }
  return ref;
}

function assertValidBranchName(raw: string): string {
  return assertValidGitRef(raw, "branch");
}

function mergeGitRecords(records: ProjectRecord[], runs: RunSummary[]): ProjectRecord[] {
  const latest = new Map<string, string>();
  for (const run of runs) {
    if (run.startedAt > (latest.get(run.repoPath) ?? "")) latest.set(run.repoPath, run.startedAt);
  }
  const activity = (record: ProjectRecord) => projectPaths(record).reduce((date, dir) => {
    const last = latest.get(dir);
    return last && last > date ? last : date;
  }, record.createdAt);
  const groups = new Map<string, ProjectRecord>();
  for (const record of records.sort((a, b) => activity(b).localeCompare(activity(a)))) {
    const url = record.sourceType === "git" ? gitIdentity(record.repoUrl) : undefined;
    if (url) {
      record.repoUrl = url.href;
      record.sourceLabel = url.host + url.pathname;
    }
    const key = url ? url.href : record.repoPath;
    const primary = groups.get(key);
    if (!primary) {
      if (url && record.gitBranch && record.gitBranch !== "HEAD") {
        record.branchWorkspaces = {
          ...(record.branchWorkspaces ?? {}),
          [record.gitBranch]: record.branchWorkspaces?.[record.gitBranch] ?? record.repoPath,
        };
      }
      groups.set(key, record);
      continue;
    }
    const mergedBranches: Record<string, string> = { ...(primary.branchWorkspaces ?? {}) };
    if (primary.gitBranch && primary.gitBranch !== "HEAD") {
      mergedBranches[primary.gitBranch] ??= primary.repoPath;
    }
    for (const [bName, bDir] of Object.entries(record.branchWorkspaces ?? {})) {
      if (bName && bName !== "HEAD" && bDir && !mergedBranches[bName]) {
        mergedBranches[bName] = bDir;
      }
    }
    if (record.gitBranch && record.gitBranch !== "HEAD" && !mergedBranches[record.gitBranch]) {
      mergedBranches[record.gitBranch] = record.repoPath;
    }
    if (Object.keys(mergedBranches).length > 0) {
      primary.branchWorkspaces = mergedBranches;
    }
    const mergedRefs: Record<string, string> = { ...(primary.refWorkspaces ?? {}) };
    for (const [rName, rDir] of Object.entries(record.refWorkspaces ?? {})) {
      if (rName && rDir && !mergedRefs[rName]) mergedRefs[rName] = rDir;
    }
    if (Object.keys(mergedRefs).length > 0) {
      primary.refWorkspaces = mergedRefs;
    }
    primary.aliasRepoPaths = [...new Set([...projectPaths(primary), ...projectPaths(record)])]
      .filter((dir) => dir !== primary.repoPath);
    primary.aliasProjectIds = [...new Set([...(primary.aliasProjectIds ?? []), record.id, ...(record.aliasProjectIds ?? [])])]
      .filter((id) => id !== primary.id);
    if (!primary.businessContextText?.trim()) primary.businessContextText = record.businessContextText;
    if (!primary.description?.trim()) primary.description = record.description;
    primary.defaultBudgetUsd ??= record.defaultBudgetUsd;
    primary.defaultWallClockMinutes ??= record.defaultWallClockMinutes;
    primary.defaultEnableDynamicVerification ??= record.defaultEnableDynamicVerification;
  }
  return [...groups.values()];
}

// Route handlers create separate stores; serialize read-modify-write across requests.
let projectWrites: Promise<void> = Promise.resolve();
function serializeProjectWrite<T>(operation: () => Promise<T>): Promise<T> {
  const result = projectWrites.then(operation);
  projectWrites = result.then(() => {}, () => {});
  return result;
}

export class WorkspaceStore {
  constructor(private readonly getBaseDir: () => string = resolveFlintHome) {}

  get projectsFile(): string {
    return path.join(this.getBaseDir(), "projects.json");
  }

  get managedSkillsDir(): string {
    return path.join(this.getBaseDir(), "skills");
  }

  get chatsDir(): string {
    return path.join(this.getBaseDir(), "chats");
  }

  get workspacesDir(): string {
    return path.join(this.getBaseDir(), "workspaces");
  }

  /* -----------------------------------------------------------------------
   * Projects CRUD + Live Git & Audit Stats
   * --------------------------------------------------------------------- */

  async listProjects(runs: RunSummary[]): Promise<ProjectRecord[]> {
    const data = await this.readProjectsFile(runs);
    const dismissed = new Set(data.dismissedRepoPaths ?? []);
    const byPath = new Map<string, ProjectRecord>();
    const registered = new Set(data.projects.flatMap(projectPaths));

    for (const p of data.projects) {
      const normalized = await safeRealpath(p.repoPath);
      byPath.set(normalized, { ...p, repoPath: normalized });
    }

    // Auto-surface repos already present in run history unless explicitly deleted by user
    for (const run of runs) {
      if (!run.repoPath) continue;
      const normalized = await safeRealpath(run.repoPath);
      if (registered.has(normalized) || byPath.has(normalized) || dismissed.has(normalized)) continue;
      const exists = await isExistingDir(normalized);
      if (!exists) continue;
      const now = run.startedAt || new Date().toISOString();
      byPath.set(normalized, {
        id: makeStableProjectId(normalized),
        name: path.basename(normalized) || normalized,
        repoPath: normalized,
        sourceType: "local",
        sourceLabel: path.basename(normalized) || "Local Repo",
        createdAt: now,
        updatedAt: run.updatedAt || now,
      });
    }

    const enriched = await Promise.all(
      [...byPath.values()].map(async (project) => this.enrichProject(project, runs)),
    );

    return enriched.sort((a, b) => {
      const ta = Date.parse(a.lastRunAt || a.updatedAt || a.createdAt) || 0;
      const tb = Date.parse(b.lastRunAt || b.updatedAt || b.createdAt) || 0;
      return tb - ta || a.name.localeCompare(b.name);
    });
  }

  async createProject(req: CreateProjectRequest, runs: RunSummary[]): Promise<ProjectRecord> {
    return serializeProjectWrite(async () => {
      const repoPath = await requireDirectory(req.repoPath, "repoPath");
      const data = await this.readProjectsFile(runs);
      const existingIdx = data.projects.findIndex((p) => projectPaths(p).includes(repoPath));
      const now = new Date().toISOString();

      const record: ProjectRecord =
        existingIdx >= 0
          ? {
              ...data.projects[existingIdx],
              name: req.name?.trim() || data.projects[existingIdx].name,
              description: req.description !== undefined ? req.description.trim() || undefined : data.projects[existingIdx].description,
              businessContextText:
                req.businessContextText !== undefined
                  ? req.businessContextText
                  : data.projects[existingIdx].businessContextText,
              defaultBudgetUsd: req.defaultBudgetUsd ?? data.projects[existingIdx].defaultBudgetUsd,
              defaultWallClockMinutes:
                req.defaultWallClockMinutes ?? data.projects[existingIdx].defaultWallClockMinutes,
              defaultEnableDynamicVerification:
                req.defaultEnableDynamicVerification ??
                data.projects[existingIdx].defaultEnableDynamicVerification,
              updatedAt: now,
            }
          : {
              id: makeStableProjectId(repoPath),
              name: req.name?.trim() || path.basename(repoPath) || repoPath,
              repoPath,
              sourceType: "local",
              sourceLabel: path.basename(repoPath) || "Local Repo",
              description: req.description?.trim() || undefined,
              businessContextText: req.businessContextText || undefined,
              defaultBudgetUsd: req.defaultBudgetUsd,
              defaultWallClockMinutes: req.defaultWallClockMinutes,
              defaultEnableDynamicVerification: req.defaultEnableDynamicVerification,
              createdAt: now,
              updatedAt: now,
            };

      if (existingIdx >= 0) data.projects[existingIdx] = record;
      else data.projects.push(record);
      data.dismissedRepoPaths = (data.dismissedRepoPaths ?? []).filter((p) => p !== repoPath);
      await this.writeProjectsFile(data);
      return this.enrichProject(record, runs);
    });
  }

  async importGitProject(
    req: ImportGitProjectRequest,
    runs: RunSummary[],
  ): Promise<ImportGitProjectResponse> {
    return serializeProjectWrite(async () => {
      const rawUrl = (req.repoUrl ?? "").trim();
      if (!rawUrl || rawUrl.startsWith("-") || /[\s\0]/.test(rawUrl)) {
        throw new RunManagerError("Please enter a valid HTTPS Git repository URL", 400);
      }

      let parsed: URL;
      try {
        parsed = new URL(rawUrl);
      } catch {
        throw new RunManagerError("Please enter a valid HTTPS Git repository URL (e.g. https://github.com/owner/repo)", 400);
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new RunManagerError("Only HTTPS/HTTP Git repository URLs are supported", 400);
      }

      const branch = req.branch?.trim() ? assertValidBranchName(req.branch) : undefined;

      // Never persist embedded credentials in URL or .git/config
      const embeddedPassword = parsed.password || parsed.username;
      const token = req.token?.trim() || (embeddedPassword ? decodeURIComponent(embeddedPassword) : undefined);
      parsed.username = "";
      parsed.password = "";
      parsed.search = parsed.hash = "";
      const cleanUrl = parsed.toString();
      const canonicalUrl = gitIdentity(cleanUrl)!.href;
      const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
      const derivedName = path.basename(cleanPath) || parsed.hostname || "git-repo";
      const sourceLabel = `${parsed.host}${cleanPath}` || cleanUrl;

      const data = await this.readProjectsFile(runs);
      const existing = data.projects.find((p) => p.sourceType === "git" && p.repoUrl === canonicalUrl);
      if (existing) {
        const targetBranch =
          branch ?? (await resolveRemoteDefaultBranch(parsed, cleanUrl, token)) ?? existing.gitBranch;
        const previousBranch = existing.gitBranch;
        const synced = targetBranch
          ? await this.ensureManagedBranchWorkspace(existing, targetBranch, token, runs, {
              syncIfExists: true,
              overrideRepoUrl: cleanUrl,
            })
          : await this.syncProjectRootWorkspace(existing, cleanUrl, undefined, token, runs);
        const now = new Date().toISOString();
        const switched = Boolean(synced.branch && previousBranch && synced.branch !== previousBranch);
        this.applyActiveBranchWorkspace(existing, synced.repoDir, synced.branch, synced.currentCommit, synced.fileCount);
        if (req.name?.trim()) existing.name = req.name.trim();
        if (req.description?.trim()) existing.description = req.description.trim();
        if (req.businessContextText?.trim()) existing.businessContextText = req.businessContextText;
        if (
          synced.updated ||
          switched ||
          req.name?.trim() ||
          req.description?.trim() ||
          req.businessContextText?.trim()
        ) {
          existing.updatedAt = now;
        }
        await this.writeProjectsFile(data);
        return {
          project: await this.enrichProject(existing, runs),
          alreadyExisted: true,
          branch: existing.gitBranch,
          switched,
          updated: synced.updated,
          previousCommit: synced.previousCommit,
          currentCommit: synced.currentCommit,
        };
      }

      await fs.mkdir(this.workspacesDir, { recursive: true });
      const id = `proj-${crypto.randomBytes(5).toString("hex")}`;
      const destDir = path.join(this.workspacesDir, id);

      const { args: gitArgs, env } = await buildSafeGitExec(parsed, token);
      gitArgs.push("clone", "--depth", "1");
      if (branch) {
        gitArgs.push("--branch", branch);
      }
      gitArgs.push("--", cleanUrl, destDir);

      try {
        await execFileAsync("git", gitArgs, {
          timeout: 600_000,
          maxBuffer: 32 * 1024 * 1024,
          env,
        });
      } catch (err) {
        await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
        throw new RunManagerError(
          formatSafeGitError(err, {
            prefix: "Failed to clone Git repository",
            fallback: "Failed to clone Git repository. Check URL, branch, proxy, and access permissions.",
            destDir,
            token,
          }),
          400,
        );
      }

      const fileCount = await countWorkspaceFiles(destDir);
      const realDest = await safeRealpath(destDir);
      const gitInfo = await inspectGitRepo(realDest);
      const activeBranch = gitInfo.branch && gitInfo.branch !== "HEAD" ? gitInfo.branch : branch;
      const now = new Date().toISOString();
      const record: ProjectRecord = {
        id,
        name: req.name?.trim() || derivedName,
        repoPath: realDest,
        branchWorkspaces: activeBranch ? { [activeBranch]: realDest } : undefined,
        sourceType: "git",
        sourceLabel,
        repoUrl: canonicalUrl,
        gitBranch: activeBranch,
        gitCommit: gitInfo.commit,
        fileCount,
        description: req.description?.trim() || undefined,
        businessContextText: req.businessContextText || undefined,
        createdAt: now,
        updatedAt: now,
      };

      data.projects.push(record);
      data.dismissedRepoPaths = (data.dismissedRepoPaths ?? []).filter((p) => p !== realDest);
      await this.writeProjectsFile(data);
      return {
        project: await this.enrichProject(record, runs),
        alreadyExisted: false,
        branch: activeBranch,
        switched: false,
        updated: true,
        currentCommit: gitInfo.commit,
      };
    });
  }

  async listProjectBranches(id: string, runs: RunSummary[]): Promise<ProjectBranchesResponse> {
    const data = await this.readProjectsFile(runs);
    const project = data.projects.find((p) => p.id === id || p.aliasProjectIds?.includes(id));
    if (!project) throw new RunManagerError("Project not found", 404);
    const enriched = await this.enrichProject(project, runs);
    const currentBranch = enriched.gitBranch && enriched.gitBranch !== "HEAD" ? enriched.gitBranch : undefined;
    const currentCommit = enriched.gitCommit;

    const allDirs = await Promise.all(projectPaths(project).map(safeRealpath));
    const uniqueDirs = [...new Set(allDirs)];
    const dirSet = new Set(uniqueDirs);
    const matchingRuns = (
      await Promise.all(
        runs.map(async (run) => ({
          run,
          matched: Boolean(run.repoPath && dirSet.has(await safeRealpath(run.repoPath))),
        })),
      )
    )
      .filter((entry) => entry.matched)
      .map((entry) => entry.run)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));

    const branchCommits: Record<string, string> = {};
    const branchDirEntries = new Map<string, string>();
    if (currentBranch) branchDirEntries.set(currentBranch, enriched.repoPath);
    for (const [bName, bDir] of Object.entries(project.branchWorkspaces ?? {})) {
      if (bName && bName !== "HEAD" && bDir && !branchDirEntries.has(bName)) {
        branchDirEntries.set(bName, await safeRealpath(bDir));
      }
    }

    const dirGitInfo = new Map<string, Awaited<ReturnType<typeof inspectGitRepo>>>();
    await Promise.all(
      uniqueDirs.map(async (dir) => {
        if (!(await isExistingDir(dir))) return;
        const info = await inspectGitRepo(dir);
        if (info.isGitRepo) dirGitInfo.set(dir, info);
      }),
    );

    for (const [bName, bDir] of branchDirEntries.entries()) {
      const info = dirGitInfo.get(bDir);
      if (info?.commit) branchCommits[bName] = info.commit;
    }

    // Build deduplicated commit snapshots (locally cached directories + historical audited commits)
    const commits: ProjectCommitSnapshot[] = [];
    const upsertCommit = (entry: ProjectCommitSnapshot) => {
      const existing = commits.find(
        (item) =>
          commitsMatch(item.fullCommit ?? item.commit, entry.fullCommit ?? entry.commit),
      );
      if (!existing) {
        commits.push(entry);
        return;
      }
      if (!existing.fullCommit && entry.fullCommit) existing.fullCommit = entry.fullCommit;
      if (entry.cached) existing.cached = true;
      if (!existing.branch && entry.branch) existing.branch = entry.branch;
      if (entry.lastRunAt && (!existing.lastRunAt || entry.lastRunAt > existing.lastRunAt)) {
        existing.lastRunAt = entry.lastRunAt;
      }
      if (entry.commit.length > existing.commit.length && entry.commit.length <= 8) {
        existing.commit = entry.commit;
      }
    };

    // Active repoPath commit first, then other cached local dirs
    const orderedDirs = [
      enriched.repoPath,
      ...uniqueDirs.filter((d) => d !== enriched.repoPath),
    ];
    for (const dir of orderedDirs) {
      const info = dirGitInfo.get(dir);
      if (!info?.commit) continue;
      upsertCommit({
        commit: info.commit,
        fullCommit: info.fullCommit,
        branch: info.branch && info.branch !== "HEAD" ? info.branch : undefined,
        cached: true,
      });
    }
    for (const run of matchingRuns) {
      if (!run.repoGitHead) continue;
      const head = run.repoGitHead.trim();
      if (head.length < 7) continue;
      upsertCommit({
        commit: head.slice(0, 8),
        fullCommit: head.length >= 40 ? head : undefined,
        branch: run.repoGitBranch && run.repoGitBranch !== "HEAD" ? run.repoGitBranch : undefined,
        cached: false,
        lastRunAt: run.startedAt,
      });
    }

    // Sort: current commit first, then cached before uncached, then newest run
    commits.sort((a, b) => {
      const aCurrent = commitsMatch(a.fullCommit ?? a.commit, currentCommit) ? 1 : 0;
      const bCurrent = commitsMatch(b.fullCommit ?? b.commit, currentCommit) ? 1 : 0;
      if (aCurrent !== bCurrent) return bCurrent - aCurrent;
      if (a.cached !== b.cached) return a.cached ? -1 : 1;
      return (b.lastRunAt ?? "").localeCompare(a.lastRunAt ?? "");
    });

    const runBranches = matchingRuns.flatMap((run) => (run.repoGitBranch ? [run.repoGitBranch] : []));
    const cachedBranches = [
      ...new Set(
        [
          ...(currentBranch ? [currentBranch] : []),
          ...Object.keys(project.branchWorkspaces ?? {}),
          ...runBranches,
        ].filter((b) => b && b !== "HEAD"),
      ),
    ];

    if (project.sourceType !== "git" || !project.repoUrl) {
      return {
        currentBranch,
        currentCommit,
        branches: cachedBranches,
        cachedBranches,
        branchCommits,
        commits,
        remoteReachable: false,
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(project.repoUrl);
    } catch {
      return {
        currentBranch,
        currentCommit,
        branches: cachedBranches,
        cachedBranches,
        branchCommits,
        commits,
        remoteReachable: false,
      };
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return {
        currentBranch,
        currentCommit,
        branches: cachedBranches,
        cachedBranches,
        branchCommits,
        commits,
        remoteReachable: false,
      };
    }
    parsed.username = "";
    parsed.password = "";
    parsed.search = parsed.hash = "";
    const cleanUrl = parsed.toString();

    const remote = await listRemoteHeads(parsed, cleanUrl);
    const merged = [
      ...new Set([
        ...(currentBranch ? [currentBranch] : []),
        ...cachedBranches,
        ...(remote.ok ? remote.branches : []),
      ]),
    ];
    return {
      currentBranch,
      currentCommit,
      branches: merged,
      cachedBranches,
      branchCommits,
      commits,
      remoteReachable: remote.ok,
    };
  }

  async syncGitProject(
    id: string,
    req: SyncGitProjectRequest,
    runs: RunSummary[],
  ): Promise<SyncGitProjectResponse> {
    return serializeProjectWrite(async () => {
      const data = await this.readProjectsFile(runs);
      const project = data.projects.find((p) => p.id === id || p.aliasProjectIds?.includes(id));
      if (!project) throw new RunManagerError("Project not found", 404);
      if (project.sourceType !== "git" || !project.repoUrl) {
        throw new RunManagerError("Only Git projects support syncing latest code", 400);
      }

      const token = req.token?.trim() || undefined;
      const requestedBranch = req.branch?.trim() ? assertValidBranchName(req.branch) : undefined;
      const previousBranch = project.gitBranch;
      const targetBranch = requestedBranch ?? project.gitBranch;
      const synced = targetBranch
        ? await this.ensureManagedBranchWorkspace(project, targetBranch, token, runs, {
            syncIfExists: true,
          })
        : await this.syncProjectRootWorkspace(project, project.repoUrl, undefined, token, runs);

      const switched = Boolean(synced.branch && previousBranch && synced.branch !== previousBranch);
      this.applyActiveBranchWorkspace(
        project,
        synced.repoDir,
        synced.branch ?? targetBranch,
        synced.currentCommit,
        synced.fileCount,
      );
      if (synced.updated || switched) {
        project.updatedAt = new Date().toISOString();
      }
      await this.writeProjectsFile(data);

      return {
        project: await this.enrichProject(project, runs),
        branch: project.gitBranch,
        switched,
        updated: synced.updated,
        previousCommit: synced.previousCommit,
        currentCommit: synced.currentCommit,
      };
    });
  }

  async prepareBranchForRun(
    id: string,
    branch: string | undefined,
    runs: RunSummary[],
  ): Promise<string> {
    return serializeProjectWrite(async () => {
      const data = await this.readProjectsFile(runs);
      const project = data.projects.find((p) => p.id === id || p.aliasProjectIds?.includes(id));
      if (!project) throw new RunManagerError("Project not found", 404);
      const requested = branch?.trim();
      if (!requested) return project.repoPath;

      const validBranch = assertValidBranchName(requested);
      if (project.sourceType !== "git" || !project.repoUrl) {
        if (project.gitBranch === validBranch) return project.repoPath;
        throw new RunManagerError("Only Git projects support branch selection", 400);
      }

      const beforeWorkspaces = JSON.stringify(project.branchWorkspaces ?? {});
      const beforeAliases = JSON.stringify(project.aliasRepoPaths ?? []);
      const ensured = await this.ensureManagedBranchWorkspace(project, validBranch, undefined, runs, {
        syncIfExists: false,
      });

      const afterWorkspaces = JSON.stringify(project.branchWorkspaces ?? {});
      const afterAliases = JSON.stringify(project.aliasRepoPaths ?? []);
      if (afterWorkspaces !== beforeWorkspaces || afterAliases !== beforeAliases) {
        await this.writeProjectsFile(data);
      }
      return ensured.repoDir;
    });
  }

  async prepareRefForRun(
    id: string,
    rawRef: string | undefined,
    runs: RunSummary[],
  ): Promise<string> {
    return serializeProjectWrite(async () => {
      const data = await this.readProjectsFile(runs);
      const project = data.projects.find((p) => p.id === id || p.aliasProjectIds?.includes(id));
      if (!project) throw new RunManagerError("Project not found", 404);
      const requested = rawRef?.trim();
      if (!requested) return project.repoPath;

      const validRef = assertValidGitRef(requested, "target ref");
      const allDirs = [...new Set(await Promise.all(projectPaths(project).map(safeRealpath)))];

      // 1. Instant 0ms reuse if an existing local workspace directory is already at this exact commit
      if (HEX_SHA_RE.test(validRef)) {
        const matches: string[] = [];
        for (const dir of allDirs) {
          if (!(await isExistingDir(dir))) continue;
          const info = await inspectGitRepo(dir);
          if (info.isGitRepo && commitsMatch(info.fullCommit ?? info.commit, validRef)) {
            matches.push(dir);
          }
        }
        if (matches.length === 1) return matches[0];
        if (matches.length > 1) {
          return matches.includes(project.repoPath) ? project.repoPath : matches[0];
        }
      }

      // 2. Reuse if it matches an already-cached branch workspace
      const branchDir =
        project.branchWorkspaces?.[validRef] ??
        (project.gitBranch === validRef ? project.repoPath : undefined);
      if (branchDir && (await isExistingDir(branchDir))) {
        const realBranchDir = await safeRealpath(branchDir);
        if ((await inspectGitRepo(realBranchDir)).isGitRepo) return realBranchDir;
      }

      // 3. Reuse if it matches an already-cached ref (tag/commit) workspace
      const existingRefDir = project.refWorkspaces?.[validRef];
      if (existingRefDir && (await isExistingDir(existingRefDir))) {
        const realRefDir = await this.assertManagedWorkspaceDir(existingRefDir);
        if ((await inspectGitRepo(realRefDir)).isGitRepo) return realRefDir;
      }

      if (project.sourceType !== "git" || !project.repoUrl) {
        throw new RunManagerError("Only Git projects support ref (tag or commit) selection", 400);
      }

      let parsed: URL;
      try {
        parsed = new URL(project.repoUrl);
      } catch {
        throw new RunManagerError("Project does not have a valid HTTPS Git repository URL", 400);
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new RunManagerError("Only HTTPS/HTTP Git URLs are supported for fetching refs", 400);
      }
      parsed.username = "";
      parsed.password = "";
      parsed.search = parsed.hash = "";
      const cleanUrl = parsed.toString();

      await fs.mkdir(this.workspacesDir, { recursive: true });
      const refHash = crypto.createHash("sha256").update(validRef).digest("hex").slice(0, 8);
      const basePrefix = project.id.startsWith("proj-") ? project.id : `proj-${project.id}`;
      let destDir = path.join(this.workspacesDir, `${basePrefix}-ref-${refHash}`);
      if (await isExistingDir(destDir)) {
        destDir = path.join(
          this.workspacesDir,
          `${basePrefix}-ref-${refHash}-${crypto.randomBytes(3).toString("hex")}`,
        );
      }

      const { args: baseArgs, env } = await buildSafeGitExec(parsed);
      let checkedOut = false;
      let lastErr: unknown;

      // 4a. Fast path for tags and branches: shallow clone --branch <ref>
      try {
        await execFileAsync(
          "git",
          [...baseArgs, "clone", "--depth", "1", "--branch", validRef, "--", cleanUrl, destDir],
          { timeout: 600_000, maxBuffer: 32 * 1024 * 1024, env },
        );
        checkedOut = true;
      } catch (err) {
        lastErr = err;
        await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
      }

      // 4b. Commit SHA path: try shallow single-commit fetch first, then fall back to full clone + detached checkout
      if (!checkedOut && HEX_SHA_RE.test(validRef)) {
        if (validRef.length === 40) {
          try {
            await fs.mkdir(destDir, { recursive: true });
            await execFileAsync("git", ["-C", destDir, "init"], { timeout: 15_000, env });
            await execFileAsync(
              "git",
              [...baseArgs, "-C", destDir, "fetch", "--depth", "1", "--no-tags", "--", cleanUrl, validRef],
              { timeout: 600_000, maxBuffer: 32 * 1024 * 1024, env },
            );
            await execFileAsync(
              "git",
              ["-c", "core.symlinks=false", "-C", destDir, "checkout", "--detach", "FETCH_HEAD"],
              { timeout: 60_000, maxBuffer: 8 * 1024 * 1024, env },
            );
            checkedOut = true;
          } catch (err) {
            lastErr = err;
            await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
          }
        }
        if (!checkedOut) {
          try {
            await execFileAsync(
              "git",
              [...baseArgs, "clone", "--no-checkout", "--", cleanUrl, destDir],
              { timeout: 600_000, maxBuffer: 32 * 1024 * 1024, env },
            );
            await execFileAsync(
              "git",
              ["-c", "core.symlinks=false", "-C", destDir, "checkout", "--detach", validRef],
              { timeout: 60_000, maxBuffer: 8 * 1024 * 1024, env },
            );
            checkedOut = true;
          } catch (err) {
            lastErr = err;
            await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
          }
        }
      }

      if (!checkedOut) {
        throw new RunManagerError(
          formatSafeGitError(lastErr, {
            prefix: `Failed to fetch ref ${validRef}`,
            fallback: `Failed to fetch ref ${validRef}. Check that the branch, tag, or commit exists.`,
            destDir,
          }),
          400,
        );
      }

      const realDest = await safeRealpath(destDir);
      project.refWorkspaces = { ...(project.refWorkspaces ?? {}), [validRef]: realDest };
      if (realDest !== project.repoPath) {
        project.aliasRepoPaths = [...new Set([...(project.aliasRepoPaths ?? []), realDest])];
      }
      await this.writeProjectsFile(data);
      return realDest;
    });
  }

  private applyActiveBranchWorkspace(
    project: ProjectRecord,
    nextRepoDir: string,
    nextBranch: string | undefined,
    nextCommit: string | undefined,
    fileCount: number,
  ): void {
    const previousDir = project.repoPath;
    const previousBranch = project.gitBranch;
    const map: Record<string, string> = { ...(project.branchWorkspaces ?? {}) };
    if (previousBranch && previousBranch !== "HEAD" && previousDir) {
      map[previousBranch] ??= previousDir;
    }
    if (nextBranch && nextBranch !== "HEAD") {
      map[nextBranch] = nextRepoDir;
    }
    if (Object.keys(map).length > 0) {
      project.branchWorkspaces = map;
    }
    const allDirs = new Set([
      ...(project.aliasRepoPaths ?? []),
      ...(previousDir ? [previousDir] : []),
      ...Object.values(map),
    ]);
    allDirs.delete(nextRepoDir);
    project.repoPath = nextRepoDir;
    project.aliasRepoPaths = allDirs.size > 0 ? [...allDirs] : undefined;
    project.fileCount = fileCount;
    project.gitBranch = nextBranch ?? project.gitBranch;
    project.gitCommit = nextCommit ?? project.gitCommit;
  }

  private async syncProjectRootWorkspace(
    project: ProjectRecord,
    repoUrl: string,
    branch: string | undefined,
    token: string | undefined,
    runs: RunSummary[],
  ): Promise<{
    repoDir: string;
    previousCommit?: string;
    currentCommit?: string;
    branch?: string;
    updated: boolean;
    fileCount: number;
  }> {
    if (await this.hasLiveRunOnDir(project.repoPath, runs)) {
      throw new RunManagerError("An audit is running on this project; wait for it to finish before syncing", 409);
    }
    const synced = await this.syncManagedGitWorkspace(project.repoPath, repoUrl, branch, token);
    return { repoDir: await safeRealpath(project.repoPath), ...synced };
  }

  private async ensureManagedBranchWorkspace(
    project: ProjectRecord,
    branch: string,
    token: string | undefined,
    runs: RunSummary[],
    opts: { syncIfExists: boolean; overrideRepoUrl?: string },
  ): Promise<{
    repoDir: string;
    previousCommit?: string;
    currentCommit?: string;
    branch: string;
    updated: boolean;
    fileCount: number;
  }> {
    const validBranch = assertValidBranchName(branch);
    const repoUrl = opts.overrideRepoUrl ?? project.repoUrl;
    if (!repoUrl) {
      throw new RunManagerError("Project is missing Git repository URL", 400);
    }

    const map: Record<string, string> = { ...(project.branchWorkspaces ?? {}) };
    if (project.gitBranch && project.gitBranch !== "HEAD" && project.repoPath) {
      map[project.gitBranch] ??= project.repoPath;
    }

    const candidateDir =
      map[validBranch] ?? (project.gitBranch === validBranch ? project.repoPath : undefined);

    if (candidateDir && (await isExistingDir(candidateDir))) {
      const realDir = await this.assertManagedWorkspaceDir(candidateDir);
      const gitInfo = await inspectGitRepo(realDir);
      if (gitInfo.isGitRepo) {
        map[validBranch] = realDir;
        project.branchWorkspaces = map;
        if (realDir !== project.repoPath) {
          project.aliasRepoPaths = [...new Set([...(project.aliasRepoPaths ?? []), realDir])];
        }
        if (!opts.syncIfExists) {
          return {
            repoDir: realDir,
            previousCommit: gitInfo.commit,
            currentCommit: gitInfo.commit,
            branch: gitInfo.branch && gitInfo.branch !== "HEAD" ? gitInfo.branch : validBranch,
            updated: false,
            fileCount: await countWorkspaceFiles(realDir),
          };
        }
        if (await this.hasLiveRunOnDir(realDir, runs)) {
          throw new RunManagerError(`An audit is running on branch ${validBranch}; wait for it to finish before syncing`, 409);
        }
        const synced = await this.syncManagedGitWorkspace(realDir, repoUrl, validBranch, token);
        return {
          repoDir: realDir,
          previousCommit: synced.previousCommit,
          currentCommit: synced.currentCommit,
          branch: synced.branch ?? validBranch,
          updated: synced.updated,
          fileCount: synced.fileCount,
        };
      }
    }

    // Clone this branch into a dedicated managed workspace directory under workspacesDir
    let parsed: URL;
    try {
      parsed = new URL(repoUrl);
    } catch {
      throw new RunManagerError("Project does not have a valid HTTPS Git repository URL", 400);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new RunManagerError("Only HTTPS/HTTP Git URLs are supported for fetching branches", 400);
    }
    parsed.username = "";
    parsed.password = "";
    parsed.search = parsed.hash = "";
    const cleanUrl = parsed.toString();

    await fs.mkdir(this.workspacesDir, { recursive: true });
    const branchHash = crypto.createHash("sha256").update(validBranch).digest("hex").slice(0, 8);
    const basePrefix = project.id.startsWith("proj-") ? project.id : `proj-${project.id}`;
    let destDir = path.join(this.workspacesDir, `${basePrefix}-br-${branchHash}`);
    if (await isExistingDir(destDir)) {
      destDir = path.join(
        this.workspacesDir,
        `${basePrefix}-br-${branchHash}-${crypto.randomBytes(3).toString("hex")}`,
      );
    }

    const { args: cloneArgs, env } = await buildSafeGitExec(parsed, token);
    cloneArgs.push("clone", "--depth", "1", "--branch", validBranch, "--", cleanUrl, destDir);

    try {
      await execFileAsync("git", cloneArgs, {
        timeout: 600_000,
        maxBuffer: 32 * 1024 * 1024,
        env,
      });
    } catch (err) {
      await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
      throw new RunManagerError(
        formatSafeGitError(err, {
          prefix: `Failed to fetch branch ${validBranch}`,
          fallback: `Failed to fetch branch ${validBranch}. Check branch name, proxy, and access permissions.`,
          destDir,
          token,
        }),
        400,
      );
    }

    const realDest = await safeRealpath(destDir);
    const gitInfo = await inspectGitRepo(realDest);
    const fileCount = await countWorkspaceFiles(realDest);
    map[validBranch] = realDest;
    project.branchWorkspaces = map;
    if (realDest !== project.repoPath) {
      project.aliasRepoPaths = [...new Set([...(project.aliasRepoPaths ?? []), realDest])];
    }
    return {
      repoDir: realDest,
      previousCommit: undefined,
      currentCommit: gitInfo.commit,
      branch: gitInfo.branch && gitInfo.branch !== "HEAD" ? gitInfo.branch : validBranch,
      updated: true,
      fileCount,
    };
  }

  private async hasLiveRunOnDir(targetDir: string, runs: RunSummary[]): Promise<boolean> {
    const normTarget = await safeRealpath(targetDir);
    for (const run of runs) {
      if (!run.isLive || !run.repoPath) continue;
      if ((await safeRealpath(run.repoPath)) === normTarget) return true;
    }
    return false;
  }

  private async assertManagedWorkspaceDir(repoPath: string): Promise<string> {
    const root = await fs.realpath(this.workspacesDir).catch(() => null);
    const realRepo = await fs.realpath(repoPath).catch(() => null);
    if (
      !root ||
      !realRepo ||
      path.dirname(realRepo) !== root ||
      !path.basename(realRepo).startsWith("proj-")
    ) {
      throw new RunManagerError("Only Flint-managed Git workspaces can be synced automatically", 400);
    }
    return realRepo;
  }

  private async syncManagedGitWorkspace(
    repoDir: string,
    repoUrl: string,
    branch: string | undefined,
    token: string | undefined,
  ): Promise<{
    previousCommit?: string;
    currentCommit?: string;
    branch?: string;
    updated: boolean;
    fileCount: number;
  }> {
    const realDir = await this.assertManagedWorkspaceDir(repoDir);
    let parsed: URL;
    try {
      parsed = new URL(repoUrl);
    } catch {
      throw new RunManagerError("Project does not have a valid HTTPS Git repository URL", 400);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new RunManagerError("Only HTTPS/HTTP Git URLs are supported for syncing repositories", 400);
    }
    parsed.username = "";
    parsed.password = "";
    parsed.search = parsed.hash = "";
    const cleanUrl = parsed.toString();

    const before = await inspectGitRepo(realDir);
    if (!before.isGitRepo) {
      throw new RunManagerError("Workspace is not a valid Git repository", 400);
    }

    const targetBranch =
      branch && branch !== "HEAD"
        ? branch
        : before.branch && before.branch !== "HEAD"
          ? before.branch
          : undefined;
    if (targetBranch && (targetBranch.startsWith("-") || /[\s\0]/.test(targetBranch))) {
      throw new RunManagerError("Invalid Git ref (branch)", 400);
    }

    const { args: fetchArgs, env } = await buildSafeGitExec(parsed, token);
    fetchArgs.push("-C", realDir, "fetch", "--depth", "1", "--no-tags", "--", cleanUrl, targetBranch ?? "HEAD");

    try {
      await execFileAsync("git", fetchArgs, {
        timeout: 600_000,
        maxBuffer: 32 * 1024 * 1024,
        env,
      });
      await execFileAsync("git", ["-c", "core.symlinks=false", "-C", realDir, "reset", "--hard", "FETCH_HEAD"], {
        timeout: 60_000,
        maxBuffer: 8 * 1024 * 1024,
        env,
      });
      await execFileAsync("git", ["-C", realDir, "clean", "-fd"], {
        timeout: 60_000,
        maxBuffer: 8 * 1024 * 1024,
        env,
      });
    } catch (err) {
      throw new RunManagerError(
        formatSafeGitError(err, {
          prefix: "Failed to sync Git repository",
          fallback: "Failed to sync Git repository. Check network, proxy, branch, and access permissions.",
          destDir: realDir,
          token,
        }),
        400,
      );
    }

    const after = await inspectGitRepo(realDir);
    const fileCount = await countWorkspaceFiles(realDir);
    return {
      previousCommit: before.commit,
      currentCommit: after.commit,
      branch: after.branch && after.branch !== "HEAD" ? after.branch : targetBranch,
      updated: Boolean(after.commit && after.commit !== before.commit),
      fileCount,
    };
  }

  async importArchiveProject(
    input: {
      archiveFilePath: string;
      filename: string;
      name?: string;
      sourceType?: Extract<ProjectSourceType, "archive" | "upload">;
      description?: string;
      businessContextText?: string;
    },
    runs: RunSummary[],
  ): Promise<ProjectRecord> {
    return serializeProjectWrite(async () => {
      await fs.mkdir(this.workspacesDir, { recursive: true });
      const id = `proj-${crypto.randomBytes(5).toString("hex")}`;
      const destDir = path.join(this.workspacesDir, id);
      await fs.mkdir(destDir, { recursive: true });

      try {
        await extractArchiveSafely(input.archiveFilePath, destDir, input.filename);
        await unwrapSingleRootDirectory(destDir, input.sourceType === "upload");

        const fileCount = await countWorkspaceFiles(destDir);
        if (fileCount === 0) {
          throw new RunManagerError("No valid source files found in uploaded archive", 400);
        }

        const realDest = await safeRealpath(destDir);
        const cleanFilename = path.basename(input.filename || "project.zip").trim() || "project.zip";
        const derivedName =
          cleanFilename.replace(/\.(tar\.gz|tgz|tar|zip)$/i, "").trim() || "Imported Project";
        const sourceType: ProjectSourceType = input.sourceType === "upload" ? "upload" : "archive";
        const sourceLabel = sourceType === "upload" ? `${derivedName}/` : cleanFilename;

        const now = new Date().toISOString();
        const record: ProjectRecord = {
          id,
          name: input.name?.trim() || derivedName,
          repoPath: realDest,
          sourceType,
          sourceLabel,
          fileCount,
          description: input.description?.trim() || undefined,
          businessContextText: input.businessContextText || undefined,
          createdAt: now,
          updatedAt: now,
        };

        const data = await this.readProjectsFile(runs);
        data.projects.push(record);
        data.dismissedRepoPaths = (data.dismissedRepoPaths ?? []).filter((p) => p !== realDest);
        await this.writeProjectsFile(data);
        return this.enrichProject(record, runs);
      } catch (err) {
        await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
        if (err instanceof RunManagerError) throw err;
        throw new RunManagerError(
          `Failed to extract archive: ${err instanceof Error ? err.message : String(err)}`,
          400,
        );
      }
    });
  }

  async updateProject(
    id: string,
    req: UpdateProjectRequest,
    runs: RunSummary[],
  ): Promise<ProjectRecord> {
    return serializeProjectWrite(async () => {
      const data = await this.readProjectsFile(runs);
      let idx = data.projects.findIndex((p) => p.id === id || p.aliasProjectIds?.includes(id));

      // If it was auto-surfaced from runs, materialize it on first update
      if (idx < 0) {
        const all = await this.listProjects(runs);
        const found = all.find((p) => p.id === id);
        if (!found) throw new RunManagerError("Project not found", 404);
        data.projects.push({
          id: found.id,
          name: found.name,
          repoPath: found.repoPath,
          createdAt: found.createdAt,
          updatedAt: found.updatedAt,
        });
        idx = data.projects.length - 1;
      }

      const cur = data.projects[idx];
      const updated: ProjectRecord = {
        ...cur,
        name: req.name !== undefined ? req.name.trim() || cur.name : cur.name,
        description: req.description !== undefined ? req.description.trim() || undefined : cur.description,
        businessContextText:
          req.businessContextText !== undefined ? req.businessContextText : cur.businessContextText,
        defaultBudgetUsd: req.defaultBudgetUsd === undefined ? cur.defaultBudgetUsd : req.defaultBudgetUsd ?? undefined,
        defaultWallClockMinutes:
          req.defaultWallClockMinutes !== undefined
            ? req.defaultWallClockMinutes ?? undefined
            : cur.defaultWallClockMinutes,
        defaultEnableDynamicVerification:
          req.defaultEnableDynamicVerification !== undefined
            ? req.defaultEnableDynamicVerification
            : cur.defaultEnableDynamicVerification,
        updatedAt: new Date().toISOString(),
      };
      data.projects[idx] = updated;
      await this.writeProjectsFile(data);
      return this.enrichProject(updated, runs);
    });
  }

  async deleteProject(id: string, runs: RunSummary[]): Promise<boolean> {
    return serializeProjectWrite(async () => {
      const data = await this.readProjectsFile(runs);
      const existing = data.projects.find((p) => p.id === id || p.aliasProjectIds?.includes(id))
        ?? (await this.listProjects(runs)).find((p) => p.id === id);
      if (!existing) return false;
      const paths = projectPaths(existing);
      data.projects = data.projects.filter((p) => p.id !== existing.id);
      data.dismissedRepoPaths = [...new Set([...(data.dismissedRepoPaths ?? []), ...paths])];
      await this.writeProjectsFile(data);

      const root = await fs.realpath(this.workspacesDir).catch(() => null);
      if (root && existing.sourceType && existing.sourceType !== "local") {
        const retained = new Set(data.projects.flatMap(projectPaths));
        for (const dir of paths) {
          if (retained.has(dir) || path.dirname(dir) !== root || !path.basename(dir).startsWith("proj-")) continue;
          if (await fs.realpath(dir).catch(() => null) !== dir) continue;
          await fs.rm(dir, { recursive: true, force: true });
        }
      }
      return true;
    });
  }

  private async enrichProject(project: ProjectRecord, runs: RunSummary[]): Promise<ProjectRecord> {
    const normPath = await safeRealpath(project.repoPath);
    const paths = new Set(projectPaths(project));
    const matching: RunSummary[] = [];
    for (const r of runs) {
      if (!r.repoPath) continue;
      if (paths.has(await safeRealpath(r.repoPath))) matching.push(r);
    }
    matching.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const latest = matching[0];
    const snapshot = matching.find((run) => run.isLive || run.status === "completed");
    const git = await inspectGitRepo(normPath);
    const activeBranch = git.branch && git.branch !== "HEAD" ? git.branch : project.gitBranch;
    const cachedBranches = [
      ...new Set(
        [
          ...(activeBranch && activeBranch !== "HEAD" ? [activeBranch] : []),
          ...Object.keys(project.branchWorkspaces ?? {}),
        ].filter((b) => b && b !== "HEAD"),
      ),
    ];

    return {
      ...project,
      repoPath: normPath,
      isGitRepo: git.isGitRepo,
      gitBranch: activeBranch,
      gitCommit: git.commit ?? project.gitCommit,
      cachedBranches: cachedBranches.length > 0 ? cachedBranches : undefined,
      runsCount: matching.length,
      lastRunId: latest?.runId,
      lastRunAt: latest?.startedAt,
      lastStatus: latest?.status,
      confirmedCount: snapshot?.confirmedCount ?? 0,
      envBlockedCount: snapshot?.envBlockedCount ?? 0,
    };
  }

  private async readProjectsFile(runs: RunSummary[]): Promise<PersistedProjectsFile> {
    let data: PersistedProjectsFile;
    try {
      data = JSON.parse(await fs.readFile(this.projectsFile, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { projects: [] };
      throw new RunManagerError("Failed to read projects list; original data left untouched", 500);
    }
    if (!Array.isArray(data?.projects)) throw new RunManagerError("Invalid projects list format", 500);
    await Promise.all(data.projects.map(async (project) => {
      project.repoPath = await safeRealpath(project.repoPath);
      if (project.aliasRepoPaths) project.aliasRepoPaths = await Promise.all(project.aliasRepoPaths.map(safeRealpath));
      if (project.branchWorkspaces) {
        const normalized: Record<string, string> = {};
        for (const [bName, bDir] of Object.entries(project.branchWorkspaces)) {
          if (bName && bName !== "HEAD" && typeof bDir === "string" && bDir.trim()) {
            normalized[bName] = await safeRealpath(bDir);
          }
        }
        project.branchWorkspaces = Object.keys(normalized).length > 0 ? normalized : undefined;
      }
      if (project.refWorkspaces) {
        const normalizedRefs: Record<string, string> = {};
        for (const [rName, rDir] of Object.entries(project.refWorkspaces)) {
          if (rName && typeof rDir === "string" && rDir.trim()) {
            normalizedRefs[rName] = await safeRealpath(rDir);
          }
        }
        project.refWorkspaces = Object.keys(normalizedRefs).length > 0 ? normalizedRefs : undefined;
      }
      if (project.sourceType === "git" && !project.gitBranch) {
        project.gitBranch = (await inspectGitRepo(project.repoPath)).branch;
      }
    }));
    data.projects = mergeGitRecords(data.projects, runs);
    return data;
  }

  private async writeProjectsFile(data: PersistedProjectsFile): Promise<void> {
    await fs.mkdir(path.dirname(this.projectsFile), { recursive: true });
    const temp = `${this.projectsFile}.${crypto.randomUUID()}`;
    try {
      await fs.writeFile(temp, JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
      await fs.rename(temp, this.projectsFile);
    } finally {
      await fs.rm(temp, { force: true });
    }
  }

  /* -----------------------------------------------------------------------
   * Skills Management (Managed ~/.flint/skills + External Read-Only Dirs)
   * --------------------------------------------------------------------- */

  async listSkills(config: FlintSavedConfig): Promise<SkillsResponse> {
    await fs.mkdir(this.managedSkillsDir, { recursive: true });
    const managedReal = await fs.realpath(this.managedSkillsDir);
    const allDirs = [managedReal, ...(config.skillsDirs ?? [])];
    const disabledSet = new Set(config.disabledSkills ?? []);
    const discovered = await discoverSkillsFromDirs(allDirs);

    const items: SkillDetailItem[] = await Promise.all(
      discovered.map(async (skill) => {
        const isManaged =
          skill.dirPath === managedReal || skill.dirPath.startsWith(`${managedReal}${path.sep}`);
        const stat = await fs.stat(skill.entryFile).catch(() => null);
        const files = await listRelativeFiles(skill.dirPath, 200);
        const slug = path.basename(skill.dirPath);
        const id = skill.dirPath;
        const enabled = !disabledSet.has(id) && !disabledSet.has(skill.name) && !disabledSet.has(slug);
        return {
          ...skill,
          id,
          slug,
          source: isManaged ? "managed" : "external",
          enabled,
          editable: isManaged,
          files,
          sizeBytes: stat?.size ?? 0,
          updatedAt: stat ? stat.mtime.toISOString() : new Date().toISOString(),
        };
      }),
    );

    return {
      skillsDirs: config.skillsDirs ?? [],
      managedSkillsDir: managedReal,
      disabledSkills: config.disabledSkills ?? [],
      skills: items,
    };
  }

  async readSkillFile(filePath: string, config: FlintSavedConfig): Promise<{ path: string; content: string }> {
    if (!filePath || filePath.includes("\0")) {
      throw new RunManagerError("Invalid skill file path", 400);
    }
    const { skills } = await this.listSkills(config);
    const skill = skills.find((item) => filePath.startsWith(`${skillRef(item.id)}/`));
    if (!skill) throw new RunManagerError("Skill file is outside managed skills directory", 403);
    const relative = filePath.slice(skillRef(skill.id).length + 1);
    const realTarget = await fs.realpath(path.resolve(skill.dirPath, relative)).catch(() => null);
    if (!realTarget) throw new RunManagerError("Skill file not found", 404);
    if (!realTarget.startsWith(`${skill.dirPath}${path.sep}`)) {
      throw new RunManagerError("Skill file is outside managed skills directory", 403);
    }

    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) throw new RunManagerError("Target is not a file", 400);
    if (stat.size > 1024 * 1024) throw new RunManagerError("Skill file exceeds 1MB limit", 413);
    const content = await fs.readFile(realTarget, "utf8");
    return { path: filePath, content };
  }

  async saveManagedSkill(req: SaveSkillRequest, config: FlintSavedConfig): Promise<SkillsResponse> {
    const slug = req.slug.trim().toLowerCase();
    if (!SLUG_RE.test(slug)) {
      throw new RunManagerError(
        "Invalid skill slug: use 1-64 lowercase letters, digits, hyphens, or underscores (e.g. ssrf-checklist)",
        400,
      );
    }
    if (typeof req.content !== "string" || !req.content.trim()) {
      throw new RunManagerError("SKILL.md content cannot be empty", 400);
    }
    await fs.mkdir(this.managedSkillsDir, { recursive: true });
    const managedReal = await fs.realpath(this.managedSkillsDir);
    const targetDir = path.resolve(managedReal, slug);
    if (!targetDir.startsWith(`${managedReal}${path.sep}`)) {
      throw new RunManagerError("Invalid skill directory", 403);
    }
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, "SKILL.md"), req.content, "utf8");
    return this.listSkills(config);
  }

  async importSkillFromUrl(
    req: ImportSkillUrlRequest,
    config: FlintSavedConfig,
  ): Promise<SkillsResponse> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url.trim());
    } catch {
      throw new RunManagerError("Please enter a valid HTTPS URL", 400);
    }
    if (parsedUrl.protocol !== "https:") {
      throw new RunManagerError("SKILL.md import requires a valid HTTPS URL", 400);
    }

    // Convert github.com/<owner>/<repo>/blob/<ref>/<path> -> raw.githubusercontent.com
    let fetchUrl = parsedUrl.toString();
    const ghBlob = parsedUrl.hostname === "github.com"
      ? /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(parsedUrl.pathname)
      : null;
    if (ghBlob) {
      fetchUrl = `https://raw.githubusercontent.com/${ghBlob[1]}/${ghBlob[2]}/${ghBlob[3]}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    let content: string;
    try {
      const res = await fetch(fetchUrl, { signal: controller.signal });
      if (!res.ok) {
        throw new RunManagerError(`Failed to fetch SKILL.md (HTTP ${res.status})`, 400);
      }
      content = await res.text();
    } catch (err) {
      if (err instanceof RunManagerError) throw err;
      throw new RunManagerError(
        `Failed to fetch SKILL.md: ${err instanceof Error ? err.message : String(err)}`,
        400,
      );
    } finally {
      clearTimeout(timer);
    }

    if (Buffer.byteLength(content, "utf8") > 512 * 1024) {
      throw new RunManagerError("Imported SKILL.md exceeds 512KB limit", 413);
    }
    if (!content.trim()) {
      throw new RunManagerError("Fetched SKILL.md content cannot be empty", 400);
    }

    const derivedSlug =
      req.slug?.trim().toLowerCase() ||
      deriveSlugFromSkillContentOrUrl(content, parsedUrl.pathname);

    return this.saveManagedSkill({ slug: derivedSlug, content }, config);
  }

  async deleteManagedSkill(slugInput: string, config: FlintSavedConfig): Promise<SkillsResponse> {
    const slug = slugInput.trim().toLowerCase();
    if (!SLUG_RE.test(slug)) {
      throw new RunManagerError("Invalid skill slug", 400);
    }
    await fs.mkdir(this.managedSkillsDir, { recursive: true });
    const managedReal = await fs.realpath(this.managedSkillsDir);
    const targetDir = path.resolve(managedReal, slug);
    if (!targetDir.startsWith(`${managedReal}${path.sep}`)) {
      throw new RunManagerError("Cannot delete outside managed skills directory", 403);
    }
    await fs.rm(targetDir, { recursive: true, force: true });
    return this.listSkills(config);
  }

  /* -----------------------------------------------------------------------
   * Agent Chat Persistence & Grounded Execution
   * --------------------------------------------------------------------- */

  async listChats(): Promise<ChatSessionSummary[]> {
    await fs.mkdir(this.chatsDir, { recursive: true });
    const entries = await fs.readdir(this.chatsDir, { withFileTypes: true }).catch(() => []);
    const summaries: ChatSessionSummary[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const raw = await fs.readFile(path.join(this.chatsDir, entry.name), "utf8");
        const detail = JSON.parse(raw) as ChatSessionDetail;
        summaries.push(toChatSummary(detail));
      } catch {
        // Ignore corrupted chat file
      }
    }

    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getChat(id: string): Promise<ChatSessionDetail | null> {
    assertChatId(id);
    try {
      const raw = await fs.readFile(path.join(this.chatsDir, `${id}.json`), "utf8");
      const parsed = JSON.parse(raw) as ChatSessionDetail;
      return {
        ...parsed,
        agentRole: parsed.agentRole ?? "investigator",
      };
    } catch {
      return null;
    }
  }

  async createChat(req: CreateChatRequest): Promise<ChatSessionDetail> {
    await fs.mkdir(this.chatsDir, { recursive: true });
    const now = new Date().toISOString();
    const id = `chat-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const session: ChatSessionDetail = {
      id,
      title: req.title?.trim() || "New Chat",
      agentRole: req.agentRole ?? "investigator",
      thinkingLevel: req.thinkingLevel,
      projectId: req.projectId?.trim() || undefined,
      runId: req.runId?.trim() || undefined,
      focusAgentId: req.focusAgentId?.trim() || undefined,
      focusClaimId: req.focusClaimId?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      messages: [],
    };
    await this.writeChat(session);
    return session;
  }

  async deleteChat(id: string): Promise<boolean> {
    assertChatId(id);
    try {
      await fs.unlink(path.join(this.chatsDir, `${id}.json`));
      return true;
    } catch {
      return false;
    }
  }

  async sendChatMessage(
    id: string,
    req: SendChatMessageRequest,
    ctx: {
      config: FlintSavedConfig;
      configPath: string;
      runs: RunSummary[];
      getRunDetail: (runId: string) => Promise<RunDetail | null>;
    },
  ): Promise<SendChatMessageResponse> {
    let session = await this.getChat(id);
    if (!session) throw new RunManagerError("Chat session not found", 404);

    const content = req.content.trim();
    if (!content) throw new RunManagerError("Message content cannot be empty", 400);

    if (req.agentRole !== undefined) session.agentRole = req.agentRole;
    if (req.thinkingLevel !== undefined) session.thinkingLevel = req.thinkingLevel;
    if (req.projectId !== undefined) session.projectId = req.projectId || undefined;
    if (req.runId !== undefined) session.runId = req.runId || undefined;
    if (req.focusAgentId !== undefined) session.focusAgentId = req.focusAgentId || undefined;
    if (req.focusClaimId !== undefined) session.focusClaimId = req.focusClaimId || undefined;

    const activeRole: RoleName = session.agentRole ?? "investigator";
    const roleCfg = resolveRoleConfig(ctx.config.roles, activeRole);

    const now = new Date().toISOString();
    const userMsg: ChatMessageRecord = {
      id: `m-${Date.now().toString(36)}-u`,
      role: "user",
      content,
      createdAt: now,
    };
    session.messages.push(userMsg);
    if (session.messages.length === 1 && (session.title === "New Chat" || session.title === "新对话" || !session.title)) {
      session.title = content.replace(/\s+/g, " ").slice(0, 32);
    }

    // Resolve project & run context
    const projects = await this.listProjects(ctx.runs);
    const boundProject = session.projectId
      ? projects.find((p) => p.id === session.projectId || p.aliasProjectIds?.includes(session.projectId!))
      : undefined;
    const effectiveRunId = session.runId || boundProject?.lastRunId;
    const boundRun = effectiveRunId ? await ctx.getRunDetail(effectiveRunId) : null;
    const repoPath = boundProject?.repoPath || boundRun?.summary.repoPath || undefined;

    // Resolve ModelSpec from selected Agent Profile first, with optional per-turn model & thinkingLevel override
    const profiles = resolveProviderProfiles(ctx.config, ctx.configPath);
    const effectiveThinkingLevel: ThinkingLevel =
      req.thinkingLevel ?? session.thinkingLevel ?? roleCfg.model.thinkingLevel ?? "high";
    let modelSpec: ModelSpec = { ...roleCfg.model, thinkingLevel: effectiveThinkingLevel };
    if (req.provider || req.model) {
      const targetProv = (req.provider || modelSpec.provider).toLowerCase();
      const matched =
        profiles.find((p) => p.id.toLowerCase() === targetProv) ??
        profiles.find((p) => p.provider.toLowerCase() === targetProv);
      modelSpec = {
        provider: matched?.provider ?? req.provider ?? modelSpec.provider,
        model: req.model || matched?.models[0] || modelSpec.model,
        api: matched?.api ?? modelSpec.api,
        baseUrl: matched?.baseUrl ?? modelSpec.baseUrl,
        apiKeyEnv: matched?.apiKeyEnv ?? modelSpec.apiKeyEnv,
        family: inferModelFamily({
          provider: matched?.provider ?? req.provider ?? modelSpec.provider,
          model: req.model || modelSpec.model,
        }),
        thinkingLevel: effectiveThinkingLevel,
      };
    } else {
      const provKey = modelSpec.provider.toLowerCase();
      const matched =
        profiles.find((p) => p.enabled && p.id.toLowerCase() === provKey) ??
        profiles.find((p) => p.enabled && p.provider.toLowerCase() === provKey);
      if (matched) {
        modelSpec = {
          ...modelSpec,
          api: modelSpec.api ?? matched.api,
          baseUrl: modelSpec.baseUrl || matched.baseUrl,
          apiKeyEnv: modelSpec.apiKeyEnv || matched.apiKeyEnv,
          thinkingLevel: effectiveThinkingLevel,
        };
      }
    }

    const apiKey = resolveApiKeyForModel(modelSpec);
    if (!apiKey) {
      throw new RunManagerError(
        `No API key configured for role "${activeRole}" (${modelSpec.provider}/${modelSpec.model}). Add a key in Providers or export its environment variable.`,
        400,
      );
    }

    const enabledSkills = (await this.listSkills(ctx.config)).skills.filter((s) => s.enabled);

    const buildContextBlock = (): string => {
      const isSideFocus = Boolean(session.focusAgentId || session.focusClaimId);
      const parts: string[] = [
        isSideFocus
          ? "## Side-Chat Mode (Read-Only)\nYou are in Flint's read-only side-chat drawer, completely isolated from the live audit process (you do not interfere with Lead or active subagents). Answer directly based on the bound run, focused agent/finding trace, and target repository source code. Reply concisely in the same language as the user's message (e.g., English for English, Chinese for Chinese), and cite exact `file:line` locations for all code claims."
          : "## Interactive Chat Mode\nYou are collaborating directly with a security engineer in Flint's interactive workbench under this Agent role. Respond concisely, directly, and accurately in the same language as the user's message (e.g., English for English, Chinese for Chinese). Cite exact `file:line` locations for all source-code claims, and never fabricate code or vulnerabilities.",
      ];
      if (boundProject) {
        parts.push(
          `## Bound Project\n- Name: ${boundProject.name}\n- Path: /repo${boundProject.gitBranch ? `\n- Branch: ${boundProject.gitBranch}` : ""}${boundProject.businessContextText ? `\n- Business Context:\n${boundProject.businessContextText}` : ""}`,
        );
      }
      if (boundRun) {
        const claimsBrief = boundRun.claims
          .map(
            (c) =>
              `- [${c.id}] (${c.severity} / ${c.status}) ${c.title} | Anchors: ${c.anchors.join(", ") || "none"}${c.verification ? ` | Verification: ${c.verification.verdict} (${c.verification.summary})` : ""}`,
          )
          .join("\n");
        const factsBrief = boundRun.facts
          .map(
            (f) =>
              `- [${f.id}]${f.status === "superseded" ? " [superseded]" : ""} ${f.title} (${f.relPath})`,
          )
          .join("\n");
        parts.push(
          `## Bound Audit Run (${boundRun.summary.runId})\n- Status: ${boundRun.summary.status}\n- Repository: /repo\n- Stats: confirmed ${boundRun.summary.confirmedCount} · env_blocked ${boundRun.summary.envBlockedCount} · claims ${boundRun.summary.claimsCount} · facts ${boundRun.summary.factsCount}\n\n### Candidate & Confirmed Findings\n${claimsBrief || "None"}\n\n### Key Facts\n${factsBrief || "None"}`,
        );

        if (session.focusAgentId) {
          const focusedAgent = boundRun.agents.find((a) => a.agentId === session.focusAgentId);
          if (focusedAgent) {
            const agentLines = [
              `## Focused Agent (${focusedAgent.agentId})`,
              `- Role: ${focusedAgent.role} | Status: ${focusedAgent.status} | Model: ${focusedAgent.model} (${focusedAgent.family})`,
              `- Title: ${focusedAgent.title}`,
              `- Turns: ${focusedAgent.turns} | Cost: $${focusedAgent.costUsd.toFixed(4)}`,
              focusedAgent.claimId ? `- Related Claim: ${focusedAgent.claimId}` : "",
              `- Brief:\n${focusedAgent.brief}`,
              focusedAgent.summary ? `- Summary:\n${focusedAgent.summary}` : "",
              focusedAgent.error ? `- Error / Cancel Reason: ${focusedAgent.error}` : "",
            ].filter(Boolean);

            try {
              const eventsFile = path.join(boundRun.summary.auditDir, "events.jsonl");
              const trace = readAgentTraceFromFile(eventsFile, focusedAgent.agentId);
              // Keep complete high-signal execution trail (all milestones, full error tracebacks,
              // all tool invocations with full args, and all assistant text outputs) without arbitrary
              // count/character slicing; skip verbose raw intermediate `thinking` monologues.
              const signalItems = trace.filter((item) => item.kind !== "thinking");
              if (signalItems.length > 0) {
                const traceLines = signalItems.map((item) => {
                  if (item.kind === "tool") {
                    const args = item.argsPreview || "";
                    if (item.isError) {
                      return `- [Tool Error ${item.toolName}] args=${args}\n  Error: ${item.resultPreview || "(empty error)"}`;
                    }
                    const out = item.resultPreview || "";
                    if (item.toolName === "read" && out.length > 600) {
                      return `- [Tool ${item.toolName}] args=${args} -> (read ${out.length} chars; use read tool directly if full content is needed)`;
                    }
                    return `- [Tool ${item.toolName}] args=${args}${out ? ` -> ${out}` : ""}`;
                  }
                  if (item.kind === "milestone") {
                    return `- [Milestone] ${item.title}${item.detail ? `: ${item.detail}` : ""}`;
                  }
                  return `- [Output] ${item.text || ""}`;
                });
                agentLines.push(`\n### Full Agent Execution Trace (${signalItems.length} key events)\n${traceLines.join("\n")}`);
              }
            } catch {
              // ignore trace read errors
            }
            parts.push(agentLines.join("\n"));
          }
        }

        if (session.focusClaimId) {
          const focusedClaim = boundRun.claims.find((c) => c.id === session.focusClaimId);
          if (focusedClaim) {
            const claimLines = [
              `## Focused Finding (${focusedClaim.id} v${focusedClaim.version})`,
              `- Title: ${focusedClaim.title}`,
              `- Severity: ${focusedClaim.severity} | Status: ${focusedClaim.status}`,
              `- Source Anchors: ${focusedClaim.anchors.join(", ") || "none"}`,
              focusedClaim.adversaryVerdict
                ? `- Adversary Review (${focusedClaim.adversaryVerdict.verdict} · ${focusedClaim.adversaryVerdict.model}): ${focusedClaim.adversaryVerdict.summary}`
                : "",
              focusedClaim.verification
                ? `- Dynamic Verification (${focusedClaim.verification.verdict}${focusedClaim.verification.blockReason ? `/${focusedClaim.verification.blockReason}` : ""} [${focusedClaim.verification.tier}]${focusedClaim.verification.sourceBasis === "after_local_fixes" ? ` · reproduced after fixing upstream ${focusedClaim.verification.maskedByClaimId ?? "blocker"}` : ""}): ${focusedClaim.verification.summary}${focusedClaim.verification.pocPath ? ` | PoC: ${focusedClaim.verification.pocPath}` : ""}${focusedClaim.verification.pocSha256 ? ` (SHA-256: ${focusedClaim.verification.pocSha256})` : ""}${focusedClaim.verification.localFixPatchPath ? ` | Local Fix Patch: ${focusedClaim.verification.localFixPatchPath}` : ""}`
                : "",
              focusedClaim.content ? `\n### Original Claim\n${focusedClaim.content}` : "",
            ].filter(Boolean);
            parts.push(claimLines.join("\n"));
          }
        }

        if (boundRun.reportMarkdown && !session.focusAgentId && !session.focusClaimId) {
          parts.push(`### Audit Report\n${boundRun.reportMarkdown}`);
        }
      }
      return parts.join("\n\n");
    };

    const extraContext = buildContextBlock();
    const historyText = session.messages
      .slice(0, -1)
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
      .join("\n\n");

    const excerptBlock = req.excerpt?.trim()
      ? `\n\nUser-quoted evidence/log excerpt:\n\`\`\`\n${req.excerpt.trim()}\n\`\`\``
      : "";

    const promptText = historyText
      ? `Previous conversation context:\n\n${historyText}\n\n---\n\nLatest user message:\n${content}${excerptBlock}`
      : `${content}${excerptBlock}`;

    let replyText = "";
    let costUsd = 0;
    const toolTraces: ChatToolTrace[] = [];

    // Whenever a repo is bound (via project OR run), execute as the selected Agent Profile
    // inside its real role-appropriate sandbox (offline Docker for `verifier`, read-only static sandbox otherwise).
    if (repoPath) {
      const wantDockerVerifier = activeRole === "verifier";
      const dockerReady = wantDockerVerifier
        ? (await detectStaticSandboxBackend("docker").catch(() => "none" as const)) === "docker"
        : false;
      const staticBackend = dockerReady
        ? "docker"
        : await detectStaticSandboxBackend(ctx.config.staticSandboxMode).catch(() => "none" as const);

      if (dockerReady || staticBackend !== "none") {
        let ephemeralAuditDir: string | null = null;
        const effectiveAuditDir =
          boundRun?.summary.auditDir ??
          (ephemeralAuditDir = await fs.mkdtemp(path.join(os.tmpdir(), "flint-chat-audit-")));
        const dockerRuntime = dockerReady
          ? new DockerVerifierRuntime({
              runId: session.id,
              repoPath,
              auditDir: effectiveAuditDir,
              scopeToOwnResources: true,
            })
          : undefined;
        const factory = createPiAgentSessionFactory({
          dockerRuntime,
          staticSandboxMode: ctx.config.staticSandboxMode,
          unsafeHostBash: false,
        });

        const roleSystemPrompt = buildRoleSystemPrompt({
          role: activeRole,
          repoPath: "/repo",
          auditDir: "/audit",
          agentId: `chat-${session.id}`,
          useVirtualPaths: true,
          businessContext: boundProject?.businessContextText,
          customPrompt: roleCfg.customPrompt,
          skills: enabledSkills,
          enableDynamicVerification: dockerReady,
        });

        const piSession = await factory({
          agentId: `chat-${session.id}`,
          role: activeRole,
          repoPath,
          auditDir: effectiveAuditDir,
          model: { ...modelSpec, apiKey },
          systemPrompt: `${roleSystemPrompt}\n\n${extraContext}`,
          skills: enabledSkills,
          customTools:
            dockerReady && dockerRuntime ? [createVerifierPrepareHandler(dockerRuntime, session.id)] : [],
          sandboxMode: dockerReady ? "docker" : "static",
          dockerContainerId: dockerReady ? session.id : undefined,
          hideNotesDir: activeRole !== "lead",
          allowFactWrite: false,
          allowClaimWrite: false,
          allowVerifiedWrite: false,
        });
        const unsub = piSession.subscribe((ev: SessionStreamEvent) => {
          if (ev.type === "tool_start") {
            toolTraces.push({ toolName: ev.toolName, argsPreview: ev.argsPreview });
          } else if (ev.type === "tool_end") {
            for (let i = toolTraces.length - 1; i >= 0; i -= 1) {
              if (toolTraces[i].toolName === ev.toolName && toolTraces[i].resultPreview === undefined) {
                toolTraces[i].resultPreview = ev.resultPreview;
                toolTraces[i].isError = ev.isError;
                break;
              }
            }
          } else if (ev.type === "usage") {
            costUsd += ev.usage.costUsd;
          }
        });
        try {
          replyText = await piSession.prompt(promptText);
        } finally {
          unsub();
          await piSession.dispose().catch(() => {});
          await dockerRuntime?.cleanup().catch(() => {});
          if (ephemeralAuditDir) {
            await fs.rm(ephemeralAuditDir, { recursive: true, force: true }).catch(() => {});
          }
        }
      }
    }

    // Fallback (or global consultation without bound repo): role-contract direct LLM completion
    if (!replyText) {
      const roleSystemPrompt = buildRoleSystemPrompt({
        role: activeRole,
        repoPath: repoPath ? "/repo" : "(no repository bound)",
        auditDir: boundRun ? "/audit" : "(no audit directory)",
        agentId: `chat-${session.id}`,
        useVirtualPaths: true,
        businessContext: boundProject?.businessContextText,
        customPrompt: roleCfg.customPrompt,
        skills: [],
        enableDynamicVerification: false,
      });
      const direct = await callDirectChatCompletion({
        spec: modelSpec,
        apiKey,
        baseDir: this.getBaseDir(),
        systemPrompt: `${roleSystemPrompt}\n\n${extraContext}`,
        messages: session.messages.map((m) => ({
          role: m.role,
          content: m.content,
          createdAt: m.createdAt,
        })),
      });
      replyText = direct.text;
      costUsd += direct.costUsd;
    }

    const assistantMsg: ChatMessageRecord = {
      id: `m-${Date.now().toString(36)}-a`,
      role: "assistant",
      content: replyText.trim() || "(Model returned no content)",
      createdAt: new Date().toISOString(),
      agentRole: activeRole,
      thinkingLevel: effectiveThinkingLevel,
      model: modelSpec.model,
      provider: modelSpec.provider,
      costUsd: costUsd || undefined,
      anchors: extractAnchors(replyText),
      toolTraces: toolTraces.length > 0 ? toolTraces : undefined,
    };

    session.messages.push(assistantMsg);
    session.updatedAt = assistantMsg.createdAt;
    session.messageCount = session.messages.length;
    session.lastMessagePreview = assistantMsg.content.replace(/\s+/g, " ").slice(0, 90);
    await this.writeChat(session);

    return { session, reply: assistantMsg };
  }

  private async writeChat(session: ChatSessionDetail): Promise<void> {
    await fs.mkdir(this.chatsDir, { recursive: true });
    await fs.writeFile(
      path.join(this.chatsDir, `${session.id}.json`),
      JSON.stringify(session, null, 2),
      "utf8",
    );
  }
}

async function callDirectChatCompletion(opts: {
  spec: ModelSpec;
  apiKey: string;
  baseDir: string;
  systemPrompt: string;
  messages: Array<{ role: "user" | "assistant"; content: string; createdAt?: string }>;
}): Promise<{ text: string; costUsd: number }> {
  const authStorage = AuthStorage.inMemory();
  const registry = ModelRegistry.inMemory(authStorage);
  const { model, builtinCost } = resolvePiModel(registry, opts.spec, opts.apiKey, opts.baseDir);
  const clampedLevel = piClampThinkingLevel(model, opts.spec.thinkingLevel ?? "high");

  const zeroUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const piMessages: PiMessage[] = opts.messages.map((m) => {
    const timestamp = (m.createdAt ? Date.parse(m.createdAt) : NaN) || Date.now();
    if (m.role === "user") {
      return { role: "user", content: m.content, timestamp };
    }
    return {
      role: "assistant",
      content: [{ type: "text", text: m.content }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: zeroUsage,
      stopReason: "stop",
      timestamp,
    };
  });

  try {
    const response = await completeSimple(
      model,
      { systemPrompt: opts.systemPrompt, messages: piMessages },
      {
        apiKey: opts.apiKey,
        reasoning: clampedLevel === "off" ? undefined : clampedLevel,
        maxTokens: opts.spec.maxTokens ?? model.maxTokens,
      },
    );
    if (response.stopReason === "error" || response.stopReason === "aborted") {
      throw new RunManagerError(response.errorMessage || "Model request failed", 502);
    }
    const text = response.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
    const pricing = resolveModelPricing(opts.spec, builtinCost, new Date(), opts.baseDir);
    const costUsd = calculateUsageCostUsd(pricing, {
      inputTokens: response.usage.input,
      outputTokens: response.usage.output,
      cacheReadTokens: response.usage.cacheRead,
      cacheWriteTokens: response.usage.cacheWrite,
    });
    return { text, costUsd };
  } catch (err) {
    if (err instanceof RunManagerError) throw err;
    throw new RunManagerError(
      `Model connection error: ${err instanceof Error ? err.message : String(err)}`,
      502,
    );
  }
}

function toChatSummary(detail: ChatSessionDetail): ChatSessionSummary {
  const last = detail.messages[detail.messages.length - 1];
  return {
    id: detail.id,
    title: detail.title,
    agentRole: detail.agentRole ?? "investigator",
    thinkingLevel: detail.thinkingLevel,
    projectId: detail.projectId,
    runId: detail.runId,
    focusAgentId: detail.focusAgentId,
    focusClaimId: detail.focusClaimId,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    messageCount: detail.messages.length,
    lastMessagePreview: last ? last.content.replace(/\s+/g, " ").slice(0, 90) : undefined,
  };
}

function assertChatId(id: string): void {
  if (!CHAT_ID_RE.test(id)) {
    throw new RunManagerError("Invalid chat session id", 400);
  }
}

function makeStableProjectId(normRepoPath: string): string {
  const hash = crypto.createHash("sha256").update(normRepoPath).digest("hex").slice(0, 10);
  return `proj-${hash}`;
}

async function safeRealpath(target: string): Promise<string> {
  try {
    return await fs.realpath(path.resolve(target));
  } catch {
    return path.resolve(target);
  }
}

async function isExistingDir(target: string): Promise<boolean> {
  try {
    const stat = await fs.stat(target);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function requireDirectory(value: string, field: string): Promise<string> {
  if (!value || !value.trim()) throw new RunManagerError(`${field} is required`, 400);
  try {
    const real = await fs.realpath(path.resolve(value.trim()));
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) throw new Error("not a directory");
    return real;
  } catch {
    throw new RunManagerError(`${field} must exist and be a directory`, 400);
  }
}

const SAFE_GIT_PASSTHROUGH_ENV = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
] as const;

const ALLOWED_PROXY_PROTOCOLS = new Set([
  "http:",
  "https:",
  "socks4:",
  "socks4a:",
  "socks5:",
  "socks5h:",
]);

function normalizeProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || /[\s\0]/.test(trimmed)) return undefined;
  try {
    const u = new URL(trimmed);
    if (!ALLOWED_PROXY_PROTOCOLS.has(u.protocol)) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

async function readGlobalGitProxyFallback(parsed: URL): Promise<string | undefined> {
  const probeEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  };
  const probes: string[][] =
    parsed.protocol === "https:"
      ? [
          ["config", "--global", "--get-urlmatch", "http.proxy", parsed.toString()],
          ["config", "--global", "--get", "https.proxy"],
          ["config", "--global", "--get", "http.proxy"],
        ]
      : [
          ["config", "--global", "--get-urlmatch", "http.proxy", parsed.toString()],
          ["config", "--global", "--get", "http.proxy"],
        ];
  for (const probeArgs of probes) {
    try {
      const { stdout } = await execFileAsync("git", probeArgs, {
        timeout: 1500,
        maxBuffer: 64 * 1024,
        env: probeEnv,
      });
      const candidate = normalizeProxyUrl(stdout.split(/\r?\n/)[0]);
      if (candidate) return candidate;
    } catch {
      // Missing ~/.gitconfig or key not set
    }
  }
  return undefined;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

export async function buildSafeGitExec(
  parsed: URL,
  token?: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ args: string[]; env: NodeJS.ProcessEnv }> {
  const args: string[] = [
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.http.allow=always",
    "-c",
    "protocol.https.allow=always",
    "-c",
    "core.symlinks=false",
    "-c",
    "core.hooksPath=/dev/null",
  ];
  const env: NodeJS.ProcessEnv = {
    PATH: sourceEnv.PATH,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  // Preserve network proxy & TLS CA variables without leaking host API keys or running global git hooks/credential helpers
  for (const key of SAFE_GIT_PASSTHROUGH_ENV) {
    const val = sourceEnv[key];
    if (typeof val === "string" && val.trim()) {
      env[key] = val;
    }
  }
  const hasEnvProxy = Boolean(
    env.HTTPS_PROXY ||
      env.https_proxy ||
      env.HTTP_PROXY ||
      env.http_proxy ||
      env.ALL_PROXY ||
      env.all_proxy,
  );
  if (!hasEnvProxy && sourceEnv === process.env && !isLoopbackHost(parsed.hostname)) {
    const gitProxy = await readGlobalGitProxyFallback(parsed);
    if (gitProxy) {
      env.HTTPS_PROXY = gitProxy;
      env.https_proxy = gitProxy;
      env.HTTP_PROXY = gitProxy;
      env.http_proxy = gitProxy;
    }
  }
  if (token) {
    if (parsed.protocol !== "https:") {
      throw new RunManagerError("Access tokens require HTTPS", 400);
    }
    env.FLINT_GIT_AUTH = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    args.push("--config-env=http.extraHeader=FLINT_GIT_AUTH", "-c", "http.followRedirects=false");
  }
  return { args, env };
}

export function formatSafeGitError(
  err: unknown,
  opts: { prefix: string; fallback: string; destDir?: string; token?: string },
): string {
  const e = err as { stderr?: string; message?: string; killed?: boolean; code?: string | number } | undefined;
  const rawStderr = typeof e?.stderr === "string" ? e.stderr : "";
  const lines = rawStderr
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^Cloning into /i.test(line));
  const diagnosticLines = lines.filter((line) => /^(?:fatal|error):/i.test(line));
  const picked = (diagnosticLines.length > 0 ? diagnosticLines : lines.slice(-3)).join("; ");

  let detail = picked;
  if (!detail && (e?.killed || e?.code === "ETIMEDOUT")) {
    detail = "Request timed out";
  }
  if (!detail) return opts.fallback;

  // Scrub secrets and host paths before surfacing diagnostics to clients
  if (opts.token) {
    detail = detail.split(opts.token).join("***");
    const b64 = Buffer.from(`x-access-token:${opts.token}`).toString("base64");
    detail = detail.split(b64).join("***");
  }
  detail = detail.replace(/(https?|socks[45]h?):\/\/[^@\s]+@/gi, "$1://***@");
  if (opts.destDir) {
    detail = detail.split(opts.destDir).join("<workspace>");
  }
  const home = os.homedir();
  if (home) {
    detail = detail.split(home).join("~");
  }
  detail = detail.replace(/(?:\/home|\/Users|\/root|\/tmp|\/var\/folders)\/[^\s'"]+/g, "<path>");

  return `${opts.prefix}: ${detail}`;
}

async function resolveRemoteDefaultBranch(
  parsed: URL,
  cleanUrl: string,
  token?: string,
): Promise<string | undefined> {
  const { args, env } = await buildSafeGitExec(parsed, token);
  args.push("ls-remote", "--symref", "--", cleanUrl, "HEAD");
  try {
    const { stdout } = await execFileAsync("git", args, {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      env,
    });
    const match = /^ref:\s+refs\/heads\/([^\s]+)\tHEAD$/m.exec(stdout);
    return match?.[1]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function listRemoteHeads(
  parsed: URL,
  cleanUrl: string,
  token?: string,
): Promise<{ ok: boolean; branches: string[] }> {
  const { args, env } = await buildSafeGitExec(parsed, token);
  args.push("ls-remote", "--heads", "--", cleanUrl);
  try {
    const { stdout } = await execFileAsync("git", args, {
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      env,
    });
    const branches: string[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m = /\trefs\/heads\/(.+)$/.exec(line.trim());
      if (m?.[1]) branches.push(m[1].trim());
    }
    branches.sort((a, b) => a.localeCompare(b));
    return { ok: true, branches };
  } catch {
    return { ok: false, branches: [] };
  }
}

async function inspectGitRepo(
  dir: string,
): Promise<{ isGitRepo: boolean; branch?: string; commit?: string; fullCommit?: string }> {
  try {
    const [branchRes, fullCommitRes] = await Promise.all([
      execFileAsync("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: 2500 }),
      execFileAsync("git", ["-C", dir, "rev-parse", "HEAD"], { timeout: 2500 }),
    ]);
    const fullCommit = fullCommitRes.stdout.trim() || undefined;
    return {
      isGitRepo: true,
      branch: branchRes.stdout.trim() || undefined,
      commit: fullCommit ? fullCommit.slice(0, 8) : undefined,
      fullCommit,
    };
  } catch {
    return { isGitRepo: false };
  }
}

async function listRelativeFiles(rootDir: string, maxFiles: number): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string, prefix: string): Promise<void> {
    if (out.length >= maxFiles) return;
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= maxFiles) break;
      if (entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(current, entry.name), rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  }
  await walk(rootDir, "");
  return out;
}

function deriveSlugFromSkillContentOrUrl(content: string, pathname: string): string {
  const fmName = content.match(/^name:\s*["']?([a-zA-Z0-9._-\s]+?)["']?\s*$/m)?.[1];
  const candidate =
    fmName ||
    pathname
      .split("/")
      .filter((s) => s && s.toLowerCase() !== "skill.md")
      .pop() ||
    `skill-${Date.now().toString(36)}`;
  const cleaned = candidate
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned && /^[a-z0-9]/.test(cleaned) ? cleaned : `skill-${Date.now().toString(36)}`;
}

const SAFE_EXTRACT_PY = `
import os, sys, stat, zipfile, tarfile

archive_path, dest_dir, orig_name = sys.argv[1], sys.argv[2], sys.argv[3]
dest_real = os.path.realpath(dest_dir)
MAX_UNCOMPRESSED = 1024 * 1024 * 1024  # 1 GB zip-bomb guard

def validate_rel(raw):
    if not raw or "\\x00" in raw:
        raise ValueError("Unsafe archive: empty or null path")
    norm = raw.replace("\\\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    if not norm or norm == ".":
        return None
    if norm.startswith("/") or (len(norm) >= 2 and norm[1] == ":" and norm[0].isalpha()):
        raise ValueError(f"Unsafe archive: absolute path ({raw})")
    parts = [p for p in norm.split("/") if p]
    if any(p == ".." for p in parts):
        raise ValueError(f"Unsafe archive: path traversal ({raw})")
    if parts[0] == "__MACOSX" or parts[-1] == ".DS_Store":
        return None
    target = os.path.realpath(os.path.join(dest_real, *parts))
    if target != dest_real and not target.startswith(dest_real + os.sep):
        raise ValueError(f"Unsafe archive: target path escapes workspace ({raw})")
    return target

with open(archive_path, "rb") as f:
    magic = f.read(4)

is_zip = magic.startswith(b"PK\\x03\\x04") or magic.startswith(b"PK\\x05\\x06") or orig_name.lower().endswith(".zip")
total_written = 0

if is_zip:
    try:
        zf = zipfile.ZipFile(archive_path, "r")
    except zipfile.BadZipFile:
        raise ValueError("Failed to extract archive: invalid ZIP file")
    with zf:
        for info in zf.infolist():
            mode = (info.external_attr >> 16) & 0o170000
            if mode == stat.S_IFLNK:
                raise ValueError(f"Unsafe archive: symlinks are not allowed ({info.filename})")
            target = validate_rel(info.filename)
            if not target:
                continue
            if info.is_dir():
                os.makedirs(target, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with zf.open(info, "r") as src, open(target, "wb") as dst:
                while True:
                    chunk = src.read(65536)
                    if not chunk:
                        break
                    total_written += len(chunk)
                    if total_written > MAX_UNCOMPRESSED:
                        raise ValueError("Extracted archive exceeds 1GB safety limit")
                    dst.write(chunk)
else:
    try:
        tf = tarfile.open(archive_path, "r:*")
    except tarfile.TarError:
        raise ValueError("Only .zip, .tar.gz, .tgz, or .tar archives are supported")
    with tf:
        for member in tf.getmembers():
            if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                raise ValueError(f"Unsafe archive: links and device nodes are not allowed ({member.name})")
            target = validate_rel(member.name)
            if not target:
                continue
            if member.isdir():
                os.makedirs(target, exist_ok=True)
                continue
            if not member.isfile():
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            src = tf.extractfile(member)
            if src is None:
                continue
            with src, open(target, "wb") as dst:
                while True:
                    chunk = src.read(65536)
                    if not chunk:
                        break
                    total_written += len(chunk)
                    if total_written > MAX_UNCOMPRESSED:
                        raise ValueError("Extracted archive exceeds 1GB safety limit")
                    dst.write(chunk)
`;

async function extractArchiveSafely(
  archivePath: string,
  destDir: string,
  origFilename: string,
): Promise<void> {
  try {
    await execFileAsync("python3", ["-c", SAFE_EXTRACT_PY, archivePath, destDir, origFilename], {
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (err) {
    const stderr = (err as { stderr?: string })?.stderr || "";
    const lastLine = stderr
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    const cleaned = lastLine?.replace(/^ValueError:\s*/, "") || "Failed to extract archive";
    throw new RunManagerError(cleaned, 400);
  }
}

const COMMON_SOURCE_SUBDIRS = new Set([
  "src",
  "app",
  "lib",
  "pkg",
  "cmd",
  "web",
  "api",
  "server",
  "client",
  "backend",
  "frontend",
]);

async function unwrapSingleRootDirectory(destDir: string, alwaysUnwrap = false): Promise<void> {
  const entries = await fs.readdir(destDir, { withFileTypes: true }).catch(() => []);
  const meaningful = entries.filter((e) => e.name !== "__MACOSX" && e.name !== ".DS_Store");
  if (meaningful.length !== 1 || !meaningful[0].isDirectory()) return;

  const wrapperName = meaningful[0].name;
  if (!alwaysUnwrap && COMMON_SOURCE_SUBDIRS.has(wrapperName.toLowerCase())) return;
  const wrapperPath = path.join(destDir, wrapperName);
  const stagingPath = path.join(destDir, `.flint-unwrap-${crypto.randomBytes(4).toString("hex")}`);
  await fs.rename(wrapperPath, stagingPath);
  const children = await fs.readdir(stagingPath);
  for (const child of children) {
    await fs.rename(path.join(stagingPath, child), path.join(destDir, child));
  }
  await fs.rm(stagingPath, { recursive: true, force: true });
}

async function countWorkspaceFiles(rootDir: string): Promise<number> {
  let count = 0;
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        count += 1;
      }
    }
  }
  await walk(rootDir);
  return count;
}
