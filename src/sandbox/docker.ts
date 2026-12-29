import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ExternalReadOnlyMount,
  ReplayCheckResult,
  RuntimeProfileRecord,
  SandboxPrepareResult,
} from "../types.js";
import type { VerifierSandboxRuntime } from "../core-interfaces.js";
import { safeAtomicWriteAuditFile } from "../blackboard/events.js";
import {
  HostDockerScheduler,
  SandboxInfraError,
  hostDockerScheduler,
  isSandboxInfraError,
  removeContainerConfirmed,
} from "./docker-scheduler.js";

const execFileAsync = promisify(execFile);

export interface ResolvedExtraRoMount {
  hostReal: string;
  containerPath: string;
}

export interface DockerVerifierRuntimeOptions {
  runId: string;
  repoPath: string;
  auditDir: string;
  defaultImage?: string;
  prepareNetwork?: string;
  prepareMemory?: string;
  verifyMemory?: string;
  /** Operator-provided prebuilt offline verification image (never removed by `cleanup()`). */
  externalVerifyImage?: string;
  /** Operator-provided isolated target network (`--internal` network name, `container:<id>`, or `"none"`). Never removed by `cleanup()`. */
  externalVerifyNetwork?: string;
  /** Validated operator-provided environment variables injected into Verifier & Replay containers via transient 0600 `--env-file`. */
  externalVerifyEnv?: Record<string, string>;
  /** Validated read-only auxiliary host mounts placed strictly under `/env/...`. */
  extraRoMounts?: ResolvedExtraRoMount[];
  /** Explicit opt-in for `--security-opt=seccomp=unconfined` (e.g. C/C++ ASan/MSan/TSan & `setarch -R`), still keeping `--cap-drop=ALL`, `no-new-privileges`, non-root, and offline network. */
  verifySeccompUnconfined?: boolean;
  /** Heartbeat interval (ms) during `docker commit` so Watchdog sees live progress. Default: 30000ms. */
  commitHeartbeatMs?: number;
  /** Separate startup timeout (seconds) for container create+start (never billed to command timeout). Default: 120s. */
  startupTimeoutSec?: number;
  /** Optional host-wide Docker scheduler override (defaults to process-global `hostDockerScheduler`). */
  scheduler?: HostDockerScheduler;
  /** When true (e.g. on-demand `verifyClaim`), `cleanup()` only tears down containers/images created by this instance. */
  scopeToOwnResources?: boolean;
}

const FORBIDDEN_VERIFY_ENV_NAMES = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "MOONSHOT_API_KEY",
  "ZHIPU_API_KEY",
  "DASHSCOPE_API_KEY",
  "MINIMAX_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
  "NPM_TOKEN",
  "DOCKER_AUTH_CONFIG",
]);

const FORBIDDEN_VERIFY_ENV_SUFFIX_RE = /(?:^|_)(?:API_KEY|SECRET_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_TOKEN)$/i;
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VALID_EXTRA_RO_CONTAINER_PATH_RE = /^\/env(?:\/[A-Za-z0-9._-]+)+$/;

/**
 * Parses a `--verify-env-file` (`KEY=VALUE` or JSON/single-quoted dotenv lines).
 */
export async function parseVerifyEnvFile(filePath: string): Promise<Record<string, string>> {
  const raw = await fs.readFile(path.resolve(filePath), "utf8");
  const out: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed;
    const eqIdx = withoutExport.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error(`Invalid line in --verify-env-file (${filePath}): expected KEY=VALUE`);
    }
    const key = withoutExport.slice(0, eqIdx).trim();
    let val = withoutExport.slice(eqIdx + 1);
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      try {
        const parsed = JSON.parse(val);
        if (typeof parsed === "string") val = parsed;
      } catch {
        // Keep raw value if not valid JSON string literal
      }
    } else if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/**
 * Validates operator-provided `--verify-env` / `--verify-env-file` entries against credential leakage
 * and control-character injection.
 */
export function validateVerifyEnvEntries(
  entries: Record<string, string>,
  forbiddenSecretValues?: Iterable<string>,
): Record<string, string> {
  const secretSet = new Set<string>();
  if (forbiddenSecretValues) {
    for (const s of forbiddenSecretValues) {
      if (typeof s === "string" && s.trim().length >= 8) {
        secretSet.add(s.trim());
      }
    }
  }

  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(entries)) {
    const key = rawKey.trim();
    if (!VALID_ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid --verify-env key "${rawKey}": must match /^[A-Za-z_][A-Za-z0-9_]*$/.`);
    }
    const upper = key.toUpperCase();
    if (FORBIDDEN_VERIFY_ENV_NAMES.has(upper) || FORBIDDEN_VERIFY_ENV_SUFFIX_RE.test(upper)) {
      throw new Error(
        `Security boundary violation: refusing to inject credential variable "${key}" into offline verification container.`,
      );
    }
    if (typeof rawVal !== "string" || /[\r\n\0]/.test(rawVal)) {
      throw new Error(`Invalid --verify-env value for "${key}": control characters (CR/LF/NUL) are forbidden.`);
    }
    if (secretSet.size > 0) {
      const trimmedVal = rawVal.trim();
      for (const secret of secretSet) {
        if (trimmedVal === secret || trimmedVal.includes(secret)) {
          throw new Error(
            `Security boundary violation: --verify-env "${key}" matches a stored Flint provider secret and cannot enter the sandbox.`,
          );
        }
      }
    }
    out[key] = rawVal;
  }
  return out;
}

/**
 * Parses a CLI `--extra-ro-mount <hostPath>:<containerPath>` specification.
 * Requires `containerPath` strictly under `/env/...` so auxiliary mounts can never shadow core workspace or OS directories.
 */
export function parseExtraRoMountSpec(spec: string): ExternalReadOnlyMount {
  const idx = spec.lastIndexOf(":");
  if (idx <= 0 || idx === spec.length - 1) {
    throw new Error(
      `Invalid --extra-ro-mount "${spec}": expected <hostPath>:/env/<name>.`,
    );
  }
  const hostPath = spec.slice(0, idx).trim();
  const containerPath = path.posix.normalize(spec.slice(idx + 1).trim());
  if (!hostPath || !VALID_EXTRA_RO_CONTAINER_PATH_RE.test(containerPath) || containerPath.includes("..")) {
    throw new Error(
      `Invalid --extra-ro-mount "${spec}": containerPath must be a clean path under /env/... (e.g. /env/tools).`,
    );
  }
  return { hostPath: path.resolve(hostPath), containerPath };
}

/**
 * Resolves `fs.realpath()` and validates all operator-provided read-only auxiliary mounts.
 */
export async function validateExtraRoMounts(
  mounts: ExternalReadOnlyMount[] | undefined,
): Promise<ResolvedExtraRoMount[]> {
  if (!mounts || mounts.length === 0) return [];
  const seenTargets = new Set<string>();
  const resolved: ResolvedExtraRoMount[] = [];
  for (const m of mounts) {
    const containerPath = path.posix.normalize((m.containerPath || "").trim());
    if (!VALID_EXTRA_RO_CONTAINER_PATH_RE.test(containerPath) || containerPath.includes("..")) {
      throw new Error(
        `Security boundary violation: --extra-ro-mount target "${m.containerPath}" must reside strictly under /env/...`,
      );
    }
    if (seenTargets.has(containerPath)) {
      throw new Error(`Duplicate --extra-ro-mount container target: "${containerPath}".`);
    }
    seenTargets.add(containerPath);
    let hostReal: string;
    try {
      hostReal = await fs.realpath(path.resolve(m.hostPath));
    } catch {
      throw new Error(`--extra-ro-mount host path does not exist: "${m.hostPath}".`);
    }
    const stat = await fs.stat(hostReal);
    if (!stat.isDirectory() && !stat.isFile()) {
      throw new Error(`--extra-ro-mount host path must be a regular file or directory: "${m.hostPath}".`);
    }
    resolved.push({ hostReal, containerPath });
  }
  return resolved;
}

/**
 * Validates an operator-provided `--verify-network` specification.
 * Permits ONLY:
 * - `"none"`
 * - an existing Docker network whose `Internal` flag is strictly `true`
 * - `"container:<name-or-id>"` whose target container is running and attached ONLY to `Internal: true` networks
 */
export async function validateExternalVerifyNetwork(
  networkSpec: string,
  inspectFn: (args: string[]) => Promise<string> = async (args) => {
    const { stdout } = await execFileAsync("docker", args, { timeout: 15_000 });
    return stdout.trim();
  },
): Promise<string> {
  const trimmed = networkSpec.trim();
  if (!trimmed || /[\s\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid --verify-network "${networkSpec}".`);
  }
  if (trimmed === "none") return "none";

  const lower = trimmed.toLowerCase();
  if (lower === "host" || lower === "bridge" || lower === "default" || lower === "slirp4netns") {
    throw new Error(
      `Security boundary violation: --verify-network "${trimmed}" is forbidden (offline Verifier requires "none" or an --internal Docker network).`,
    );
  }

  if (trimmed.startsWith("container:")) {
    const target = trimmed.slice("container:".length).trim();
    if (!target || /[\s\r\n\0:]/.test(target)) {
      throw new Error(`Invalid --verify-network container reference: "${trimmed}".`);
    }
    let raw: string;
    try {
      raw = await inspectFn([
        "inspect",
        "--format",
        "{{.State.Running}}\t{{.HostConfig.NetworkMode}}\t{{json .NetworkSettings.Networks}}",
        target,
      ]);
    } catch (err) {
      throw new Error(
        `--verify-network "${trimmed}" failed to inspect target container: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const [running = "", netMode = "", netsJson = "{}"] = raw.split("\t");
    if (running !== "true") {
      throw new Error(`--verify-network "${trimmed}": target container is not running.`);
    }
    const modeLower = netMode.toLowerCase();
    if (modeLower === "host" || modeLower === "bridge" || modeLower === "default" || modeLower.startsWith("container:")) {
      throw new Error(
        `Security boundary violation: --verify-network "${trimmed}" target container uses forbidden NetworkMode "${netMode}".`,
      );
    }
    let parsedNets: Record<string, unknown>;
    try {
      parsedNets = JSON.parse(netsJson) as Record<string, unknown>;
    } catch {
      throw new Error(`--verify-network "${trimmed}": unable to parse container networks.`);
    }
    const netNames = Object.keys(parsedNets || {});
    if (netNames.length === 0) {
      throw new Error(`--verify-network "${trimmed}": target container has no attached networks.`);
    }
    for (const netName of netNames) {
      const isInternal = await inspectFn(["network", "inspect", "--format", "{{.Internal}}", netName]);
      if (isInternal !== "true") {
        throw new Error(
          `Security boundary violation: --verify-network "${trimmed}" target container is attached to non-internal network "${netName}" (Internal=${isInternal}).`,
        );
      }
    }
    return `container:${target}`;
  }

  let isInternal: string;
  try {
    isInternal = await inspectFn(["network", "inspect", "--format", "{{.Internal}}", trimmed]);
  } catch (err) {
    throw new Error(
      `--verify-network "${trimmed}" failed to inspect Docker network: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (isInternal !== "true") {
    throw new Error(
      `Security boundary violation: --verify-network "${trimmed}" is not an internal (--internal) Docker network (Internal=${isInternal}).`,
    );
  }
  return trimmed;
}

const BUILD_PROXY_ENV_KEYS = [
  "GOPROXY",
  "PIP_INDEX_URL",
  "NPM_CONFIG_REGISTRY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

const LOOPBACK_URL_RE = /^https?:\/\/(?:127(?:\.\d{1,3}){3}|localhost|\[::1\]|0\.0\.0\.0)(?:[:/]|$)/i;
const URL_EMBEDDED_CRED_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i;

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isWithinDir(childReal: string, parentReal: string): boolean {
  return childReal === parentReal || childReal.startsWith(parentReal + path.sep);
}

/**
 * Extracts safe build-time proxy/mirror key-value pairs shared by `sandbox_prepare` and `docker build`:
 * - Rejects embedded credentials (`user:pass@`) so secrets never enter build containers or logs.
 * - Rejects host loopback proxies (`127.0.0.1`/`localhost`) under non-host Docker networking.
 */
export function extractSafeBuildProxyEntries(
  env: NodeJS.ProcessEnv = process.env,
  prepareNetwork = "bridge",
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const key of BUILD_PROXY_ENV_KEYS) {
    const raw = env[key];
    if (typeof raw !== "string") continue;
    const val = raw.trim();
    if (!val || /[\r\n\0]/.test(val)) continue;
    const lowerKey = key.toLowerCase();
    const isNoProxy = lowerKey === "no_proxy";
    if (!isNoProxy) {
      if (URL_EMBEDDED_CRED_RE.test(val)) continue;
      if (
        (lowerKey === "http_proxy" || lowerKey === "https_proxy") &&
        prepareNetwork !== "host" &&
        LOOPBACK_URL_RE.test(val)
      ) {
        continue;
      }
    }
    entries.push([key, val]);
  }
  return entries;
}

/**
 * Extracts safe build-time proxy/mirror exports for `sandbox_prepare` subshells:
 * - Exported ONLY inside the transient setup subshell (never Docker `-e`), so `docker commit`
 *   never bakes host proxy URLs into committed offline snapshot images.
 */
export function buildSafePrepareProxyExports(
  env: NodeJS.ProcessEnv = process.env,
  prepareNetwork = "bridge",
): string[] {
  return extractSafeBuildProxyEntries(env, prepareNetwork).map(
    ([key, val]) => `export ${key}=${shellSingleQuote(val)}`,
  );
}

interface InFlightPreparation {
  cacheKey: string;
  snapshotImage: string;
  baseImage: string;
  claimId?: string;
  startedAtMs: number;
  phase: string;
  abortController: AbortController;
  waiters: Set<symbol>;
  outputListeners: Set<(chunk: string) => void>;
  promise: Promise<SandboxPrepareResult>;
}

/**
 * Per-execution Verifier sandbox lease (V2-aligned execution-plane ownership unit).
 * Keyed by `agentId` (falling back to `claimKey` only for direct runtime callers without `agentId`)
 * so a cancelling old verifier (`ver-1`) can NEVER destroy a replacement verifier's (`ver-2`) container.
 */
interface PersistentSandboxLease {
  leaseKey: string;
  claimKey: string;
  ownerAgentId?: string;
  containerId: string;
  containerName: string;
  image: string;
  network: string;
  compactDirHost?: string;
}

interface SelfCheckReplayConfig {
  runtimeProfile?: string;
  useInternalNetwork?: boolean;
  timeoutSec?: number;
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

/** Portable zero-CPU keepalive entrypoint for persistent per-claim verifier containers */
const PERSISTENT_KEEPALIVE_CMD = [
  "/bin/sh",
  "-c",
  "trap 'exit 0' TERM INT; while :; do sleep 3600 & wait $!; done",
];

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

async function allocateNonOverwritingLogFile(
  dir: string,
  stem: string,
  ext = ".log",
): Promise<{ filePath: string; fileName: string }> {
  await fs.mkdir(dir, { recursive: true });
  for (let attempt = 1; attempt <= 99; attempt += 1) {
    const fileName = attempt === 1 ? `${stem}${ext}` : `${stem}-${attempt}${ext}`;
    const filePath = path.join(dir, fileName);
    try {
      await fs.access(filePath);
    } catch {
      return { filePath, fileName };
    }
  }
  const fileName = `${stem}-${Date.now()}${ext}`;
  return { filePath: path.join(dir, fileName), fileName };
}

/**
 * Strips unquoted `#` shell comments while respecting `'...'`, `"..."`, and `\` escapes.
 * Prevents comment-only PoC bypasses like `true # poc.sh` while preserving legitimate L2 interpreter
 * commands and quoted `#` arguments (e.g. `python3 /audit/verified/C-001/poc.py --tag "#1"`).
 */
export function stripUnquotedShellComments(command: string): string {
  const outLines: string[] = [];
  for (const line of command.split(/\r?\n/)) {
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    let cut = line.length;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && !inSingle) {
        escaped = true;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if (ch === "#" && !inSingle && !inDouble) {
        const prev = i === 0 ? "" : line[i - 1];
        if (i === 0 || /[\s;|&()]/.test(prev)) {
          cut = i;
          break;
        }
      }
    }
    outLines.push(line.slice(0, cut));
  }
  return outLines.join("\n").trim();
}

function isContainerDeadExecError(stderrText: string): boolean {
  return /container\s+\S+\s+is not running|no such container|is restarting|is paused/i.test(stderrText);
}

/**
 * Dynamic Verification Sandbox Runtime (V1.9 Docker Engine):
 * - Process-global host Docker admission (`HostDockerScheduler`): serializes `docker commit --pause=false`
 *   and bounds concurrent prepares/starts across ALL concurrent runs on the host (HDD-safe).
 * - Persistent per-claim offline container + `docker exec` for Verifier `bash` commands (eliminates
 *   per-command cold container storms; container startup latency is NEVER billed to command timeouts).
 * - Two-phase `docker create` -> `docker start` with confirmed removal (`removeContainerConfirmed`),
 *   eliminating both `Created` orphans and running ghost containers.
 * - Clean-room Deterministic Replay: brand-new offline container mounting `/repo:ro`, `verified/<C>:ro`,
 *   and executable writable `--tmpfs /work:rw,exec,uid=...,gid=...,mode=1777,size=2g`, inheriting
 *   passing self-check options (`useInternalNetwork`, `timeoutSec`).
 */
export class DockerVerifierRuntime implements VerifierSandboxRuntime {
  private readonly opts: Required<
    Omit<
      DockerVerifierRuntimeOptions,
      | "scheduler"
      | "externalVerifyImage"
      | "externalVerifyNetwork"
      | "externalVerifyEnv"
      | "extraRoMounts"
      | "verifySeccompUnconfined"
    >
  > & {
    externalVerifyImage?: string;
    externalVerifyNetwork?: string;
    externalVerifyEnv?: Record<string, string>;
    extraRoMounts: ResolvedExtraRoMount[];
    verifySeccompUnconfined: boolean;
  };
  private readonly scheduler: HostDockerScheduler;
  private readonly snapshotCache = new Map<string, SandboxPrepareResult>();
  private readonly runSnapshots = new Map<string, SandboxPrepareResult>();
  private readonly runtimeProfiles = new Map<string, RuntimeProfileRecord>();
  private readonly preparedByClaim = new Map<string, SandboxPrepareResult>();
  private readonly inFlightPreparations = new Map<string, InFlightPreparation>();
  private readonly persistentLeases = new Map<string, PersistentSandboxLease>();
  private readonly persistentLeaseInits = new Map<string, Promise<PersistentSandboxLease>>();
  private readonly lastSelfCheckConfigByClaim = new Map<string, SelfCheckReplayConfig>();
  private readonly createdImages = new Set<string>();
  private readonly activeContainers = new Set<string>();
  private readonly pendingCleanups = new Set<Promise<void>>();
  private internalNetworkName: string | null = null;
  private internalNetworkPromise: Promise<string> | null = null;
  private validatedExternalNetwork: string | null = null;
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
      externalVerifyImage: opts.externalVerifyImage?.trim() || undefined,
      externalVerifyNetwork: opts.externalVerifyNetwork?.trim() || undefined,
      externalVerifyEnv: opts.externalVerifyEnv ? { ...opts.externalVerifyEnv } : undefined,
      extraRoMounts: opts.extraRoMounts ? [...opts.extraRoMounts] : [],
      verifySeccompUnconfined: Boolean(opts.verifySeccompUnconfined),
      commitHeartbeatMs: Math.max(250, opts.commitHeartbeatMs ?? 30_000),
      startupTimeoutSec: Math.max(15, opts.startupTimeoutSec ?? 120),
      scopeToOwnResources: opts.scopeToOwnResources ?? false,
    };
    this.scheduler = opts.scheduler ?? hostDockerScheduler;
  }

  /**
   * Validates any operator-supplied external verification image/network/mounts and registers
   * a ready `external` runtime profile so Lead skips redundant Provisioner builds and Verifiers
   * + Deterministic Replay inherit the exact prebuilt environment automatically.
   */
  async initializeExternalRuntime(): Promise<RuntimeProfileRecord | undefined> {
    if (this.opts.externalVerifyNetwork) {
      this.validatedExternalNetwork = await validateExternalVerifyNetwork(this.opts.externalVerifyNetwork);
    }

    if (!this.opts.externalVerifyImage) {
      return undefined;
    }

    let sizeLabel: string | undefined;
    try {
      const { stdout } = await execFileAsync(
        "docker",
        ["image", "inspect", "--format", "{{.Size}}", this.opts.externalVerifyImage],
        { timeout: 15_000 },
      );
      const sizeBytes = Number(stdout.trim());
      if (Number.isFinite(sizeBytes) && sizeBytes > 0) {
        sizeLabel = formatImageSize(sizeBytes);
      }
    } catch (err) {
      throw new Error(
        `--verify-image "${this.opts.externalVerifyImage}" is not available locally in Docker: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const now = new Date().toISOString();
    const envKeys = Object.keys(this.opts.externalVerifyEnv ?? {});
    const mountSummary =
      this.opts.extraRoMounts.length > 0
        ? `ro_mounts=[${this.opts.extraRoMounts.map((m) => m.containerPath).join(", ")}]`
        : "";
    const envSummary = envKeys.length > 0 ? `env_keys=[${envKeys.join(", ")}]` : "";
    const detailParts = [
      "Operator-provided prebuilt offline verification runtime (READY — do NOT spawn Provisioner unless a different runtime is needed)",
      envSummary,
      mountSummary,
      this.opts.verifySeccompUnconfined ? "seccomp=unconfined" : "",
    ].filter(Boolean);

    const rec: RuntimeProfileRecord = {
      profile: "external",
      status: "ready",
      image: this.opts.externalVerifyImage,
      buildKind: "external",
      useInternalNetwork: Boolean(this.validatedExternalNetwork && this.validatedExternalNetwork !== "none"),
      bootVerifiedOffline: true,
      sizeLabel,
      summary: detailParts.join("; "),
      createdAt: now,
      updatedAt: now,
    };
    this.runtimeProfiles.set("external", rec);
    await this.writeRuntimesLedger().catch(() => {});
    return rec;
  }

  private getHostUidGid(): { uid: number; gid: number } {
    return {
      uid: process.getuid?.() ?? 1000,
      gid: process.getgid?.() ?? 1000,
    };
  }

  private getHostUserFlag(): string {
    const { uid, gid } = this.getHostUidGid();
    return `${uid}:${gid}`;
  }

  private getRunLabelArgs(): string[] {
    return [
      "--label",
      "flint.managed=true",
      "--label",
      `flint.run_id=${this.opts.runId}`,
      "--label",
      `flint.owner_pid=${process.pid}`,
    ];
  }

  getHostPressureSummary(): string {
    return this.scheduler.formatPressureSummary();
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
    if (this.internalNetworkPromise) return this.internalNetworkPromise;
    const creating = (async () => {
      const netName = `flint-int-${sanitizeDockerTag(this.opts.runId)}-${crypto.randomBytes(3).toString("hex")}`;
      await execFileAsync("docker", ["network", "create", "--internal", netName], { timeout: 20_000 });
      this.internalNetworkName = netName;
      return netName;
    })();
    this.internalNetworkPromise = creating;
    try {
      return await creating;
    } finally {
      if (this.internalNetworkPromise === creating) {
        this.internalNetworkPromise = null;
      }
    }
  }

  getPreparedSnapshot(claimId?: string): SandboxPrepareResult | undefined {
    if (claimId) return this.preparedByClaim.get(sanitizePathSegment(claimId));
    return [...this.preparedByClaim.values()].at(-1);
  }

  listRunSnapshots(): SandboxPrepareResult[] {
    return [...this.runSnapshots.values()];
  }

  getRuntimeProfile(profile?: string): RuntimeProfileRecord | undefined {
    if (profile && profile.trim()) {
      const safe = sanitizePathSegment(profile.trim());
      return this.runtimeProfiles.get(safe);
    }
    const def = this.runtimeProfiles.get("default");
    if (def && def.status === "ready") return def;
    const anyReady = [...this.runtimeProfiles.values()].find((r) => r.status === "ready");
    return anyReady ?? def ?? [...this.runtimeProfiles.values()][0];
  }

  listRuntimeProfiles(): RuntimeProfileRecord[] {
    return [...this.runtimeProfiles.values()];
  }

  /**
   * Rehydrates previously built & verified runtime profiles from `verified/_env/_runtimes.json`
   * on `flint resume` (only keeping profiles whose Docker image still exists on host).
   */
  async hydrateRuntimesFromDisk(): Promise<RuntimeProfileRecord[]> {
    const ledgerPath = path.join(this.getEnvNotesDir(), "_runtimes.json");
    let raw: string;
    try {
      raw = await fs.readFile(ledgerPath, "utf8");
    } catch {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];

    const hydrated: RuntimeProfileRecord[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Partial<RuntimeProfileRecord>;
      if (typeof rec.profile !== "string" || !rec.profile.trim()) continue;
      const safeProfile = sanitizePathSegment(rec.profile);

      if (rec.status === "unbuildable") {
        const clean: RuntimeProfileRecord = {
          profile: safeProfile,
          status: "unbuildable",
          image: typeof rec.image === "string" ? rec.image : "",
          buildKind: rec.buildKind === "dockerfile" || rec.buildKind === "stock" ? rec.buildKind : "script",
          useInternalNetwork: Boolean(rec.useInternalNetwork),
          bootVerifiedOffline: false,
          summary: typeof rec.summary === "string" ? rec.summary : undefined,
          missingDependencies: Array.isArray(rec.missingDependencies) ? rec.missingDependencies : undefined,
          agentId: typeof rec.agentId === "string" ? rec.agentId : undefined,
          createdAt: typeof rec.createdAt === "string" ? rec.createdAt : new Date().toISOString(),
          updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
        };
        this.runtimeProfiles.set(safeProfile, clean);
        hydrated.push(clean);
        continue;
      }

      if (typeof rec.image !== "string" || !rec.image.trim()) continue;
      const imageExists = await execFileAsync("docker", ["image", "inspect", "--format", "{{.Id}}", rec.image], {
        timeout: 10_000,
      })
        .then(() => true)
        .catch(() => false);
      if (!imageExists) continue;

      let bootExists = false;
      if (typeof rec.bootScriptRelPath === "string" && rec.bootScriptRelPath.trim()) {
        bootExists = await fs
          .access(path.resolve(this.opts.auditDir, rec.bootScriptRelPath))
          .then(() => true)
          .catch(() => false);
      }

      const isReady =
        rec.status === "ready" &&
        Boolean(rec.bootVerifiedOffline) &&
        (rec.buildKind === "external" || bootExists);
      const clean: RuntimeProfileRecord = {
        profile: safeProfile,
        status: isReady ? "ready" : "building",
        image: rec.image,
        buildKind:
          rec.buildKind === "dockerfile" || rec.buildKind === "stock" || rec.buildKind === "external"
            ? rec.buildKind
            : "script",
        dockerfilePath: typeof rec.dockerfilePath === "string" ? rec.dockerfilePath : undefined,
        bootScriptRelPath: bootExists ? rec.bootScriptRelPath : undefined,
        healthcheckCmd: typeof rec.healthcheckCmd === "string" ? rec.healthcheckCmd : undefined,
        serviceUrl: typeof rec.serviceUrl === "string" ? rec.serviceUrl : undefined,
        useInternalNetwork: Boolean(rec.useInternalNetwork),
        bootVerifiedOffline: isReady,
        bootDurationMs: typeof rec.bootDurationMs === "number" ? rec.bootDurationMs : undefined,
        sizeLabel: typeof rec.sizeLabel === "string" ? rec.sizeLabel : undefined,
        buildLogPath: typeof rec.buildLogPath === "string" ? rec.buildLogPath : undefined,
        bootLogPath: typeof rec.bootLogPath === "string" ? rec.bootLogPath : undefined,
        summary: typeof rec.summary === "string" ? rec.summary : undefined,
        agentId: typeof rec.agentId === "string" ? rec.agentId : undefined,
        createdAt: typeof rec.createdAt === "string" ? rec.createdAt : new Date().toISOString(),
        updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
      };
      this.runtimeProfiles.set(safeProfile, clean);
      if (rec.image.startsWith("flint-snap-") || rec.image.startsWith("flint-env-")) {
        this.createdImages.add(rec.image);
        this.runSnapshots.set(rec.image, {
          snapshotImage: rec.image,
          baseImage: rec.dockerfilePath ? `dockerfile:${rec.dockerfilePath}` : rec.image,
          useInternalNetwork: clean.useInternalNetwork,
          logPath: clean.buildLogPath ?? "",
          cached: true,
          claimId: `_env:${safeProfile}`,
          sizeLabel: clean.sizeLabel,
          createdAt: clean.createdAt,
        });
      }
      hydrated.push(clean);
    }

    return hydrated;
  }

  private resolveReadyRuntime(profile?: string): RuntimeProfileRecord | undefined {
    if (profile && profile.trim()) {
      const rec = this.runtimeProfiles.get(sanitizePathSegment(profile.trim()));
      return rec && rec.status === "ready" && rec.bootVerifiedOffline && rec.image ? rec : undefined;
    }
    const def = this.runtimeProfiles.get("default");
    if (def && def.status === "ready" && def.bootVerifiedOffline && def.image) return def;
    return [...this.runtimeProfiles.values()].find(
      (r) => r.status === "ready" && r.bootVerifiedOffline && Boolean(r.image),
    );
  }

  formatRuntimeProfilesIndex(): string {
    const profiles = this.listRuntimeProfiles();
    if (profiles.length === 0) return "";
    const ready = profiles.filter((p) => p.status === "ready" && p.bootVerifiedOffline);
    const others = profiles.filter((p) => !(p.status === "ready" && p.bootVerifiedOffline));
    const lines: string[] = [];
    if (ready.length > 0) {
      lines.push(
        "Ready Real-Service Runtime Profiles (Provisioner-built & offline cold-boot verified — DEFAULT image for Verifiers; invoke boot script inside your PoC for real-service E2E verification):",
      );
      for (const r of ready) {
        const meta = [
          `image=\`${r.image}\``,
          r.bootScriptRelPath ? `boot=\`/audit/${r.bootScriptRelPath}\`` : null,
          r.serviceUrl ? `url=\`${r.serviceUrl}\`` : null,
          r.healthcheckCmd ? `health=\`${r.healthcheckCmd}\`` : null,
          r.bootDurationMs !== undefined ? `boot=${Math.max(1, Math.round(r.bootDurationMs / 1000))}s` : null,
          r.sizeLabel || null,
          r.buildKind === "external"
            ? `net=${this.validatedExternalNetwork ?? "none"}`
            : r.useInternalNetwork
              ? "net=--internal"
              : "net=none",
        ]
          .filter(Boolean)
          .join(" | ");
        lines.push(`- **${r.profile}** [READY]: ${meta}${r.summary ? ` — ${r.summary}` : ""}`);
      }
    }
    if (others.length > 0) {
      lines.push("Other Runtime Profiles (not yet ready):");
      for (const r of others) {
        lines.push(
          `- **${r.profile}** [${r.status.toUpperCase()}]: ${r.image || "(no image)"}${r.summary ? ` — ${r.summary}` : ""}`,
        );
      }
    }
    return lines.join("\n");
  }

  private async writeRuntimesLedger(): Promise<void> {
    const envDir = this.getEnvNotesDir();
    await fs.mkdir(envDir, { recursive: true });
    const profiles = this.listRuntimeProfiles();
    await safeAtomicWriteAuditFile(
      this.opts.auditDir,
      "verified/_env/_runtimes.json",
      JSON.stringify(profiles, null, 2) + "\n",
    );
    const mdLines = [
      "# Real-Service Runtime Profiles (Engine-Maintained, Read-Only)",
      "",
      "Built by `Provisioner` and verified by Flint inside a brand-new offline non-root container (`--network none|--internal`, `--cap-drop=ALL`, `/repo:ro`, fresh `/work`).",
      "Verifiers inherit the `default` READY runtime image automatically (or set `RUNTIME_PROFILE: <name>` in their verdict). Boot the target service inside your PoC via `/audit/verified/_env/<profile>/boot.sh`.",
      "",
      this.formatRuntimeProfilesIndex() || "(No runtime profiles built yet in this run.)",
      "",
    ];
    await safeAtomicWriteAuditFile(
      this.opts.auditDir,
      "verified/_env/_runtimes.md",
      mdLines.join("\n"),
    );
  }

  async buildRuntimeImage(input: {
    profile: string;
    dockerfilePath?: string;
    buildContextSubdir?: string;
    buildTarget?: string;
    buildArgs?: Record<string, string>;
    baseImage?: string;
    setupScript?: string;
    useInternalNetwork?: boolean;
    agentId?: string;
    signal?: AbortSignal;
    onOutput?: (chunk: string) => void;
  }): Promise<RuntimeProfileRecord> {
    const rawProfile = (input.profile || "default").trim();
    const safeProfile = sanitizePathSegment(rawProfile);
    if (!safeProfile || safeProfile.startsWith(".") || safeProfile.startsWith("_")) {
      throw new Error(`Invalid runtime profile name "${input.profile}".`);
    }

    const nowIso = new Date().toISOString();
    const existing = this.runtimeProfiles.get(safeProfile);

    // Mode 1: Native `/repo` Dockerfile via `docker build`
    if (input.dockerfilePath && input.dockerfilePath.trim()) {
      const repoReal = await fs.realpath(this.opts.repoPath);
      const rawDf = input.dockerfilePath.trim().replace(/^\/repo\/?/, "").replace(/^\/+/, "");
      if (!rawDf) {
        throw new Error("dockerfilePath must reference a Dockerfile inside /repo.");
      }
      const candidateDf = path.resolve(repoReal, rawDf);
      let realDf: string;
      try {
        realDf = await fs.realpath(candidateDf);
      } catch {
        throw new Error(`Dockerfile not found inside /repo: "${input.dockerfilePath}"`);
      }
      if (!isWithinDir(realDf, repoReal)) {
        throw new Error(
          `Security boundary violation: dockerfilePath "${input.dockerfilePath}" resolves outside /repo.`,
        );
      }
      const dfStat = await fs.stat(realDf);
      if (!dfStat.isFile()) {
        throw new Error(`dockerfilePath "${input.dockerfilePath}" is not a regular file.`);
      }

      const rawCtx = (input.buildContextSubdir ?? ".").trim().replace(/^\/repo\/?/, "").replace(/^\/+/, "") || ".";
      const candidateCtx = path.resolve(repoReal, rawCtx);
      let realCtx: string;
      try {
        realCtx = await fs.realpath(candidateCtx);
      } catch {
        throw new Error(`buildContextSubdir not found inside /repo: "${input.buildContextSubdir}"`);
      }
      if (!isWithinDir(realCtx, repoReal)) {
        throw new Error(
          `Security boundary violation: buildContextSubdir "${input.buildContextSubdir}" resolves outside /repo.`,
        );
      }
      const ctxStat = await fs.stat(realCtx);
      if (!ctxStat.isDirectory()) {
        throw new Error(`buildContextSubdir "${input.buildContextSubdir}" is not a directory.`);
      }

      const safeBuildArgs: Array<[string, string]> = [];
      const seenKeys = new Set<string>();
      for (const [k, v] of extractSafeBuildProxyEntries(process.env, this.opts.prepareNetwork)) {
        safeBuildArgs.push([k, v]);
        seenKeys.add(k);
      }
      if (input.buildArgs) {
        for (const [rawKey, rawVal] of Object.entries(input.buildArgs)) {
          const key = rawKey.trim();
          const val = String(rawVal ?? "").trim();
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\r\n\0]/.test(val)) {
            throw new Error(`Invalid Docker buildArg "${rawKey}".`);
          }
          if (seenKeys.has(key)) {
            const idx = safeBuildArgs.findIndex(([ek]) => ek === key);
            if (idx >= 0) safeBuildArgs[idx] = [key, val];
          } else {
            safeBuildArgs.push([key, val]);
            seenKeys.add(key);
          }
        }
      }

      const relDf = path.relative(repoReal, realDf).replace(/\\/g, "/");
      const relCtx = path.relative(repoReal, realCtx).replace(/\\/g, "/") || ".";
      const dfBytes = await fs.readFile(realDf);
      const buildHash = crypto
        .createHash("sha256")
        .update(
          JSON.stringify({
            profile: safeProfile,
            relDf,
            relCtx,
            target: input.buildTarget ?? "",
            args: safeBuildArgs,
            dfSha: crypto.createHash("sha256").update(dfBytes).digest("hex"),
          }),
        )
        .digest("hex")
        .slice(0, 8);

      const imageTag = `flint-env-${sanitizeDockerTag(this.opts.runId)}:${sanitizeDockerTag(safeProfile)}-${buildHash}`;
      const logsDir = path.join(this.opts.auditDir, "logs");
      const { fileName: logFileName } = await allocateNonOverwritingLogFile(
        logsDir,
        `env-build-${safeProfile}-${buildHash}`,
        ".log",
      );
      const logRelPath = `logs/${logFileName}`;
      const startMs = Date.now();
      const chunks: Buffer[] = [];
      let exitDesc = "unknown";
      let errDetail = "";

      // Docker BuildKit accepts ONLY `default`, `none`, or `host` for `--network` (`bridge` is rejected by BuildKit!).
      const buildNetwork =
        this.opts.prepareNetwork === "none" || this.opts.prepareNetwork === "host"
          ? this.opts.prepareNetwork
          : "default";

      const buildArgs: string[] = [
        "build",
        "--progress=plain",
        "--network",
        buildNetwork,
        "--label",
        "flint.managed=true",
        "--label",
        `flint.run_id=${this.opts.runId}`,
        "--label",
        `flint.profile=${sanitizeDockerTag(safeProfile)}`,
        "-f",
        realDf,
        "-t",
        imageTag,
      ];
      if (input.buildTarget && input.buildTarget.trim()) {
        buildArgs.push("--target", input.buildTarget.trim());
      }
      for (const [k, v] of safeBuildArgs) {
        buildArgs.push("--build-arg", `${k}=${v}`);
      }
      buildArgs.push(realCtx);

      // Register BEFORE spawning `docker build` so cleanup() reclaims it even on abort!
      this.createdImages.add(imageTag);

      try {
        const res = await this.scheduler.prepareLane.run(
          async () => {
            input.onOutput?.(`[flint] phase=env_build building Dockerfile (${relDf}) -> ${imageTag}...\n`);
            return this.spawnDocker(buildArgs, {
              timeoutSec: 0,
              signal: input.signal,
              onData: (chunk) => {
                chunks.push(chunk);
                input.onOutput?.(chunk.toString("utf8"));
              },
            });
          },
          {
            signal: input.signal,
            onWaitStart: (pos) =>
              input.onOutput?.(
                `[flint] phase=wait_docker_queue queued (#${pos}) for host docker build admission...\n`,
              ),
          },
        );
        exitDesc = res.signal ? `signal ${res.signal}` : `code ${res.exitCode}`;
        if (res.exitCode !== 0) {
          const tail = Buffer.concat(chunks).toString("utf8").slice(-4000);
          errDetail = `docker build (${relDf}) exited with ${exitDesc} (audit log: ${logRelPath}).\nTail:\n${tail}`;
          throw new Error(errDetail);
        }
      } catch (err) {
        if (!errDetail) errDetail = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        const header = [
          `# Flint env_build log (Dockerfile)`,
          `profile: ${safeProfile}`,
          `dockerfile: ${relDf}`,
          `context: ${relCtx}`,
          `image: ${imageTag}`,
          `duration_ms: ${Date.now() - startMs}`,
          `exit: ${exitDesc}`,
          ...(errDetail ? [`error: ${errDetail.replace(/\r?\n/g, " ").slice(0, 500)}`] : []),
          "",
        ].join("\n");
        await safeAtomicWriteAuditFile(
          this.opts.auditDir,
          logRelPath,
          `${header}${Buffer.concat(chunks).toString("utf8") || "(no docker build output)"}\n`,
        ).catch(() => {});
      }

      let sizeLabel: string | undefined;
      try {
        const { stdout } = await execFileAsync(
          "docker",
          ["image", "inspect", "--format", "{{.Size}}", imageTag],
          { timeout: 10_000 },
        );
        sizeLabel = formatImageSize(Number(stdout.trim())) || undefined;
      } catch {
        // best-effort
      }

      const snapEntry: SandboxPrepareResult = {
        snapshotImage: imageTag,
        baseImage: `dockerfile:${relDf}`,
        useInternalNetwork: Boolean(input.useInternalNetwork),
        logPath: logRelPath,
        cached: false,
        claimId: `_env:${safeProfile}`,
        durationSec: Math.max(1, Math.round((Date.now() - startMs) / 1000)),
        sizeLabel,
        createdAt: nowIso,
      };
      this.runSnapshots.set(imageTag, snapEntry);
      await this.writeSnapshotsLedger().catch(() => {});

      const rec: RuntimeProfileRecord = {
        profile: safeProfile,
        status: "building",
        image: imageTag,
        buildKind: "dockerfile",
        dockerfilePath: relDf,
        useInternalNetwork: Boolean(input.useInternalNetwork),
        bootVerifiedOffline: false,
        sizeLabel,
        buildLogPath: logRelPath,
        agentId: input.agentId,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: new Date().toISOString(),
      };
      this.runtimeProfiles.set(safeProfile, rec);
      await this.writeRuntimesLedger().catch(() => {});
      return rec;
    }

    // Mode 2 & 3: Fallback `baseImage` (+ optional `setupScript`) reusing single-flight + serialized commit!
    const baseImage = input.baseImage?.trim();
    if (!baseImage) {
      throw new Error(
        "env_build requires either `dockerfilePath` (native /repo Dockerfile) or `baseImage` (+ optional `setupScript`).",
      );
    }
    const setupScript = input.setupScript?.trim();
    const snap = await this.prepareSnapshot({
      baseImage,
      setupScript,
      useInternalNetwork: input.useInternalNetwork,
      claimId: `_env-${safeProfile}`,
      signal: input.signal,
      onOutput: input.onOutput,
    });

    const rec: RuntimeProfileRecord = {
      profile: safeProfile,
      status: "building",
      image: snap.snapshotImage,
      buildKind: setupScript ? "script" : "stock",
      useInternalNetwork: Boolean(input.useInternalNetwork ?? snap.useInternalNetwork),
      bootVerifiedOffline: false,
      sizeLabel: snap.sizeLabel,
      buildLogPath: snap.logPath || undefined,
      agentId: input.agentId,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: new Date().toISOString(),
    };
    this.runtimeProfiles.set(safeProfile, rec);
    await this.writeRuntimesLedger().catch(() => {});
    return rec;
  }

  async verifyRuntimeBoot(input: {
    profile: string;
    bootScriptRelPath: string;
    healthcheckCmd: string;
    serviceUrl?: string;
    readinessTimeoutSec?: number;
    useInternalNetwork?: boolean;
    summary?: string;
    agentId?: string;
    signal?: AbortSignal;
    onOutput?: (chunk: string) => void;
  }): Promise<{
    passed: boolean;
    runtime: RuntimeProfileRecord;
    stdout: string;
    stderr: string;
    bootLogPath: string;
    durationMs: number;
  }> {
    const startMs = Date.now();
    const safeProfile = sanitizePathSegment((input.profile || "default").trim());
    const existing = this.runtimeProfiles.get(safeProfile);
    if (!existing || !existing.image) {
      throw new Error(
        `Runtime profile "${safeProfile}" has no built image yet. Call \`env_build(profile="${safeProfile}", ...)\` first.`,
      );
    }

    const healthCmd = input.healthcheckCmd.trim();
    if (!healthCmd) {
      throw new Error("env_verify_boot requires a non-empty `healthcheckCmd`.");
    }

    const auditReal = await fs.realpath(this.opts.auditDir);
    const repoReal = await fs.realpath(this.opts.repoPath);
    const envNotesReal = await fs.realpath(this.getEnvNotesDir()).catch(async () => {
      await fs.mkdir(this.getEnvNotesDir(), { recursive: true });
      return fs.realpath(this.getEnvNotesDir());
    });

    let normalizedRel = input.bootScriptRelPath.trim();
    if (normalizedRel.startsWith("/audit/")) {
      normalizedRel = normalizedRel.slice("/audit/".length);
    } else if (normalizedRel.startsWith(`${auditReal}/`)) {
      normalizedRel = normalizedRel.slice(auditReal.length + 1);
    } else {
      normalizedRel = normalizedRel.replace(/^\/+/, "");
    }
    const candidateBoot = path.resolve(auditReal, normalizedRel);
    let realBoot: string;
    try {
      realBoot = await fs.realpath(candidateBoot);
    } catch {
      throw new Error(`Boot script not found: "${input.bootScriptRelPath}"`);
    }
    if (!isWithinDir(realBoot, envNotesReal)) {
      throw new Error(
        `Security violation: boot script "${input.bootScriptRelPath}" must reside inside /audit/verified/_env/.`,
      );
    }
    const bootStat = await fs.stat(realBoot);
    if (!bootStat.isFile() || bootStat.size === 0) {
      throw new Error(`Boot script "${normalizedRel}" must be a non-empty regular file.`);
    }

    const canonicalRel = path.relative(auditReal, realBoot).replace(/\\/g, "/");
    const containerBootPath = `/audit/verified/_env/${path.relative(envNotesReal, realBoot).replace(/\\/g, "/")}`;
    const readinessTimeoutSec = Math.min(300, Math.max(5, Math.round(input.readinessTimeoutSec ?? 45)));
    const useInternal = input.useInternalNetwork ?? existing.useInternalNetwork;
    const network = useInternal ? await this.ensureInternalNetwork() : "none";

    // Cold-boot supervisor supporting BOTH foreground (`exec server`) and background daemonized (`server &`) boot scripts.
    // Fails fast if boot.sh exits non-zero before healthcheck succeeds.
    const supervisorScript = [
      'BOOT_SCRIPT="$1"',
      'HEALTH_CMD="$2"',
      'TIMEOUT_SEC="$3"',
      'BOOT_LOG="/work/.flint-boot.log"',
      'HEALTH_OUT="/work/.flint-health.out"',
      'SH_BIN="/bin/sh"; [ -x /bin/bash ] && SH_BIN="/bin/bash"',
      '"$SH_BIN" "$BOOT_SCRIPT" >"$BOOT_LOG" 2>&1 &',
      'BOOT_PID=$!',
      'BOOT_EXITED=0',
      'ELAPSED=0',
      'PASSED=0',
      'while [ "$ELAPSED" -lt "$TIMEOUT_SEC" ]; do',
      '  if "$SH_BIN" -c "$HEALTH_CMD" >"$HEALTH_OUT" 2>&1; then',
      '    PASSED=1',
      '    break',
      '  fi',
      '  if [ "$BOOT_EXITED" -eq 0 ] && ! kill -0 "$BOOT_PID" 2>/dev/null; then',
      '    BOOT_EXITED=1',
      '    wait "$BOOT_PID"',
      '    BOOT_RC=$?',
      '    if [ "$BOOT_RC" -ne 0 ]; then',
      '      echo "[flint] boot.sh exited early with code $BOOT_RC" >&2',
      '      echo "--- /work/.flint-boot.log ---" >&2',
      '      cat "$BOOT_LOG" 2>/dev/null >&2 || true',
      '      echo "--- last healthcheck output ---" >&2',
      '      cat "$HEALTH_OUT" 2>/dev/null >&2 || true',
      '      exit "$BOOT_RC"',
      '    fi',
      '  fi',
      '  sleep 1',
      '  ELAPSED=$((ELAPSED + 1))',
      'done',
      'kill "$BOOT_PID" 2>/dev/null || true',
      'if [ "$PASSED" -eq 1 ]; then',
      '  echo "[flint] READY after ${ELAPSED}s"',
      '  echo "--- healthcheck output ---"',
      '  cat "$HEALTH_OUT" 2>/dev/null || true',
      '  echo "--- /work/.flint-boot.log ---"',
      '  cat "$BOOT_LOG" 2>/dev/null || true',
      '  exit 0',
      'fi',
      'echo "[flint] Healthcheck timed out after ${TIMEOUT_SEC}s" >&2',
      'echo "--- last healthcheck output ---" >&2',
      'cat "$HEALTH_OUT" 2>/dev/null >&2 || true',
      'echo "--- /work/.flint-boot.log ---" >&2',
      'cat "$BOOT_LOG" 2>/dev/null >&2 || true',
      'exit 124',
    ].join("\n");

    const { uid, gid } = this.getHostUidGid();
    const containerName = `flint-envboot-${sanitizeDockerTag(this.opts.runId)}-${sanitizeDockerTag(safeProfile)}-${crypto.randomBytes(2).toString("hex")}`;
    const createArgs = this.buildOfflineContainerCreateArgs({
      containerName,
      network,
      image: existing.image,
      repoReal,
      workMountArgs: ["--tmpfs", `/work:rw,exec,uid=${uid},gid=${gid},mode=1777,size=2g`],
      envNotesDir: envNotesReal,
      cmdArgs: [
        "/bin/sh",
        "-c",
        supervisorScript,
        "--",
        containerBootPath,
        healthCmd,
        String(readinessTimeoutSec),
      ],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let containerId: string | null = null;
    let passed = false;
    let resolvedExit = -1;

    const logsDir = path.join(this.opts.auditDir, "logs");
    const { fileName: bootLogName } = await allocateNonOverwritingLogFile(
      logsDir,
      `env-boot-${safeProfile}`,
      ".log",
    );
    const bootLogRelPath = `logs/${bootLogName}`;

    try {
      const createStartMs = Date.now();
      containerId = await this.scheduler.startLane.run(
        () =>
          this.createContainer(createArgs, containerName, {
            signal: input.signal,
            timeoutSec: this.opts.startupTimeoutSec,
          }),
        { signal: input.signal },
      );
      this.scheduler.recordStartLatency(Date.now() - createStartMs);

      const res = await this.spawnDockerSplit(["start", "-a", containerId], {
        timeoutSec: readinessTimeoutSec + 25,
        minTimeoutSec: 10,
        signal: input.signal,
        onStdout: (c) => {
          stdoutChunks.push(c);
          input.onOutput?.(c.toString("utf8"));
        },
        onStderr: (c) => {
          stderrChunks.push(c);
          input.onOutput?.(c.toString("utf8"));
        },
        onAbortContainer: containerId,
      });
      resolvedExit = res.exitCode ?? -1;
      passed = resolvedExit === 0;
    } catch (err) {
      stderrChunks.push(
        Buffer.from(`\n[Flint env_verify_boot Error]: ${err instanceof Error ? err.message : String(err)}\n`),
      );
      passed = false;
    } finally {
      if (containerId) {
        this.activeContainers.delete(containerId);
        await removeContainerConfirmed(containerId, { attempts: 3, timeoutMs: 20_000 });
      } else {
        await removeContainerConfirmed(containerName, { attempts: 2, timeoutMs: 15_000 });
      }
    }

    const durationMs = Date.now() - startMs;
    const stdout = Buffer.concat(stdoutChunks).toString("utf8");
    const stderr = Buffer.concat(stderrChunks).toString("utf8");

    const fullBootLog = [
      `# Flint Offline Cold-Boot Verification`,
      `profile: ${safeProfile}`,
      `image: ${existing.image}`,
      `network: ${network}`,
      `boot_script: ${containerBootPath}`,
      `healthcheck: ${healthCmd}`,
      `service_url: ${input.serviceUrl ?? ""}`,
      `exit_code: ${resolvedExit}`,
      `passed: ${passed}`,
      `duration_ms: ${durationMs}`,
      ``,
      `## STDOUT`,
      stdout || "(empty)",
      ``,
      `## STDERR`,
      stderr || "(empty)",
      ``,
    ].join("\n");
    await safeAtomicWriteAuditFile(this.opts.auditDir, bootLogRelPath, fullBootLog).catch(() => {});

    const updated: RuntimeProfileRecord = {
      ...existing,
      status: passed ? "ready" : "building",
      bootScriptRelPath: canonicalRel,
      healthcheckCmd: healthCmd,
      serviceUrl: input.serviceUrl?.trim() || existing.serviceUrl,
      useInternalNetwork: useInternal,
      bootVerifiedOffline: passed,
      bootDurationMs: durationMs,
      bootLogPath: bootLogRelPath,
      summary: input.summary?.trim() || existing.summary,
      agentId: input.agentId ?? existing.agentId,
      updatedAt: new Date().toISOString(),
    };
    this.runtimeProfiles.set(safeProfile, updated);
    await this.writeRuntimesLedger().catch(() => {});

    return {
      passed,
      runtime: updated,
      stdout,
      stderr,
      bootLogPath: bootLogRelPath,
      durationMs,
    };
  }

  async recordUnbuildableRuntime(input: {
    profile: string;
    summary: string;
    missingDependencies?: string[];
    agentId?: string;
  }): Promise<RuntimeProfileRecord> {
    const safeProfile = sanitizePathSegment((input.profile || "default").trim());
    const nowIso = new Date().toISOString();
    const existing = this.runtimeProfiles.get(safeProfile);
    const rec: RuntimeProfileRecord = {
      profile: safeProfile,
      status: "unbuildable",
      image: existing?.image ?? "",
      buildKind: existing?.buildKind ?? "script",
      dockerfilePath: existing?.dockerfilePath,
      useInternalNetwork: existing?.useInternalNetwork ?? false,
      bootVerifiedOffline: false,
      buildLogPath: existing?.buildLogPath,
      bootLogPath: existing?.bootLogPath,
      summary: input.summary.trim() || "Target runtime cannot be booted offline.",
      missingDependencies: input.missingDependencies?.filter(Boolean),
      agentId: input.agentId ?? existing?.agentId,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    this.runtimeProfiles.set(safeProfile, rec);
    await this.writeRuntimesLedger().catch(() => {});
    return rec;
  }

  private getEnvNotesDir(): string {
    return path.join(this.opts.auditDir, "verified", "_env");
  }

  private formatInFlightBuildLines(): string[] {
    if (this.inFlightPreparations.size === 0) return [];
    const now = Date.now();
    return [...this.inFlightPreparations.values()].map((f) => {
      const elapsedSec = Math.max(0, Math.round((now - f.startedAtMs) / 1000));
      const meta = [
        f.claimId ? `claim=${f.claimId}` : null,
        `base=${f.baseImage}`,
        `phase=${f.phase}`,
        `elapsed=${elapsedSec}s`,
        `waiters=${f.waiters.size}`,
      ]
        .filter(Boolean)
        .join(" | ");
      return `- \`${f.snapshotImage}\` [IN PROGRESS: ${meta}]`;
    });
  }

  private async writeSnapshotsLedger(): Promise<void> {
    const envDir = this.getEnvNotesDir();
    await fs.mkdir(envDir, { recursive: true });
    const snapshots = this.listRunSnapshots();
    const inFlightLines = this.formatInFlightBuildLines();
    const lines = [
      "# Run Snapshots (Engine-Maintained, Read-Only)",
      "",
      "Pass any committed `snapshotImage` below (or any official stock image such as `golang:1.26-bookworm` / `python:3.12-slim`) as `baseImage` in `sandbox_prepare` with omitted `setupScript` for instant reuse with zero commit overhead, or provide `setupScript` to layer incremental installs on top.",
      "Do NOT reference an `[IN PROGRESS]` snapshot tag as `baseImage` until it moves into the committed list above (or pass the identical `(baseImage, setupScript)` to join the in-flight single-flight build).",
      "",
    ];
    if (snapshots.length === 0) {
      lines.push("(No committed snapshots built yet in this run.)");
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
    if (inFlightLines.length > 0) {
      lines.push("", "## In-Progress Peer Builds (Not Yet Committed)", ...inFlightLines);
    }
    await safeAtomicWriteAuditFile(this.opts.auditDir, "verified/_env/_snapshots.md", lines.join("\n") + "\n");
  }

  async formatPeerEnvIndex(): Promise<string> {
    const runtimeIndex = this.formatRuntimeProfilesIndex().trim();
    const snapshots = this.listRunSnapshots();
    const inFlightLines = this.formatInFlightBuildLines();
    const envDir = this.getEnvNotesDir();
    let noteFiles: string[] = [];
    try {
      const entries = await fs.readdir(envDir);
      noteFiles = entries
        .filter(
          (f) =>
            f.endsWith(".md") &&
            !f.startsWith(".") &&
            f !== "_snapshots.md" &&
            f !== "_runtimes.md",
        )
        .sort()
        .map((f) => `/audit/verified/_env/${f}`);
    } catch {
      // directory not created yet
    }

    if (!runtimeIndex && snapshots.length === 0 && inFlightLines.length === 0 && noteFiles.length === 0) {
      return "";
    }

    const parts: string[] = [];
    if (runtimeIndex) {
      parts.push(runtimeIndex);
    }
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
    if (inFlightLines.length > 0) {
      parts.push(
        "In-Progress Peer Builds (currently building — avoid rebuilding identical stacks in parallel; wait until committed before passing the snapshot tag):",
        ...inFlightLines,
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

  private trackPendingCleanup(promise: Promise<void>): void {
    const tracked = promise.catch(() => {});
    this.pendingCleanups.add(tracked);
    void tracked.finally(() => {
      this.pendingCleanups.delete(tracked);
    });
  }

  /**
   * Two-phase container creation (`docker create`) with separate startup timeout and race-free abort cleanup:
   * If `signal` aborts while `docker create` is already in-flight inside `dockerd`, we do NOT prematurely
   * sever the CLI socket (which causes `docker rm -f` to race ahead of `POST /containers/create` and leave
   * `Created` orphans on slow HDDs). Instead we wait for `docker create` to finish (within a grace window)
   * and immediately remove the exact created container ID, tracked in `pendingCleanups` for `cleanup()`.
   */
  private async createContainer(
    createArgs: string[],
    containerName: string,
    opts: { signal?: AbortSignal; timeoutSec?: number },
  ): Promise<string> {
    if (opts.signal?.aborted) throw new Error("aborted");
    const timeoutSec = Math.max(15, opts.timeoutSec ?? this.opts.startupTimeoutSec);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    const createAbort = new AbortController();
    let callerAborted = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const onCallerAbort = () => {
      callerAborted = true;
      // Give dockerd up to 15s to finish in-flight POST /containers/create so we get the exact ID to remove cleanly.
      graceTimer = setTimeout(() => createAbort.abort(), 15_000);
      graceTimer.unref();
    };
    opts.signal?.addEventListener("abort", onCallerAbort, { once: true });

    const createPromise = this.spawnDockerSplit(["create", ...createArgs], {
      timeoutSec,
      signal: createAbort.signal,
      onStdout: (c) => stdout.push(c),
      onStderr: (c) => stderr.push(c),
    });

    // Ensure that even if caller aborts & races ahead, cleanup waits for docker create to settle + remove!
    const cleanupOnAbort = (async () => {
      try {
        const res = await createPromise;
        if (callerAborted || res.exitCode !== 0) {
          const id = Buffer.concat(stdout).toString("utf8").trim().split(/\r?\n/)[0]?.trim();
          await removeContainerConfirmed(id || containerName, { attempts: 3, timeoutMs: 20_000 });
        }
      } catch {
        await removeContainerConfirmed(containerName, { attempts: 3, timeoutMs: 20_000 });
      } finally {
        if (graceTimer) clearTimeout(graceTimer);
        opts.signal?.removeEventListener("abort", onCallerAbort);
      }
    })();
    this.trackPendingCleanup(cleanupOnAbort);

    try {
      const res = await createPromise;
      if (graceTimer) clearTimeout(graceTimer);
      opts.signal?.removeEventListener("abort", onCallerAbort);

      const id = Buffer.concat(stdout).toString("utf8").trim().split(/\r?\n/)[0]?.trim();
      if (callerAborted || opts.signal?.aborted) {
        await removeContainerConfirmed(id || containerName, { attempts: 3, timeoutMs: 20_000 });
        throw new Error("aborted");
      }
      if (res.exitCode !== 0) {
        await removeContainerConfirmed(id || containerName, { attempts: 2, timeoutMs: 15_000 });
        const detail = Buffer.concat(stderr).toString("utf8").trim() || Buffer.concat(stdout).toString("utf8").trim();
        throw new SandboxInfraError(
          "container_create_failed",
          `docker create failed (exit=${res.exitCode}): ${detail.slice(-600)}`,
        );
      }
      if (!id) {
        await removeContainerConfirmed(containerName, { attempts: 2, timeoutMs: 15_000 });
        throw new SandboxInfraError("container_create_failed", "docker create returned empty container ID");
      }
      this.activeContainers.add(id);
      return id;
    } catch (err) {
      if (graceTimer) clearTimeout(graceTimer);
      opts.signal?.removeEventListener("abort", onCallerAbort);
      if (callerAborted || opts.signal?.aborted || (err instanceof Error && err.message === "aborted")) {
        throw new Error("aborted");
      }
      if (isSandboxInfraError(err)) throw err;
      if (err instanceof Error && err.message.startsWith("timeout:")) {
        throw new SandboxInfraError(
          "container_start_timeout",
          `docker create timed out after ${timeoutSec}s under host Docker congestion; command was NOT executed.`,
        );
      }
      throw new SandboxInfraError(
        "container_create_failed",
        `docker create error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async ensureImageAvailable(
    image: string,
    opts: { signal?: AbortSignal; onOutput?: (chunk: string) => void },
  ): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync(
        "docker",
        ["image", "inspect", "--format", "{{.Size}}", image],
        { timeout: 15_000 },
      );
      return formatImageSize(Number(stdout.trim())) || undefined;
    } catch {
      // Not present locally — pull under prepareLane so concurrent pulls don't saturate daemon/disk
    }

    opts.onOutput?.(`[flint] phase=pull pulling base image ${image}...\n`);
    await this.scheduler.prepareLane.run(
      async () => {
        const stderr: Buffer[] = [];
        const stdout: Buffer[] = [];
        const res = await this.spawnDockerSplit(["pull", image], {
          timeoutSec: 0,
          signal: opts.signal,
          onStdout: (c) => {
            stdout.push(c);
            opts.onOutput?.(c.toString("utf8"));
          },
          onStderr: (c) => {
            stderr.push(c);
            opts.onOutput?.(c.toString("utf8"));
          },
        });
        if (res.exitCode !== 0) {
          const detail = (Buffer.concat(stderr).toString("utf8") || Buffer.concat(stdout).toString("utf8")).trim();
          throw new Error(`Failed to pull base image "${image}" (exit=${res.exitCode}): ${detail.slice(-1000)}`);
        }
      },
      {
        signal: opts.signal,
        onWaitStart: (pos) =>
          opts.onOutput?.(`[flint] phase=wait_docker_queue queued (#${pos}) to pull base image ${image}...\n`),
      },
    );

    try {
      const { stdout } = await execFileAsync(
        "docker",
        ["image", "inspect", "--format", "{{.Size}}", image],
        { timeout: 15_000 },
      );
      return formatImageSize(Number(stdout.trim())) || undefined;
    } catch {
      return undefined;
    }
  }

  private async destroyPersistentLease(leaseKey: string): Promise<void> {
    const existing = this.persistentLeases.get(leaseKey);
    if (!existing) return;
    this.persistentLeases.delete(leaseKey);
    this.activeContainers.delete(existing.containerId);
    await removeContainerConfirmed(existing.containerId, { attempts: 3, timeoutMs: 20_000 });
  }

  /**
   * Releases the persistent sandbox lease for a finished/cancelled verifier.
   * When `agentId` is provided, destroys ONLY that agent's lease so a cancelling old verifier
   * can NEVER touch a newly spawned replacement verifier's container for the same claim!
   */
  async releaseClaimContainer(claimId: string, agentId?: string): Promise<void> {
    const claimKey = sanitizePathSegment(claimId || "general");
    if (agentId) {
      const leaseKey = sanitizePathSegment(agentId);
      const pendingInit = this.persistentLeaseInits.get(leaseKey);
      if (pendingInit) {
        await pendingInit.catch(() => {});
      }
      await this.destroyPersistentLease(leaseKey);
      return;
    }

    // No agentId specified (direct runtime caller / pre-final-replay cleanup): release all leases bound to `claimKey`
    const matchingKeys: string[] = [];
    for (const [key, lease] of this.persistentLeases.entries()) {
      if (lease.claimKey === claimKey || key === claimKey) matchingKeys.push(key);
    }
    for (const key of matchingKeys) {
      const pendingInit = this.persistentLeaseInits.get(key);
      if (pendingInit) await pendingInit.catch(() => {});
      await this.destroyPersistentLease(key);
    }
    const directPending = this.persistentLeaseInits.get(claimKey);
    if (directPending) {
      await directPending.catch(() => {});
      await this.destroyPersistentLease(claimKey);
    }
  }

  private async attachWaiterToInFlight(
    flight: InFlightPreparation,
    claimKey: string,
    useInternalNetwork: boolean | undefined,
    signal: AbortSignal | undefined,
    onOutput: ((chunk: string) => void) | undefined,
    isJoiner: boolean,
  ): Promise<SandboxPrepareResult> {
    if (signal?.aborted) {
      throw new Error("aborted");
    }

    const token = Symbol("prepare-waiter");
    flight.waiters.add(token);
    if (onOutput) {
      flight.outputListeners.add(onOutput);
      if (isJoiner) {
        const elapsedSec = Math.max(0, Math.round((Date.now() - flight.startedAtMs) / 1000));
        try {
          onOutput(
            `[flint] phase=wait_peer_build joining in-progress snapshot ${flight.snapshotImage} (phase=${flight.phase}, elapsed=${elapsedSec}s)...\n`,
          );
        } catch {
          // ignore listener errors
        }
      }
    }

    let onAbort: (() => void) | undefined;
    try {
      const baseResult = await new Promise<SandboxPrepareResult>((resolve, reject) => {
        if (signal) {
          onAbort = () => {
            flight.waiters.delete(token);
            if (onOutput) flight.outputListeners.delete(onOutput);
            // Ref-counted single-flight: only abort the shared container when the LAST waiter cancels!
            if (flight.waiters.size === 0) {
              flight.abortController.abort();
            }
            reject(new Error("aborted"));
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
        flight.promise.then(resolve, reject);
      });

      const resolved: SandboxPrepareResult = {
        ...baseResult,
        cached: isJoiner ? true : baseResult.cached,
        useInternalNetwork: useInternalNetwork ?? baseResult.useInternalNetwork,
      };
      this.preparedByClaim.set(claimKey, resolved);
      await this.destroyPersistentContainerIfStale(claimKey, resolved.snapshotImage, resolved.useInternalNetwork);
      return resolved;
    } finally {
      flight.waiters.delete(token);
      if (onOutput) flight.outputListeners.delete(onOutput);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }

  private async destroyPersistentContainerIfStale(
    claimKey: string,
    desiredImage: string,
    useInternalNetwork: boolean,
  ): Promise<void> {
    const desiredNet = useInternalNetwork ? (this.internalNetworkName ?? "internal-pending") : "none";
    for (const [leaseKey, lease] of [...this.persistentLeases.entries()]) {
      if (lease.claimKey !== claimKey) continue;
      if (lease.image !== desiredImage || lease.network !== desiredNet) {
        await this.destroyPersistentLease(leaseKey);
      }
    }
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
      await this.destroyPersistentContainerIfStale(claimKey, reused.snapshotImage, reused.useInternalNetwork);
      return reused;
    }

    if (!setupScript) {
      const inFlightMatch = [...this.inFlightPreparations.values()].find(
        (f) => f.snapshotImage === baseImage,
      );
      if (inFlightMatch) {
        throw new Error(
          `Snapshot "${baseImage}" is still building (phase=${inFlightMatch.phase}, claim=${inFlightMatch.claimId ?? "peer"}) and is not committed yet. Wait for it to finish before reusing.`,
        );
      }
      if (baseImage.startsWith("flint-snap-")) {
        throw new Error(
          `Unknown run snapshot "${baseImage}" (available: ${[...this.runSnapshots.keys()].join(", ") || "none built yet"}).`,
        );
      }
      // Direct stock base-image selection (e.g. `golang:1.26-bookworm`, `python:3.12-slim`) with ZERO commit overhead!
      const startMs = Date.now();
      const sizeLabel = await this.ensureImageAvailable(baseImage, {
        signal: input.signal,
        onOutput: input.onOutput,
      });
      const stockResult: SandboxPrepareResult = {
        snapshotImage: baseImage,
        baseImage,
        useInternalNetwork: Boolean(input.useInternalNetwork),
        logPath: "",
        cached: true,
        claimId: input.claimId,
        durationSec: Math.max(0, Math.round((Date.now() - startMs) / 1000)),
        sizeLabel,
        createdAt: new Date().toISOString(),
      };
      this.preparedByClaim.set(claimKey, stockResult);
      await this.destroyPersistentContainerIfStale(claimKey, stockResult.snapshotImage, stockResult.useInternalNetwork);
      return stockResult;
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
      await this.destroyPersistentContainerIfStale(claimKey, reused.snapshotImage, reused.useInternalNetwork);
      return reused;
    }

    // Ref-counted single-flight: join identical in-progress build instead of launching duplicate container
    const existingFlight = this.inFlightPreparations.get(cacheKey);
    if (existingFlight) {
      return this.attachWaiterToInFlight(
        existingFlight,
        claimKey,
        input.useInternalNetwork,
        input.signal,
        input.onOutput,
        true,
      );
    }

    const startMs = Date.now();
    const snapshotImage = `flint-snap-${sanitizeDockerTag(this.opts.runId)}:${cacheKey}`;
    const abortController = new AbortController();
    const flight: InFlightPreparation = {
      cacheKey,
      snapshotImage,
      baseImage,
      claimId: input.claimId,
      startedAtMs: startMs,
      phase: "wait_docker_queue",
      abortController,
      waiters: new Set(),
      outputListeners: new Set(),
      promise: Promise.resolve() as unknown as Promise<SandboxPrepareResult>,
    };

    const broadcastOutput = (text: string): void => {
      for (const listener of flight.outputListeners) {
        try {
          listener(text);
        } catch {
          // ignore listener errors
        }
      }
    };

    const runBuild = async (): Promise<SandboxPrepareResult> => {
      const repoReal = await fs.realpath(this.opts.repoPath);
      const logsDir = path.join(this.opts.auditDir, "logs");
      const { fileName: logFileName } = await allocateNonOverwritingLogFile(
        logsDir,
        `sandbox-prepare-${cacheKey}`,
        ".log",
      );
      const logRelPath = `logs/${logFileName}`;

      const containerName = `flint-prep-${sanitizeDockerTag(this.opts.runId)}-${cacheKey}-${crypto.randomBytes(2).toString("hex")}`;
      let containerId: string | null = null;
      const chunks: Buffer[] = [];
      let finalExitDesc = "unknown";
      let buildErrorDetail = "";
      let commitHeartbeatTimer: NodeJS.Timeout | undefined;

      const proxyExports = buildSafePrepareProxyExports(process.env, this.opts.prepareNetwork);
      const wrappedSetup = [
        "umask 022",
        "mkdir -p /opt/flint && cd /opt/flint",
        'printf "[flint] phase=setup running setupScript...\\n"',
        "(",
        'export GOFLAGS="${GOFLAGS:--buildvcs=false}"',
        "export GIT_CONFIG_COUNT=1",
        "export GIT_CONFIG_KEY_0=safe.directory",
        "export GIT_CONFIG_VALUE_0='*'",
        ...proxyExports,
        setupScript,
        ")",
        "__flint_rc=$?",
        'if [ "$__flint_rc" -ne 0 ]; then exit "$__flint_rc"; fi',
        'printf "[flint] phase=post_setup cleaning package download caches & normalizing /opt/flint permissions...\\n"',
        "rm -rf /var/cache/apt/archives/*.deb /var/cache/apt/archives/partial/*.deb /var/lib/apt/lists/* /root/.cache/pip /root/.cache/uv /root/.npm/_cacache 2>/dev/null || true",
        'find /opt/flint -xdev \\( -type d ! -perm -0005 -exec chmod a+rx {} + \\) -o \\( -type f -perm -0100 ! -perm -0005 -exec chmod a+rx {} + \\) -o \\( -type f ! -perm -0004 -exec chmod a+r {} + \\) 2>/dev/null || true',
        'printf "[flint] phase=post_setup done\\n"',
      ].join("\n");

      const createArgs = [
        "--name",
        containerName,
        ...this.getRunLabelArgs(),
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

      try {
        // Ensure image exists locally before entering setup create so pull progress streams cleanly
        await this.ensureImageAvailable(baseImage, {
          signal: abortController.signal,
          onOutput: broadcastOutput,
        });

        // Bounded host-wide prepare concurrency so simultaneous multi-run installs don't saturate IOPS
        const setupExit = await this.scheduler.prepareLane.run(
          async () => {
            flight.phase = "setup";
            await this.writeSnapshotsLedger().catch(() => {});

            containerId = await this.createContainer(createArgs, containerName, {
              signal: abortController.signal,
              timeoutSec: this.opts.startupTimeoutSec,
            });

            return this.spawnDocker(["start", "-a", containerId], {
              timeoutSec: 0,
              signal: abortController.signal,
              onAbortContainer: containerId,
              onData: (chunk) => {
                chunks.push(chunk);
                const str = chunk.toString("utf8");
                if (str.includes("[flint] phase=post_setup")) {
                  flight.phase = "post_setup";
                }
                broadcastOutput(str);
              },
            });
          },
          {
            signal: abortController.signal,
            onWaitStart: (pos) => {
              flight.phase = "wait_docker_queue";
              broadcastOutput(
                `[flint] phase=wait_docker_queue queued (#${pos}) for host sandbox_prepare admission (${this.scheduler.formatPressureSummary() || "busy"})...\n`,
              );
            },
          },
        );

        finalExitDesc = setupExit.signal ? `signal ${setupExit.signal}` : `code ${setupExit.exitCode}`;
        if (setupExit.exitCode !== 0) {
          const tail = Buffer.concat(chunks).toString("utf8").slice(-4000);
          buildErrorDetail = `sandbox_prepare exited with ${finalExitDesc} (audit log: ${logRelPath}).\nTail:\n${tail}`;
          throw new Error(buildErrorDetail);
        }

        // Probe writable layer size before committing so Watchdog/Lead know expected commit cost
        let layerSizeNote = "";
        try {
          const { stdout: rwOut } = await execFileAsync(
            "docker",
            ["inspect", "--size", "--format", "{{.SizeRw}}", containerId!],
            { timeout: 10_000 },
          );
          const rwLabel = formatImageSize(Number(rwOut.trim()));
          if (rwLabel) layerSizeNote = `, writable layer ~${rwLabel}`;
        } catch {
          // best-effort diagnostic
        }

        // Serialize `docker commit` across ALL runs on the host to prevent SATA HDD / overlay2 thrashing!
        await this.scheduler.commitLane.run(
          async () => {
            flight.phase = "docker_commit";
            await this.writeSnapshotsLedger().catch(() => {});

            // Register BEFORE spawning `docker commit` so cleanup() reclaims the image even on abort!
            this.createdImages.add(snapshotImage);

            const commitStartMs = Date.now();
            broadcastOutput(
              `[flint] phase=docker_commit committing snapshot ${snapshotImage} (setup took ${Math.round((commitStartMs - startMs) / 1000)}s${layerSizeNote})...\n`,
            );

            commitHeartbeatTimer = setInterval(() => {
              const commitElapsed = Math.max(1, Math.round((Date.now() - commitStartMs) / 1000));
              broadcastOutput(
                `[flint] phase=docker_commit still committing ${snapshotImage} (${commitElapsed}s elapsed${layerSizeNote})...\n`,
              );
            }, this.opts.commitHeartbeatMs);
            commitHeartbeatTimer.unref();

            const commitStdout: Buffer[] = [];
            const commitStderr: Buffer[] = [];
            try {
              // Container has already exited cleanly, so `--pause=false` avoids unnecessary pause overhead
              const commitRes = await this.spawnDockerSplit(
                [
                  "commit",
                  "--pause=false",
                  "--change",
                  "LABEL flint.managed=true",
                  "--change",
                  `LABEL flint.run_id=${this.opts.runId}`,
                  containerId!,
                  snapshotImage,
                ],
                {
                  timeoutSec: 0,
                  signal: abortController.signal,
                  onAbortContainer: containerId!,
                  onStdout: (c) => commitStdout.push(c),
                  onStderr: (c) => commitStderr.push(c),
                },
              );

              if (commitRes.exitCode !== 0) {
                const cOut = Buffer.concat(commitStdout).toString("utf8").trim();
                const cErr = Buffer.concat(commitStderr).toString("utf8").trim();
                const detail = [cErr, cOut].filter(Boolean).join("\n") || "(no docker commit stderr)";
                buildErrorDetail = `docker commit failed (${commitRes.signal ? `signal ${commitRes.signal}` : `exit ${commitRes.exitCode}`}) for ${snapshotImage}: ${detail.slice(-2000)} (audit log: ${logRelPath})`;
                throw new Error(buildErrorDetail);
              }
            } finally {
              if (commitHeartbeatTimer) {
                clearInterval(commitHeartbeatTimer);
                commitHeartbeatTimer = undefined;
              }
            }
          },
          {
            signal: abortController.signal,
            onWaitStart: (pos) => {
              flight.phase = "wait_commit_slot";
              broadcastOutput(
                `[flint] phase=wait_commit_slot queued (#${pos}) waiting for serialized host docker commit slot...\n`,
              );
            },
          },
        );

        let sizeLabel: string | undefined;
        try {
          const { stdout: sizeOut } = await execFileAsync(
            "docker",
            ["image", "inspect", "--format", "{{.Size}}", snapshotImage],
            { timeout: 10_000 },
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
        return result;
      } catch (err) {
        if (!buildErrorDetail) {
          buildErrorDetail = err instanceof Error ? err.message : String(err);
        }
        throw err;
      } finally {
        if (commitHeartbeatTimer) clearInterval(commitHeartbeatTimer);
        // Lossless persistence: ALWAYS flush build log even on abort or zero-output crash!
        const header = [
          `# Flint sandbox_prepare log`,
          `base_image: ${baseImage}`,
          `snapshot_image: ${snapshotImage}`,
          `cache_key: ${cacheKey}`,
          `duration_ms: ${Date.now() - startMs}`,
          `aborted: ${abortController.signal.aborted}`,
          `exit: ${finalExitDesc}`,
          ...(buildErrorDetail ? [`error: ${buildErrorDetail.replace(/\r?\n/g, " ").slice(0, 500)}`] : []),
          "",
        ].join("\n");
        const body = Buffer.concat(chunks).toString("utf8");
        await safeAtomicWriteAuditFile(
          this.opts.auditDir,
          logRelPath,
          `${header}${body || "(no container output)"}\n`,
        ).catch(() => {});

        if (containerId) {
          this.activeContainers.delete(containerId);
          await removeContainerConfirmed(containerId, { attempts: 3, timeoutMs: 20_000 });
        } else {
          await removeContainerConfirmed(containerName, { attempts: 2, timeoutMs: 15_000 });
        }
        this.inFlightPreparations.delete(cacheKey);
        await this.writeSnapshotsLedger().catch(() => {});
      }
    };

    flight.promise = runBuild();
    flight.promise.catch(() => {});
    this.inFlightPreparations.set(cacheKey, flight);
    await this.writeSnapshotsLedger().catch(() => {});

    return this.attachWaiterToInFlight(
      flight,
      claimKey,
      input.useInternalNetwork,
      input.signal,
      input.onOutput,
      false,
    );
  }

  /**
   * Writes a transient `0600` Docker `--env-file` so operator-provided `--verify-env` values
   * never appear in host process arguments (`ps`), and returns its cleanup path.
   */
  private async writeTransientVerifyEnvFile(): Promise<string | undefined> {
    const env = this.opts.externalVerifyEnv;
    if (!env || Object.keys(env).length === 0) return undefined;
    const filePath = path.join(
      os.tmpdir(),
      `flint-env-${sanitizeDockerTag(this.opts.runId)}-${crypto.randomBytes(6).toString("hex")}.env`,
    );
    const lines = Object.entries(env).map(([k, v]) => `${k}=${v}`);
    await fs.writeFile(filePath, lines.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
    return filePath;
  }

  /**
   * Single unified offline Docker container argument builder shared by both persistent Verifier
   * containers and ephemeral clean-room Deterministic Replay containers so security boundaries,
   * user mapping, and env vars never drift.
   */
  private buildOfflineContainerCreateArgs(params: {
    containerName: string;
    network: string;
    image: string;
    repoReal: string;
    claimDir?: string;
    safeClaim?: string;
    claimMountMode?: "rw" | "ro";
    workMountArgs: string[];
    envNotesDir?: string;
    compactDir?: { hostPath: string; containerPath: string };
    verifyEnvFilePath?: string;
    cmdArgs: string[];
  }): string[] {
    const args = [
      "--name",
      params.containerName,
      ...this.getRunLabelArgs(),
      "--user",
      this.getHostUserFlag(),
      "--network",
      params.network,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      ...(this.opts.verifySeccompUnconfined ? ["--security-opt=seccomp=unconfined"] : []),
      "--memory",
      this.opts.verifyMemory,
      "--shm-size=1g",
      "--pids-limit=2048",
      ...params.workMountArgs,
      "-e",
      "HOME=/work",
      "-e",
      "XDG_CACHE_HOME=/work/.cache",
      "-e",
      "GOCACHE=/work/.cache/go-build",
      "-e",
      "TMPDIR=/tmp",
      ...(params.verifyEnvFilePath ? ["--env-file", params.verifyEnvFilePath] : []),
      "-v",
      `${params.repoReal}:/repo:ro`,
    ];
    for (const mount of this.opts.extraRoMounts) {
      args.push("-v", `${mount.hostReal}:${mount.containerPath}:ro`);
    }
    if (params.claimDir && params.safeClaim) {
      args.push(
        "-v",
        `${params.claimDir}:/audit/verified/${params.safeClaim}:${params.claimMountMode ?? "ro"}`,
      );
    }
    if (params.envNotesDir) {
      args.push("-v", `${params.envNotesDir}:/audit/verified/_env:ro`);
    }
    if (params.compactDir) {
      args.push("-v", `${params.compactDir.hostPath}:${params.compactDir.containerPath}:ro`);
    }
    args.push("-w", "/work", params.image, ...params.cmdArgs);
    return args;
  }

  /**
   * Ensures a single persistent offline container lease exists for `leaseKey`.
   * Does NOT issue a redundant `docker inspect` RPC before every `docker exec` (which falsely
   * destroys healthy containers when inspect slows under HDD load); instead `execVerifierCommand`
   * runs `docker exec` directly and recreates only if Docker reports the container is dead.
   */
  private async ensurePersistentVerifierLease(params: {
    leaseKey: string;
    claimKey: string;
    ownerAgentId?: string;
    image: string;
    network: string;
    repoReal: string;
    workDir: string;
    verifiedClaimDir: string;
    envNotesDir: string;
    compactDir?: { hostPath: string; containerPath: string };
    signal?: AbortSignal;
  }): Promise<PersistentSandboxLease> {
    const existing = this.persistentLeases.get(params.leaseKey);
    if (
      existing &&
      existing.image === params.image &&
      existing.network === params.network &&
      existing.compactDirHost === params.compactDir?.hostPath
    ) {
      return existing;
    }
    if (existing) {
      await this.destroyPersistentLease(params.leaseKey);
    }

    const inFlight = this.persistentLeaseInits.get(params.leaseKey);
    if (inFlight) {
      const lease = await inFlight;
      if (
        lease.image === params.image &&
        lease.network === params.network &&
        lease.compactDirHost === params.compactDir?.hostPath
      ) {
        return lease;
      }
      await this.destroyPersistentLease(params.leaseKey);
    }

    const initPromise = (async (): Promise<PersistentSandboxLease> => {
      const startAttemptMs = Date.now();
      return this.scheduler.startLane.run(
        async () => {
          const containerName = `flint-ver-${sanitizeDockerTag(this.opts.runId)}-${sanitizeDockerTag(params.leaseKey)}-${crypto.randomBytes(2).toString("hex")}`;
          const verifyEnvFilePath = await this.writeTransientVerifyEnvFile();
          let containerId: string;
          try {
            const createArgs = this.buildOfflineContainerCreateArgs({
              containerName,
              network: params.network,
              image: params.image,
              repoReal: params.repoReal,
              claimDir: params.verifiedClaimDir,
              safeClaim: params.claimKey,
              claimMountMode: "rw",
              workMountArgs: ["-v", `${params.workDir}:/work:rw`],
              envNotesDir: params.envNotesDir,
              compactDir: params.compactDir,
              verifyEnvFilePath,
              cmdArgs: PERSISTENT_KEEPALIVE_CMD,
            });

            containerId = await this.createContainer(createArgs, containerName, {
              signal: params.signal,
              timeoutSec: this.opts.startupTimeoutSec,
            });
          } finally {
            if (verifyEnvFilePath) {
              await fs.unlink(verifyEnvFilePath).catch(() => {});
            }
          }

          try {
            const startStderr: Buffer[] = [];
            const startRes = await this.spawnDockerSplit(["start", containerId], {
              timeoutSec: this.opts.startupTimeoutSec,
              signal: params.signal,
              onStderr: (c) => startStderr.push(c),
            });
            if (startRes.exitCode !== 0) {
              const detail = Buffer.concat(startStderr).toString("utf8").trim();
              throw new SandboxInfraError(
                "container_start_failed",
                `docker start failed (exit=${startRes.exitCode}): ${detail.slice(-600)}`,
              );
            }
          } catch (err) {
            this.activeContainers.delete(containerId);
            await removeContainerConfirmed(containerId, { attempts: 3, timeoutMs: 20_000 });
            if (err instanceof Error && err.message === "aborted") throw err;
            if (isSandboxInfraError(err)) throw err;
            if (err instanceof Error && err.message.startsWith("timeout:")) {
              throw new SandboxInfraError(
                "container_start_timeout",
                `docker start timed out after ${this.opts.startupTimeoutSec}s under host Docker congestion; command was NOT executed.`,
              );
            }
            throw new SandboxInfraError(
              "container_start_failed",
              `docker start error: ${err instanceof Error ? err.message : String(err)}`,
            );
          }

          this.scheduler.recordStartLatency(Date.now() - startAttemptMs);
          const created: PersistentSandboxLease = {
            leaseKey: params.leaseKey,
            claimKey: params.claimKey,
            ownerAgentId: params.ownerAgentId,
            containerId,
            containerName,
            image: params.image,
            network: params.network,
            compactDirHost: params.compactDir?.hostPath,
          };
          this.persistentLeases.set(params.leaseKey, created);
          return created;
        },
        { signal: params.signal },
      );
    })();

    this.persistentLeaseInits.set(params.leaseKey, initPromise);
    try {
      return await initPromise;
    } finally {
      if (this.persistentLeaseInits.get(params.leaseKey) === initPromise) {
        this.persistentLeaseInits.delete(params.leaseKey);
      }
    }
  }

  /**
   * Precisely kills any processes inside the persistent verifier container belonging to a timed-out
   * or aborted `docker exec` call via `FLINT_EXEC_TOKEN`. Returns false if cleanup fails so caller
   * can safely destroy & recreate the tainted container.
   */
  private async terminateVerifierExec(containerId: string, execToken: string): Promise<boolean> {
    if (!containerId || !execToken) return false;
    const script =
      'for p in /proc/[0-9]*; do [ -r "$p/environ" ] || continue; ' +
      'if tr "\\0" "\\n" < "$p/environ" 2>/dev/null | grep -qxF "FLINT_EXEC_TOKEN=$1"; then ' +
      'pid="${p#/proc/}"; [ "$pid" != "$$" ] && kill -KILL "$pid" 2>/dev/null || true; fi; done; ' +
      'for p in /proc/[0-9]*; do [ -r "$p/environ" ] || continue; ' +
      'if tr "\\0" "\\n" < "$p/environ" 2>/dev/null | grep -qxF "FLINT_EXEC_TOKEN=$1"; then ' +
      'pid="${p#/proc/}"; [ "$pid" != "$$" ] && exit 1; fi; done; exit 0';
    try {
      await execFileAsync("docker", ["exec", containerId, "/bin/sh", "-c", script, "_", execToken], {
        timeout: 8000,
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Executes a Verifier command via `docker exec` inside the claim's persistent offline container
   * (`--network none` or `--internal`). Container startup is timed separately from command execution.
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
    const defaultReadyRuntime = this.resolveReadyRuntime();
    const image = input.image ?? snap?.snapshotImage ?? defaultReadyRuntime?.image ?? this.opts.defaultImage;
    const useInternal =
      input.useInternalNetwork ?? snap?.useInternalNetwork ?? defaultReadyRuntime?.useInternalNetwork ?? false;
    const network = this.validatedExternalNetwork ?? (useInternal ? await this.ensureInternalNetwork() : "none");

    let compactDir: { hostPath: string; containerPath: string } | undefined;
    if (input.agentId) {
      const safeAgent = sanitizePathSegment(input.agentId);
      const ownCompactDir = path.join(this.opts.auditDir, "logs", "compact", safeAgent);
      try {
        await fs.access(ownCompactDir);
        compactDir = {
          hostPath: ownCompactDir,
          containerPath: `/audit/logs/compact/${safeAgent}`,
        };
      } catch {
        // no compaction archives yet for this verifier
      }
    }

    const leaseKey = input.agentId ? sanitizePathSegment(input.agentId) : safeClaim;

    // Try up to 2 attempts: if a cached persistent lease died (e.g. OOM-killed), recreate once cleanly.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const hadCachedLease = this.persistentLeases.has(leaseKey);
      // Phase 1: Ensure persistent container lease is ready (separate startup timeout; never billed to command timeout!)
      const lease = await this.ensurePersistentVerifierLease({
        leaseKey,
        claimKey: safeClaim,
        ownerAgentId: input.agentId,
        image,
        network,
        repoReal,
        workDir,
        verifiedClaimDir,
        envNotesDir,
        compactDir,
        signal: input.signal,
      });

      // Phase 2: Execute command via fast `docker exec` — command timer starts ONLY NOW!
      const execToken = crypto.randomUUID();
      const execArgs = [
        "exec",
        "-w",
        "/work",
        "-e",
        `FLINT_EXEC_TOKEN=${execToken}`,
        lease.containerId,
        ...preferBashShellArgs(input.command),
      ];

      let cleanupPromise: Promise<void> | null = null;
      const stderrChunks: Buffer[] = [];
      let receivedStdout = false;
      try {
        const res = await this.spawnDockerSplit(execArgs, {
          timeoutSec: input.timeoutSec ?? 0,
          minTimeoutSec: 1,
          signal: input.signal,
          onStdout: (c) => {
            receivedStdout = true;
            input.onData?.(c);
          },
          onStderr: (c) => {
            stderrChunks.push(c);
            input.onData?.(c);
          },
          onTerminate: () => {
            cleanupPromise = (async () => {
              const clean = await this.terminateVerifierExec(lease.containerId, execToken);
              if (!clean) {
                // Tainted or wedged container: destroy immediately so next command gets a clean sandbox
                await this.destroyPersistentLease(leaseKey);
              }
            })();
          },
        });

        // If cached container had silently died before this exec, recreate once transparently
        if (
          attempt === 0 &&
          hadCachedLease &&
          res.exitCode !== 0 &&
          !receivedStdout &&
          isContainerDeadExecError(Buffer.concat(stderrChunks).toString("utf8"))
        ) {
          await this.destroyPersistentLease(leaseKey);
          continue;
        }
        return res;
      } finally {
        if (cleanupPromise) {
          await cleanupPromise;
        }
      }
    }
    throw new SandboxInfraError("container_unhealthy", "Persistent verifier container failed after recreation.");
  }

  /**
   * Independent Deterministic Replay Check:
   * - Safely normalizes `/audit/...` or host-prefixed `pocRelPath` inside try/catch (never throws uncaught).
   * - Enforces that PoC file exists, is non-empty, lies inside `verified/<CLAIM_ID>/`, and that
   *   `command` explicitly references the PoC script (prevents cheating `POC_COMMAND: true`).
   * - Spins up a brand-new `--user uid:gid` offline container via two-phase `create -> start -a`
   *   mounting `/repo:ro`, `verified/<CLAIM_ID>:ro`, and executable writable `--tmpfs /work:rw,exec,...`.
   * - In `mode === "self_check"`, records passing `(useInternalNetwork, timeoutSec)` so the final
   *   engine gate automatically inherits matching runtime parameters.
   */
  async runDeterministicReplay(input: {
    claimId: string;
    pocRelPath: string;
    command: string;
    image?: string;
    runtimeProfile?: string;
    useInternalNetwork?: boolean;
    timeoutSec?: number;
    mode?: "self_check" | "final_gate";
    signal?: AbortSignal;
  }): Promise<ReplayCheckResult> {
    const startMs = Date.now();
    const isSelfCheck = input.mode === "self_check";
    const safeClaim = sanitizePathSegment(input.claimId);
    const auditReal = await fs.realpath(this.opts.auditDir);
    const claimDir = path.join(auditReal, "verified", safeClaim);
    await fs.mkdir(claimDir, { recursive: true });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let containerId: string | null = null;
    let containerName: string | undefined;

    try {
      const repoReal = await fs.realpath(this.opts.repoPath);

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

      const pocBase = path.basename(realPoc);
      const containerPocPath = `/audit/verified/${safeClaim}/${path.relative(claimDir, realPoc).replace(/\\/g, "/")}`;
      const cmd = input.command.trim();
      const uncommentedCmd = stripUnquotedShellComments(cmd);
      if (
        !uncommentedCmd ||
        (!uncommentedCmd.includes(pocBase) &&
          !uncommentedCmd.includes(containerPocPath) &&
          !uncommentedCmd.includes(normalizedRel))
      ) {
        throw new Error(
          `Replay rejected: POC_COMMAND must execute the PoC artifact (${containerPocPath} or ${pocBase}), got: "${cmd}"`,
        );
      }

      const snap = this.preparedByClaim.get(safeClaim);
      const inherited = !isSelfCheck ? this.lastSelfCheckConfigByClaim.get(safeClaim) : undefined;
      const requestedProfile = input.runtimeProfile ?? inherited?.runtimeProfile;
      const requestedRuntime = requestedProfile ? this.resolveReadyRuntime(requestedProfile) : undefined;
      const fallbackReadyRuntime = this.resolveReadyRuntime();
      const image =
        input.image ??
        requestedRuntime?.image ??
        snap?.snapshotImage ??
        fallbackReadyRuntime?.image ??
        this.opts.defaultImage;
      const useInternal =
        input.useInternalNetwork ??
        inherited?.useInternalNetwork ??
        requestedRuntime?.useInternalNetwork ??
        snap?.useInternalNetwork ??
        fallbackReadyRuntime?.useInternalNetwork ??
        false;
      const effectiveTimeoutSec = input.timeoutSec ?? inherited?.timeoutSec ?? 300;
      const network = this.validatedExternalNetwork ?? (useInternal ? await this.ensureInternalNetwork() : "none");

      containerName = `flint-replay-${sanitizeDockerTag(this.opts.runId)}-${crypto.randomBytes(3).toString("hex")}`;

      const envNotesDir = this.getEnvNotesDir();
      await fs.mkdir(envNotesDir, { recursive: true });
      const { uid, gid } = this.getHostUidGid();
      const verifyEnvFilePath = await this.writeTransientVerifyEnvFile();
      try {
        const createArgs = this.buildOfflineContainerCreateArgs({
          containerName,
          network,
          image,
          repoReal,
          claimDir,
          safeClaim,
          claimMountMode: "ro",
          // V1.9 FIX: Explicit `exec` so compiled binaries inside `/work` run identically in dev & replay!
          workMountArgs: ["--tmpfs", `/work:rw,exec,uid=${uid},gid=${gid},mode=1777,size=2g`],
          // Mount `/audit/verified/_env:ro` so PoCs can invoke Provisioner's immutable `boot.sh` in clean-room replay!
          envNotesDir,
          verifyEnvFilePath,
          cmdArgs: preferBashShellArgs(cmd),
        });

        // Phase 1: Create container under host `startLane` (separate startup timeout; never billed to replay timeout)
        const createStartMs = Date.now();
        containerId = await this.scheduler.startLane.run(
          () =>
            this.createContainer(createArgs, containerName!, {
              signal: input.signal,
              timeoutSec: this.opts.startupTimeoutSec,
            }),
          { signal: input.signal },
        );
        this.scheduler.recordStartLatency(Date.now() - createStartMs);
      } finally {
        if (verifyEnvFilePath) {
          await fs.unlink(verifyEnvFilePath).catch(() => {});
        }
      }

      // Phase 2: Start attached and wait for PoC execution (replay timeout starts ONLY now)
      const { exitCode } = await this.spawnDockerSplit(["start", "-a", containerId], {
        timeoutSec: effectiveTimeoutSec,
        minTimeoutSec: 1,
        signal: input.signal,
        onStdout: (c) => stdoutChunks.push(c),
        onStderr: (c) => stderrChunks.push(c),
        onAbortContainer: containerId,
      });

      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const durationMs = Date.now() - startMs;
      const resolvedExit = exitCode ?? -1;

      // Physical check: if `docker start -a` failed because the container NEVER actually started
      // (daemon/overlay2 error), classify as `infraFailure` rather than PoC assertion failure!
      let startInfraFailure = false;
      if (resolvedExit !== 0) {
        try {
          const { stdout: stateOut } = await execFileAsync(
            "docker",
            ["inspect", "--format", "{{.State.StartedAt}}\t{{.State.Error}}", containerId],
            { timeout: 10_000 },
          );
          const [startedAt = "", stateErr = ""] = stateOut.trim().split("\t");
          if (startedAt.startsWith("0001-01-01") || stateErr.trim().length > 0) {
            startInfraFailure = true;
          }
        } catch {
          // If stderr clearly reports daemon start failure, honor that physical fact too
          if (/error response from daemon:/i.test(stderr)) {
            startInfraFailure = true;
          }
        }
      }

      if (isSelfCheck) {
        if (resolvedExit === 0) {
          this.lastSelfCheckConfigByClaim.set(safeClaim, {
            runtimeProfile: requestedProfile,
            useInternalNetwork: useInternal,
            timeoutSec: effectiveTimeoutSec,
          });
        }
        return {
          passed: resolvedExit === 0,
          exitCode: resolvedExit,
          stdout,
          stderr,
          logPath: "",
          pocSha256,
          pocBytes,
          durationMs,
          ...(startInfraFailure ? { infraFailure: true } : {}),
        };
      }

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
        `infra_failure: ${startInfraFailure}`,
        `duration_ms: ${durationMs}`,
        ``,
        `## STDOUT`,
        stdout,
        ``,
        `## STDERR`,
        stderr,
      ].join("\n");

      const replayRelPath = `verified/${safeClaim}/replay.log`;
      await safeAtomicWriteAuditFile(this.opts.auditDir, replayRelPath, fullLog, {
        archivePrevious: true,
      });
      const replayLogSha256 = crypto.createHash("sha256").update(fullLog, "utf8").digest("hex");

      return {
        passed: resolvedExit === 0,
        exitCode: resolvedExit,
        stdout,
        stderr,
        logPath: replayRelPath,
        pocSha256,
        pocBytes,
        replayLogSha256,
        durationMs,
        ...(startInfraFailure ? { infraFailure: true } : {}),
      };
    } catch (err) {
      const durationMs = Date.now() - startMs;
      const errMsg = err instanceof Error ? err.message : String(err);
      const infraFailure = isSandboxInfraError(err);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = `${Buffer.concat(stderrChunks).toString("utf8")}\n[Flint Replay Error]: ${errMsg}`.trim();
      const replayRelPath = `verified/${safeClaim}/replay.log`;
      if (!isSelfCheck && !input.signal?.aborted) {
        await safeAtomicWriteAuditFile(
          this.opts.auditDir,
          replayRelPath,
          `exit_code: -1\ninfra_failure: ${infraFailure}\nerror: ${errMsg}\n\nSTDOUT:\n${stdout}\n\nSTDERR:\n${stderr}\n`,
          { archivePrevious: true },
        ).catch(() => {});
      }
      return {
        passed: false,
        exitCode: -1,
        stdout,
        stderr,
        logPath: isSelfCheck ? "" : replayRelPath,
        durationMs,
        infraFailure,
      };
    } finally {
      if (containerId) {
        this.activeContainers.delete(containerId);
        await removeContainerConfirmed(containerId, { attempts: 3, timeoutMs: 20_000 });
      } else if (containerName) {
        await removeContainerConfirmed(containerName, { attempts: 2, timeoutMs: 15_000 });
      }
    }
  }

  private spawnDocker(
    args: string[],
    opts: {
      timeoutSec: number;
      minTimeoutSec?: number;
      signal?: AbortSignal;
      onData?: (chunk: Buffer) => void;
      onAbortContainer?: string;
      onTerminate?: () => void;
    },
  ): Promise<{ exitCode: number | null; signal?: NodeJS.Signals | null }> {
    return this.spawnDockerSplit(args, {
      timeoutSec: opts.timeoutSec,
      minTimeoutSec: opts.minTimeoutSec,
      signal: opts.signal,
      onStdout: opts.onData,
      onStderr: opts.onData,
      onAbortContainer: opts.onAbortContainer,
      onTerminate: opts.onTerminate,
    });
  }

  private spawnDockerSplit(
    args: string[],
    opts: {
      timeoutSec: number;
      minTimeoutSec?: number;
      signal?: AbortSignal;
      onStdout?: (chunk: Buffer) => void;
      onStderr?: (chunk: Buffer) => void;
      onAbortContainer?: string;
      onTerminate?: () => void;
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
      let terminated = false;

      const terminate = () => {
        if (terminated) return;
        terminated = true;
        killProcessTree(child.pid);
        opts.onTerminate?.();
        if (opts.onAbortContainer) {
          void removeContainerConfirmed(opts.onAbortContainer, { attempts: 2, timeoutMs: 15_000 });
        }
      };

      const onAbort = () => terminate();
      if (opts.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }

      const minSec = opts.minTimeoutSec ?? 10;
      const effectiveTimeoutSec = opts.timeoutSec > 0 ? Math.max(minSec, opts.timeoutSec) : 0;
      const timer =
        effectiveTimeoutSec > 0
          ? setTimeout(() => {
              timedOut = true;
              terminate();
            }, effectiveTimeoutSec * 1000)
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
          reject(new Error(`timeout:${effectiveTimeoutSec}`));
        } else {
          resolve({ exitCode: code, signal: closeSignal });
        }
      });
    });
  }

  async cleanup(): Promise<void> {
    // Abort any still-in-flight prepare builds first
    for (const flight of this.inFlightPreparations.values()) {
      flight.abortController.abort();
    }
    this.inFlightPreparations.clear();

    // Wait for any in-flight `docker create` abort cleanups to finish settling before sweeping!
    if (this.pendingCleanups.size > 0) {
      await Promise.allSettled([...this.pendingCleanups]);
    }

    // Tear down all persistent verifier leases first
    for (const key of [...this.persistentLeases.keys()]) {
      await this.destroyPersistentLease(key);
    }

    const containersToRemove = new Set<string>(this.activeContainers);
    if (!this.opts.scopeToOwnResources) {
      try {
        const { stdout } = await execFileAsync(
          "docker",
          ["ps", "-aq", "--filter", `label=flint.run_id=${this.opts.runId}`],
          { timeout: 20_000 },
        );
        for (const id of stdout.split(/\s+/)) {
          if (id.trim()) containersToRemove.add(id.trim());
        }
      } catch {
        // ignore docker query failures during teardown
      }
    }
    for (const container of containersToRemove) {
      await removeContainerConfirmed(container, { attempts: 3, timeoutMs: 20_000 });
      this.activeContainers.delete(container);
    }

    const imagesToRemove = new Set<string>(this.createdImages);
    if (!this.opts.scopeToOwnResources) {
      const runSnapPattern = `flint-snap-${sanitizeDockerTag(this.opts.runId)}:*`;
      const runEnvPattern = `flint-env-${sanitizeDockerTag(this.opts.runId)}:*`;
      for (const filterArgs of [
        ["images", "--format", "{{.Repository}}:{{.Tag}}", "--filter", `reference=${runSnapPattern}`],
        ["images", "--format", "{{.Repository}}:{{.Tag}}", "--filter", `reference=${runEnvPattern}`],
        ["images", "-q", "--filter", `label=flint.run_id=${this.opts.runId}`],
      ]) {
        try {
          const { stdout } = await execFileAsync("docker", filterArgs, { timeout: 20_000 });
          for (const img of stdout.split(/\r?\n/)) {
            const clean = img.trim();
            if (clean && clean !== "<none>:<none>") imagesToRemove.add(clean);
          }
        } catch {
          // ignore docker query failures during teardown
        }
      }
    }
    for (const image of imagesToRemove) {
      await execFileAsync("docker", ["rmi", "-f", image], { timeout: 20_000 }).catch(() => {});
      this.createdImages.delete(image);
    }
    if (this.internalNetworkName) {
      const net = this.internalNetworkName;
      this.internalNetworkName = null;
      await execFileAsync("docker", ["network", "rm", net], { timeout: 15_000 }).catch(() => {});
    }
    if (this.workRoot) {
      const dir = this.workRoot;
      this.workRoot = null;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
