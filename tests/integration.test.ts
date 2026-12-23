import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { FlintRunner } from "../src/runner.js";
import { startFlintServer } from "../src/server/index.js";
import { runCli } from "../src/cli/index.js";
import type {
  AgentSession,
  AgentSessionCreateOptions,
  AgentSessionFactory,
  SessionStreamEvent,
} from "../src/session/types.js";
import type { DeliveryBehavior } from "../src/types.js";

class ScriptedSession implements AgentSession {
  readonly agentId: string;
  readonly role: AgentSession["role"];
  readonly modelSpec: AgentSession["modelSpec"];
  private listeners = new Set<(e: SessionStreamEvent) => void>();
  private turn = 0;

  constructor(
    private readonly opts: AgentSessionCreateOptions,
    private readonly handler: (
      sess: ScriptedSession,
      opts: AgentSessionCreateOptions,
      msg: string,
      turn: number,
    ) => Promise<string>,
  ) {
    this.agentId = opts.agentId;
    this.role = opts.role;
    this.modelSpec = opts.model;
  }

  isStreaming() {
    return false;
  }

  async callTool(name: string, params: Record<string, unknown>) {
    const tool = this.opts.customTools.find((t) => t.name === name);
    if (!tool) throw new Error(`Missing tool ${name}`);
    return tool.execute(`tc-${Date.now()}`, params);
  }

  async prompt(message: string): Promise<string> {
    this.turn += 1;
    const text = await this.handler(this, this.opts, message, this.turn);
    for (const l of this.listeners) {
      l({
        type: "usage",
        usage: { inputTokens: 400, outputTokens: 150, cacheReadTokens: 300, cacheWriteTokens: 0, costUsd: 0.015 },
      });
      l({ type: "turn_end", text });
    }
    return text;
  }

  async deliverPrompt(_m: string, behavior: DeliveryBehavior): Promise<"steered" | "queued" | "interrupted"> {
    return behavior === "interrupt" ? "interrupted" : behavior === "queue" ? "queued" : "steered";
  }
  async abort() {}
  async compact() {}
  subscribe(l: (e: SessionStreamEvent) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  async dispose() {
    this.listeners.clear();
  }
}

describe("FlintRunner End-to-End Workflows (audit, resume, fresh-round, ask, doctor)", () => {
  let tmpRoot: string;
  let repoDir: string;
  let runsDir: string;
  let configPath: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-e2e-"));
    repoDir = path.join(tmpRoot, "sample-repo");
    runsDir = path.join(tmpRoot, "runs");
    configPath = path.join(tmpRoot, "config.yaml");
    await fs.mkdir(path.join(repoDir, "api"), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, "api", "download.js"),
      "export function download(name) { return '/data/' + name; }\n",
      "utf8",
    );
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("completes audit -> inspectRunDir -> askClaim -> freshRound (hiding notes/) -> resumeAudit cleanly", async () => {
    const observedHideNotesInFreshRound: boolean[] = [];
    const observedInvFamilies: string[] = [];

    const sessionFactory: AgentSessionFactory = async (opts) =>
      new ScriptedSession(opts, async (sess, sOpts, msg, turn) => {
        if (sOpts.agentId.startsWith("ask-")) {
          expect(sOpts.hideNotesDir).toBe(true);
          return "Verified in api/download.js:1: path concatenation lacks realpath normalization, so proxy rules alone do not prevent traversal.";
        }

        if (sOpts.role === "lead") {
          if (turn === 1 && !msg.includes("Resume")) {
            await sess.callTool("spawn_agent", {
              role: "investigator",
              brief: "Audit api/download.js for path traversal",
            });
            return "Dispatched investigator.";
          }
          if (msg.includes("Child Completed") && msg.includes("inv-1")) {
            await sess.callTool("spawn_agent", {
              role: "adversary",
              claimId: "C-001",
              brief: "Independently review C-001",
            });
            return "Dispatched adversary.";
          }
          return "Audit complete.";
        }

        if (sOpts.role === "investigator") {
          observedInvFamilies.push(sOpts.model.family ?? sOpts.model.provider);
          if (sOpts.hideNotesDir) observedHideNotesInFreshRound.push(true);
          sOpts.onFileTouched?.(path.join(repoDir, "api", "download.js"));

          const claimPath = path.join(sOpts.auditDir, "claims", "C-001.md");
          const exists = await fs.access(claimPath).then(() => true).catch(() => false);
          if (!exists) {
            await fs.writeFile(
              claimPath,
              "# [SEVERITY: high] Path traversal in download()\nDirect string concat at api/download.js:1.\n",
              "utf8",
            );
            sOpts.onBlackboardWrite?.("claim", "claims/C-001.md");
          }
          if (!sOpts.hideNotesDir) {
            await fs.writeFile(path.join(sOpts.auditDir, "notes", `${sOpts.agentId}.md`), "Checked api/", "utf8");
          }
          return "Finished investigating api/download.js.";
        }

        if (sOpts.role === "adversary") {
          return "VERDICT: PASS\nCOUNTER_ANCHORS: none\nSUMMARY: Confirmed unsanitized path concat at api/download.js:1.";
        }

        return "done";
      });

    const runner = new FlintRunner({ configPath, runsDir, sessionFactory });

    // Configure distinct families so fresh-round swaps models cleanly
    const { config: saved } = await runner.getSavedConfig();
    saved.roles.investigator.model = { provider: "deepseek", model: "deepseek-chat", family: "deepseek" };
    saved.roles.adversary.model = { provider: "anthropic", model: "claude-sonnet-4", family: "anthropic" };
    saved.enableDynamicVerification = false;
    await runner.saveConfig(saved);

    // 1. Start audit
    const run = await runner.startAudit({ repoPath: repoDir, enableDynamicVerification: false });
    const doneRes = await run.done;
    expect(doneRes.reportPath).toContain("REPORT.md");

    // 2. Inspect persisted run & listPersistedRuns
    const runs = await runner.listPersistedRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].runId).toBe(run.runId);
    expect(runs[0].claimsCount).toBe(1);

    const detail = await runner.inspectRunDir(run.auditDir);
    expect(detail?.claims[0].status).toBe("passed");
    expect(detail?.reportMarkdown).toContain("Path traversal");

    // 3. Inline contextual ask on C-001
    const askEntry = await runner.askClaim(run.auditDir, "C-001", "Does Nginx proxy_pass stop this?");
    expect(askEntry.answer).toContain("api/download.js:1");
    const updatedDetail = await runner.inspectRunDir(run.auditDir);
    expect(updatedDetail?.claims[0].askHistory).toHaveLength(1);

    // 4. Fresh round physically hides prior notes/ and rotates investigator family!
    const fresh = await runner.startFreshRound(run.auditDir);
    await fresh.done;
    expect(observedHideNotesInFreshRound.length).toBeGreaterThan(0);
    expect(observedInvFamilies).toEqual(["deepseek", "anthropic"]);

    // 5. Resume audit succeeds cleanly
    const resumed = await runner.resumeAudit(run.auditDir);
    await resumed.done;
  });

  it("wires startFlintServer + real FlintRunner + live WebSocket + inline ask end-to-end", async () => {
    const sessionFactory: AgentSessionFactory = async (opts) =>
      new ScriptedSession(opts, async (sess, sOpts, msg, turn) => {
        if (sOpts.agentId.startsWith("ask-")) {
          return "Confirmed in api/download.js:1 — unnormalized path concatenation.";
        }
        if (sOpts.role === "lead") {
          if (turn === 1) {
            await sess.callTool("spawn_agent", {
              role: "investigator",
              brief: "Check api/download.js",
            });
            return "Dispatched investigator.";
          }
          if (msg.includes("Child Completed") && msg.includes("inv-1")) {
            await sess.callTool("spawn_agent", {
              role: "adversary",
              claimId: "C-001",
              brief: "Review C-001",
            });
            return "Dispatched adversary.";
          }
          return "Server E2E audit finished.";
        }
        if (sOpts.role === "investigator") {
          const claimFile = path.join(sOpts.auditDir, "claims", "C-001.md");
          await fs.writeFile(
            claimFile,
            "# [SEVERITY: high] Traversal in download\nAt api/download.js:1\n",
            "utf8",
          );
          sOpts.onBlackboardWrite?.("claim", "claims/C-001.md");
          return "Found C-001.";
        }
        if (sOpts.role === "adversary") {
          return "VERDICT: PASS\nCOUNTER_ANCHORS: none\nSUMMARY: Verified traversal at api/download.js:1.";
        }
        return "ok";
      });

    const runner = new FlintRunner({ configPath, runsDir, sessionFactory });
    const srv = await startFlintServer({ host: "127.0.0.1", port: 0, runner });

    try {
      const startRes = await fetch(`${srv.url}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoPath: repoDir, enableDynamicVerification: false }),
      });
      expect(startRes.status).toBe(201);
      const started = (await startRes.json()) as { runId: string; auditDir: string };
      expect(started.runId).toMatch(/^run-/);

      const wsUrl = srv.url.replace("http://", "ws://") + `/ws?runId=${encodeURIComponent(started.runId)}`;
      const receivedTypes: string[] = [];
      const ws = new WebSocket(wsUrl);

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WS snapshot")), 5000);
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString()) as { type: string; event?: { type: string } };
          receivedTypes.push(msg.type === "event" ? `event:${msg.event?.type}` : msg.type);
          if (msg.type === "snapshot") {
            clearTimeout(timer);
            resolve();
          }
        });
        ws.on("error", reject);
      });

      // Wait briefly for the scripted run to complete
      let detail: { summary: { status: string }; claims: Array<{ id: string; status: string }> } | null = null;
      for (let i = 0; i < 40; i++) {
        const r = await fetch(`${srv.url}/api/runs/${started.runId}`);
        detail = (await r.json()) as any;
        if (detail?.summary.status === "completed") break;
        await new Promise((res) => setTimeout(res, 25));
      }

      ws.close();
      expect(receivedTypes).toContain("hello");
      expect(receivedTypes).toContain("snapshot");
      expect(detail?.summary.status).toBe("completed");
      expect(detail?.claims[0]?.id).toBe("C-001");
      expect(detail?.claims[0]?.status).toBe("passed");

      // Read blackboard file through API
      const bbRes = await fetch(`${srv.url}/api/runs/${started.runId}/blackboard/file?path=claims/C-001.md`);
      expect(bbRes.status).toBe(200);
      const bbJson = (await bbRes.json()) as { content: string };
      expect(bbJson.content).toContain("api/download.js:1");

      // Ask contextual follow-up on C-001 via API
      const askRes = await fetch(`${srv.url}/api/runs/${started.runId}/claims/C-001/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: "Can query encoding bypass this?", role: "adversary" }),
      });
      expect(askRes.status).toBe(200);
      const askJson = (await askRes.json()) as { entry: { answer: string } };
      expect(askJson.entry.answer).toContain("api/download.js:1");

      // Fetch rendered REPORT.md via API
      const repRes = await fetch(`${srv.url}/api/runs/${started.runId}/report`);
      expect(repRes.status).toBe(200);
      const repJson = (await repRes.json()) as { markdown: string };
      expect(repJson.markdown).toContain("Traversal in download");
    } finally {
      await srv.close();
    }
  });

  it("runs CLI help and doctor cleanly", async () => {
    const codeHelp = await runCli(["--help"]);
    expect(codeHelp).toBe(0);
    // Doctor may return 0 or 1 depending on whether host env has model API keys set; ensure it returns cleanly without throwing
    const codeDoc = await runCli(["doctor", "--json"]);
    expect([0, 1]).toContain(codeDoc);
  });
});
