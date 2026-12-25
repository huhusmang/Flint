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

/** Prefer /bin/bash when present in container (supports pipefail, arrays, etc.), else fallback to /bin/sh */
function preferBashShellArgs(script: string): string[] {
  return [
    "/bin/sh",
    "-c",
    'if [ -x /bin/bash ]; then exec /bin/bash -c "$1"; else exec /bin/sh -c "$1"; fi',
    "--",
    script,
  ];
}

function formatImageSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`;
  return `${Math.round(bytes / (1024 * 1024))}MB`;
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
  private readonly runSnapshots = new Map<string, SandboxPrepareResult>();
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

  listRunSnapshots(): SandboxPrepareResult[] {
    return [...this.runSnapshots.values()];
  }

  private getEnvNotesDir(): string {
    return path.join(this.opts.auditDir, "verified", "_env");
  }

  private async writeSnapshotsLedger(): Promise<void> {
    const envDir = this.getEnvNotesDir();
    await fs.mkdir(envDir, { recursive: true });
    const snapshots = this.listRunSnapshots();
    const lines = [
      "# Run Snapshots (Engine-Maintained, Read-Only)",
      "",
      "Pass any `snapshotImage` below as `baseImage` in `sandbox_prepare` (omit `setupScript` for 0ms direct reuse, or provide `setupScript` to layer incremental installs on top).",
      "",
    ];
    if (snapshots.length === 0) {
      lines.push("(No snapshots built yet in this run.)");
    } else {
      for (const s of snapshots) {
        const meta = [
          s.claimId ? `claim=${s.claimId}` : null,
          `base=${s.baseImage}`,
          s.durationSec !== undefined ? `${s.durationSec}s` : null,
          s.sizeLabel || null,
          s.useInternalNetwork ? "net=--internal" : "net=none",
          s.logPath ? `log=${s.logPath}` : null,
        ]
          .filter(Boolean)
          .join(" | ");
        lines.push(`- \`${s.snapshotImage}\` (${meta})`);
      }
    }
    const target = path.join(envDir, "_snapshots.md");
    const tmp = path.join(envDir, `._snapshots.${crypto.randomUUID()}.tmp`);
    try {
      await fs.writeFile(tmp, lines.join("\n") + "\n", { flag: "wx", mode: 0o600 });
      await fs.rename(tmp, target);
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async formatPeerEnvIndex(): Promise<string> {
    const snapshots = this.listRunSnapshots();
    const envDir = this.getEnvNotesDir();
    let noteFiles: string[] = [];
    try {
      const entries = await fs.readdir(envDir);
      noteFiles = entries
        .filter((f) => f.endsWith(".md") && !f.startsWith(".") && f !== "_snapshots.md")
        .sort()
        .map((f) => `/audit/verified/_env/${f}`);
    } catch {
      // directory not created yet
    }

    if (snapshots.length === 0 && noteFiles.length === 0) return "";

    const parts: string[] = [];
    if (snapshots.length > 0) {
      parts.push(
        "Peer Snapshots Already Built in This Run (reuse directly via `sandbox_prepare(baseImage=\"<snapshot>\")` with omitted `setupScript`, or layer on top):",
        ...snapshots.map((s) => {
          const meta = [
            s.claimId ? `from ${s.claimId}` : null,
            s.durationSec !== undefined ? `${s.durationSec}s` : null,
            s.sizeLabel || null,
            `base=${s.baseImage}`,
          ]
            .filter(Boolean)
            .join(", ");
          return `- \`${s.snapshotImage}\` (${meta})`;
        }),
      );
    }
    if (noteFiles.length > 0) {
      parts.push(
        "Peer Environment Notes (`/audit/verified/_env/`, read via `read` tool before rebuilding):",
        ...noteFiles.map((f) => `- ${f}`),
      );
    }
    return parts.join("\n");
  }

  async prepareSnapshot(input: {
    baseImage: string;
    setupScript?: string;
    useInternalNetwork?: boolean;
    claimId?: string;
    signal?: AbortSignal;
    onOutput?: (chunk: string) => void;
  }): Promise<SandboxPrepareResult> {
    const baseImage = input.baseImage.trim();
    const setupScript = (input.setupScript ?? "").trim();
    const claimKey = input.claimId ? sanitizePathSegment(input.claimId) : "default";

    // 0ms direct reuse when referencing an already-built peer snapshot from this run with no extra setupScript
    const peerSnap = this.runSnapshots.get(baseImage);
    if (peerSnap && !setupScript) {
      const reused: SandboxPrepareResult = {
        ...peerSnap,
        cached: true,
        useInternalNetwork: input.useInternalNetwork ?? peerSnap.useInternalNetwork,
      };
      this.preparedByClaim.set(claimKey, reused);
      return reused;
    }

    if (!setupScript) {
      throw new Error(
        `setupScript is required when baseImage "${baseImage}" is not an existing run snapshot (${[...this.runSnapshots.keys()].join(", ") || "none built yet"}).`,
      );
    }

    const cacheKey = crypto
      .createHash("sha256")
      .update(`${baseImage}\n---\n${setupScript}`)
      .digest("hex")
      .slice(0, 12);

    const existing = this.snapshotCache.get(cacheKey);
    if (existing) {
      const reused: SandboxPrepareResult = {
        ...existing,
        cached: true,
        useInternalNetwork: input.useInternalNetwork ?? existing.useInternalNetwork,
      };
      this.preparedByClaim.set(claimKey, reused);
      return reused;
    }

    const startMs = Date.now();
    const repoReal = await fs.realpath(this.opts.repoPath);
    const logsDir = path.join(this.opts.auditDir, "logs");
    await fs.mkdir(logsDir, { recursive: true });
    const logRelPath = `logs/sandbox-prepare-${cacheKey}.log`;
    const logFilePath = path.join(logsDir, `sandbox-prepare-${cacheKey}.log`);

    const containerName = `flint-prep-${sanitizeDockerTag(this.opts.runId)}-${cacheKey}-${crypto.randomBytes(2).toString("hex")}`;
    const snapshotImage = `flint-snap-${sanitizeDockerTag(this.opts.runId)}:${cacheKey}`;

    const chunks: Buffer[] = [];
    // V1.2 FIX:
    // 1. NEVER place `(${setupScript})` on the LHS of `&&`, which silently disables `set -e` per POSIX/Bash!
    // 2. NEVER run `chmod -R` over `/opt/flint`, which triggers 50,000+ overlay2 file copy-ups when layering
    //    on top of an existing `flint-snap-*` image. Use `umask 022` + targeted `find` on ONLY files/dirs
    //    that actually lack world-read/traverse bits (0 copy-ups for already-readable lower-layer files).
    // 3. Emit explicit `[flint] phase=...` markers so Watchdog & Lead know the exact stage.
    const wrappedSetup = [
      "umask 022",
      "mkdir -p /opt/flint && cd /opt/flint",
      'printf "[flint] phase=setup running setupScript...\\n"',
      "(",
      setupScript,
      ")",
      "__flint_rc=$?",
      'if [ "$__flint_rc" -ne 0 ]; then exit "$__flint_rc"; fi',
      'printf "[flint] phase=post_setup fixing non-world-readable permissions under /opt/flint...\\n"',
      'find /opt/flint -xdev \\( -type d ! -perm -0005 -exec chmod a+rx {} + \\) -o \\( -type f -perm -0100 ! -perm -0005 -exec chmod a+rx {} + \\) -o \\( -type f ! -perm -0004 -exec chmod a+r {} + \\) 2>/dev/null || true',
      'printf "[flint] phase=post_setup done\\n"',
    ].join("\n");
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
      baseImage,
      ...preferBashShellArgs(wrappedSetup),
    ];

    this.activeContainers.add(containerName);
    try {
      const { exitCode, signal: exitSignal } = await this.spawnDocker(runArgs, {
        timeoutSec: 0,
        signal: input.signal,
        onAbortContainer: containerName,
        onData: (chunk) => {
          chunks.push(chunk);
          input.onOutput?.(chunk.toString("utf8"));
        },
      });

      const fullLog = Buffer.concat(chunks).toString("utf8");
      await fs.writeFile(logFilePath, fullLog, "utf8");

      if (exitCode !== 0) {
        await execFileAsync("docker", ["rm", "-f", containerName], { timeout: 15000 }).catch(() => {});
        const exitDesc = exitSignal ? `signal ${exitSignal}` : `code ${exitCode}`;
        throw new Error(
          `sandbox_prepare exited with ${exitDesc} (audit log: ${logRelPath}).\nTail:\n${fullLog.slice(-4000)}`,
        );
      }

      input.onOutput?.(
        `[flint] phase=docker_commit committing snapshot ${snapshotImage} (setup took ${Math.round((Date.now() - startMs) / 1000)}s)...\n`,
      );

      const commitStdout: Buffer[] = [];
      const commitStderr: Buffer[] = [];
      const commitRes = await this.spawnDockerSplit(["commit", containerName, snapshotImage], {
        timeoutSec: 0,
        signal: input.signal,
        onAbortContainer: containerName,
        onStdout: (c) => commitStdout.push(c),
        onStderr: (c) => commitStderr.push(c),
      });

      if (commitRes.exitCode !== 0) {
        const cOut = Buffer.concat(commitStdout).toString("utf8").trim();
        const cErr = Buffer.concat(commitStderr).toString("utf8").trim();
        const detail = [cErr, cOut].filter(Boolean).join("\n") || "(no docker commit stderr)";
        await fs
          .appendFile(
            logFilePath,
            `\n\n--- docker commit failed (exit=${commitRes.exitCode}, signal=${commitRes.signal ?? "none"}) ---\n${detail}\n`,
            "utf8",
          )
          .catch(() => {});
        throw new Error(
          `docker commit failed (${commitRes.signal ? `signal ${commitRes.signal}` : `exit ${commitRes.exitCode}`}) for ${snapshotImage}: ${detail.slice(-2000)} (audit log: ${logRelPath})`,
        );
      }

      this.createdImages.add(snapshotImage);

      let sizeLabel: string | undefined;
      try {
        const { stdout: sizeOut } = await execFileAsync(
          "docker",
          ["image", "inspect", "--format", "{{.Size}}", snapshotImage],
          { timeout: 5000 },
        );
        sizeLabel = formatImageSize(Number(sizeOut.trim())) || undefined;
      } catch {
        // best-effort metadata
      }

      const result: SandboxPrepareResult = {
        snapshotImage,
        baseImage,
        useInternalNetwork: Boolean(input.useInternalNetwork),
        logPath: logRelPath,
        cached: false,
        claimId: input.claimId,
        durationSec: Math.max(1, Math.round((Date.now() - startMs) / 1000)),
        sizeLabel,
        createdAt: new Date().toISOString(),
      };
      this.snapshotCache.set(cacheKey, result);
      this.runSnapshots.set(snapshotImage, result);
      this.preparedByClaim.set(claimKey, result);
      await this.writeSnapshotsLedger().catch(() => {});
      return result;
    } finally {
      this.activeContainers.delete(containerName);
      await execFileAsync("docker", ["rm", "-f", containerName], { timeout: 15000 }).catch(() => {});
    }
  }

  /**
   * Executes a single Verifier command inside an offline Docker container (`--network none` or `--internal`).
   * Target `/repo` is strictly read-only; `/work` and `/audit/verified/<CLAIM_ID>` are writable as host uid:gid.
   */
  async execVerifierCommand(input: {
    claimId: string;
    agentId?: string;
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
    const envNotesDir = this.getEnvNotesDir();
    await Promise.all([
      fs.mkdir(verifiedClaimDir, { recursive: true }),
      fs.mkdir(envNotesDir, { recursive: true }),
    ]);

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
      "-e",
      "XDG_CACHE_HOME=/work/.cache",
      "-e",
      "GOCACHE=/work/.cache/go-build",
      "-e",
      "TMPDIR=/tmp",
      "-v",
      `${repoReal}:/repo:ro`,
      "-v",
      `${workDir}:/work:rw`,
      "-v",
      `${verifiedClaimDir}:/audit/verified/${safeClaim}:rw`,
      "-v",
      `${envNotesDir}:/audit/verified/_env:ro`,
    ];

    if (input.agentId) {
      const safeAgent = sanitizePathSegment(input.agentId);
      const ownCompactDir = path.join(this.opts.auditDir, "logs", "compact", safeAgent);
      try {
        await fs.access(ownCompactDir);
        args.push("-v", `${ownCompactDir}:/audit/logs/compact/${safeAgent}:ro`);
      } catch {
        // no compaction archives yet for this verifier
      }
    }

    args.push(
      "-w",
      "/work",
      image,
      ...preferBashShellArgs(input.command),
    );

    try {
      return await this.spawnDocker(args, {
        timeoutSec: input.timeoutSec ?? 0,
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
      const pocRawBytes = await fs.readFile(realPoc);
      const pocSha256 = crypto.createHash("sha256").update(pocRawBytes).digest("hex");
      const pocBytes = pocRawBytes.length;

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
        "-e",
        "XDG_CACHE_HOME=/work/.cache",
        "-e",
        "GOCACHE=/work/.cache/go-build",
        "-e",
        "TMPDIR=/tmp",
        "-v",
        `${repoReal}:/repo:ro`,
        "-v",
        `${claimDir}:/audit/verified/${safeClaim}:ro`,
        "-w",
        "/work",
        image,
        ...preferBashShellArgs(cmd),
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
        `poc_sha256: ${pocSha256}`,
        `poc_bytes: ${pocBytes}`,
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
      const replayLogSha256 = crypto.createHash("sha256").update(fullLog, "utf8").digest("hex");

      return {
        passed: resolvedExit === 0,
        exitCode: resolvedExit,
        stdout,
        stderr,
        logPath: `verified/${safeClaim}/replay.log`,
        pocSha256,
        pocBytes,
        replayLogSha256,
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
  ): Promise<{ exitCode: number | null; signal?: NodeJS.Signals | null }> {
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
  ): Promise<{ exitCode: number | null; signal?: NodeJS.Signals | null }> {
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

      const timer =
        opts.timeoutSec > 0
          ? setTimeout(() => {
              timedOut = true;
              killContainer();
            }, Math.max(10, opts.timeoutSec) * 1000)
          : null;

      child.stdout?.on("data", (c: Buffer) => opts.onStdout?.(c));
      child.stderr?.on("data", (c: Buffer) => opts.onStderr?.(c));

      child.on("error", (err) => {
        if (timer) clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
        reject(err);
      });

      child.on("close", (code, closeSignal) => {
        if (timer) clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
        if (opts.signal?.aborted) {
          reject(new Error("aborted"));
        } else if (timedOut) {
          reject(new Error(`timeout:${opts.timeoutSec}`));
        } else {
          resolve({ exitCode: code, signal: closeSignal });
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
