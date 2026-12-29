import readline from "node:readline";
import type { DeliveryBehavior, FlintEvent, TelemetrySnapshot } from "../types.js";
import type { IAuditEventBus, IAuditOrchestrator } from "../core-interfaces.js";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  amber: "\x1b[33m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
};

function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

export interface InteractiveTuiOptions {
  orchestrator: IAuditOrchestrator;
  eventBus: IAuditEventBus;
  jsonMode?: boolean;
  nonInteractive?: boolean;
}

/**
 * Low-noise Interactive Terminal UI for Flint V1:
 * - Prints clean structured milestone tree (no concurrent token flooding!)
 * - Supports live `Steer >` input at the bottom (with `/steer`, `/queue`, `/interrupt`, `/cancel <id>`, `/status`, `/focus <id>`, `/abort`)
 * - Automatically degrades cleanly to milestone logs or `--json` in CI/piped environments
 */
export class FlintTerminalUI {
  private readonly opts: InteractiveTuiOptions;
  private unsub: (() => void) | null = null;
  private rl: readline.Interface | null = null;
  private focusedAgentId: string | null = null;
  private lastTelemetry: TelemetrySnapshot | null = null;
  private statusInterval: NodeJS.Timeout | null = null;

  constructor(opts: InteractiveTuiOptions) {
    this.opts = opts;
  }

  start(): void {
    const isTty = Boolean(process.stdout.isTTY && process.stdin.isTTY && !this.opts.nonInteractive && !this.opts.jsonMode);

    this.unsub = this.opts.eventBus.subscribe((ev) => {
      this.handleEvent(ev, isTty);
    });

    if (isTty) {
      this.printBanner();
      this.rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        prompt: `${ANSI.amber}${ANSI.bold}Steer > ${ANSI.reset}`,
      });
      this.rl.prompt();

      this.rl.on("line", async (raw) => {
        const line = raw.trim();
        if (!line) {
          this.rl?.prompt();
          return;
        }
        await this.handleCommand(line);
        this.rl?.prompt();
      });

      this.rl.on("SIGINT", async () => {
        this.writeLine(`${ANSI.red}Aborting audit gracefully and cleaning up sandboxes...${ANSI.reset}`);
        await this.opts.orchestrator.abort("Interrupted by user (SIGINT)");
      });

      this.statusInterval = setInterval(() => {
        this.lastTelemetry = this.opts.orchestrator.getTelemetry();
      }, 4000);
      this.statusInterval.unref();
    }
  }

  stop(): void {
    if (this.statusInterval) {
      clearInterval(this.statusInterval);
      this.statusInterval = null;
    }
    if (this.unsub) {
      this.unsub();
      this.unsub = null;
    }
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
  }

  private printBanner(): void {
    console.log(
      `${ANSI.bold}${ANSI.amber}Flint${ANSI.reset} ${ANSI.dim}— Live Reactive Audit Console${ANSI.reset}`,
    );
    console.log(
      `${ANSI.gray}Type any message to Steer Lead immediately | Commands: /queue <msg>, /interrupt <msg>, /cancel <agentId>, /focus <agentId|off>, /status, /abort${ANSI.reset}\n`,
    );
  }

  private writeLine(text: string): void {
    if (this.rl) {
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0);
      console.log(text);
      this.rl.prompt(true);
    } else {
      console.log(text);
    }
  }

  private async handleCommand(line: string): Promise<void> {
    try {
      if (line === "/status") {
        const tel = this.opts.orchestrator.getTelemetry();
        const agents = this.opts.orchestrator.getAgents();
        this.writeLine(`${ANSI.cyan}[Status] Lead=${this.opts.orchestrator.getLeadWorkState()} | ${tel.formatted.replace(/\n/g, " | ")}${ANSI.reset}`);
        for (const a of agents) {
          this.writeLine(
            `  ${ANSI.dim}${a.agentId}${ANSI.reset} [${a.role}] ${a.status} (${a.model}) $${a.costUsd.toFixed(3)} — ${a.title}`,
          );
        }
        return;
      }

      if (line.startsWith("/focus")) {
        const target = line.slice("/focus".length).trim();
        if (!target || target === "off") {
          this.focusedAgentId = null;
          this.writeLine(`${ANSI.dim}Focus cleared (showing structured milestone tree).${ANSI.reset}`);
        } else {
          this.focusedAgentId = target;
          this.writeLine(`${ANSI.cyan}Focused on stream of ${target} (type "/focus off" to return).${ANSI.reset}`);
        }
        return;
      }

      if (line.startsWith("/cancel ")) {
        const rest = line.slice("/cancel ".length).trim();
        const [agentId, ...reasonParts] = rest.split(/\s+/);
        if (!agentId) return;
        const ok = await this.opts.orchestrator.cancelAgent(
          agentId,
          reasonParts.join(" ") || "Cancelled from CLI",
        );
        this.writeLine(ok ? `${ANSI.amber}Cancelled ${agentId}.${ANSI.reset}` : `${ANSI.red}Agent ${agentId} not found or already finished.${ANSI.reset}`);
        return;
      }

      if (line === "/abort") {
        await this.opts.orchestrator.abort("Aborted via CLI /abort");
        return;
      }

      let behavior: DeliveryBehavior = "steer";
      let message = line;
      if (line.startsWith("/queue ")) {
        behavior = "queue";
        message = line.slice("/queue ".length).trim();
      } else if (line.startsWith("/interrupt ")) {
        behavior = "interrupt";
        message = line.slice("/interrupt ".length).trim();
      } else if (line.startsWith("/steer ")) {
        behavior = "steer";
        message = line.slice("/steer ".length).trim();
      }

      const res = await this.opts.orchestrator.deliverHumanPrompt(message, behavior);
      this.writeLine(
        `${ANSI.amber}↳ Delivered [${res.behavior}/${res.delivered}] to ${res.targetAgentId}${ANSI.reset}`,
      );
    } catch (err) {
      this.writeLine(`${ANSI.red}Command error: ${err instanceof Error ? err.message : String(err)}${ANSI.reset}`);
    }
  }

  private handleEvent(ev: FlintEvent, isTty: boolean): void {
    if (this.opts.jsonMode) {
      console.log(JSON.stringify(ev));
      return;
    }

    const prefix = `${ANSI.gray}[${ev.ts.slice(11, 19)}]${ANSI.reset}`;

    switch (ev.type) {
      case "run_started":
        this.writeLine(
          `${prefix} ${ANSI.bold}Audit started${ANSI.reset} repo=${ev.repoPath} audit=${ev.auditDir}${ev.freshRound ? " (fresh-round)" : ""}${ev.sameFamilyWarning ? ` ${ANSI.amber}[WARN: same-family review]${ANSI.reset}` : ""}`,
        );
        break;
      case "run_resumed":
        this.writeLine(
          `${prefix} ${ANSI.cyan}Audit resumed${ANSI.reset} (facts=${ev.existingFacts}, claims=${ev.existingClaims})`,
        );
        break;
      case "lead_state_changed":
        this.writeLine(
          `${prefix} ${ANSI.cyan}Lead -> ${ev.workState}${ANSI.reset}${ev.reason ? ` ${ANSI.dim}(${ev.reason})${ANSI.reset}` : ""}`,
        );
        break;
      case "agent_queued":
        this.writeLine(
          `${prefix} ${ANSI.dim}├─ queued${ANSI.reset} ${ev.agent.agentId} [${ev.agent.role}/${ev.agent.model}] ${ev.agent.title}`,
        );
        break;
      case "agent_started":
        this.writeLine(
          `${prefix} ${ANSI.cyan}├─ running${ANSI.reset} ${ev.agentId} [${ev.role}/${ev.model}]`,
        );
        break;
      case "agent_text_delta":
        if (isTty && this.focusedAgentId && ev.agentId === this.focusedAgentId) {
          process.stdout.write(ev.delta);
        }
        break;
      case "agent_tool_start":
        if (this.focusedAgentId === ev.agentId) {
          this.writeLine(`${prefix} ${ANSI.dim}   tool ${ev.toolName}(${ev.argsPreview})${ANSI.reset}`);
        }
        break;
      case "agent_completed":
        this.writeLine(
          `${prefix} ${ANSI.green}└─ done${ANSI.reset} ${ev.agentId} [${ev.role}] ($${ev.costUsd.toFixed(3)}) — ${ev.summary.slice(0, 140)}`,
        );
        break;
      case "agent_failed":
        this.writeLine(`${prefix} ${ANSI.red}└─ failed${ANSI.reset} ${ev.agentId} [${ev.role}]: ${ev.error}`);
        break;
      case "agent_cancelled":
        this.writeLine(`${prefix} ${ANSI.amber}└─ cancelled${ANSI.reset} ${ev.agentId} [${ev.role}]: ${ev.reason}`);
        break;
      case "fact_written":
        this.writeLine(`${prefix} ${ANSI.cyan}★ Fact ${ev.fact.id}${ANSI.reset}: ${ev.fact.title}`);
        break;
      case "claim_submitted":
        this.writeLine(
          `${prefix} ${ANSI.amber}◆ Claim ${ev.claim.id} (v${ev.claim.version}) [${ev.claim.severity}]${ANSI.reset}: ${ev.claim.title}`,
        );
        break;
      case "adversary_verdict":
        this.writeLine(
          `${prefix} ${ev.result.verdict === "PASS" ? ANSI.amber : ev.result.verdict === "REJECT" ? ANSI.gray : ANSI.cyan}⚖ Adversary ${ev.result.claimId} -> ${ev.result.verdict}${ANSI.reset} (${ev.result.model}${ev.result.sameFamilyWarning ? ", same-family" : ", heterogeneous"}): ${ev.result.summary}`,
        );
        break;
      case "verification_result":
        this.writeLine(
          `${prefix} ${ev.result.verdict === "CONFIRMED" ? ANSI.green : ev.result.verdict === "ENV_BLOCKED" ? ANSI.amber : ANSI.gray}⚡ Verifier ${ev.result.claimId} -> ${ev.result.verdict}${ANSI.reset} [${ev.result.tier}]: ${ev.result.summary}`,
        );
        break;
      case "replay_check":
        this.writeLine(
          `${prefix} ${ev.passed ? ANSI.green : ANSI.red}↻ Replay ${ev.claimId}: ${ev.passed ? "VERIFIED (exit 0)" : `FAILED (exit ${ev.exitCode})`}${ANSI.reset} (${ev.logPath})`,
        );
        break;
      case "runtime_ready":
        this.writeLine(
          `${prefix} ${ev.runtime.status === "ready" ? ANSI.green : ANSI.amber}⚙ Runtime ${ev.runtime.profile}: ${ev.runtime.status.toUpperCase()}${ANSI.reset}${ev.runtime.image ? ` (${ev.runtime.image})` : ""}${ev.runtime.serviceUrl ? ` -> ${ev.runtime.serviceUrl}` : ""}`,
        );
        break;
      case "coverage_review":
        this.writeLine(
          `${prefix} ${ev.hasGaps ? ANSI.amber : ANSI.green}◎ Coverage Review (${ev.model}): ${ev.hasGaps ? "gaps flagged" : "no material gaps"}${ANSI.reset}`,
        );
        break;
      case "budget_warning":
        this.writeLine(
          `${prefix} ${ANSI.amber}! Budget warning [${ev.scope}${ev.agentId ? `:${ev.agentId}` : ""}] ${Math.round(ev.ratio * 100)}% ($${ev.costUsd.toFixed(2)}/$${ev.limitUsd.toFixed(2)})${ANSI.reset}`,
        );
        break;
      case "watchdog_alert":
        this.writeLine(
          `${prefix} ${ANSI.amber}! Watchdog [${ev.agentId} · ${ev.reason}]: ${ev.detail}${ANSI.reset}`,
        );
        break;
      case "telemetry_updated":
        this.lastTelemetry = ev.telemetry;
        if (!isTty) {
          const costPart =
            ev.telemetry.budgetUsd > 0
              ? `$${ev.telemetry.totalCostUsd.toFixed(2)}/$${ev.telemetry.budgetUsd.toFixed(2)}`
              : `$${ev.telemetry.totalCostUsd.toFixed(2)}`;
          this.writeLine(
            `${prefix} ${ANSI.dim}Telemetry: ${costPart} | ${fmtTime(ev.telemetry.elapsedSec)} | active=${ev.telemetry.activeAgents} queued=${ev.telemetry.queuedAgents} | confirmed=${ev.telemetry.verified.confirmed}${ANSI.reset}`,
          );
        }
        break;
      case "run_completed":
        this.writeLine(
          `\n${ANSI.green}${ANSI.bold}Audit Completed${ANSI.reset} — Cost: $${ev.totalCostUsd.toFixed(3)} | Report: ${ev.reportPath}`,
        );
        break;
      case "run_failed":
        this.writeLine(`\n${ANSI.red}${ANSI.bold}Audit Failed:${ANSI.reset} ${ev.error}`);
        break;
      case "run_aborted":
        this.writeLine(`\n${ANSI.amber}${ANSI.bold}Audit Aborted:${ANSI.reset} ${ev.reason}`);
        break;
    }
  }
}
