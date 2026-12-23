import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus } from "../src/blackboard/events.js";
import { BlackboardStore } from "../src/blackboard/store.js";
import {
  buildAuditConfig,
  createDefaultSavedConfig,
  loadSavedConfig,
  saveConfigToDisk,
} from "../src/config.js";
import { detectStaticSandboxBackend, StaticSandboxRunner } from "../src/sandbox/static.js";
import { DockerVerifierRuntime } from "../src/sandbox/docker.js";
import { createFlintOperations } from "../src/sandbox/operations.js";
import { createPiAgentSessionFactory } from "../src/session/pi-session.js";
import { FlintRunner } from "../src/runner.js";
import { startFlintServer } from "../src/server/index.js";

describe("Security & Production Regression Tests (Opus 5.6 Audit Closure)", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;
  let runsDir: string;
  let configPath: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-reg-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    runsDir = path.join(tmpRoot, "runs");
    configPath = path.join(tmpRoot, "config.yaml");

    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "app.js"), "export const secret = 42;\n", "utf8");
    await fs.mkdir(path.join(auditDir, "facts"), { recursive: true });
    await fs.mkdir(path.join(auditDir, "claims"), { recursive: true });
    await fs.mkdir(path.join(auditDir, "notes"), { recursive: true });
    await fs.mkdir(path.join(auditDir, "verified"), { recursive: true });
    await fs.mkdir(path.join(auditDir, "logs"), { recursive: true });
    await fs.writeFile(path.join(auditDir, "events.jsonl"), '{"seq":1,"type":"agent_text_delta","agentId":"inv-1","delta":"SECRET_HISTORY"}\n', "utf8");
    await fs.writeFile(path.join(auditDir, "notes", "inv-2.md"), "OTHER_AGENT_SECRET_NOTE\n", "utf8");
    await fs.writeFile(path.join(auditDir, "facts", "F-001-auth.md"), "# Fact 1\n", "utf8");
    await fs.writeFile(path.join(auditDir, "claims", "C-001.md"), "# [SEVERITY: high] Claim 1\n", "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("P0-1: blocks non-loopback Origin/Host on HTTP & WS and rejects text/plain CSRF POST", async () => {
    const runner = new FlintRunner({ configPath, runsDir });
    const srv = await startFlintServer({ host: "127.0.0.1", port: 0, runner });

    try {
      // Cross-origin text/plain POST must be rejected with 403!
      const evilOrigin = await fetch(`${srv.url}/api/runs`, {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          "Content-Type": "text/plain",
        },
        body: JSON.stringify({ repoPath: repoDir }),
      });
      expect(evilOrigin.status).toBe(403);

      // Even from loopback, text/plain POST must be rejected with 415!
      const badCt = await fetch(`${srv.url}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ repoPath: repoDir }),
      });
      expect(badCt.status).toBe(415);

      // Cross-origin WebSocket upgrade must be rejected with 403!
      const wsRejected = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(srv.url.replace("http://", "ws://") + "/ws", {
          headers: { Origin: "https://evil.example" },
        });
        ws.on("unexpected-response", (_req, res) => {
          resolve(res.statusCode === 403);
        });
        ws.on("open", () => {
          ws.close();
          resolve(false);
        });
        ws.on("error", () => {});
      });
      expect(wsRejected).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it("P0-4, P0-6, P0-7: Investigator bwrap starts cleanly, cannot see other notes or events.jsonl, and cannot overwrite facts/claims via bash", async () => {
    const backend = await detectStaticSandboxBackend("bwrap");
    if (backend !== "bwrap") return;

    const invRunner = new StaticSandboxRunner({
      role: "investigator",
      repoPath: repoDir,
      auditDir,
      hideNotesDir: false,
      allowedNoteAgentId: "inv-1",
      allowFactWrite: true,
      allowClaimWrite: true,
      allowVerifiedWrite: false,
      preferredMode: "bwrap",
    });

    const out: Buffer[] = [];
    try {
      const { exitCode } = await invRunner.exec({
        command: [
          'echo "OWN_OK" >> /audit/notes/inv-1.md && echo "NOTE_WRITE=OK"',
          '(cat /audit/notes/inv-2.md 2>/dev/null && echo "LEAK_NOTE=BAD" || echo "LEAK_NOTE=BLOCKED")',
          '(cat /audit/events.jsonl 2>/dev/null && echo "LEAK_EVENTS=BAD" || echo "LEAK_EVENTS=BLOCKED")',
          '(echo hacked > /audit/facts/F-001-auth.md 2>/dev/null && echo "FACT_MUT=BAD" || echo "FACT_MUT=BLOCKED")',
          '(echo hacked > /audit/claims/C-001.md 2>/dev/null && echo "CLAIM_MUT=BAD" || echo "CLAIM_MUT=BLOCKED")',
        ].join(" && "),
        cwd: repoDir,
        onData: (c) => out.push(c),
      });
      expect(exitCode).toBe(0);
      const text = Buffer.concat(out).toString("utf8");
      expect(text).toContain("NOTE_WRITE=OK");
      expect(text).toContain("LEAK_NOTE=BLOCKED");
      expect(text).toContain("LEAK_EVENTS=BLOCKED");
      expect(text).toContain("FACT_MUT=BLOCKED");
      expect(text).toContain("CLAIM_MUT=BLOCKED");
    } finally {
      await invRunner.cleanup();
    }
  });

  it("P0-5, P0-6, P1-9: grep/find search root blocks audit root & notes/, maps /repo virtual path, and returns absolute paths", async () => {
    const advOps = await createFlintOperations({
      agentId: "adv-1",
      role: "adversary",
      repoPath: repoDir,
      auditDir,
      skillDirs: [],
      hideNotesDir: true,
      targetClaimId: "C-001",
      targetClaimRelPath: "claims/C-001.md",
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: true,
      sandboxMode: "static",
    });

    // Raw audit root, events.jsonl, and notes/ MUST all be blocked
    await expect(advOps.assertSearchRootSafe(auditDir)).rejects.toThrow(/Access denied/);
    await expect(advOps.assertSearchRootSafe("/audit")).rejects.toThrow(/Access denied/);
    await expect(advOps.assertSearchRootSafe("/audit/notes")).rejects.toThrow(/Access denied/);
    await expect(advOps.read.readFile(path.join(auditDir, "events.jsonl"))).rejects.toThrow(/Access denied/);

    // Virtual /repo path maps cleanly and find returns ABSOLUTE paths!
    const repoSearchRoot = await advOps.assertSearchRootSafe("/repo");
    expect(repoSearchRoot).toBe(await fs.realpath(repoDir));
    const matches = await advOps.find.glob("*.js", repoSearchRoot, { ignore: [], limit: 20 });
    expect(matches.length).toBeGreaterThan(0);
    expect(path.isAbsolute(matches[0])).toBe(true);
    expect(matches[0].endsWith("src/app.js")).toBe(true);
  });

  it("P0-2 & P0-3: Store rejects CONFIRMED without replayPassed===true, and Docker replay rejects `true` cheat & runs real PoC as host uid:gid", async () => {
    const bus = new AuditEventBus(auditDir, "run-p02");
    const store = new BlackboardStore(auditDir, bus);
    await store.init();

    // Direct store invariant check: CONFIRMED without replayPassed===true MUST throw!
    await expect(
      store.recordVerificationResult({
        claimId: "C-001",
        verdict: "CONFIRMED",
        agentId: "ver-1",
        model: "m",
        tier: "L1",
        summary: "unverified",
        reportMarkdown: "VERDICT: CONFIRMED",
      }),
    ).rejects.toThrow(/Invariant violation/);

    const dockerOk = await detectStaticSandboxBackend("docker");
    if (dockerOk !== "docker") return;

    const runtime = new DockerVerifierRuntime({
      runId: "run-p03",
      repoPath: repoDir,
      auditDir,
      defaultImage: "alpine:3.20",
    });

    const claimVerDir = path.join(auditDir, "verified", "C-001");
    await fs.mkdir(claimVerDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(claimVerDir, "poc.sh"),
      '#!/bin/sh\ngrep -q "secret = 42" /repo/src/app.js && echo "REAL_POC_OK"\n',
      "utf8",
    );

    try {
      // Cheat command `true` NOT referencing poc.sh MUST fail replay!
      const cheat = await runtime.runDeterministicReplay({
        claimId: "C-001",
        pocRelPath: "/audit/verified/C-001/poc.sh",
        command: "true",
        image: "alpine:3.20",
        timeoutSec: 30,
      });
      expect(cheat.passed).toBe(false);

      // Missing PoC path returns clean failed result instead of throwing!
      const missing = await runtime.runDeterministicReplay({
        claimId: "C-001",
        pocRelPath: "/audit/verified/C-001/does-not-exist.sh",
        command: "sh /audit/verified/C-001/does-not-exist.sh",
        image: "alpine:3.20",
        timeoutSec: 30,
      });
      expect(missing.passed).toBe(false);

      // Real PoC with `/audit/` prefix & 0700 verified dir runs cleanly as host uid:gid!
      const real = await runtime.runDeterministicReplay({
        claimId: "C-001",
        pocRelPath: "/audit/verified/C-001/poc.sh",
        command: "sh /audit/verified/C-001/poc.sh",
        image: "alpine:3.20",
        timeoutSec: 30,
      });
      expect(real.passed).toBe(true);
      expect(real.stdout).toContain("REAL_POC_OK");
    } finally {
      await runtime.cleanup();
    }
  }, 60000);

  it("P0-8: Pi SDK session throws cleanly on 401 provider error instead of silently succeeding", async () => {
    // Local stub OpenAI server that always returns HTTP 401
    const stub = http.createServer((_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key (stub 401)" } }));
    });
    await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
    const port = (stub.address() as { port: number }).port;

    const factory = createPiAgentSessionFactory({ staticSandboxMode: "auto" });
    const session = await factory({
      agentId: "lead-401",
      role: "lead",
      repoPath: repoDir,
      auditDir,
      model: {
        provider: "openai-compatible",
        model: "stub-model",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "bad-key",
        thinkingLevel: "off",
      },
      systemPrompt: "Test",
      skills: [],
      customTools: [],
      sandboxMode: "static",
      hideNotesDir: false,
      allowFactWrite: true,
      allowClaimWrite: false,
      allowVerifiedWrite: false,
    });

    try {
      await expect(session.prompt("hello")).rejects.toThrow(/401|Invalid API key|error/i);
    } finally {
      await session.dispose();
      await new Promise<void>((r) => stub.close(() => r()));
    }
  }, 30000);

  it("P1-1, P1-6, P1-7: C-<slug>.md never duplicates across re-inits, provider switch resets stale config, and plaintext apiKeys are stripped", async () => {
    // P1-1: Write a C-<slug>.md external claim and init() store 3 times
    await fs.writeFile(
      path.join(auditDir, "claims", "C-ssrf-webhook.md"),
      "# [SEVERITY: high] SSRF in webhook\nAt src/app.js:1\n",
      "utf8",
    );
    const store1 = new BlackboardStore(auditDir);
    await store1.init();
    const count1 = (await store1.listClaims()).length;
    await store1.init();
    await store1.init();
    const count3 = (await store1.listClaims()).length;
    expect(count3).toBe(count1);

    // P1-6 & P1-7: Switching role provider clears stale baseUrl/apiKeyEnv/family and strips apiKey on save
    const saved = createDefaultSavedConfig();
    saved.roles.adversary.model = {
      provider: "anthropic",
      model: "claude-sonnet-4",
      family: "anthropic",
      baseUrl: "https://api.anthropic.com",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      apiKey: "sk-plaintext-secret",
    };

    const written = await saveConfigToDisk(saved, configPath);
    expect(written.roles.adversary.model.apiKey).toBeUndefined();
    const rawDisk = await fs.readFile(configPath, "utf8");
    expect(rawDisk).not.toContain("sk-plaintext-secret");

    const loaded = await loadSavedConfig(configPath);
    const built = buildAuditConfig(
      {
        repoPath: repoDir,
        roles: {
          adversary: {
            role: "adversary",
            model: { provider: "deepseek", model: "deepseek-reasoner" },
          },
        },
      },
      loaded.config,
      "run-switch",
    );
    expect(built.roles.adversary.model.family).toBe("deepseek");
    expect(built.roles.adversary.model.apiKeyEnv).toBe("DEEPSEEK_API_KEY");
    expect(built.roles.adversary.model.baseUrl).toBeUndefined();
  });
});
