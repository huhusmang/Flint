import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import type { RunSummary } from "../api/contract.js";

function ref(dir: string): string {
  return createHash("sha256").update(path.resolve(dir)).digest("hex");
}

export function skillRef(dir: string): string {
  return `/skills/${ref(dir)}`;
}

export function directoryRef(dir: string): string {
  return `directory:${ref(dir)}`;
}

function repoRef(dir: string): string {
  return dir ? `/repo/${ref(dir)}` : "";
}

const HOST_ABS_PATH_RE =
  /(^|[\s"'`(:=[{,])((?:\/(?:home|Users|root|tmp|private\/tmp|var\/folders|private\/var\/folders)\/[^\s"'`):\]}>,]+)|(?:[A-Za-z]:\\[^\s"'`):\]}>,]+))/g;

function scrubHomeDir(text: string): string {
  const home = os.homedir();
  if (!home || home === "/" || !text.includes(home)) return text;
  return text
    .replaceAll(`${home}/.flint/runs/`, "/audit/")
    .replaceAll(`${home}/.flint/workspaces/`, "/repo/")
    .replaceAll(`${home}/.flint/`, "<flint>/")
    .replaceAll(home, "<home>");
}

function scrubHostPathsInDiagnostic(text: string, roots: Array<[string, string]>): string {
  let out = text;
  for (const [root, virtual] of roots) {
    out = out.replaceAll(root, virtual);
  }
  out = scrubHomeDir(out);
  out = out.replace(HOST_ABS_PATH_RE, (_m, lead: string) => `${lead}<path>`);
  return out;
}

export function webJson(value: unknown, run?: RunSummary): string {
  const roots = run ? [[run.repoPath, "/repo"], [run.auditDir, "/audit"]]
    .filter(([dir]) => dir && path.isAbsolute(dir) && dir !== path.parse(dir).root)
    .sort(([a], [b]) => b.length - a.length) as Array<[string, string]> : [];
  return JSON.stringify(value, function (key, item) {
    if (key === "branchWorkspaces" || key === "refWorkspaces") return undefined;
    if (key === "aliasRepoPaths" && Array.isArray(item)) return item.map(repoRef);
    if (key === "skillsDirs" && Array.isArray(item)) return item.map(directoryRef);
    if (key === "disabledSkills" && Array.isArray(item)) {
      return item.map((id) => path.isAbsolute(id) ? skillRef(id) : id);
    }
    if (typeof item !== "string") return item;
    switch (key) {
      case "repoPath": return repoRef(item);
      case "auditDir": return "/audit";
      case "businessContextPath":
      case "configPath": return undefined;
      case "managedSkillsDir": return "/skills";
      case "dirPath": return skillRef(item);
      case "entryFile": return typeof this.dirPath === "string" ? `${skillRef(this.dirPath)}/SKILL.md` : path.basename(item);
      case "id": return typeof this.dirPath === "string" && this.entryFile ? skillRef(this.dirPath) : item;
      case "error":
      case "reason": {
        const localRoots: Array<[string, string]> = [...roots];
        if (typeof this.repoPath === "string" && path.isAbsolute(this.repoPath) && !this.repoPath.startsWith("/repo")) {
          localRoots.push([this.repoPath, "/repo"]);
        }
        if (typeof this.auditDir === "string" && path.isAbsolute(this.auditDir) && this.auditDir !== "/audit") {
          localRoots.push([this.auditDir, "/audit"]);
        }
        localRoots.sort(([a], [b]) => b.length - a.length);
        return scrubHostPathsInDiagnostic(item, localRoots);
      }
      case "filePath":
      case "pocPath":
      case "localFixPatchPath":
      case "logPath":
      case "replayLogPath":
      case "reportPath": {
        if (!path.isAbsolute(item) || item.startsWith("/audit/")) return item;
        const relative = this.relPath ?? item.match(/\/(?:facts|claims|notes|verified|adversary|report)\/.+$/)?.[0];
        return `/audit/${relative?.replace(/^\//, "") ?? path.basename(item)}`;
      }
      default:
        for (const [root, virtual] of roots) item = item.replaceAll(root, virtual);
        return scrubHomeDir(item);
    }
  });
}
