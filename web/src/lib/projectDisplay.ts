/**
 * Display helpers for projects and runs that never expose backend host paths
 * (such as `/home/.../.flint/workspaces/proj-...`).
 */

import { baseName } from "./format";
import { liveRecord, t } from "./i18n";
import type { ProjectRecord, ProjectSourceType, RunSummary } from "../types/contract";

const SOURCE_TYPES: readonly ProjectSourceType[] = ["git", "archive", "upload", "local"];

export const PROJECT_SOURCE_LABELS: Record<ProjectSourceType, string> = liveRecord(
  (type) => t(`projectSource.${type}` as const),
  SOURCE_TYPES,
);

export function projectSourceLabel(project: Pick<ProjectRecord, "sourceType">): string {
  return PROJECT_SOURCE_LABELS[project.sourceType ?? "local"];
}

export function projectSourceSummary(
  project: Pick<ProjectRecord, "name" | "repoPath" | "sourceType" | "sourceLabel" | "repoUrl" | "fileCount">,
): string {
  if (project.sourceType === "git") {
    if (project.sourceLabel) return project.sourceLabel;
    if (project.repoUrl) return project.repoUrl.replace(/^https?:\/\//i, "").replace(/\.git$/i, "");
    return t("projectSource.git");
  }
  if (project.sourceType === "archive") {
    return project.sourceLabel || t("projectSource.archiveFallback");
  }
  if (project.sourceType === "upload") {
    if (project.sourceLabel) return project.sourceLabel;
    return typeof project.fileCount === "number"
      ? t("projectSource.fileCount", { count: project.fileCount })
      : t("projectSource.folderFallback");
  }
  return project.sourceLabel || baseName(project.repoPath) || project.name;
}

export function findProjectForRun(
  run: Pick<RunSummary, "repoPath">,
  projects: readonly ProjectRecord[],
): ProjectRecord | undefined {
  if (!run.repoPath) return undefined;
  return projects.find((p) => projectHasRun(p, run));
}

export function runProjectName(
  run: Pick<RunSummary, "repoPath" | "repoGitBranch">,
  projects: readonly ProjectRecord[],
): string {
  const matched = findProjectForRun(run, projects);
  const tail = baseName(run.repoPath);
  const name =
    matched?.name ??
    (/^(?:proj-[a-f0-9]{8,}|[a-f0-9]{64})$/i.test(tail) ? t("projectDisplay.importedProject") : tail);
  return run.repoGitBranch ? `${name} · ${run.repoGitBranch}` : name;
}

export function runProjectSubtitle(
  run: Pick<RunSummary, "repoPath">,
  projects: readonly ProjectRecord[],
): string {
  const matched = findProjectForRun(run, projects);
  if (matched) return projectSourceSummary(matched);
  const tail = baseName(run.repoPath);
  return /^(?:proj-[a-f0-9]{8,}|[a-f0-9]{64})$/i.test(tail)
    ? t("projectDisplay.managedWorkspace")
    : tail;
}

export function projectHasRun(project: ProjectRecord, run: Pick<RunSummary, "repoPath">): boolean {
  return run.repoPath === project.repoPath || Boolean(project.aliasRepoPaths?.includes(run.repoPath));
}

export function latestProjectRuns(runs: readonly RunSummary[], projects: readonly ProjectRecord[]): RunSummary[] {
  const owners = new Map<string, string>();
  for (const project of projects) {
    owners.set(project.repoPath, project.id);
    for (const alias of project.aliasRepoPaths ?? []) owners.set(alias, project.id);
  }
  const latest = new Map<string, RunSummary>();
  for (const run of runs) {
    if (!run.isLive && run.status !== "completed") continue;
    const id = owners.get(run.repoPath);
    if (!id) continue;
    const previous = latest.get(id);
    if (!previous || run.startedAt > previous.startedAt) latest.set(id, run);
  }
  return [...latest.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
