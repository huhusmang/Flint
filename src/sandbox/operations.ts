import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  BashOperations,
  EditOperations,
  FindOperations,
  GrepOperations,
  ReadOperations,
  WriteOperations,
} from "@mariozechner/pi-coding-agent";
import type { RoleName } from "../types.js";
import { StaticSandboxRunner } from "./static.js";
import { DockerVerifierRuntime, sanitizePathSegment } from "./docker.js";

const execFileAsync = promisify(execFile);

export interface FlintOperationsOptions {
  agentId: string;
  role: RoleName;
  repoPath: string;
  auditDir: string;
  skillDirs: string[];
  skillMounts?: Array<{ slug: string; hostDir: string }>;
  extraRoMounts?: Array<{ hostReal: string; containerPath: string }>;
  hideNotesDir: boolean;
  allowedNoteAgentId?: string;
  targetClaimId?: string;
  targetClaimRelPath?: string;
  allowFactWrite: boolean;
  allowClaimWrite: boolean;
  allowVerifiedWrite: boolean;
  allowEnvNotesWrite?: boolean;
  sandboxMode: "static" | "docker";
  staticSandbox?: StaticSandboxRunner;
  dockerRuntime?: DockerVerifierRuntime;
  claimId?: string;
  verifierWorkDir?: string;
  onFileTouched?: (absPath: string) => void;
  /**
   * Optional callback invoked whenever a blackboard file is written/edited.
   * May optionally return an indexing receipt string (e.g. assigned Claim ID `C-001`)
   * which is surfaced directly to the calling agent in the `write` tool result.
   */
  onBlackboardWrite?: (
    kind: "fact" | "claim" | "note" | "verified" | "env_note",
    relPath: string,
  ) => Promise<string | void> | string | void;
}

export interface FlintToolOperationsBundle {
  read: ReadOperations;
  grep: GrepOperations;
  find: FindOperations;
  write: WriteOperations;
  edit: EditOperations;
  bash: BashOperations;
  consumeWriteReceipt: (mappedPath: string) => string | undefined;
  resolveVirtualPath: (inputPath: string) => string;
  assertSearchRootSafe: (rawPath: string) => Promise<string>;
  toVirtualDisplay: (text: string) => string;
}

function isWithin(childReal: string, parentReal: string): boolean {
  return childReal === parentReal || childReal.startsWith(parentReal + path.sep);
}

/**
 * Resolves the realpath of an existing target or its nearest existing ancestor
 * (to guard write targets that do not exist yet against parent symlink escapes).
 */
async function resolveCanonicalPath(targetPath: string): Promise<string> {
  const normalized = path.resolve(targetPath);
  try {
    return await fs.realpath(normalized);
  } catch {
    const missingSegments: string[] = [];
    let current = normalized;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return normalized;
      }
      missingSegments.unshift(path.basename(current));
      current = parent;
      try {
        const realParent = await fs.realpath(current);
        return path.join(realParent, ...missingSegments);
      } catch {
        // Keep walking up
      }
    }
  }
}

export async function createFlintOperations(
  opts: FlintOperationsOptions,
): Promise<FlintToolOperationsBundle> {
  const repoReal = await fs.realpath(opts.repoPath);
  const auditReal = await fs.realpath(opts.auditDir);
  const skillReals: string[] = [];
  const skillMountMap = new Map<string, string>();
  const skillDisplayEntries: Array<{ realDir: string; virtualDir: string }> = [];

  if (opts.skillMounts && opts.skillMounts.length > 0) {
    for (const sm of opts.skillMounts) {
      try {
        const real = await fs.realpath(sm.hostDir);
        const slug = sanitizePathSegment(sm.slug);
        skillReals.push(real);
        skillMountMap.set(slug, real);
        skillDisplayEntries.push({ realDir: real, virtualDir: `/skills/${slug}` });
      } catch {
        // ignore missing skill dir
      }
    }
  } else {
    for (const sdir of opts.skillDirs) {
      try {
        const real = await fs.realpath(sdir);
        const slug = sanitizePathSegment(path.basename(real));
        skillReals.push(real);
        if (!skillMountMap.has(slug)) {
          skillMountMap.set(slug, real);
          skillDisplayEntries.push({ realDir: real, virtualDir: `/skills/${slug}` });
        }
      } catch {
        // ignore missing skill dir
      }
    }
  }
  const verifierWorkReal = opts.verifierWorkDir
    ? await fs.realpath(opts.verifierWorkDir)
    : undefined;
  const defaultBase =
    opts.sandboxMode === "docker" && verifierWorkReal ? verifierWorkReal : repoReal;
  const hostCwdReal = await fs.realpath(process.cwd()).catch(() => path.resolve(process.cwd()));

  const factsReal = path.join(auditReal, "facts");
  const claimsReal = path.join(auditReal, "claims");
  const notesReal = path.join(auditReal, "notes");
  const verifiedReal = path.join(auditReal, "verified");
  const envNotesReal = path.join(verifiedReal, "_env");
  const logsReal = path.join(auditReal, "logs");
  const compactRootReal = path.join(logsReal, "compact");
  const safeSelfAgent = sanitizePathSegment(opts.agentId);
  const ownCompactDirReal = path.join(compactRootReal, safeSelfAgent);

  await Promise.all([
    fs.mkdir(factsReal, { recursive: true }),
    fs.mkdir(claimsReal, { recursive: true }),
    fs.mkdir(notesReal, { recursive: true }),
    fs.mkdir(verifiedReal, { recursive: true }),
    fs.mkdir(envNotesReal, { recursive: true }),
    fs.mkdir(logsReal, { recursive: true }),
  ]);

  const effectiveClaimId = opts.targetClaimId ?? opts.claimId;
  const safeClaimDir = effectiveClaimId
    ? path.join(verifiedReal, sanitizePathSegment(effectiveClaimId))
    : undefined;
  let targetClaimReal: string | undefined;
  if (opts.targetClaimRelPath) {
    try {
      targetClaimReal = await fs.realpath(path.resolve(auditReal, opts.targetClaimRelPath));
    } catch {
      targetClaimReal = path.resolve(auditReal, opts.targetClaimRelPath);
    }
  }

  const extraRoEntries: Array<{ realPath: string; containerPath: string }> = [];
  for (const em of opts.extraRoMounts ?? []) {
    try {
      const real = await fs.realpath(em.hostReal);
      const normContainer = path.posix.normalize(em.containerPath);
      if (normContainer.startsWith("/env/")) {
        extraRoEntries.push({ realPath: real, containerPath: normContainer });
      }
    } catch {
      // ignore missing optional mount
    }
  }
  extraRoEntries.sort((a, b) => b.containerPath.length - a.containerPath.length);

  // Longest-prefix-first reverse mapping so host absolute paths NEVER leak into tool outputs or errors.
  const displayReplacements: Array<[string, string]> = [];
  const addDisplayMap = (hostPrefix: string | undefined, virtualPrefix: string) => {
    if (!hostPrefix || hostPrefix === virtualPrefix || hostPrefix === "/") return;
    if (!displayReplacements.some(([h]) => h === hostPrefix)) {
      displayReplacements.push([hostPrefix, virtualPrefix]);
    }
  };
  addDisplayMap(verifierWorkReal, "/work");
  addDisplayMap(opts.verifierWorkDir ? path.resolve(opts.verifierWorkDir) : undefined, "/work");
  addDisplayMap(auditReal, "/audit");
  addDisplayMap(path.resolve(opts.auditDir), "/audit");
  addDisplayMap(repoReal, "/repo");
  addDisplayMap(path.resolve(opts.repoPath), "/repo");
  for (const entry of skillDisplayEntries) {
    addDisplayMap(entry.realDir, entry.virtualDir);
  }
  for (const entry of extraRoEntries) {
    addDisplayMap(entry.realPath, entry.containerPath);
  }
  if (!isWithin(hostCwdReal, repoReal) && !isWithin(hostCwdReal, auditReal)) {
    addDisplayMap(hostCwdReal, "<host-cwd>");
  }
  displayReplacements.sort((a, b) => b[0].length - a[0].length);

  const toVirtualDisplay = (text: string): string => {
    if (!text) return text;
    let out = text;
    for (const [hostPrefix, virtualPrefix] of displayReplacements) {
      if (out.includes(hostPrefix)) {
        out = out.split(hostPrefix).join(virtualPrefix);
      }
    }
    return out;
  };

  const resolveVirtualPath = (inputPath: string): string => {
    const p = inputPath.trim();
    if (!p) return defaultBase;
    if (p === "/repo" || p.startsWith("/repo/")) {
      return path.join(repoReal, p.slice("/repo".length));
    }
    if (p === "/audit" || p.startsWith("/audit/")) {
      return path.join(auditReal, p.slice("/audit".length));
    }
    if (verifierWorkReal && (p === "/work" || p.startsWith("/work/"))) {
      return path.join(verifierWorkReal, p.slice("/work".length));
    }
    if (p.startsWith("/skills/")) {
      const rest = p.slice("/skills/".length);
      const slash = rest.indexOf("/");
      const slug = slash >= 0 ? rest.slice(0, slash) : rest;
      const sub = slash >= 0 ? rest.slice(slash + 1) : "";
      const targetDir = skillMountMap.get(slug);
      if (targetDir) {
        return sub ? path.join(targetDir, sub) : targetDir;
      }
    }
    if (p.startsWith("/env/")) {
      const norm = path.posix.normalize(p);
      for (const entry of extraRoEntries) {
        if (norm === entry.containerPath) {
          return entry.realPath;
        }
        if (norm.startsWith(`${entry.containerPath}/`)) {
          return path.join(entry.realPath, norm.slice(entry.containerPath.length + 1));
        }
      }
    }
    // Relative paths MUST resolve inside the agent's virtual workspace root (repoReal for static
    // roles, verifierWorkReal for Docker Verifier) — NEVER against host process.cwd()!
    if (!path.isAbsolute(p)) {
      return path.resolve(defaultBase, p);
    }
    return path.resolve(p);
  };

  /**
   * P0-6 Per-Role Allowlist inside /audit:
   * NEVER expose audit root (`events.jsonl`, `logs/`, `run-meta.json`, `claims/.index.json`)!
   * Enforce strict per-role visibility on `facts/`, `claims/`, `notes/`, `verified/`.
   */
  const assertAuditReadable = (real: string, rawPath: string, isSearchRoot: boolean): void => {
    // Block audit root itself and control metadata files (events.jsonl, run-meta.json, logs/, .index.json)
    if (real === auditReal) {
      throw new Error(
        `Access denied: cannot access raw /audit root directly; specify an allowed zone such as /audit/facts/ or /repo.`,
      );
    }

    // Never allow reading internal claims/facts indices or audit-wide events/meta/logs
    if (real === path.join(claimsReal, ".index.json") || real === path.join(factsReal, ".index.json")) {
      throw new Error(`Access denied: internal blackboard index is not directly readable.`);
    }
    if (isWithin(real, logsReal)) {
      if (isWithin(real, compactRootReal)) {
        if (opts.role === "lead") return;
        // Every non-lead role may read/grep ONLY inside its own compaction archive directory
        if (isWithin(real, ownCompactDirReal)) return;
        throw new Error(
          `Access denied: ${opts.agentId} may only read its own compaction archives under /audit/logs/compact/${safeSelfAgent}/.`,
        );
      }
      if (opts.role === "provisioner") {
        // Provisioner may read only its own env-build / env-boot logs inside /audit/logs/
        const base = path.basename(real);
        if (isSearchRoot && real === logsReal) {
          throw new Error(
            `Access denied: provisioner cannot search raw /audit/logs root; read specific env-build/env-boot logs or /audit/logs/compact/${safeSelfAgent}/.`,
          );
        }
        if (path.dirname(real) === logsReal && (base.startsWith("env-build-") || base.startsWith("env-boot-"))) {
          return;
        }
        throw new Error(`Access denied: /audit/logs/ is isolated from ${opts.role}.`);
      }
      if (opts.role !== "lead" && opts.role !== "verifier") {
        throw new Error(`Access denied: /audit/logs/ is isolated from ${opts.role}.`);
      }
      if (opts.role === "verifier" && isSearchRoot && real === logsReal) {
        throw new Error(
          `Access denied: verifier cannot search raw /audit/logs root; read specific sandbox-prepare logs or /audit/logs/compact/${safeSelfAgent}/.`,
        );
      }
      return;
    }

    // facts/ is readable by all roles
    if (isWithin(real, factsReal)) return;

    // claims/
    if (isWithin(real, claimsReal)) {
      if (opts.role === "provisioner") {
        throw new Error(
          `Access denied: /audit/claims/ is physically hidden from provisioner (vulnerability-blind runtime provisioning).`,
        );
      }
      if (opts.role === "adversary" || opts.role === "verifier") {
        if (targetClaimReal && real !== targetClaimReal) {
          throw new Error(
            `Access denied: ${opts.role} may only read its assigned target claim (${opts.targetClaimRelPath}).`,
          );
        }
        if (isSearchRoot && real === claimsReal) {
          throw new Error(`Access denied: ${opts.role} cannot search across all claims/.`);
        }
      }
      return;
    }

    // notes/
    if (isWithin(real, notesReal)) {
      if (opts.hideNotesDir) {
        throw new Error(
          `Access denied: /audit/notes/ is physically hidden from ${opts.role} (zero-bias isolation).`,
        );
      }
      if (opts.allowedNoteAgentId) {
        const safeAgent = sanitizePathSegment(opts.allowedNoteAgentId);
        const ownNote = path.join(notesReal, `${safeAgent}.md`);
        // For search roots (grep/find), block searching notes/ directory so rg never scans other agents' notes!
        if (real !== ownNote) {
          throw new Error(
            `Access denied: investigator ${opts.agentId} may only access its own private note notes/${safeAgent}.md.`,
          );
        }
      }
      return;
    }

    // verified/ (including verified/_env/ shared runtime artifacts & notes — physically hidden from Adversary!)
    if (isWithin(real, verifiedReal)) {
      if (isWithin(real, envNotesReal)) {
        if (opts.role === "lead" || opts.role === "provisioner" || opts.role === "verifier") return;
        throw new Error(
          `Access denied: /audit/verified/_env/ is isolated from ${opts.role} (Provisioner, Verifier & Lead only).`,
        );
      }
      if (opts.role === "provisioner") {
        throw new Error(
          `Access denied: provisioner may only access /audit/verified/_env/ (claim verification directories are physically hidden).`,
        );
      }
      if (opts.role === "lead") return;
      if ((opts.role === "adversary" || opts.role === "verifier") && safeClaimDir) {
        if (isWithin(real, safeClaimDir)) return;
      }
      throw new Error(`Access denied: ${opts.role} cannot read outside its assigned verified/ directory.`);
    }

    // Everything else inside /audit (events.jsonl, run-meta.json, REPORT.md) is blocked for child agents
    if (opts.role !== "lead") {
      throw new Error(
        `Access denied: "${rawPath}" is outside allowed blackboard zones for ${opts.role} (events.jsonl/logs/run-meta are isolated).`,
      );
    }
  };

  const assertReadable = async (rawPath: string, isSearchRoot = false): Promise<string> => {
    const mapped = resolveVirtualPath(rawPath);
    const real = await fs.realpath(mapped);

    if (isWithin(real, auditReal)) {
      assertAuditReadable(real, rawPath, isSearchRoot);
      return real;
    }

    const allowed =
      isWithin(real, repoReal) ||
      skillReals.some((sr) => isWithin(real, sr)) ||
      extraRoEntries.some((er) => isWithin(real, er.realPath)) ||
      (verifierWorkReal ? isWithin(real, verifierWorkReal) : false);

    if (!allowed) {
      throw new Error(
        `Security boundary violation: path "${toVirtualDisplay(rawPath)}" resolves outside allowed sandbox roots (${toVirtualDisplay(real)}).`,
      );
    }

    if (isWithin(real, repoReal)) {
      opts.onFileTouched?.(real);
    }
    return real;
  };

  const assertSearchRootSafe = async (rawPath: string): Promise<string> => {
    return assertReadable(rawPath, true);
  };

  const assertWritable = async (
    rawPath: string,
    isEdit: boolean,
  ): Promise<{ real: string; zone: "fact" | "claim" | "note" | "verified" | "env_note" | "work" }> => {
    const mapped = resolveVirtualPath(rawPath);
    const canonical = await resolveCanonicalPath(mapped);

    if (isWithin(canonical, repoReal)) {
      throw new Error(
        `Security boundary violation: target repository /repo is strictly read-only (${toVirtualDisplay(rawPath)}).`,
      );
    }

    if (extraRoEntries.some((er) => isWithin(canonical, er.realPath))) {
      throw new Error(
        `Security boundary violation: external auxiliary mount is strictly read-only (${toVirtualDisplay(rawPath)}).`,
      );
    }

    if (verifierWorkReal && isWithin(canonical, verifierWorkReal)) {
      return { real: canonical, zone: "work" };
    }

    if (!isWithin(canonical, auditReal)) {
      throw new Error(
        `Security boundary violation: write target "${toVirtualDisplay(rawPath)}" resolves outside /audit (${toVirtualDisplay(canonical)}).`,
      );
    }

    if (isWithin(canonical, factsReal) && canonical !== factsReal) {
      if (!opts.allowFactWrite) {
        throw new Error(`Access denied: role "${opts.role}" cannot write to /audit/facts/.`);
      }
      const base = path.basename(canonical);
      if (base === ".index.json" || base.startsWith(".")) {
        throw new Error("Blackboard invariant: cannot write directly to hidden or engine index files under /audit/facts/.");
      }
      if (path.dirname(canonical) !== factsReal || !base.endsWith(".md")) {
        throw new Error(
          `Blackboard invariant: /audit/facts/ accepts only top-level Markdown files (*.md), rejected "${path.relative(factsReal, canonical)}".`,
        );
      }
      if (isEdit) {
        throw new Error("Blackboard invariant: /audit/facts/ is append-only; write a new fact file instead of editing.");
      }
      try {
        await fs.access(canonical);
        throw new Error(
          `Blackboard invariant: /audit/facts/ is append-only and "${base}" already exists.`,
        );
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Blackboard invariant:")) throw err;
      }
      return { real: canonical, zone: "fact" };
    }

    if (isWithin(canonical, claimsReal) && canonical !== claimsReal) {
      if (!opts.allowClaimWrite) {
        throw new Error(`Access denied: role "${opts.role}" cannot write to /audit/claims/.`);
      }
      const base = path.basename(canonical);
      if (base === ".index.json" || base.startsWith(".")) {
        throw new Error("Blackboard invariant: cannot write directly to hidden or engine index files under /audit/claims/.");
      }
      if (path.dirname(canonical) !== claimsReal || !base.endsWith(".md")) {
        throw new Error(
          `Blackboard invariant: /audit/claims/ accepts only top-level Markdown claim files (*.md), rejected "${path.relative(claimsReal, canonical)}". Investigators submit Markdown claims only and must not write PoC/repro scripts into /audit/claims/ (Verifier writes PoC scripts under /audit/verified/<CLAIM_ID>/).`,
        );
      }
      if (isEdit) {
        throw new Error("Blackboard invariant: /audit/claims/ is immutable once written.");
      }
      try {
        await fs.access(canonical);
        throw new Error(
          `Blackboard invariant: /audit/claims/ is immutable and "${base}" already exists.`,
        );
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Blackboard invariant:")) throw err;
      }
      const verMatch = base.match(/\.v(\d+)\.md$/i);
      if (verMatch && Number(verMatch[1]) > 2) {
        throw new Error(`Blackboard invariant: claim resubmission capped at v2 (${base}).`);
      }
      return { real: canonical, zone: "claim" };
    }

    if (isWithin(canonical, notesReal) && canonical !== notesReal) {
      if (opts.hideNotesDir) {
        throw new Error(`Access denied: /audit/notes/ is physically hidden from ${opts.role}.`);
      }
      const allowedFile = opts.allowedNoteAgentId
        ? path.join(notesReal, `${sanitizePathSegment(opts.allowedNoteAgentId)}.md`)
        : path.join(notesReal, "lead.md");
      if (canonical !== allowedFile) {
        throw new Error(
          `Blackboard invariant: ${opts.agentId} may only write to its own private note (${path.relative(auditReal, allowedFile)}).`,
        );
      }
      return { real: canonical, zone: "note" };
    }

    if (isWithin(canonical, envNotesReal) && canonical !== envNotesReal) {
      if (!opts.allowEnvNotesWrite) {
        throw new Error(`Access denied: role "${opts.role}" cannot write to /audit/verified/_env/.`);
      }
      const base = path.basename(canonical);
      if (base === "_snapshots.md" || base === "_runtimes.json" || base === "_runtimes.md" || base.startsWith(".")) {
        throw new Error(`Blackboard invariant: "${base}" is engine-maintained and read-only.`);
      }
      if (opts.role === "provisioner") {
        // Provisioner owns profile subdirectories under /audit/verified/_env/<profile>/... (e.g. boot.sh, README.md, seed configs)
        // and may edit/overwrite them while iterating until `env_verify_boot` passes.
        const relFromEnv = path.relative(envNotesReal, canonical);
        const firstSeg = relFromEnv.split(path.sep)[0] ?? "";
        if (path.dirname(canonical) === envNotesReal || !firstSeg || firstSeg.startsWith(".") || firstSeg.startsWith("_")) {
          throw new Error(
            "Blackboard invariant: provisioner artifacts must live inside a profile directory `/audit/verified/_env/<profile>/` (e.g. `/audit/verified/_env/default/boot.sh`).",
          );
        }
        return { real: canonical, zone: "env_note" };
      }
      if (path.dirname(canonical) !== envNotesReal) {
        throw new Error("Blackboard invariant: verifier environment notes must be flat Markdown files directly under /audit/verified/_env/ (cannot modify provisioner runtime profile files).");
      }
      const requiredPrefix = `${sanitizePathSegment(opts.agentId)}-`;
      if (!base.startsWith(requiredPrefix) || !base.endsWith(".md")) {
        throw new Error(
          `Blackboard invariant: environment notes must be named "${requiredPrefix}<topic>.md" inside /audit/verified/_env/ to prevent concurrent overwrites.`,
        );
      }
      if (isEdit) {
        throw new Error(
          "Blackboard invariant: /audit/verified/_env/ notes are append-only; write a new note file instead of editing.",
        );
      }
      try {
        await fs.access(canonical);
        throw new Error(
          `Blackboard invariant: /audit/verified/_env/${base} already exists (append-only).`,
        );
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Blackboard invariant:")) throw err;
      }
      return { real: canonical, zone: "env_note" };
    }

    if (isWithin(canonical, verifiedReal) && canonical !== verifiedReal) {
      if (!opts.allowVerifiedWrite) {
        throw new Error(`Access denied: role "${opts.role}" cannot write to /audit/verified/.`);
      }
      if (safeClaimDir && !isWithin(canonical, safeClaimDir)) {
        throw new Error(
          `Access denied: ${opts.role} may only write inside verified/${sanitizePathSegment(effectiveClaimId!)}/.`,
        );
      }
      return { real: canonical, zone: "verified" };
    }

    throw new Error(
      `Blackboard invariant: writes are only permitted inside allowed /audit zones (facts/, claims/, notes/<self>.md, verified/). Rejected: ${rawPath}`,
    );
  };

  const readOps: ReadOperations = {
    async access(absolutePath: string): Promise<void> {
      const real = await assertReadable(absolutePath, false);
      await fs.access(real);
    },
    async readFile(absolutePath: string): Promise<Buffer> {
      const real = await assertReadable(absolutePath, false);
      return fs.readFile(real);
    },
  };

  const grepOps: GrepOperations = {
    async isDirectory(absolutePath: string): Promise<boolean> {
      const real = await assertReadable(absolutePath, true);
      const stat = await fs.stat(real);
      return stat.isDirectory();
    },
    async readFile(absolutePath: string): Promise<string> {
      const real = await assertReadable(absolutePath, false);
      return fs.readFile(real, "utf8");
    },
  };

  const findOps: FindOperations = {
    async exists(absolutePath: string): Promise<boolean> {
      try {
        const real = await assertReadable(absolutePath, true);
        await fs.access(real);
        return true;
      } catch {
        return false;
      }
    },
    async glob(pattern: string, cwd: string, options: { ignore?: string[]; limit: number }): Promise<string[]> {
      const realCwd = await assertReadable(cwd, true);
      const ignoreList = options.ignore ?? [];
      // P1-9 FIX: Pi's `createFindToolDefinition` expects ABSOLUTE paths from `FindOperations.glob`!
      try {
        const args = ["--glob", "--max-results", String(options.limit)];
        for (const ign of ignoreList) {
          args.push("--exclude", ign);
        }
        // `--` prevents patterns starting with `-` from being parsed as fd flags
        args.push("--", pattern);
        const { stdout } = await execFileAsync("fd", args, { cwd: realCwd, timeout: 60000 });
        const rawLines = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const safeResults: string[] = [];
        for (const rel of rawLines) {
          const absMatch = path.isAbsolute(rel) ? rel : path.join(realCwd, rel);
          try {
            const realMatch = await assertReadable(absMatch, false);
            safeResults.push(realMatch);
          } catch {
            // Filter out blocked notes/ or escaping symlinks
          }
        }
        return safeResults;
      } catch {
        return walkMatchFiles(realCwd, pattern, ignoreList, options.limit, (p) =>
          assertReadable(p, false),
        );
      }
    },
  };

  const lastWriteReceipts = new Map<string, string>();

  const writeOps: WriteOperations = {
    async mkdir(dir: string): Promise<void> {
      const mapped = resolveVirtualPath(dir);
      const canonical = await resolveCanonicalPath(mapped);
      const allowedParent =
        (opts.allowFactWrite && isWithin(canonical, factsReal)) ||
        (opts.allowClaimWrite && isWithin(canonical, claimsReal)) ||
        (!opts.hideNotesDir && isWithin(canonical, notesReal)) ||
        (opts.allowEnvNotesWrite && isWithin(canonical, envNotesReal)) ||
        (opts.allowVerifiedWrite &&
          (safeClaimDir ? isWithin(canonical, safeClaimDir) : isWithin(canonical, verifiedReal))) ||
        (verifierWorkReal ? isWithin(canonical, verifierWorkReal) : false);
      if (!allowedParent) {
        throw new Error(
          `Security boundary violation: cannot mkdir outside permitted write zones (${toVirtualDisplay(dir)}).`,
        );
      }
      await fs.mkdir(canonical, { recursive: true });
    },
    async writeFile(absolutePath: string, content: string): Promise<void> {
      const { real, zone } = await assertWritable(absolutePath, false);
      await fs.mkdir(path.dirname(real), { recursive: true });
      let lastWriteReceipt: string | undefined;
      await fs.writeFile(real, content, "utf8");
      if (zone !== "work") {
        const r = await opts.onBlackboardWrite?.(zone, path.relative(auditReal, real));
        if (typeof r === "string" && r.trim()) lastWriteReceipt = r.trim();
      }
      if (lastWriteReceipt) {
        lastWriteReceipts.set(real, lastWriteReceipt);
        lastWriteReceipts.set(path.resolve(absolutePath), lastWriteReceipt);
      }
    },
  };

  const editOps: EditOperations = {
    async access(absolutePath: string): Promise<void> {
      const { real } = await assertWritable(absolutePath, true);
      await fs.access(real);
    },
    async readFile(absolutePath: string): Promise<Buffer> {
      const { real } = await assertWritable(absolutePath, true);
      return fs.readFile(real);
    },
    async writeFile(absolutePath: string, content: string): Promise<void> {
      const { real, zone } = await assertWritable(absolutePath, true);
      let lastWriteReceipt: string | undefined;
      await fs.writeFile(real, content, "utf8");
      if (zone !== "work") {
        const r = await opts.onBlackboardWrite?.(zone, path.relative(auditReal, real));
        if (typeof r === "string" && r.trim()) lastWriteReceipt = r.trim();
      }
      if (lastWriteReceipt) {
        lastWriteReceipts.set(real, lastWriteReceipt);
        lastWriteReceipts.set(path.resolve(absolutePath), lastWriteReceipt);
      }
    },
  };

  let bashSeq = 0;
  const bashOps: BashOperations = {
    async exec(command, cwd, execOpts) {
      bashSeq += 1;
      const logFile = path.join(logsReal, `bash-${opts.agentId}-${String(bashSeq).padStart(3, "0")}.log`);
      const chunks: Buffer[] = [];
      const startedAtMs = Date.now();
      let exitCodeLogged: number | null | undefined;
      let errLogged: string | undefined;
      const teeOnData = (chunk: Buffer) => {
        chunks.push(chunk);
        execOpts.onData(chunk);
      };

      try {
        if (opts.sandboxMode === "docker") {
          if (!opts.dockerRuntime) {
            throw new Error("DockerVerifierRuntime not configured for Verifier bash execution.");
          }
          const res = await opts.dockerRuntime.execVerifierCommand({
            claimId: effectiveClaimId ?? opts.agentId,
            agentId: opts.agentId,
            command,
            timeoutSec: execOpts.timeout,
            signal: execOpts.signal,
            onData: teeOnData,
          });
          exitCodeLogged = res.exitCode;
          return res;
        }

        if (!opts.staticSandbox) {
          throw new Error("StaticSandboxRunner not configured for static role bash execution.");
        }
        const res = await opts.staticSandbox.exec({
          command,
          cwd: resolveVirtualPath(cwd),
          timeoutSec: execOpts.timeout,
          signal: execOpts.signal,
          onData: teeOnData,
        });
        exitCodeLogged = res.exitCode;
        return res;
      } catch (err) {
        errLogged = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        const combined = Buffer.concat(chunks).toString("utf8");
        const durationMs = Date.now() - startedAtMs;
        // Lossless persistence: write a log even on zero-output timeout, abort, or sandbox infra error!
        if (combined.length > 0 || errLogged !== undefined || (exitCodeLogged !== undefined && exitCodeLogged !== 0)) {
          const metaLines = [
            `$ ${command}`,
            `# duration_ms=${durationMs} exit_code=${exitCodeLogged ?? "n/a"}${errLogged ? ` error=${errLogged.replace(/\r?\n/g, " ")}` : ""}`,
            "",
            combined || "(no output)",
          ];
          await fs.writeFile(logFile, metaLines.join("\n"), "utf8").catch(() => {});
        }
      }
    },
  };

  return {
    read: readOps,
    grep: grepOps,
    find: findOps,
    write: writeOps,
    edit: editOps,
    bash: bashOps,
    consumeWriteReceipt: (mappedPath: string): string | undefined => {
      const resolved = path.resolve(mappedPath);
      const val = lastWriteReceipts.get(resolved);
      if (val !== undefined) lastWriteReceipts.delete(resolved);
      return val;
    },
    resolveVirtualPath,
    assertSearchRootSafe,
    toVirtualDisplay,
  };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "::DOUBLE_STAR::")
    .replace(/\*/g, "[^/]*")
    .replace(/::DOUBLE_STAR::/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`(^|/)${escaped}$`);
}

async function walkMatchFiles(
  root: string,
  pattern: string,
  ignore: string[],
  limit: number,
  assertReadable: (p: string) => Promise<string>,
): Promise<string[]> {
  const regex = globToRegExp(pattern);
  const ignoredSet = new Set([".git", "node_modules", ...ignore]);
  const results: string[] = [];

  async function walk(dir: string): Promise<void> {
    if (results.length >= limit) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= limit) return;
      if (ignoredSet.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (entry.isDirectory()) {
        try {
          await assertReadable(full);
          await walk(full);
        } catch {
          // skip blocked dirs
        }
      } else if (regex.test(rel) || regex.test(entry.name)) {
        try {
          const realMatch = await assertReadable(full);
          results.push(realMatch);
        } catch {
          // skip blocked files
        }
      }
    }
  }

  await walk(root);
  return results;
}
