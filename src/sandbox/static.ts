import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RoleName } from "../types.js";
import { sanitizePathSegment } from "./docker.js";

const execFileAsync = promisify(execFile);

export type StaticSandboxBackend = "bwrap" | "docker" | "unsafe-host";

export interface StaticSandboxPolicy {
  agentId?: string;
  role: RoleName;
  repoPath: string;
  auditDir: string;
  hideNotesDir: boolean;
  allowedNoteAgentId?: string;
  targetClaimId?: string;
  targetClaimRelPath?: string;
  allowFactWrite: boolean;
  allowClaimWrite: boolean;
  allowVerifiedWrite: boolean;
  extraReadOnlyPaths?: string[];
  extraRoMounts?: Array<{ hostReal: string; containerPath: string }>;
  skillMounts?: Array<{ slug: string; hostDir: string }>;
  preferredMode?: "auto" | "bwrap" | "docker";
  unsafeHostBash?: boolean;
}

export interface StaticExecOptions {
  command: string;
  cwd: string;
  timeoutSec?: number;
  signal?: AbortSignal;
  onData?: (chunk: Buffer) => void;
}

const SAFE_SANDBOX_ENV: Record<string, string> = {
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  HOME: "/tmp",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  TERM: "dumb",
};

let cachedBackend: "bwrap" | "docker" | "none" | null = null;

function sanitizeCasePreservingSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64) || "item";
}

export async function detectStaticSandboxBackend(
  preferredMode: "auto" | "bwrap" | "docker" = "auto",
  forceRefresh = false,
): Promise<"bwrap" | "docker" | "none"> {
  if (!forceRefresh && preferredMode === "auto" && cachedBackend !== null) {
    return cachedBackend;
  }

  const checkBwrap = async (): Promise<boolean> => {
    try {
      await execFileAsync(
        "bwrap",
        ["--ro-bind", "/", "/", "--unshare-net", "--clearenv", "/bin/true"],
        { timeout: 5000 },
      );
      return true;
    } catch {
      return false;
    }
  };

  const checkDocker = async (): Promise<boolean> => {
    try {
      await execFileAsync("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  };

  if (preferredMode === "bwrap") {
    return (await checkBwrap()) ? "bwrap" : "none";
  }
  if (preferredMode === "docker") {
    return (await checkDocker()) ? "docker" : "none";
  }

  const bwrapOk = await checkBwrap();
  if (bwrapOk) {
    cachedBackend = "bwrap";
    return "bwrap";
  }
  const dockerOk = await checkDocker();
  cachedBackend = dockerOk ? "docker" : "none";
  return cachedBackend;
}

export function clearStaticSandboxCache(): void {
  cachedBackend = null;
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }, 800).unref();
}

/**
 * Static Sandbox Runner for Lead / Investigator / Adversary:
 * - Primary: Linux bubblewrap (`bwrap`) with `--unshare-net`, `--clearenv`, read-only `/repo`,
 *   per-role ALLOWLISTED `/audit` mounts (NEVER mounts `/audit` root, `events.jsonl`, `logs/`,
 *   `run-meta.json`, or `.index.json`!), and ALL blackboard zones (`facts/`, `claims/`, `verified/`)
 *   mounted strictly READ-ONLY inside `bash` so immutable invariants can never be bypassed via shell.
 * - Fallback: Offline read-only Docker container (`--network none`, `--user uid:gid`) with matching allowlist.
 * - NEVER silently falls back to unguarded host bash; requires explicit `unsafeHostBash: true`.
 */
export class StaticSandboxRunner {
  private readonly policy: StaticSandboxPolicy;
  private resolvedBackend: StaticSandboxBackend | null = null;
  private longLivedDockerContainerId: string | null = null;
  private emptyMaskDir: string | null = null;

  constructor(policy: StaticSandboxPolicy) {
    this.policy = policy;
  }

  async resolveBackend(): Promise<StaticSandboxBackend> {
    if (this.resolvedBackend) return this.resolvedBackend;
    const detected = await detectStaticSandboxBackend(this.policy.preferredMode ?? "auto");
    if (detected === "bwrap" || detected === "docker") {
      this.resolvedBackend = detected;
      return detected;
    }
    if (this.policy.unsafeHostBash) {
      this.resolvedBackend = "unsafe-host";
      return "unsafe-host";
    }
    throw new Error(
      "Neither bubblewrap (`bwrap`) nor Docker is available for static sandboxing. " +
        "Flint refuses to silently fall back to unguarded host bash. " +
        "Install `bubblewrap`, start Docker, or pass `--unsafe-host-bash` explicitly.",
    );
  }

  private async ensureMaskDir(): Promise<string> {
    if (!this.emptyMaskDir) {
      this.emptyMaskDir = await fs.mkdtemp(path.join(os.tmpdir(), "flint-mask-"));
    }
    return this.emptyMaskDir;
  }

  private async buildBwrapArgs(command: string, requestedCwd: string): Promise<string[]> {
    const repoReal = await fs.realpath(this.policy.repoPath);
    const auditReal = await fs.realpath(this.policy.auditDir);
    const maskDir = await this.ensureMaskDir();

    const factsDir = path.join(auditReal, "facts");
    const claimsDir = path.join(auditReal, "claims");
    const notesDir = path.join(auditReal, "notes");
    const verifiedDir = path.join(auditReal, "verified");
    await Promise.all([
      fs.mkdir(factsDir, { recursive: true }),
      fs.mkdir(claimsDir, { recursive: true }),
      fs.mkdir(notesDir, { recursive: true }),
      fs.mkdir(verifiedDir, { recursive: true }),
    ]);

    const args: string[] = [
      "--die-with-parent",
      "--unshare-net",
      "--unshare-pid",
      "--new-session",
      "--clearenv",
    ];

    for (const [k, v] of Object.entries(SAFE_SANDBOX_ENV)) {
      args.push("--setenv", k, v);
    }

    // Minimal read-only OS system dirs
    for (const sysDir of ["/usr", "/bin", "/lib", "/lib64", "/etc/alternatives", "/etc/ssl"]) {
      try {
        await fs.access(sysDir);
        args.push("--ro-bind", sysDir, sysDir);
      } catch {
        // Optional system directory
      }
    }
    args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");

    for (const extra of this.policy.extraReadOnlyPaths ?? []) {
      try {
        const realExtra = await fs.realpath(extra);
        args.push("--ro-bind", realExtra, realExtra);
      } catch {
        // Ignore missing optional path
      }
    }

    if (this.policy.extraRoMounts && this.policy.extraRoMounts.length > 0) {
      args.push("--tmpfs", "/env");
      for (const em of this.policy.extraRoMounts) {
        const normTarget = path.posix.normalize(em.containerPath);
        if (!normTarget.startsWith("/env/")) continue;
        try {
          const realMount = await fs.realpath(em.hostReal);
          args.push("--ro-bind", realMount, normTarget);
        } catch {
          // Ignore missing optional mount
        }
      }
    }

    if (this.policy.skillMounts && this.policy.skillMounts.length > 0) {
      args.push("--tmpfs", "/skills");
      for (const sm of this.policy.skillMounts) {
        try {
          const realSkill = await fs.realpath(sm.hostDir);
          args.push("--ro-bind", realSkill, `/skills/${sanitizeCasePreservingSegment(sm.slug)}`);
        } catch {
          // Ignore missing optional skill dir
        }
      }
    }

    // Unified Virtual Mount Namespace:
    // Mount ONLY virtual `/repo` (read-only) and `/audit` (per-role allowlisted zones).
    // NEVER mount host absolute repo/audit paths into bwrap so the agent perceives only the virtual workspace!
    args.push("--ro-bind", repoReal, "/repo");

    // P0-6 & P0-7: NEVER mount host `/audit` root (blocks events.jsonl, logs/, run-meta.json, .index.json).
    // Instead create a clean empty tmpfs shell at `/audit` and mount ONLY allowlisted ro zones!
    const auditRoots = ["/audit"];
    args.push("--tmpfs", "/audit");

    const mountRoZone = (hostPath: string, relZone: string) => {
      for (const root of auditRoots) {
        args.push("--ro-bind", hostPath, path.join(root, relZone));
      }
    };

    // facts/ is readable (strictly RO in bash; mask internal .index.json just like claims/.index.json!)
    mountRoZone(factsDir, "facts");
    const emptyIdx = path.join(maskDir, ".empty-index");
    await fs.writeFile(emptyIdx, "", "utf8");
    const hostFactsIdx = path.join(factsDir, ".index.json");
    try {
      await fs.access(hostFactsIdx);
      for (const root of auditRoots) {
        args.push("--ro-bind", emptyIdx, path.join(root, "facts", ".index.json"));
      }
    } catch {
      // facts index not created yet
    }

    // claims/: Lead & Investigator see claims/ RO (with .index.json masked); Adversary sees ONLY its target claim file;
    // Provisioner is 100% blind to claims/ (vulnerability-blind runtime provisioning)!
    if (this.policy.role === "provisioner") {
      // Do NOT mount /audit/claims at all
    } else if (this.policy.role === "adversary") {
      if (this.policy.targetClaimRelPath) {
        const targetHost = path.resolve(auditReal, this.policy.targetClaimRelPath);
        try {
          const targetReal = await fs.realpath(targetHost);
          if (targetReal.startsWith(claimsDir + path.sep)) {
            mountRoZone(targetReal, this.policy.targetClaimRelPath);
          }
        } catch {
          // target claim not yet on disk
        }
      }
    } else {
      // Mount individual claim markdown files (not .index.json) or mount claimsDir RO and mask .index.json
      mountRoZone(claimsDir, "claims");
      const hostIdx = path.join(claimsDir, ".index.json");
      try {
        await fs.access(hostIdx);
        for (const root of auditRoots) {
          args.push("--ro-bind", emptyIdx, path.join(root, "claims", ".index.json"));
        }
      } catch {
        // index doesn't exist yet
      }
    }

    // verified/: Lead sees verified/ RO; Provisioner sees ONLY verified/_env/ RO; Adversary sees ONLY verified/<targetClaimId>/ RO!
    if (this.policy.role === "lead") {
      mountRoZone(verifiedDir, "verified");
    } else if (this.policy.role === "provisioner") {
      const envDir = path.join(verifiedDir, "_env");
      await fs.mkdir(envDir, { recursive: true });
      mountRoZone(envDir, path.join("verified", "_env"));
    } else if (this.policy.role === "adversary" && this.policy.targetClaimId) {
      const claimVerDir = path.join(verifiedDir, sanitizeCasePreservingSegment(this.policy.targetClaimId));
      await fs.mkdir(claimVerDir, { recursive: true });
      mountRoZone(claimVerDir, path.join("verified", sanitizeCasePreservingSegment(this.policy.targetClaimId)));
    }

    // logs/compact/<self>: when this agent has pre-compaction archives on disk, mount ONLY its own directory RO!
    if (this.policy.role === "lead") {
      const compactRoot = path.join(auditReal, "logs", "compact");
      try {
        await fs.access(compactRoot);
        mountRoZone(compactRoot, path.join("logs", "compact"));
      } catch {
        // no compaction archives yet
      }
    } else if (this.policy.agentId) {
      const safeAgent = sanitizePathSegment(this.policy.agentId);
      const ownCompactDir = path.join(auditReal, "logs", "compact", safeAgent);
      try {
        await fs.access(ownCompactDir);
        mountRoZone(ownCompactDir, path.join("logs", "compact", safeAgent));
      } catch {
        // no compaction archives yet for this agent
      }
    }

    // notes/: P0-4 FIX — prepare writable empty directory or pre-created mountpoint inside maskDir!
    const emptyNotesDir = path.join(maskDir, "empty-notes");
    await fs.mkdir(emptyNotesDir, { recursive: true });

    if (this.policy.hideNotesDir) {
      // Physically empty read-only directory (Adversary & fresh-round see 0 files!)
      mountRoZone(emptyNotesDir, "notes");
    } else if (this.policy.allowedNoteAgentId) {
      // Investigator: pre-create placeholder file in a dedicated per-agent mask dir so `--bind` mountpoint exists!
      const safeAgent = sanitizeCasePreservingSegment(this.policy.allowedNoteAgentId);
      const agentMaskDir = path.join(maskDir, `notes-${safeAgent}`);
      await fs.mkdir(agentMaskDir, { recursive: true });
      const placeholder = path.join(agentMaskDir, `${safeAgent}.md`);
      await fs.writeFile(placeholder, "", "utf8");

      const privateNote = path.join(notesDir, `${safeAgent}.md`);
      try {
        await fs.access(privateNote);
      } catch {
        await fs.writeFile(privateNote, "", "utf8");
      }
      for (const root of auditRoots) {
        args.push("--ro-bind", agentMaskDir, path.join(root, "notes"));
        args.push("--bind", privateNote, path.join(root, "notes", `${safeAgent}.md`));
      }
    } else {
      // Lead: read all current-round notes RO, write only own lead.md
      const leadNote = path.join(notesDir, "lead.md");
      try {
        await fs.access(leadNote);
      } catch {
        await fs.writeFile(leadNote, "", "utf8");
      }
      mountRoZone(notesDir, "notes");
      for (const root of auditRoots) {
        args.push("--bind", leadNote, path.join(root, "notes", "lead.md"));
      }
    }

    // Safe virtual working directory strictly inside `/repo`
    let targetCwd = "/repo";
    if (requestedCwd) {
      const trimmed = requestedCwd.trim();
      if (trimmed === "/repo" || trimmed.startsWith("/repo/")) {
        const norm = path.posix.normalize(trimmed);
        if (norm === "/repo" || norm.startsWith("/repo/")) {
          targetCwd = norm;
        }
      } else {
        try {
          const realReq = await fs.realpath(trimmed);
          if (realReq === repoReal) {
            targetCwd = "/repo";
          } else if (realReq.startsWith(repoReal + path.sep)) {
            const rel = path.relative(repoReal, realReq).replace(/\\/g, "/");
            targetCwd = path.posix.join("/repo", rel);
          }
        } catch {
          targetCwd = "/repo";
        }
      }
    }

    args.push("--chdir", targetCwd, "/bin/sh", "-c", command);
    return args;
  }

  private async ensureDockerStaticContainer(): Promise<string> {
    if (this.longLivedDockerContainerId) return this.longLivedDockerContainerId;
    const repoReal = await fs.realpath(this.policy.repoPath);
    const auditReal = await fs.realpath(this.policy.auditDir);
    const maskDir = await this.ensureMaskDir();
    const emptyNotesDir = path.join(maskDir, "empty-notes");
    await Promise.all([
      fs.mkdir(emptyNotesDir, { recursive: true }),
      fs.mkdir(path.join(auditReal, "facts"), { recursive: true }),
      fs.mkdir(path.join(auditReal, "claims"), { recursive: true }),
      fs.mkdir(path.join(auditReal, "notes"), { recursive: true }),
      fs.mkdir(path.join(auditReal, "verified"), { recursive: true }),
    ]);

    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;

    // P0-6, P0-7, P2-5: Mount ONLY allowlisted RO zones (never raw /audit root!), run as uid:gid, enforce per-agent notes!
    const args = [
      "run",
      "-d",
      "--rm",
      "--user",
      `${uid}:${gid}`,
      "--network",
      "none",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--memory=4g",
      "--pids-limit=512",
      "--tmpfs",
      "/audit:ro,size=16m",
      "-v",
      `${repoReal}:/repo:ro`,
      "-v",
      `${path.join(auditReal, "facts")}:/audit/facts:ro`,
    ];

    if (this.policy.extraRoMounts && this.policy.extraRoMounts.length > 0) {
      for (const em of this.policy.extraRoMounts) {
        const normTarget = path.posix.normalize(em.containerPath);
        if (!normTarget.startsWith("/env/")) continue;
        try {
          const realMount = await fs.realpath(em.hostReal);
          args.push("-v", `${realMount}:${normTarget}:ro`);
        } catch {
          // Ignore missing optional mount
        }
      }
    }

    if (this.policy.skillMounts && this.policy.skillMounts.length > 0) {
      for (const sm of this.policy.skillMounts) {
        try {
          const realSkill = await fs.realpath(sm.hostDir);
          args.push("-v", `${realSkill}:/skills/${sanitizeCasePreservingSegment(sm.slug)}:ro`);
        } catch {
          // Ignore missing optional skill dir
        }
      }
    }

    const emptyIdx = path.join(maskDir, ".empty-index");
    await fs.writeFile(emptyIdx, "", "utf8");
    const hostFactsIdx = path.join(auditReal, "facts", ".index.json");
    try {
      await fs.access(hostFactsIdx);
      args.push("-v", `${emptyIdx}:/audit/facts/.index.json:ro`);
    } catch {
      // ignore if missing
    }

    if (this.policy.role === "provisioner") {
      const envDir = path.join(auditReal, "verified", "_env");
      await fs.mkdir(envDir, { recursive: true });
      args.push("-v", `${envDir}:/audit/verified/_env:ro`);
      args.push("-v", `${emptyNotesDir}:/audit/notes:ro`);
    } else if (this.policy.role === "adversary") {
      if (this.policy.targetClaimRelPath) {
        const targetHost = path.resolve(auditReal, this.policy.targetClaimRelPath);
        try {
          const targetReal = await fs.realpath(targetHost);
          args.push("-v", `${targetReal}:/audit/${this.policy.targetClaimRelPath}:ro`);
        } catch {
          // ignore if missing
        }
      }
      if (this.policy.targetClaimId) {
        const safeClaim = sanitizeCasePreservingSegment(this.policy.targetClaimId);
        const claimVerDir = path.join(auditReal, "verified", safeClaim);
        await fs.mkdir(claimVerDir, { recursive: true });
        args.push("-v", `${claimVerDir}:/audit/verified/${safeClaim}:ro`);
      }
      args.push("-v", `${emptyNotesDir}:/audit/notes:ro`);
    } else {
      args.push("-v", `${path.join(auditReal, "claims")}:/audit/claims:ro`);
      if (this.policy.role === "lead") {
        args.push("-v", `${path.join(auditReal, "verified")}:/audit/verified:ro`);
      }
      if (this.policy.hideNotesDir) {
        args.push("-v", `${emptyNotesDir}:/audit/notes:ro`);
      } else if (this.policy.allowedNoteAgentId) {
        const safeAgent = sanitizeCasePreservingSegment(this.policy.allowedNoteAgentId);
        const agentMaskDir = path.join(maskDir, `docker-notes-${safeAgent}`);
        await fs.mkdir(agentMaskDir, { recursive: true });
        await fs.writeFile(path.join(agentMaskDir, `${safeAgent}.md`), "", "utf8");
        const privateNote = path.join(auditReal, "notes", `${safeAgent}.md`);
        try {
          await fs.access(privateNote);
        } catch {
          await fs.writeFile(privateNote, "", "utf8");
        }
        args.push("-v", `${agentMaskDir}:/audit/notes:ro`);
        args.push("-v", `${privateNote}:/audit/notes/${safeAgent}.md:rw`);
      } else {
        args.push("-v", `${path.join(auditReal, "notes")}:/audit/notes:ro`);
      }
    }

    args.push("-w", "/repo", "alpine:3.20", "sleep", "infinity");
    const { stdout } = await execFileAsync("docker", args, { timeout: 30000 });
    this.longLivedDockerContainerId = stdout.trim();
    return this.longLivedDockerContainerId;
  }

  async exec(opts: StaticExecOptions): Promise<{ exitCode: number | null }> {
    const backend = await this.resolveBackend();

    if (backend === "bwrap") {
      const bwrapArgs = await this.buildBwrapArgs(opts.command, opts.cwd);
      // P0-1 FIX: Pass SAFE_SANDBOX_ENV to `bwrap` itself so PID 1 (`/proc/1/environ` inside `--unshare-pid`)
      // NEVER inherits host `process.env` (API keys, proxy credentials, host paths)!
      return this.spawnControlled("bwrap", bwrapArgs, {
        env: SAFE_SANDBOX_ENV,
        timeoutSec: opts.timeoutSec,
        signal: opts.signal,
        onData: opts.onData,
      });
    }

    if (backend === "docker") {
      const containerId = await this.ensureDockerStaticContainer();
      const execToken = crypto.randomUUID();
      return this.spawnControlled(
        "docker",
        [
          "exec",
          "-i",
          "-w",
          "/repo",
          "-e",
          `FLINT_EXEC_TOKEN=${execToken}`,
          containerId,
          "/bin/sh",
          "-c",
          opts.command,
        ],
        {
          timeoutSec: opts.timeoutSec,
          signal: opts.signal,
          onData: opts.onData,
          onAbortCleanup: () => {
            void this.terminateDockerExec(containerId, execToken);
          },
        },
      );
    }

    return this.spawnControlled("/bin/sh", ["-c", opts.command], {
      cwd: this.policy.repoPath,
      env: SAFE_SANDBOX_ENV,
      timeoutSec: opts.timeoutSec,
      signal: opts.signal,
      onData: opts.onData,
    });
  }

  /**
   * Precisely kill any orphaned processes spawned inside the long-lived static Docker container
   * by a cancelled/timed-out `docker exec` invocation, preserving the container itself.
   */
  private async terminateDockerExec(containerId: string, execToken: string): Promise<void> {
    if (!containerId || !execToken) return;
    const script =
      'for p in /proc/[0-9]*; do [ -r "$p/environ" ] || continue; ' +
      'if tr "\\0" "\\n" < "$p/environ" 2>/dev/null | grep -qxF "FLINT_EXEC_TOKEN=$1"; then ' +
      'pid="${p#/proc/}"; [ "$pid" != "$$" ] && kill -KILL "$pid" 2>/dev/null || true; fi; done';
    await execFileAsync(
      "docker",
      ["exec", containerId, "/bin/sh", "-c", script, "_", execToken],
      { timeout: 5000 },
    ).catch(() => {});
  }

  private spawnControlled(
    bin: string,
    args: string[],
    opts: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      timeoutSec?: number;
      signal?: AbortSignal;
      onData?: (chunk: Buffer) => void;
      onAbortCleanup?: () => void;
    },
  ): Promise<{ exitCode: number | null }> {
    return new Promise((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }

      const child = spawn(bin, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let timedOut = false;
      const stopExecution = () => {
        killProcessTree(child.pid);
        opts.onAbortCleanup?.();
      };
      const onAbort = () => stopExecution();
      if (opts.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      const timeoutMs = Math.max(5, opts.timeoutSec ?? 300) * 1000;
      const timer = setTimeout(() => {
        timedOut = true;
        stopExecution();
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => opts.onData?.(chunk));
      child.stderr?.on("data", (chunk: Buffer) => opts.onData?.(chunk));

      child.on("error", (err) => {
        clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
        if (opts.signal?.aborted) {
          reject(new Error("aborted"));
        } else if (timedOut) {
          reject(new Error(`timeout:${opts.timeoutSec ?? 300}`));
        } else {
          resolve({ exitCode: code });
        }
      });
    });
  }

  async cleanup(): Promise<void> {
    if (this.longLivedDockerContainerId) {
      const id = this.longLivedDockerContainerId;
      this.longLivedDockerContainerId = null;
      await execFileAsync("docker", ["rm", "-f", id], { timeout: 10000 }).catch(() => {});
    }
    if (this.emptyMaskDir) {
      const dir = this.emptyMaskDir;
      this.emptyMaskDir = null;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
