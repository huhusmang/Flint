import fs from "node:fs/promises";
import path from "node:path";
import type { SkillInfo } from "../types.js";

/**
 * Parses minimal YAML frontmatter from a SKILL.md file (name + description).
 * Only loads from explicitly trusted external directories — NEVER from /repo!
 */
function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    const firstHeading = raw.match(/^#\s+(.+)$/m)?.[1]?.trim();
    const firstPara = raw
      .split(/\r?\n\r?\n/)
      .map((p) => p.trim())
      .find((p) => p && !p.startsWith("#"));
    return {
      name: firstHeading || fallbackName,
      description: firstPara || "External audit skill",
    };
  }
  const fm = match[1];
  const nameMatch = fm.match(/^name:\s*["']?(.+?)["']?\s*$/m);
  const descMatch = fm.match(/^description:\s*["']?(.+?)["']?\s*$/m);
  return {
    name: nameMatch?.[1]?.trim() || fallbackName,
    description: descMatch?.[1]?.trim() || "External audit skill",
  };
}

/**
 * Discovers skills from explicit external directories.
 * Supports either:
 * - A directory containing SKILL.md directly
 * - A parent directory containing subdirectories each with SKILL.md
 */
export async function discoverSkillsFromDirs(
  dirs: string[],
  disabledIds?: string[],
): Promise<SkillInfo[]> {
  const disabledSet = new Set((disabledIds ?? []).map((d) => d.trim()).filter(Boolean));
  const found: SkillInfo[] = [];
  const seen = new Set<string>();

  for (const rawDir of dirs) {
    if (!rawDir || !rawDir.trim()) continue;
    const absDir = path.resolve(rawDir.trim());
    try {
      const stat = await fs.stat(absDir);
      if (!stat.isDirectory()) continue;
    } catch {
      continue;
    }

    const directSkill = path.join(absDir, "SKILL.md");
    try {
      const raw = await fs.readFile(directSkill, "utf8");
      const realDir = await fs.realpath(absDir);
      if (!seen.has(realDir)) {
        seen.add(realDir);
        const meta = parseSkillFrontmatter(raw, path.basename(absDir));
        found.push({
          name: meta.name,
          description: meta.description,
          dirPath: realDir,
          entryFile: path.join(realDir, "SKILL.md"),
        });
      }
      continue;
    } catch {
      // Not a single skill dir; scan child directories
    }

    try {
      const entries = await fs.readdir(absDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        const childDir = path.join(absDir, entry.name);
        const childSkill = path.join(childDir, "SKILL.md");
        try {
          const raw = await fs.readFile(childSkill, "utf8");
          const realChild = await fs.realpath(childDir);
          if (seen.has(realChild)) continue;
          seen.add(realChild);
          const meta = parseSkillFrontmatter(raw, entry.name);
          found.push({
            name: meta.name,
            description: meta.description,
            dirPath: realChild,
            entryFile: path.join(realChild, "SKILL.md"),
          });
        } catch {
          // Skip subdirectories without SKILL.md
        }
      }
    } catch {
      // Ignore unreadable directories
    }
  }

  return found
    .filter((s) => !disabledSet.has(s.dirPath) && !disabledSet.has(s.name))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface VirtualSkillMount {
  slug: string;
  name: string;
  description: string;
  hostDir: string;
  virtualDir: string;
  virtualEntryFile: string;
}

/**
 * Deterministic collision-free `/skills/<slug>` virtual mount mapping for trusted external skills.
 */
export function buildVirtualSkillMounts(skills: SkillInfo[]): VirtualSkillMount[] {
  const used = new Set<string>();
  const mounts: VirtualSkillMount[] = [];
  for (const s of skills) {
    const rawBase = path.basename(s.dirPath) || s.name || "skill";
    const cleanBase = rawBase.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+|-+$/g, "") || "skill";
    let slug = cleanBase;
    let seq = 2;
    while (used.has(slug)) {
      slug = `${cleanBase}-${seq++}`;
    }
    used.add(slug);
    const virtualDir = `/skills/${slug}`;
    mounts.push({
      slug,
      name: s.name,
      description: s.description,
      hostDir: s.dirPath,
      virtualDir,
      virtualEntryFile: `${virtualDir}/SKILL.md`,
    });
  }
  return mounts;
}

/**
 * Progressive Disclosure Index:
 * Never dumps full skill documents into the system prompt.
 * Injects only a compact directory index so the model reads full SKILL.md on demand.
 */
export function formatProgressiveSkillsIndex(skills: SkillInfo[], useVirtualPaths = true): string {
  if (skills.length === 0) return "";
  const mounts = buildVirtualSkillMounts(skills);
  const lines = mounts.map((m, idx) => {
    const entryPath = useVirtualPaths ? m.virtualEntryFile : skills[idx].entryFile;
    return `- **${m.name}**: ${m.description} (read-only path: \`${entryPath}\`)`;
  });
  return [
    "## Optional Read-Only Skills (Progressive Disclosure)",
    "These external skills are optional reference playbooks. Do NOT read them unless directly relevant to what you encounter; read the `SKILL.md` file on demand when needed:",
    ...lines,
  ].join("\n");
}
