import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ReplayCheckResult, SandboxPrepareResult } from "../types.js";
import type { VerifierSandboxRuntime } from "../core-interfaces.js";

const execFileAsync = promisify(execFile);

export interface DockerVerifierRuntimeOptions {
  runId: string;
  repoPath: string;
  auditDir: string;
  defaultImage?: string;
  prepareNetwork?: string;
  prepareMemory?: string;
  verifyMemory?: string;
}

/** Lowercase tag safe for Docker container/image names */
function sanitizeDockerTag(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 40) || "item";
}

/** Case-preserving path segment so `C-001` stays `C-001` across write tool, bash mount, and store */
export function sanitizePathSegment(input: string): string {
  return input.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64) || "general";
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // ignore
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }, 800).unref();
}

/**
 * Dynamic Verification Sandbox Runtime (V1 Docker Engine):
 * - Runs offline containers as host `uid:gid` (`--user`) so `--cap-drop=ALL` containers can cleanly
 *   write `/work` and read/write 0700 `verified/<CLAIM_ID>/` directories.
 * - L2 `prepareSnapshot` builds dependencies in `/opt/flint` (NEVER shadowed by later `/work` mounts!)
 *   and keys prepared snapshots per-claim (`preparedByClaim`) to avoid concurrent verifier races.
 * - Deterministic Replay: normalizes `/audit/` paths safely inside try/catch, verifies the PoC script
 *   exists as a non-empty file inside `verified/<CLAIM_ID>/` AND that `command` references that file,
 *   then runs it in a brand-new offline container (`--network none` or `--internal`).
 */
export class DockerVerifierRuntime implements VerifierSandboxRuntime {
  private readonly opts: Required<DockerVerifierRuntimeOptions>;
  private readonly snapshotCache = new Map<string, SandboxPrepareResult>();
  private readonly preparedByClaim = new Map<string, SandboxPrepareResult>();
  private readonly createdImages = new Set<string>();
  private readonly activeContainers = new Set<string>();
  private internalNetworkName: string | null = null;
  private workRoot: string | null = null;

  constructor(opts: DockerVerifierRuntimeOptions) {
    this.opts = {
      runId: opts.runId,
      repoPath: opts.repoPath,
      auditDir: opts.auditDir,
      defaultImage: opts.defaultImage ?? "node:22-slim",
      prepareNetwork: opts.prepareNetwork ?? "bridge",
      prepareMemory: opts.prepareMemory ?? "6g",
      verifyMemory: opts.verifyMemory ?? "4g",
    };
  }

  private getHostUserFlag(): string {
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;
    return `${uid}:${gid}`;
  }

  async getWorkDir(claimId: string): Promise<string> {
    if (!this.workRoot) {
      this.workRoot = await fs.mkdtemp(path.join(os.tmpdir(), `flint-work-${sanitizeDockerTag(this.opts.runId)}-`));
    }
    const dir = path.join(this.workRoot, sanitizePathSegment(claimId || "default"));
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  private async ensureInternalNetwork(): Promise<string> {
    if (this.internalNetworkName) return this.internalNetworkName;
    const netName = `flint-int-${sanitizeDockerTag(this.opts.runId)}-${crypto.randomBytes(3).toString("hex")}`;
    await execFileAsync("docker", ["network", "create", "--internal", netName], { timeout: 15000 });
    this.internalNetworkName = netName;
    return netName;
  }

  getPreparedSnapshot(claimId?: string): SandboxPrepareResult | undefined {
    if (claimId) return this.preparedByClaim.get(sanitizePathSegment(claimId));
    return [...this.preparedByClaim.values()].at(-1);
  }

  async prepareSnapshot(input: {
    baseImage: string;
    setupScript: string;
    useInternalNetwork?: boolean;
    claimId?: string;
  }): Promise<SandboxPrepareResult> {
    const cacheKey = crypto
      .createHash("sha256")
      .update(`${input.baseImage}\n---\n${input.setupScript}`)
      .digest("hex")
      .slice(0, 12);

    const claimKey = input.claimId ? sanitizePathSegment(input.claimId) : "default";
    const existing = this.snapshotCache.get(cacheKey);
    if (existing) {
      const reused = { ...existing, cached: true };
      this.preparedByClaim.set(claimKey, reused);
      return reused;
    }

    const repoReal = await fs.realpath(this.opts.repoPath);
    const logsDir = path.join(this.opts.auditDir, "logs");
    await fs.mkdir(logsDir, { recursive: true });
    const logPath = path.join(logsDir, `sandbox-prepare-${cacheKey}.log`);

    const containerName = `flint-prep-${sanitizeDockerTag(this.opts.runId)}-${cacheKey}`;
    const snapshotImage = `flint-snap-${sanitizeDockerTag(this.opts.runId)}:${cacheKey}`;

    const chunks: Buffer[] = [];
    // P1-8 FIX: Build into `/opt/flint` (NOT `/work`, which is bind-mounted at verify/replay time!).
    // Grant world-readable/executable permissions on `/opt/flint` so `--user uid:gid` containers can use it.
    const wrappedSetup = `mkdir -p /opt/flint && cd /opt/flint && (${input.setupScript}) && chmod -R a+rX /opt/flint`;
    const runArgs = [
      "run",
      "--name",
      containerName,
      "--network",
      this.opts.prepareNetwork,
      "--memory",
      this.opts.prepareMemory,
      "--pids-limit=1024",
      "-v",
      `${repoReal}:/repo:ro`,
      "-w",
      "/opt/flint",
      input.baseImage,
      "/bin/sh",
      "-c",
      wrappedSetup,
    ];

    try {
      const { exitCode } = await this.spawnDocker(runArgs, {
        timeoutSec: 1200,
        onData: (chunk) => chunks.push(chunk),
      });

      const fullLog = Buffer.concat(chunks).toString("utf8");
      await fs.writeFile(logPath, fullLog, "utf8");

      if (exitCode !== 0) {
        await execFileAsync("docker", ["rm", "-f", containerName], { timeout: 15000 }).catch(() => {});
        throw new Error(
          `sandbox_prepare exited with code ${exitCode}. Full build log saved to ${logPath}.\nTail:\n${fullLog.slice(-4000)}`,
        );
      }

      await execFileAsync("docker", ["commit", containerName, snapshotImage], { timeout: 120000 });
      this.createdImages.add(snapshotImage);

      const result: SandboxPrepareResult = {
        snapshotImage,
        baseImage: input.baseImage,
        useInternalNetwork: Boolean(input.useInternalNetwork),
        logPath,
        cached: false,
      };
      this.snapshotCache.set(cacheKey, result);
      this.preparedByClaim.set(claimKey, result);
      return result;
    } finally {
      await execFileAsync("docker", ["rm", "-f", containerName], { timeout: 15000 }).catch(() => {});
    }
  }

  /**
   * Executes a single Verifier command inside an offline Docker container (`--network none` or `--internal`).
   * Target `/repo` is strictly read-only; `/work` and `/audit/verified/<CLAIM_ID>` are writable as host uid:gid.
   */
  async execVerifierCommand(input: {
    claimId: string;
    command: string;
    image?: string;
    useInternalNetwork?: boolean;
    timeoutSec?: number;
    signal?: AbortSignal;
    onData?: (chunk: Buffer) => void;
  }): Promise<{ exitCode: number | null }> {
    const repoReal = await fs.realpath(this.opts.repoPath);
    const safeClaim = sanitizePathSegment(input.claimId || "general");
    const workDir = await this.getWorkDir(safeClaim);
    const verifiedClaimDir = path.join(this.opts.auditDir, "verified", safeClaim);
    await fs.mkdir(verifiedClaimDir, { recursive: true });

    const snap = this.preparedByClaim.get(safeClaim);
    const image = input.image ?? snap?.snapshotImage ?? this.opts.defaultImage;
    const useInternal = input.useInternalNetwork ?? snap?.useInternalNetwork ?? false;
    const network = useInternal ? await this.ensureInternalNetwork() : "none";

    const containerName = `flint-ver-${sanitizeDockerTag(this.opts.runId)}-${crypto.randomBytes(3).toString("hex")}`;
    this.activeContainers.add(containerName);

    const args = [
      "run",
      "--rm",
      "--name",
      containerName,
      "--user",
      this.getHostUserFlag(),
      "--network",
      network,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--memory",
      this.opts.verifyMemory,
      "--pids-limit=512",
      "-e",
      "HOME=/work",
      "-v",
      `${repoReal}:/repo:ro`,
      "-v",
      `${workDir}:/work:rw`,
      "-v",
      `${verifiedClaimDir}:/audit/verified/${safeClaim}:rw`,
      "-w",
      "/work",
      image,
      "/bin/sh",
      "-c",
      input.command,
    ];

    try {
      return await this.spawnDocker(args, {
        timeoutSec: input.timeoutSec ?? 300,
        signal: input.signal,
        onData: input.onData,
        onAbortContainer: containerName,
      });
    } finally {
      this.activeContainers.delete(containerName);
    }
  }

  /**
   * Independent Deterministic Replay Check:
   * - Safely normalizes `/audit/...` or host-prefixed `pocRelPath` inside try/catch (never throws uncaught).
   * - Enforces that PoC file exists, is non-empty, lies inside `verified/<CLAIM_ID>/`, and that
   *   `command` explicitly references the PoC script (prevents cheating `POC_COMMAND: true`).
   * - Spins up a brand-new `--user uid:gid` offline container mounting `/repo:ro` and `verified/<CLAIM_ID>:ro`.
   */
  async runDeterministicReplay(input: {
    claimId: string;
    pocRelPath: string;
    command: string;
    image?: string;
    useInternalNetwork?: boolean;
    timeoutSec?: number;
  }): Promise<ReplayCheckResult> {
    const startMs = Date.now();
    const safeClaim = sanitizePathSegment(input.claimId);
    const auditReal = await fs.realpath(this.opts.auditDir);
    const claimDir = path.join(auditReal, "verified", safeClaim);
    await fs.mkdir(claimDir, { recursive: true });
    const logPath = path.join(claimDir, "replay.log");

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let containerName: string | undefined;

    try {
      const repoReal = await fs.realpath(this.opts.repoPath);

      // P0-3 FIX: Map virtual `/audit/...` or host `auditReal/...` prefix cleanly into audit-relative path
      let normalizedRel = input.pocRelPath.trim();
      if (normalizedRel.startsWith("/audit/")) {
        normalizedRel = normalizedRel.slice("/audit/".length);
      } else if (normalizedRel.startsWith(`${auditReal}/`)) {
        normalizedRel = normalizedRel.slice(auditReal.length + 1);
      } else {
        normalizedRel = normalizedRel.replace(/^\/+/, "");
      }

      const candidatePoc = path.resolve(auditReal, normalizedRel);
      const realPoc = await fs.realpath(candidatePoc);
      const expectedClaimPrefix = `${claimDir}${path.sep}`;
      if (!realPoc.startsWith(expectedClaimPrefix)) {
        throw new Error(
          `Security violation: PoC path "${input.pocRelPath}" must reside inside verified/${safeClaim}/ (resolved: ${realPoc})`,
        );
      }

      const pocStat = await fs.stat(realPoc);
      if (!pocStat.isFile() || pocStat.size === 0) {
        throw new Error(`Invalid PoC file: ${normalizedRel} must be a non-empty regular file.`);
      }

      // P0-2 FIX: Command MUST actually invoke/reference the PoC script (blocks cheating `POC_COMMAND: true`)
      const pocBase = path.basename(realPoc);
      const containerPocPath = `/audit/verified/${safeClaim}/${path.relative(claimDir, realPoc).replace(/\\/g, "/")}`;
      const cmd = input.command.trim();
      if (!cmd || (!cmd.includes(pocBase) && !cmd.includes(containerPocPath) && !cmd.includes(normalizedRel))) {
        throw new Error(
          `Replay rejected: POC_COMMAND must execute the PoC artifact (${containerPocPath} or ${pocBase}), got: "${cmd}"`,
        );
      }

      const snap = this.preparedByClaim.get(safeClaim);
      const image = input.image ?? snap?.snapshotImage ?? this.opts.defaultImage;
      const useInternal = input.useInternalNetwork ?? snap?.useInternalNetwork ?? false;
      const network = useInternal ? await this.ensureInternalNetwork() : "none";

      containerName = `flint-replay-${sanitizeDockerTag(this.opts.runId)}-${crypto.randomBytes(3).toString("hex")}`;
      this.activeContainers.add(containerName);

      const args = [
        "run",
        "--rm",
        "--name",
        containerName,
        "--user",
        this.getHostUserFlag(),
        "--network",
        network,
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory",
        this.opts.verifyMemory,
        "--pids-limit=512",
        "--tmpfs",
        "/work:rw,size=2g",
        "-e",
        "HOME=/work",
        "-v",
        `${repoReal}:/repo:ro`,
        "-v",
        `${claimDir}:/audit/verified/${safeClaim}:ro`,
        "-w",
        "/work",
        image,
        "/bin/sh",
        "-c",
        cmd,
      ];

      const { exitCode } = await this.spawnDockerSplit(args, {
        timeoutSec: input.timeoutSec ?? 300,
        onStdout: (c) => stdoutChunks.push(c),
        onStderr: (c) => stderrChunks.push(c),
        onAbortContainer: containerName,
      });

      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const durationMs = Date.now() - startMs;
      const resolvedExit = exitCode ?? -1;

      const fullLog = [
        `# Flint Deterministic Replay Verification`,
        `claim_id: ${safeClaim}`,
        `poc_file: ${containerPocPath}`,
        `image: ${image}`,
        `network: ${network}`,
        `command: ${cmd}`,
        `exit_code: ${resolvedExit}`,
        `duration_ms: ${durationMs}`,
        ``,
        `## STDOUT`,
        stdout,
        ``,
        `## STDERR`,
        stderr,
      ].join("\n");

      await fs.writeFile(logPath, fullLog, "utf8");

      return {
        passed: resolvedExit === 0,
        exitCode: resolvedExit,
        stdout,
        stderr,
        logPath: `verified/${safeClaim}/replay.log`,
        durationMs,
      };
    } catch (err) {
      const durationMs = Date.now() - startMs;
      const errMsg = err instanceof Error ? err.message : String(err);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = `${Buffer.concat(stderrChunks).toString("utf8")}\n[Flint Replay Error]: ${errMsg}`.trim();
      await fs
        .writeFile(logPath, `exit_code: -1\nerror: ${errMsg}\n\nSTDOUT:\n${stdout}\n\nSTDERR:\n${stderr}\n`, "utf8")
        .catch(() => {});
      return {
        passed: false,
        exitCode: -1,
        stdout,
        stderr,
        logPath: `verified/${safeClaim}/replay.log`,
        durationMs,
      };
    } finally {
      if (containerName) {
        this.activeContainers.delete(containerName);
      }
    }
  }

  private spawnDocker(
    args: string[],
    opts: {
      timeoutSec: number;
      signal?: AbortSignal;
      onData?: (chunk: Buffer) => void;
      onAbortContainer?: string;
    },
  ): Promise<{ exitCode: number | null }> {
    return this.spawnDockerSplit(args, {
      timeoutSec: opts.timeoutSec,
      signal: opts.signal,
      onStdout: opts.onData,
      onStderr: opts.onData,
      onAbortContainer: opts.onAbortContainer,
    });
  }

  private spawnDockerSplit(
    args: string[],
    opts: {
      timeoutSec: number;
      signal?: AbortSignal;
      onStdout?: (chunk: Buffer) => void;
      onStderr?: (chunk: Buffer) => void;
      onAbortContainer?: string;
    },
  ): Promise<{ exitCode: number | null }> {
    return new Promise((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }

      const child = spawn("docker", args, {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let timedOut = false;

      const killContainer = () => {
        killProcessTree(child.pid);
        if (opts.onAbortContainer) {
          execFileAsync("docker", ["rm", "-f", opts.onAbortContainer], { timeout: 8000 }).catch(() => {});
        }
      };

      const onAbort = () => killContainer();
      if (opts.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        killContainer();
      }, Math.max(10, opts.timeoutSec) * 1000);

      child.stdout?.on("data", (c: Buffer) => opts.onStdout?.(c));
      child.stderr?.on("data", (c: Buffer) => opts.onStderr?.(c));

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
          reject(new Error(`timeout:${opts.timeoutSec}`));
        } else {
          resolve({ exitCode: code });
        }
      });
    });
  }

  async cleanup(): Promise<void> {
    for (const container of [...this.activeContainers]) {
      await execFileAsync("docker", ["rm", "-f", container], { timeout: 10000 }).catch(() => {});
      this.activeContainers.delete(container);
    }
    for (const image of [...this.createdImages]) {
      await execFileAsync("docker", ["rmi", "-f", image], { timeout: 15000 }).catch(() => {});
      this.createdImages.delete(image);
    }
    if (this.internalNetworkName) {
      const net = this.internalNetworkName;
      this.internalNetworkName = null;
      await execFileAsync("docker", ["network", "rm", net], { timeout: 10000 }).catch(() => {});
    }
    if (this.workRoot) {
      const dir = this.workRoot;
      this.workRoot = null;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
