#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { FlintRunner } from "../runner.js";
import { FlintTerminalUI } from "./tui.js";
import { discoverSkillsFromDirs } from "../roles/skills.js";
import { parseExtraRoMountSpec } from "../sandbox/docker.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  amber: "\x1b[33m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
};

interface ParsedArgs {
  command: string;
  positional: string[];
  flags: Record<string, string | boolean | string[]>;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "help";
  const rest = command === "help" && argv[0]?.startsWith("-") ? argv : argv.slice(1);
  const positional: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  const multiFlags = new Set(["skills", "skill", "verify-env", "extra-ro-mount"]);
  const booleanFlags = new Set([
    "json",
    "fresh-round",
    "no-dynamic",
    "unsafe-host-bash",
    "verify-seccomp-unconfined",
    "non-interactive",
    "help",
    "version",
  ]);

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg === "-v") {
      flags.version = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        if (multiFlags.has(key)) {
          const prev = (flags[key] as string[] | undefined) ?? [];
          flags[key] = [...prev, val];
        } else {
          flags[key] = val;
        }
        continue;
      }

      const key = arg.slice(2);
      if (booleanFlags.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        i += 1;
        if (multiFlags.has(key)) {
          const prev = (flags[key] as string[] | undefined) ?? [];
          flags[key] = [...prev, next];
        } else {
          flags[key] = next;
        }
      } else {
        flags[key] = true;
      }
      continue;
    }
    positional.push(arg);
  }

  return { command, positional, flags };
}

function printHelp(): void {
  console.log(`
${ANSI.bold}${ANSI.amber}Flint${ANSI.reset} ${ANSI.dim}v0.1.0 — AI-Native White-Box Security Audit & Verification Workbench${ANSI.reset}

${ANSI.bold}USAGE${ANSI.reset}
  flint doctor                                     Check bwrap/Docker sandboxes, tools & model credentials
  flint audit <repo> [options]                     Start a zero-prep white-box security audit
  flint resume <audit-dir> [--instruction "<focus>"] [--json]   Resume or run a follow-up wave on disk blackboard
  flint ask <audit-dir> <claim-id> "<question>"    Ask Adversary/Verifier a contextual follow-up on a claim
  flint serve [--host 127.0.0.1] [--port 3737]     Launch local HTTP/WS Control Plane & Web Workbench UI

${ANSI.bold}AUDIT OPTIONS${ANSI.reset}
  --audit-dir <path>         Custom /audit blackboard output directory
  --budget <usd>             Optional global budget cap in USD (default: 0 / unlimited)
  --wall-clock <minutes>     Optional wall-clock ceiling in minutes (default: 0 / unlimited)
  --concurrency <n>          Max concurrent child agents (default: 6)
  --context <file>           External trusted human business-boundary Markdown file
  --skills <dir>             External read-only skills directory (repeatable)
  --fresh-round              De-anchored fresh round (physically hides prior notes/)
  --no-dynamic               Disable Docker Verifier dynamic PoC execution
  --verify-image <image>     Prebuilt offline Docker verification image (skips Provisioner)
  --verify-network <net>     Pre-isolated target network (--internal net or container:<id>)
  --verify-env <K=V>         Inject non-secret env var into Verifier & Replay (repeatable)
  --verify-env-file <file>   Load non-secret KEY=VALUE env vars for Verifier & Replay
  --extra-ro-mount <h:/env/c> Mount read-only host path under /env/<name> (repeatable)
  --verify-memory <size>     Memory limit for Verifier & Replay containers (default: 4g)
  --verify-seccomp-unconfined Opt-in seccomp=unconfined for offline sanitizer/ASLR verification
  --unsafe-host-bash         Explicit opt-in if neither bwrap nor Docker is available
  --json                     Emit raw FlintEvent NDJSON stream (ideal for CI)
  --non-interactive          Disable interactive Steer prompt

${ANSI.bold}ASK OPTIONS${ANSI.reset}
  --role <adversary|verifier>  Reviewer role for contextual follow-up (default: adversary)
`);
}

function strFlag(flags: ParsedArgs["flags"], key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function numFlag(flags: ParsedArgs["flags"], key: string): number | undefined {
  const v = strFlag(flags, key);
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function resolveBuiltWebDist(): string | undefined {
  const candidates = [
    path.resolve(__dirname, "../../web/dist"),
    path.resolve(process.cwd(), "web/dist"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) {
      return dir;
    }
  }
  return undefined;
}

export async function runCli(argv = process.argv.slice(2)): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (parsed.flags.version) {
    console.log("0.1.0");
    return 0;
  }
  if (parsed.flags.help || parsed.command === "help") {
    printHelp();
    return 0;
  }

  const runner = new FlintRunner();

  if (parsed.command === "doctor") {
    const report = await runner.getDoctor();
    if (parsed.flags.json) {
      console.log(JSON.stringify(report, null, 2));
      return report.checks.some((c) => c.status === "error") ? 1 : 0;
    }

    console.log(`${ANSI.bold}${ANSI.amber}Flint Doctor${ANSI.reset} ${ANSI.dim}(Node ${report.nodeVersion})${ANSI.reset}\n`);
    for (const check of report.checks) {
      const icon =
        check.status === "ok"
          ? `${ANSI.green}✓${ANSI.reset}`
          : check.status === "warn"
            ? `${ANSI.amber}!${ANSI.reset}`
            : `${ANSI.red}✗${ANSI.reset}`;
      console.log(`${icon} ${ANSI.bold}${check.name}${ANSI.reset}: ${check.detail}`);
      if (check.remediation) {
        console.log(`  ${ANSI.dim}→ ${check.remediation}${ANSI.reset}`);
      }
    }
    return report.checks.some((c) => c.status === "error") ? 1 : 0;
  }

  if (parsed.command === "audit") {
    const repoPath = parsed.positional[0];
    if (!repoPath) {
      console.error(`${ANSI.red}Error:${ANSI.reset} missing <repo> path. Run \`flint --help\`.`);
      return 1;
    }

    const auditDir = strFlag(parsed.flags, "audit-dir");
    const freshRound = Boolean(parsed.flags["fresh-round"]);
    const skillsFlags = [
      ...((parsed.flags.skills as string[] | undefined) ?? []),
      ...((parsed.flags.skill as string[] | undefined) ?? []),
    ];
    const verifyEnvList = (parsed.flags["verify-env"] as string[] | undefined) ?? [];
    let verifyEnv: Record<string, string> | undefined;
    if (verifyEnvList.length > 0) {
      verifyEnv = {};
      for (const item of verifyEnvList) {
        const eq = item.indexOf("=");
        if (eq <= 0) {
          console.error(`${ANSI.red}Error:${ANSI.reset} invalid --verify-env "${item}": expected KEY=VALUE.`);
          return 1;
        }
        verifyEnv[item.slice(0, eq)] = item.slice(eq + 1);
      }
    }
    const extraMountList = (parsed.flags["extra-ro-mount"] as string[] | undefined) ?? [];
    let extraRoMounts;
    try {
      extraRoMounts = extraMountList.length > 0 ? extraMountList.map(parseExtraRoMountSpec) : undefined;
    } catch (err) {
      console.error(`${ANSI.red}Error:${ANSI.reset} ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }

    const session =
      freshRound && auditDir
        ? await runner.startFreshRound(auditDir, {
            repoPath,
            budgetUsd: numFlag(parsed.flags, "budget"),
            wallClockMinutes: numFlag(parsed.flags, "wall-clock"),
            maxConcurrentAgents: numFlag(parsed.flags, "concurrency"),
            businessContextPath: strFlag(parsed.flags, "context"),
            enableDynamicVerification: parsed.flags["no-dynamic"] ? false : undefined,
            verifyImage: strFlag(parsed.flags, "verify-image"),
            verifyNetwork: strFlag(parsed.flags, "verify-network"),
            verifyEnv,
            verifyEnvFile: strFlag(parsed.flags, "verify-env-file"),
            extraRoMounts,
            verifySeccompUnconfined: Boolean(parsed.flags["verify-seccomp-unconfined"]),
            verifyMemory: strFlag(parsed.flags, "verify-memory"),
          })
        : await runner.startAudit({
            repoPath,
            auditDir,
            budgetUsd: numFlag(parsed.flags, "budget"),
            wallClockMinutes: numFlag(parsed.flags, "wall-clock"),
            maxConcurrentAgents: numFlag(parsed.flags, "concurrency"),
            businessContextPath: strFlag(parsed.flags, "context"),
            skillsDirs: skillsFlags.length > 0 ? skillsFlags : undefined,
            freshRound,
            enableDynamicVerification: parsed.flags["no-dynamic"] ? false : undefined,
            unsafeHostBash: Boolean(parsed.flags["unsafe-host-bash"]),
            verifyImage: strFlag(parsed.flags, "verify-image"),
            verifyNetwork: strFlag(parsed.flags, "verify-network"),
            verifyEnv,
            verifyEnvFile: strFlag(parsed.flags, "verify-env-file"),
            extraRoMounts,
            verifySeccompUnconfined: Boolean(parsed.flags["verify-seccomp-unconfined"]),
            verifyMemory: strFlag(parsed.flags, "verify-memory"),
          });

    const ui = new FlintTerminalUI({
      orchestrator: session.orchestrator,
      eventBus: session.eventBus,
      jsonMode: Boolean(parsed.flags.json),
      nonInteractive: Boolean(parsed.flags["non-interactive"]),
    });
    ui.start();
    try {
      await session.done;
      return 0;
    } catch (err) {
      console.error(`${ANSI.red}Audit error:${ANSI.reset} ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    } finally {
      ui.stop();
    }
  }

  if (parsed.command === "resume") {
    const auditDir = parsed.positional[0];
    if (!auditDir) {
      console.error(`${ANSI.red}Error:${ANSI.reset} missing <audit-dir>.`);
      return 1;
    }
    const instruction = strFlag(parsed.flags, "instruction");
    const session = await runner.resumeAudit(auditDir, instruction ? { instruction } : undefined);
    const ui = new FlintTerminalUI({
      orchestrator: session.orchestrator,
      eventBus: session.eventBus,
      jsonMode: Boolean(parsed.flags.json),
      nonInteractive: Boolean(parsed.flags["non-interactive"]),
    });
    ui.start();
    try {
      await session.done;
      return 0;
    } catch (err) {
      console.error(`${ANSI.red}Resume error:${ANSI.reset} ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    } finally {
      ui.stop();
    }
  }

  if (parsed.command === "ask") {
    const [auditDir, claimId, ...questionParts] = parsed.positional;
    const question = questionParts.join(" ").trim();
    if (!auditDir || !claimId || !question) {
      console.error(`${ANSI.red}Error:${ANSI.reset} usage: flint ask <audit-dir> <claim-id> "<question>"`);
      return 1;
    }
    const roleFlag = strFlag(parsed.flags, "role");
    const role: "adversary" | "verifier" = roleFlag === "verifier" ? "verifier" : "adversary";
    const entry = await runner.askClaim(auditDir, claimId, question, role);
    if (parsed.flags.json) {
      console.log(JSON.stringify(entry, null, 2));
    } else {
      console.log(`${ANSI.bold}${ANSI.cyan}[${entry.role} · ${entry.model}]${ANSI.reset}\n\n${entry.answer}`);
    }
    return 0;
  }

  if (parsed.command === "serve") {
    const { startFlintServer } = await import("../server/index.js");
    const host = strFlag(parsed.flags, "host") ?? "127.0.0.1";
    const port = numFlag(parsed.flags, "port") ?? 3737;
    const staticDir = resolveBuiltWebDist();

    const srv = await startFlintServer({
      host,
      port,
      runner,
      staticDir,
      skillsDetector: (dirs) => discoverSkillsFromDirs(dirs),
    });

    console.log(
      `${ANSI.bold}${ANSI.amber}Flint Control Plane & Workbench${ANSI.reset} listening at ${ANSI.cyan}${srv.url}${ANSI.reset}`,
    );
    if (staticDir) {
      console.log(`${ANSI.dim}Serving built Web Workbench from ${staticDir}${ANSI.reset}`);
    } else {
      console.log(`${ANSI.dim}API/WS ready (run \`npm run build:web\` or \`npm run dev:web\` for the UI)${ANSI.reset}`);
    }

    await new Promise<void>((resolve) => {
      const stop = async () => {
        console.log(`\n${ANSI.dim}Shutting down Flint server...${ANSI.reset}`);
        await srv.close();
        resolve();
      };
      process.once("SIGINT", () => void stop());
      process.once("SIGTERM", () => void stop());
    });
    return 0;
  }

  console.error(`${ANSI.red}Unknown command:${ANSI.reset} ${parsed.command}`);
  printHelp();
  return 1;
}

// P1-10 FIX: Resolve symlinks via realpathSync so npm-installed symlinked `flint` bin executes cleanly!
const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
})();
if (isMain) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
