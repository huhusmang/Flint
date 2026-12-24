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
  ImportSkillUrlRequest,
  ProjectRecord,
  ProjectSourceType,
  RunDetail,
  RunSummary,
  SaveSkillRequest,
  SendChatMessageRequest,
  SendChatMessageResponse,
  SkillDetailItem,
  SkillsResponse,
  UpdateProjectRequest,
} from "../api/contract.js";
import type { FlintSavedConfig } from "../api/contract.js";
import type { ModelSpec, RoleName, ThinkingLevel } from "../types.js";
import {
  inferModelFamily,
  resolveApiKeyForModel,
  resolveFlintHome,
  resolveProviderProfiles,
} from "../config.js";
import { buildRoleSystemPrompt } from "../roles/contracts.js";
import { resolveModelPricing } from "../pricing.js";
import { readAgentTraceFromFile } from "../blackboard/events.js";
import { discoverSkillsFromDirs } from "../roles/skills.js";
import { extractAnchors } from "../blackboard/store.js";
import { createPiAgentSessionFactory } from "../session/pi-session.js";
import type { SessionStreamEvent } from "../session/types.js";
import { detectStaticSandboxBackend } from "../sandbox/static.js";
import { DockerVerifierRuntime } from "../sandbox/docker.js";
import { createVerifierPrepareHandler } from "../tools/handlers.js";
import { RunManagerError } from "./run-manager.js";

const execFileAsync = promisify(execFile);

const SLUG_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;
const CHAT_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

interface PersistedProjectsFile {
  projects: ProjectRecord[];
  dismissedRepoPaths?: string[];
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
    const data = await this.readProjectsFile();
    const dismissed = new Set(data.dismissedRepoPaths ?? []);
    const byPath = new Map<string, ProjectRecord>();

    for (const p of data.projects) {
      const normalized = await safeRealpath(p.repoPath);
      byPath.set(normalized, { ...p, repoPath: normalized });
    }

    // Auto-surface repos already present in run history unless explicitly deleted by user
    for (const run of runs) {
      if (!run.repoPath) continue;
      const normalized = await safeRealpath(run.repoPath);
      if (byPath.has(normalized) || dismissed.has(normalized)) continue;
      const exists = await isExistingDir(normalized);
      if (!exists) continue;
      const now = run.startedAt || new Date().toISOString();
      byPath.set(normalized, {
        id: makeStableProjectId(normalized),
        name: path.basename(normalized) || normalized,
        repoPath: normalized,
        sourceType: "local",
        sourceLabel: path.basename(normalized) || "本地仓库",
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
    const repoPath = await requireDirectory(req.repoPath, "repoPath");
    const data = await this.readProjectsFile();
    const existingIdx = data.projects.findIndex((p) => path.resolve(p.repoPath) === repoPath);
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
            sourceLabel: path.basename(repoPath) || "本地仓库",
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
  }

  async importGitProject(
    req: ImportGitProjectRequest,
    runs: RunSummary[],
  ): Promise<ProjectRecord> {
    const rawUrl = (req.repoUrl ?? "").trim();
    if (!rawUrl || rawUrl.startsWith("-") || /[\s\0]/.test(rawUrl)) {
      throw new RunManagerError("请输入有效的 HTTPS Git 仓库地址", 400);
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new RunManagerError("请输入有效的 HTTPS Git 仓库地址（例如 https://github.com/owner/repo）", 400);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new RunManagerError("仅支持通过 HTTPS/HTTP 协议导入 Git 仓库", 400);
    }

    const branch = req.branch?.trim() || undefined;
    if (branch && (branch.startsWith("-") || /[\s\0]/.test(branch))) {
      throw new RunManagerError("分支名称不合法", 400);
    }

    // Never persist embedded credentials in URL or .git/config
    const embeddedPassword = parsed.password || parsed.username;
    const token = req.token?.trim() || (embeddedPassword ? decodeURIComponent(embeddedPassword) : undefined);
    parsed.username = "";
    parsed.password = "";
    const cleanUrl = parsed.toString();
    const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
    const derivedName = path.basename(cleanPath) || parsed.hostname || "git-repo";
    const sourceLabel = `${parsed.host}${cleanPath}` || cleanUrl;

    await fs.mkdir(this.workspacesDir, { recursive: true });
    const id = `proj-${crypto.randomBytes(5).toString("hex")}`;
    const destDir = path.join(this.workspacesDir, id);

    const gitArgs: string[] = [
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.http.allow=always",
      "-c",
      "protocol.https.allow=always",
      "-c",
      "core.symlinks=false",
    ];
    if (token) {
      const auth = Buffer.from(`x-access-token:${token}`).toString("base64");
      gitArgs.push("-c", `http.extraheader=Authorization: Basic ${auth}`);
    }
    gitArgs.push("clone", "--depth", "1");
    if (branch) {
      gitArgs.push("--branch", branch);
    }
    gitArgs.push("--", cleanUrl, destDir);

    try {
      await execFileAsync("git", gitArgs, {
        timeout: 180_000,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
    } catch (err) {
      await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
      const rawMsg =
        (err as { stderr?: string; message?: string })?.stderr ||
        (err instanceof Error ? err.message : String(err));
      const sanitized = token ? rawMsg.split(token).join("••••") : rawMsg;
      const summary = sanitized.replace(/\s+/g, " ").trim().slice(0, 260);
      throw new RunManagerError(`克隆 Git 仓库失败：${summary || "请检查地址、分支或访问令牌"}`, 400);
    }

    const fileCount = await countWorkspaceFiles(destDir);
    const realDest = await safeRealpath(destDir);
    const now = new Date().toISOString();
    const record: ProjectRecord = {
      id,
      name: req.name?.trim() || derivedName,
      repoPath: realDest,
      sourceType: "git",
      sourceLabel,
      repoUrl: cleanUrl,
      fileCount,
      description: req.description?.trim() || undefined,
      businessContextText: req.businessContextText || undefined,
      createdAt: now,
      updatedAt: now,
    };

    const data = await this.readProjectsFile();
    data.projects.push(record);
    data.dismissedRepoPaths = (data.dismissedRepoPaths ?? []).filter((p) => p !== realDest);
    await this.writeProjectsFile(data);
    return this.enrichProject(record, runs);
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
    await fs.mkdir(this.workspacesDir, { recursive: true });
    const id = `proj-${crypto.randomBytes(5).toString("hex")}`;
    const destDir = path.join(this.workspacesDir, id);
    await fs.mkdir(destDir, { recursive: true });

    try {
      await extractArchiveSafely(input.archiveFilePath, destDir, input.filename);
      await unwrapSingleRootDirectory(destDir, input.sourceType === "upload");

      const fileCount = await countWorkspaceFiles(destDir);
      if (fileCount === 0) {
        throw new RunManagerError("上传的内容中未检测到有效源码文件", 400);
      }

      const realDest = await safeRealpath(destDir);
      const cleanFilename = path.basename(input.filename || "project.zip").trim() || "project.zip";
      const derivedName =
        cleanFilename.replace(/\.(tar\.gz|tgz|tar|zip)$/i, "").trim() || "导入项目";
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

      const data = await this.readProjectsFile();
      data.projects.push(record);
      data.dismissedRepoPaths = (data.dismissedRepoPaths ?? []).filter((p) => p !== realDest);
      await this.writeProjectsFile(data);
      return this.enrichProject(record, runs);
    } catch (err) {
      await fs.rm(destDir, { recursive: true, force: true }).catch(() => {});
      if (err instanceof RunManagerError) throw err;
      throw new RunManagerError(
        `解压导入失败：${err instanceof Error ? err.message : String(err)}`,
        400,
      );
    }
  }

  async updateProject(
    id: string,
    req: UpdateProjectRequest,
    runs: RunSummary[],
  ): Promise<ProjectRecord> {
    const data = await this.readProjectsFile();
    let idx = data.projects.findIndex((p) => p.id === id);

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
      defaultBudgetUsd: req.defaultBudgetUsd !== undefined ? req.defaultBudgetUsd : cur.defaultBudgetUsd,
      defaultWallClockMinutes:
        req.defaultWallClockMinutes !== undefined
          ? req.defaultWallClockMinutes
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
  }

  async deleteProject(id: string, runs: RunSummary[]): Promise<boolean> {
    const data = await this.readProjectsFile();
    const existing = data.projects.find((p) => p.id === id);
    let targetPath = existing?.repoPath;

    if (!targetPath) {
      const all = await this.listProjects(runs);
      targetPath = all.find((p) => p.id === id)?.repoPath;
    }
    if (!targetPath) return false;

    data.projects = data.projects.filter((p) => p.id !== id);
    const realTarget = await safeRealpath(targetPath);
    const dismissed = new Set(data.dismissedRepoPaths ?? []);
    dismissed.add(realTarget);
    data.dismissedRepoPaths = [...dismissed];
    await this.writeProjectsFile(data);

    // Clean up Flint-managed workspace clone/upload on disk (never touches user external local repos)
    try {
      const workspacesReal = await fs.realpath(this.workspacesDir);
      if (realTarget.startsWith(`${workspacesReal}${path.sep}`)) {
        await fs.rm(realTarget, { recursive: true, force: true });
      }
    } catch {
      // workspacesDir doesn't exist yet or already cleaned
    }
    return true;
  }

  private async enrichProject(project: ProjectRecord, runs: RunSummary[]): Promise<ProjectRecord> {
    const normPath = await safeRealpath(project.repoPath);
    const matching: RunSummary[] = [];
    for (const r of runs) {
      if (!r.repoPath) continue;
      if ((await safeRealpath(r.repoPath)) === normPath) matching.push(r);
    }
    matching.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const latest = matching[0];
    const git = await inspectGitRepo(normPath);

    return {
      ...project,
      repoPath: normPath,
      isGitRepo: git.isGitRepo,
      gitBranch: git.branch,
      gitCommit: git.commit,
      runsCount: matching.length,
      lastRunId: latest?.runId,
      lastRunAt: latest?.startedAt,
      lastStatus: latest?.status,
      confirmedCount: latest?.confirmedCount ?? 0,
      envBlockedCount: latest?.envBlockedCount ?? 0,
    };
  }

  private async readProjectsFile(): Promise<PersistedProjectsFile> {
    try {
      const raw = await fs.readFile(this.projectsFile, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedProjectsFile>;
      return {
        projects: Array.isArray(parsed.projects) ? parsed.projects : [],
        dismissedRepoPaths: Array.isArray(parsed.dismissedRepoPaths) ? parsed.dismissedRepoPaths : [],
      };
    } catch {
      return { projects: [], dismissedRepoPaths: [] };
    }
  }

  private async writeProjectsFile(data: PersistedProjectsFile): Promise<void> {
    await fs.mkdir(path.dirname(this.projectsFile), { recursive: true });
    await fs.writeFile(this.projectsFile, JSON.stringify(data, null, 2), "utf8");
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
    await fs.mkdir(this.managedSkillsDir, { recursive: true });
    const allowedRoots: string[] = [await fs.realpath(this.managedSkillsDir)];
    for (const dir of config.skillsDirs ?? []) {
      try {
        allowedRoots.push(await fs.realpath(path.resolve(dir)));
      } catch {
        // Ignore non-existent configured dir
      }
    }

    let realTarget: string;
    try {
      realTarget = await fs.realpath(path.resolve(filePath));
    } catch {
      throw new RunManagerError("Skill file not found", 404);
    }

    const contained = allowedRoots.some(
      (root) => realTarget === root || realTarget.startsWith(`${root}${path.sep}`),
    );
    if (!contained) {
      throw new RunManagerError("Skill file path escapes configured skills directories", 403);
    }

    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) throw new RunManagerError("Target is not a file", 400);
    if (stat.size > 1024 * 1024) throw new RunManagerError("Skill file exceeds 1MB limit", 413);
    const content = await fs.readFile(realTarget, "utf8");
    return { path: realTarget, content };
  }

  async saveManagedSkill(req: SaveSkillRequest, config: FlintSavedConfig): Promise<SkillsResponse> {
    const slug = req.slug.trim().toLowerCase();
    if (!SLUG_RE.test(slug)) {
      throw new RunManagerError(
        "技能标识必须为 1-64 位小写字母、数字、连字符或下划线（如 ssrf-checklist）",
        400,
      );
    }
    if (typeof req.content !== "string" || !req.content.trim()) {
      throw new RunManagerError("SKILL.md 内容不能为空", 400);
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
      throw new RunManagerError("请输入有效的 HTTPS 链接", 400);
    }
    if (parsedUrl.protocol !== "https:") {
      throw new RunManagerError("仅允许从 HTTPS 链接导入 SKILL.md", 400);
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
        throw new RunManagerError(`拉取失败（HTTP ${res.status}）`, 400);
      }
      content = await res.text();
    } catch (err) {
      if (err instanceof RunManagerError) throw err;
      throw new RunManagerError(
        `网络拉取失败：${err instanceof Error ? err.message : String(err)}`,
        400,
      );
    } finally {
      clearTimeout(timer);
    }

    if (Buffer.byteLength(content, "utf8") > 512 * 1024) {
      throw new RunManagerError("导入的 SKILL.md 超过 512KB 限制", 413);
    }
    if (!content.trim()) {
      throw new RunManagerError("拉取的 SKILL.md 内容为空", 400);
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
      title: req.title?.trim() || "新对话",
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
    if (!content) throw new RunManagerError("消息内容不能为空", 400);

    if (req.agentRole !== undefined) session.agentRole = req.agentRole;
    if (req.thinkingLevel !== undefined) session.thinkingLevel = req.thinkingLevel;
    if (req.projectId !== undefined) session.projectId = req.projectId || undefined;
    if (req.runId !== undefined) session.runId = req.runId || undefined;
    if (req.focusAgentId !== undefined) session.focusAgentId = req.focusAgentId || undefined;
    if (req.focusClaimId !== undefined) session.focusClaimId = req.focusClaimId || undefined;

    const activeRole: RoleName = session.agentRole ?? "investigator";
    const roleCfg = ctx.config.roles[activeRole];

    const now = new Date().toISOString();
    const userMsg: ChatMessageRecord = {
      id: `m-${Date.now().toString(36)}-u`,
      role: "user",
      content,
      createdAt: now,
    };
    session.messages.push(userMsg);
    if (session.messages.length === 1 && (session.title === "新对话" || !session.title)) {
      session.title = content.replace(/\s+/g, " ").slice(0, 32);
    }

    // Resolve project & run context
    const projects = await this.listProjects(ctx.runs);
    const boundProject = session.projectId
      ? projects.find((p) => p.id === session.projectId)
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
        `当前 Agent 角色（${activeRole}）使用的模型 ${modelSpec.provider}/${modelSpec.model} 缺少可用 API Key，请先在「模型配置」填写密钥或注入环境变量。`,
        400,
      );
    }

    const enabledSkills = (await this.listSkills(ctx.config)).skills.filter((s) => s.enabled);

    const buildContextBlock = (): string => {
      const isSideFocus = Boolean(session.focusAgentId || session.focusClaimId);
      const parts: string[] = [
        isSideFocus
          ? "## 运行侧边追问模式（只读旁路）\n你当前处于 Flint 运行工作台的侧边追问抽屉（只读旁路会话，完全独立于主审计进程，不会干扰或污染总审计官及运行中的子代理）。请基于当前绑定运行、聚焦节点/漏洞的真实轨迹与目标仓源码直接作答，所有代码论断必须标注精确 `file:line`。"
          : "## 交互式对话模式说明\n你当前在 Flint 交互式工作台以本 Agent 角色直接与安全工程师协作。请使用简洁、直接、准确的中文工程语言回应，所有源码结论必须标明精确的 `file:line` 位置，绝不编造不存在的代码或漏洞。",
      ];
      if (boundProject) {
        parts.push(
          `## 当前绑定项目\n- 名称: ${boundProject.name}\n- 路径: ${boundProject.repoPath}${boundProject.gitBranch ? `\n- 分支: ${boundProject.gitBranch}` : ""}${boundProject.businessContextText ? `\n- 业务边界:\n${boundProject.businessContextText}` : ""}`,
        );
      }
      if (boundRun) {
        const claimsBrief = boundRun.claims
          .map(
            (c) =>
              `- [${c.id}] (${c.severity} / ${c.status}) ${c.title} | 锚点: ${c.anchors.join(", ") || "无"}${c.verification ? ` | 验证: ${c.verification.verdict} (${c.verification.summary})` : ""}`,
          )
          .join("\n");
        const factsBrief = boundRun.facts
          .map(
            (f) =>
              `- [${f.id}]${f.status === "superseded" ? " [已退役]" : ""} ${f.title} (${f.relPath})`,
          )
          .join("\n");
        parts.push(
          `## 当前绑定审计运行 (${boundRun.summary.runId})\n- 状态: ${boundRun.summary.status}\n- 仓库: ${boundRun.summary.repoPath}\n- 统计: 已确认 ${boundRun.summary.confirmedCount} · 环境受限 ${boundRun.summary.envBlockedCount} · 候选 ${boundRun.summary.claimsCount} · 发现 ${boundRun.summary.factsCount}\n\n### 候选与确认漏洞\n${claimsBrief || "无"}\n\n### 关键发现\n${factsBrief || "无"}`,
        );

        if (session.focusAgentId) {
          const focusedAgent = boundRun.agents.find((a) => a.agentId === session.focusAgentId);
          if (focusedAgent) {
            const agentLines = [
              `## 当前聚焦执行节点 (${focusedAgent.agentId})`,
              `- 角色: ${focusedAgent.role} | 状态: ${focusedAgent.status} | 模型: ${focusedAgent.model} (${focusedAgent.family})`,
              `- 标题: ${focusedAgent.title}`,
              `- 轮次: ${focusedAgent.turns} | 费用: $${focusedAgent.costUsd.toFixed(4)}`,
              focusedAgent.claimId ? `- 关联漏洞: ${focusedAgent.claimId}` : "",
              `- 任务简报:\n${focusedAgent.brief}`,
              focusedAgent.summary ? `- 节点结语:\n${focusedAgent.summary}` : "",
              focusedAgent.error ? `- 错误/取消原因: ${focusedAgent.error}` : "",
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
                      return `- [工具报错 ${item.toolName}] args=${args}\n  错误详情: ${item.resultPreview || "(empty error)"}`;
                    }
                    const out = item.resultPreview || "";
                    if (item.toolName === "read" && out.length > 600) {
                      return `- [工具 ${item.toolName}] args=${args} -> (已读文件内容 ${out.length} 字符，需要时请直接用 read 查阅原文件)`;
                    }
                    return `- [工具 ${item.toolName}] args=${args}${out ? ` -> ${out}` : ""}`;
                  }
                  if (item.kind === "milestone") {
                    return `- [里程碑] ${item.title}${item.detail ? `: ${item.detail}` : ""}`;
                  }
                  return `- [输出] ${item.text || ""}`;
                });
                agentLines.push(`\n### 该节点完整执行轨迹（共 ${signalItems.length} 条关键事件）\n${traceLines.join("\n")}`);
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
              `## 当前聚焦漏洞 (${focusedClaim.id} v${focusedClaim.version})`,
              `- 标题: ${focusedClaim.title}`,
              `- 严重度: ${focusedClaim.severity} | 状态: ${focusedClaim.status}`,
              `- 源码锚点: ${focusedClaim.anchors.join(", ") || "无"}`,
              focusedClaim.adversaryVerdict
                ? `- 独立复核 (${focusedClaim.adversaryVerdict.verdict} · ${focusedClaim.adversaryVerdict.model}): ${focusedClaim.adversaryVerdict.summary}`
                : "",
              focusedClaim.verification
                ? `- 动态验证 (${focusedClaim.verification.verdict} [${focusedClaim.verification.tier}]): ${focusedClaim.verification.summary}${focusedClaim.verification.pocPath ? ` | PoC: ${focusedClaim.verification.pocPath}` : ""}${focusedClaim.verification.pocSha256 ? ` (SHA-256: ${focusedClaim.verification.pocSha256})` : ""}`
                : "",
              focusedClaim.content ? `\n### 漏洞声明原文\n${focusedClaim.content}` : "",
            ].filter(Boolean);
            parts.push(claimLines.join("\n"));
          }
        }

        if (boundRun.reportMarkdown && !session.focusAgentId && !session.focusClaimId) {
          parts.push(`### 审计报告\n${boundRun.reportMarkdown}`);
        }
      }
      return parts.join("\n\n");
    };

    const extraContext = buildContextBlock();
    const historyText = session.messages
      .slice(0, -1)
      .map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.content}`)
      .join("\n\n");

    const excerptBlock = req.excerpt?.trim()
      ? `\n\n用户引用的证据/日志片段：\n\`\`\`\n${req.excerpt.trim()}\n\`\`\``
      : "";

    const promptText = historyText
      ? `以下是此前对话上下文：\n\n${historyText}\n\n---\n\n用户最新问题：\n${content}${excerptBlock}`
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
        repoPath: repoPath ? "/repo" : "(未绑定仓库)",
        auditDir: boundRun ? "/audit" : "(无黑板目录)",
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
        systemPrompt: `${roleSystemPrompt}\n\n${extraContext}`,
        messages: session.messages.map((m) => ({ role: m.role, content: m.content })),
      });
      replyText = direct.text;
    }

    const assistantMsg: ChatMessageRecord = {
      id: `m-${Date.now().toString(36)}-a`,
      role: "assistant",
      content: replyText.trim() || "（模型未返回内容）",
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
  systemPrompt: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
}): Promise<{ text: string }> {
  const isAnthropic =
    opts.spec.api === "anthropic-messages" ||
    (opts.spec.provider.toLowerCase() === "anthropic" && !opts.spec.api);
  const rawBase = (opts.spec.baseUrl || "").trim().replace(/\/+$/, "");
  const base =
    rawBase ||
    (isAnthropic
      ? "https://api.anthropic.com"
      : opts.spec.provider.toLowerCase() === "deepseek"
        ? "https://api.deepseek.com/v1"
        : "https://api.openai.com/v1");
  const endpoint = isAnthropic
    ? base.endsWith("/v1")
      ? `${base}/messages`
      : `${base}/v1/messages`
    : base.endsWith("/v1")
      ? `${base}/chat/completions`
      : `${base}/chat/completions`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300_000);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: isAnthropic
        ? {
            "Content-Type": "application/json",
            "x-api-key": opts.apiKey,
            "anthropic-version": "2023-06-01",
          }
        : {
            "Content-Type": "application/json",
            Authorization: `Bearer ${opts.apiKey}`,
          },
      body: JSON.stringify(
        isAnthropic
          ? {
              model: opts.spec.model,
              max_tokens: opts.spec.maxTokens ?? resolveModelPricing(opts.spec)?.maxOutput ?? 16384,
              system: opts.systemPrompt,
              messages: opts.messages,
            }
          : {
              model: opts.spec.model,
              messages: [{ role: "system", content: opts.systemPrompt }, ...opts.messages],
            },
      ),
    });
    const raw = await res.text();
    if (!res.ok) {
      throw new RunManagerError(`模型请求失败（HTTP ${res.status}）：${raw.slice(0, 220)}`, 502);
    }
    const data = JSON.parse(raw) as {
      choices?: Array<{ message?: { content?: string } }>;
      content?: Array<{ type?: string; text?: string }>;
    };
    const text = isAnthropic
      ? (data.content ?? [])
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("\n")
      : data.choices?.[0]?.message?.content ?? "";
    return { text };
  } catch (err) {
    if (err instanceof RunManagerError) throw err;
    throw new RunManagerError(
      `模型连接异常：${err instanceof Error ? err.message : String(err)}`,
      502,
    );
  } finally {
    clearTimeout(timer);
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
    throw new RunManagerError(`${field} 必须是存在的本地目录`, 400);
  }
}

async function inspectGitRepo(dir: string): Promise<{ isGitRepo: boolean; branch?: string; commit?: string }> {
  try {
    const [branchRes, commitRes] = await Promise.all([
      execFileAsync("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: 2500 }),
      execFileAsync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { timeout: 2500 }),
    ]);
    return {
      isGitRepo: true,
      branch: branchRes.stdout.trim() || undefined,
      commit: commitRes.stdout.trim() || undefined,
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
        raise ValueError("压缩包包含非法空路径")
    norm = raw.replace("\\\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    if not norm or norm == ".":
        return None
    if norm.startswith("/") or (len(norm) >= 2 and norm[1] == ":" and norm[0].isalpha()):
        raise ValueError(f"安全拦截：压缩包包含绝对路径 ({raw})")
    parts = [p for p in norm.split("/") if p]
    if any(p == ".." for p in parts):
        raise ValueError(f"安全拦截：压缩包包含路径穿越 ({raw})")
    if parts[0] == "__MACOSX" or parts[-1] == ".DS_Store":
        return None
    target = os.path.realpath(os.path.join(dest_real, *parts))
    if target != dest_real and not target.startswith(dest_real + os.sep):
        raise ValueError(f"安全拦截：目标路径逃逸工作区 ({raw})")
    return target

with open(archive_path, "rb") as f:
    magic = f.read(4)

is_zip = magic.startswith(b"PK\\x03\\x04") or magic.startswith(b"PK\\x05\\x06") or orig_name.lower().endswith(".zip")
total_written = 0

if is_zip:
    try:
        zf = zipfile.ZipFile(archive_path, "r")
    except zipfile.BadZipFile:
        raise ValueError("无效的 ZIP 压缩包")
    with zf:
        for info in zf.infolist():
            mode = (info.external_attr >> 16) & 0o170000
            if mode == stat.S_IFLNK:
                raise ValueError(f"安全拦截：压缩包禁止包含符号链接 ({info.filename})")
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
                        raise ValueError("解压体积超过 1GB 安全上限")
                    dst.write(chunk)
else:
    try:
        tf = tarfile.open(archive_path, "r:*")
    except tarfile.TarError:
        raise ValueError("仅支持 .zip、.tar.gz、.tgz 或 .tar 格式压缩包")
    with tf:
        for member in tf.getmembers():
            if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                raise ValueError(f"安全拦截：归档文件禁止包含链接或设备节点 ({member.name})")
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
                        raise ValueError("解压体积超过 1GB 安全上限")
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
    const cleaned = lastLine?.replace(/^ValueError:\s*/, "") || "无法解压该文件";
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
