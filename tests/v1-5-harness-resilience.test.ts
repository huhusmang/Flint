import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus } from "../src/blackboard/events.js";
import { BlackboardStore } from "../src/blackboard/store.js";
import { buildAuditConfig, createDefaultSavedConfig } from "../src/config.js";
import { createFlintOperations } from "../src/sandbox/operations.js";
import { detectStaticSandboxBackend, StaticSandboxRunner } from "../src/sandbox/static.js";
import { AuditOrchestrator, describeEmptyChildDelivery } from "../src/scheduler/orchestrator.js";
import { withExponentialBackoff } from "../src/scheduler/queue.js";
import {
  renderCompactionArchiveMarkdown,
  withCompactionArchiveBlock,
  writeCompactionArchive,
} from "../src/session/compaction-archive.js";
import {
  buildContextLimitKey,
  clearContextLimitsCache,
  getObservedContextLimit,
  isContextWindowOverflowError,
  isTransientProviderGenerationFault,
  parseContextOverflowBounds,
  recordAcceptedContext,
  recordRejectedContext,
  resolveEffectiveContextWindow,
} from "../src/session/context-limits.js";
import { createPiAgentSessionFactory } from "../src/session/pi-session.js";
import type { AgentSession, AgentSessionFactory, SessionStreamEvent } from "../src/session/types.js";
import { TelemetryTracker } from "../src/telemetry.js";
import type { AuditConfig, DeliveryBehavior, FlintEvent } from "../src/types.js";

function writeOpenAiSseResponse(
  res: http.ServerResponse,
  text: string,
  usage = { prompt_tokens: 1200, completion_tokens: 20, total_tokens: 1220 },
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const chunk1 = {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "test-model",
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  };
  const chunk2 = {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "test-model",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage,
  };
  res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
  res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

function makeTestConfig(repoDir: string, auditDir: string, runId: string): AuditConfig {
  return buildAuditConfig(
    {
      repoPath: repoDir,
      auditDir,
      budgetUsd: 0,
      wallClockMinutes: 0,
      maxConcurrentAgents: 4,
      enableDynamicVerification: false,
      freshRound: false,
    },
    createDefaultSavedConfig(),
    runId,
  );
}

describe("Flint V1.5 Harness Resilience (Context Limits, Transient 400, Empty Delivery, Compaction Archive)", () => {
  let tmpRoot: string;
  let repoDir: string;
  let auditDir: string;
  let homeDir: string;

  beforeEach(async () => {
    clearContextLimitsCache();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flint-v15-"));
    repoDir = path.join(tmpRoot, "repo");
    auditDir = path.join(tmpRoot, "audit");
    homeDir = path.join(tmpRoot, "flint-home");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "src", "auth.ts"), "export function login() { return true; }\n", "utf8");
    await fs.mkdir(auditDir, { recursive: true });
    await fs.mkdir(homeDir, { recursive: true });
  });

  afterEach(async () => {
    clearContextLimitsCache();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("1. context-limits: scopes keys by provider+host, parses exact/rejected bounds, persists atomically, and self-heals on window upgrade", () => {
    const kOfficial = buildContextLimitKey({ provider: "deepseek", model: "deepseek-flash" });
    const kProxy = buildContextLimitKey({
      provider: "deepseek",
      model: "deepseek-flash",
      baseUrl: "https://user:secret@proxy.example.com:8443/v1?api_key=leak",
    });
    expect(kOfficial).toBe("deepseek:deepseek-flash");
    expect(kProxy).toBe("deepseek@proxy.example.com:8443:deepseek-flash");
    expect(kProxy).not.toContain("secret");
    expect(kProxy).not.toContain("leak");

    // Overflow classification & false-positive exclusion
    expect(isContextWindowOverflowError("prompt is too long: 213462 tokens > 200000 maximum")).toBe(true);
    expect(isContextWindowOverflowError("请求失败：当前输入约 140,000 tokens，已超过该模型最大上下文 128,000 tokens")).toBe(true);
    expect(isContextWindowOverflowError("Throttling error: Too many tokens, please retry later")).toBe(false);
    expect(isContextWindowOverflowError("429 Too Many Requests: rate limit exceeded")).toBe(false);

    // Narrow transient 400 generation-fault classification
    expect(
      isTransientProviderGenerationFault(
        "400 invalid_request_error: Floating point NaN (not-a-number) is detected in generation.",
      ),
    ).toBe(true);
    expect(
      isTransientProviderGenerationFault("RuntimeError: probability tensor contains either `inf`, `nan` or element < 0"),
    ).toBe(true);
    expect(isTransientProviderGenerationFault("400 invalid_request_error: temperature must be <= 2")).toBe(false);
    expect(isTransientProviderGenerationFault("prompt is too long: 213462 tokens > 200000 maximum")).toBe(false);

    // Exact limit + rejected token parsing
    expect(parseContextOverflowBounds("prompt is too long: 213462 tokens > 200000 maximum")).toEqual({
      exactLimit: 200_000,
      rejectedTokens: 213_462,
    });
    expect(
      parseContextOverflowBounds("This endpoint's maximum context length is 131072 tokens. However, you requested about 145000 tokens"),
    ).toEqual({
      exactLimit: 131_072,
      rejectedTokens: 145_000,
    });
    expect(
      parseContextOverflowBounds("当前输入上下文约 45,000 tokens，最大上下文长度为 32,000 tokens"),
    ).toEqual({
      exactLimit: 32_000,
      rejectedTokens: 45_000,
    });

    // Rejected without exact limit -> clamped at 0.85, floored by acceptedAt
    recordAcceptedContext(kProxy, 118_000, homeDir);
    recordRejectedContext(kProxy, { rejectedTokens: 135_000 }, homeDir);
    // 135_000 * 0.85 = 114_750, floored by acceptedAt 118_000
    expect(resolveEffectiveContextWindow({ key: kProxy, baseDir: homeDir }).contextWindow).toBe(118_000);
    // Official endpoint is completely unaffected by proxy clamp!
    expect(resolveEffectiveContextWindow({ key: kOfficial, baseDir: homeDir }).contextWindow).toBe(1_000_000);

    // Reload from disk after cache clear
    clearContextLimitsCache();
    expect(getObservedContextLimit(kProxy, homeDir)?.rejectedAt).toBe(135_000);
    expect(resolveEffectiveContextWindow({ key: kProxy, baseDir: homeDir }).contextWindow).toBe(118_000);

    // Upstream upgrades window and accepts 150,000 -> stale rejection self-heals!
    recordAcceptedContext(kProxy, 150_000, homeDir);
    expect(getObservedContextLimit(kProxy, homeDir)?.rejectedAt).toBeUndefined();
    expect(resolveEffectiveContextWindow({ key: kProxy, baseDir: homeDir }).contextWindow).toBe(1_000_000);
  });

  it("2. Pi SDK E2E: retries Fireworks HTTP 400 Floating point NaN in-place without duplicating user prompt, and does NOT retry generic HTTP 400", async () => {
    const receivedBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    let mode: "nan-once" | "bad-param" = "nan-once";
    let attempts = 0;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        receivedBodies.push(body);
        attempts += 1;

        if (mode === "nan-once" && attempts === 1) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                type: "invalid_request_error",
                message:
                  "Floating point NaN (not-a-number) is detected in generation. It's likely a model issue leading to overflow.",
              },
            }),
          );
          return;
        }
        if (mode === "bad-param") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                type: "invalid_request_error",
                message: "Invalid parameter: temperature must be between 0 and 2",
              },
            }),
          );
          return;
        }
        writeOpenAiSseResponse(res, "RECOVERED_AFTER_NAN");
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;

    const factory = createPiAgentSessionFactory({
      staticSandboxMode: "auto",
      unsafeHostBash: true,
      contextLimitsBaseDir: homeDir,
      transientRetryBaseDelayMs: 20,
    });

    const session = await factory({
      agentId: "inv-nan",
      role: "investigator",
      repoPath: repoDir,
      auditDir,
      model: {
        provider: "fireworks",
        model: "kimi-k3-stub",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-key",
        thinkingLevel: "off",
      },
      systemPrompt: "You are an investigator.",
      skills: [],
      customTools: [],
      sandboxMode: "static",
      hideNotesDir: false,
      allowedNoteAgentId: "inv-nan",
      allowFactWrite: true,
      allowClaimWrite: true,
      allowVerifiedWrite: false,
    });

    try {
      const answer = await session.prompt("Inspect auth.ts carefully.");
      expect(answer).toBe("RECOVERED_AFTER_NAN");
      expect(attempts).toBe(2);
      // Verify the user prompt was NOT duplicated on retry (resumed in place via agent.continue())
      const secondUserMsgs = receivedBodies[1].messages.filter((m) => m.role === "user");
      expect(secondUserMsgs).toHaveLength(1);

      // Now verify generic HTTP 400 fails immediately without retrying
      mode = "bad-param";
      const beforeBadAttempts = attempts;
      await expect(session.prompt("Trigger generic 400")).rejects.toThrow(/temperature/);
      expect(attempts - beforeBadAttempts).toBe(1);
    } finally {
      await session.dispose();
      await new Promise<void>((r) => server.close(() => r()));
    }

    // Defense-in-depth check on queue's withExponentialBackoff too
    let qAttempts = 0;
    const qRes = await withExponentialBackoff(
      async () => {
        qAttempts += 1;
        if (qAttempts === 1) {
          throw new Error("400 Floating point NaN (not-a-number) is detected in generation.");
        }
        return "ok";
      },
      { baseDelayMs: 10 },
    );
    expect(qRes).toBe("ok");
    expect(qAttempts).toBe(2);
  });

  it("3. Pi SDK E2E: learns real contextWindow from proxy overflow, recovers via fallback compact+continue, and archives lossless transcript with virtual paths", async () => {
    const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    let callCount = 0;
    let triggerChineseOverflowOnNext = false;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        requests.push(body);
        callCount += 1;

        const sysText = JSON.stringify(body.messages ?? []);
        // Pi SDK compaction summarization call uses SUMMARIZATION_SYSTEM_PROMPT
        if (sysText.includes("context summarization assistant")) {
          writeOpenAiSseResponse(res, "## Goal\nAudit auth.ts.\n\n## Progress\nChecked initial routes.");
          return;
        }

        if (triggerChineseOverflowOnNext) {
          triggerChineseOverflowOnNext = false;
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message: "请求失败：当前输入上下文约 45,000 tokens，已超过该模型最大上下文 32,000 tokens",
              },
            }),
          );
          return;
        }

        // Echo a multi-line reply including a host path to verify virtual-path scrubbing in compaction archive
        writeOpenAiSseResponse(
          res,
          `Turn ${callCount} inspected ${repoDir}/src/auth.ts\n\`\`\`ts\nconst marker = "LOSSLESS_ARCHIVE_TOKEN_${callCount}";\n\`\`\``,
          { prompt_tokens: 2500 + callCount * 200, completion_tokens: 40, total_tokens: 2540 + callCount * 200 },
        );
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    const factory = createPiAgentSessionFactory({
      staticSandboxMode: "auto",
      unsafeHostBash: false,
      contextLimitsBaseDir: homeDir,
      transientRetryBaseDelayMs: 10,
    });

    const modelSpec = {
      provider: "custom-proxy",
      model: "proxy-32k-model",
      api: "openai-completions" as const,
      baseUrl,
      apiKey: "test-key",
      thinkingLevel: "off" as const,
    };

    const session = await factory({
      agentId: "inv-compact",
      role: "investigator",
      repoPath: repoDir,
      auditDir,
      model: modelSpec,
      systemPrompt: "You are an investigator.",
      skills: [],
      customTools: [],
      sandboxMode: "static",
      hideNotesDir: false,
      allowedNoteAgentId: "inv-compact",
      allowFactWrite: true,
      allowClaimWrite: true,
      allowVerifiedWrite: false,
    });

    try {
      // Build enough conversation history (> Pi's 20k keepRecentTokens = ~80k chars) so prepareCompaction folds Turn 1
      const pad = "A".repeat(45_000);
      await session.prompt(`Turn 1 payload ${pad} UNIQUE_NEEDLE_XYZ referencing ${repoDir}/src/auth.ts`);
      await session.prompt(`Turn 2 payload ${pad} inspecting session tokens`);
      await session.prompt(`Turn 3 payload ${pad} checking middleware`);

      // Trigger Chinese proxy overflow missed by Pi's English regex
      triggerChineseOverflowOnNext = true;
      const recovered = await session.prompt("Turn 4 final check");
      expect(recovered).toContain("LOSSLESS_ARCHIVE_TOKEN_");

      // 1) Empirical context limit learned & persisted for this provider@host:model
      const limitKey = buildContextLimitKey(modelSpec);
      const observed = getObservedContextLimit(limitKey, homeDir);
      expect(observed?.exactLimit).toBe(32_000);
      expect(observed?.rejectedAt).toBe(45_000);
      expect(resolveEffectiveContextWindow({ key: limitKey, baseDir: homeDir }).contextWindow).toBe(32_000);

      // 2) Pre-compaction archive was written losslessly under <auditDir>/logs/compact/inv-compact/
      const compactDir = path.join(auditDir, "logs", "compact", "inv-compact");
      const files = (await fs.readdir(compactDir)).sort();
      expect(files.length).toBe(1);
      expect(files[0]).toMatch(/^0001-.*\.md$/);

      const archiveText = await fs.readFile(path.join(compactDir, files[0]), "utf8");
      expect(archiveText).toContain("LOSSLESS_ARCHIVE_TOKEN_1");
      expect(archiveText).toContain("UNIQUE_NEEDLE_XYZ");
      expect(archiveText).toContain("/repo/src/auth.ts");
      expect(archiveText).not.toContain(tmpRoot);

      // 3) The post-compaction continuation request sent `<compaction_archives>` with virtual path & zero host paths
      const compMsg = (requests[requests.length - 1].messages ?? []).find((m) =>
        JSON.stringify(m).includes("<compaction_archives>"),
      );
      expect(compMsg).toBeDefined();
      const compMsgStr = JSON.stringify(compMsg);
      expect(compMsgStr).toContain("<compaction_archives>");
      expect(compMsgStr).toContain(`/audit/logs/compact/inv-compact/${files[0]}`);
      expect(compMsgStr).not.toContain(tmpRoot);

      // 4) Trigger a second compaction (>20k new tokens) and verify both archives are chained & listed without duplication
      await session.prompt(`Turn 5 payload ${pad}`);
      await session.prompt(`Turn 6 payload ${pad}`);
      await session.prompt(`Turn 6b payload ${pad}`);
      await session.compact();
      await session.prompt("Turn 7 after second compaction");

      const files2 = (await fs.readdir(compactDir)).sort();
      expect(files2.length).toBe(2);
      expect(files2[1]).toMatch(/^0002-.*\.md$/);
      const archive2Text = await fs.readFile(path.join(compactDir, files2[1]), "utf8");
      expect(archive2Text).toContain(`/audit/logs/compact/inv-compact/${files2[0]}`);

      const lastReq2 = JSON.stringify(requests[requests.length - 1]);
      expect(lastReq2).toContain(`/audit/logs/compact/inv-compact/${files2[0]}`);
      expect(lastReq2).toContain(`/audit/logs/compact/inv-compact/${files2[1]}`);
      expect(lastReq2.match(/<compaction_archives>/g)?.length).toBe(1);

      // 5) Another host for the same model id is NOT clamped by this proxy's 32k limit
      const otherHostKey = buildContextLimitKey({
        ...modelSpec,
        baseUrl: "https://official.example.com/v1",
      });
      expect(resolveEffectiveContextWindow({ key: otherHostKey, baseDir: homeDir }).contextWindow).toBe(1_000_000);
    } finally {
      await session.dispose();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("4. Compaction archive isolation: each role can read/grep ONLY its own compact archive dir (never peers, never writable), including inside bwrap", async () => {
    const inv1Archive = writeCompactionArchive({
      auditDir,
      agentId: "inv-1",
      messages: [
        { role: "user", content: "Secret investigation of inv-1" },
        {
          role: "assistant",
          content: [{ type: "text", text: "INV1_PRIVATE_ARCHIVE_MARKER with ```nested fence```" }],
        },
      ],
    });
    const inv2Archive = writeCompactionArchive({
      auditDir,
      agentId: "inv-2",
      messages: [{ role: "user", content: "INV2_SECRET_DATA" }],
    });
    const adv1Archive = writeCompactionArchive({
      auditDir,
      agentId: "adv-1",
      messages: [{ role: "user", content: "ADV1_OWN_ARCHIVE" }],
    });

    expect(inv1Archive).not.toBeNull();
    expect(inv2Archive).not.toBeNull();
    expect(adv1Archive).not.toBeNull();

    // Idempotent pointer block helper & dynamic backtick fence safety
    const md = renderCompactionArchiveMarkdown({
      agentId: "inv-1",
      seq: 1,
      createdAt: new Date(),
      messages: [{ role: "user", content: "Has ```triple``` ticks" }],
      previous: [],
    });
    expect(md).toContain("````\nHas ```triple``` ticks\n````");
    const wrappedOnce = withCompactionArchiveBlock("Summary body", [inv1Archive!]);
    const wrappedTwice = withCompactionArchiveBlock(wrappedOnce, [inv1Archive!]);
    expect(wrappedTwice).toBe(wrappedOnce);

    // operations.ts: inv-1 reads own archive, blocked from inv-2 & compact root & writing
    const inv1Ops = await createFlintOperations({
      agentId: "inv-1",
      role: "investigator",
      repoPath: repoDir,
      auditDir,
      skillDirs: [],
      hideNotesDir: false,
      allowedNoteAgentId: "inv-1",
      allowFactWrite: true,
      allowClaimWrite: true,
      allowVerifiedWrite: false,
      sandboxMode: "static",
    });

    const ownBuf = await inv1Ops.read.readFile(inv1Archive!.virtualPath);
    expect(ownBuf.toString("utf8")).toContain("INV1_PRIVATE_ARCHIVE_MARKER");
    const ownDirReal = await inv1Ops.assertSearchRootSafe("/audit/logs/compact/inv-1");
    expect(ownDirReal).toContain(path.join("logs", "compact", "inv-1"));

    await expect(inv1Ops.read.readFile(inv2Archive!.virtualPath)).rejects.toThrow(/Access denied/);
    await expect(inv1Ops.assertSearchRootSafe("/audit/logs/compact")).rejects.toThrow(/Access denied/);
    await expect(inv1Ops.assertSearchRootSafe("/audit/logs")).rejects.toThrow(/Access denied/);
    await expect(inv1Ops.write.writeFile(inv1Archive!.virtualPath, "tamper")).rejects.toThrow(
      /Blackboard invariant/,
    );

    // Adversary reads ONLY adv-1 archive, blocked from inv-1
    const adv1Ops = await createFlintOperations({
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
    const advBuf = await adv1Ops.read.readFile(adv1Archive!.virtualPath);
    expect(advBuf.toString("utf8")).toContain("ADV1_OWN_ARCHIVE");
    await expect(adv1Ops.read.readFile(inv1Archive!.virtualPath)).rejects.toThrow(/Access denied/);

    // Verifier cannot read inv-1 archive or search raw /audit/logs root
    const ver1Ops = await createFlintOperations({
      agentId: "ver-1",
      role: "verifier",
      repoPath: repoDir,
      auditDir,
      skillDirs: [],
      hideNotesDir: true,
      targetClaimId: "C-001",
      targetClaimRelPath: "claims/C-001.md",
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: true,
      allowEnvNotesWrite: true,
      sandboxMode: "static",
    });
    await expect(ver1Ops.read.readFile(inv1Archive!.virtualPath)).rejects.toThrow(/Access denied/);
    await expect(ver1Ops.assertSearchRootSafe("/audit/logs")).rejects.toThrow(/Access denied/);

    // Lead can read any compaction archive
    const leadOps = await createFlintOperations({
      agentId: "lead",
      role: "lead",
      repoPath: repoDir,
      auditDir,
      skillDirs: [],
      hideNotesDir: false,
      allowFactWrite: false,
      allowClaimWrite: false,
      allowVerifiedWrite: false,
      sandboxMode: "static",
    });
    expect((await leadOps.read.readFile(inv1Archive!.virtualPath)).toString("utf8")).toContain(
      "INV1_PRIVATE_ARCHIVE_MARKER",
    );

    // Real bwrap sandbox verification: inv-1 bash sees own compact dir RO and NEVER sees inv-2
    const bwrapBackend = await detectStaticSandboxBackend("bwrap");
    if (bwrapBackend === "bwrap") {
      const runner = new StaticSandboxRunner({
        agentId: "inv-1",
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
      const chunks: Buffer[] = [];
      try {
        const res = await runner.exec({
          command: [
            `grep -q INV1_PRIVATE_ARCHIVE_MARKER ${inv1Archive!.virtualPath} && echo OWN_COMPACT=OK`,
            `(cat ${inv2Archive!.virtualPath} 2>/dev/null && echo PEER_LEAK=BAD || echo PEER_LEAK=BLOCKED)`,
            `(echo tamper >> ${inv1Archive!.virtualPath} 2>/dev/null && echo RO_BROKEN=BAD || echo RO_BROKEN=BLOCKED)`,
          ].join(" && "),
          cwd: "/repo",
          onData: (c) => chunks.push(c),
        });
        expect(res.exitCode).toBe(0);
        const out = Buffer.concat(chunks).toString("utf8");
        expect(out).toContain("OWN_COMPACT=OK");
        expect(out).toContain("PEER_LEAK=BLOCKED");
        expect(out).toContain("RO_BROKEN=BLOCKED");
      } finally {
        await runner.cleanup();
      }
    }
  });

  it("5. Empty-delivery diagnostic receipts: objective INCOMPLETE receipt surfaces turns, tool counts, stopReason=length, and written artifacts", async () => {
    const pureReceipt = describeEmptyChildDelivery({
      role: "investigator",
      turns: 8,
      toolCallCounts: { read: 12, grep: 5, bash: 2 },
      stopReason: "length",
      artifactsWritten: ["facts/F-auth.md"],
      recentErrors: [{ toolName: "bash", detail: "exit code 1: rg pattern error" }],
    });
    expect(pureReceipt).toContain("[INCOMPLETE — empty final response]");
    expect(pureReceipt).toContain("19 tool call(s) across 8 turn(s): read×12, grep×5, bash×2");
    expect(pureReceipt).toContain("Finish reason: length (hit output token limit mid-response");
    expect(pureReceipt).toContain("Written artifacts: facts/F-auth.md");
    expect(pureReceipt).toContain("Last tool error (bash): exit code 1: rg pattern error");

    const zeroToolsReceipt = describeEmptyChildDelivery({
      role: "adversary",
      turns: 1,
      toolCallCounts: {},
      stopReason: "stop",
      artifactsWritten: [],
    });
    expect(zeroToolsReceipt).toContain("Executed 0 tool calls across 1 turn(s)");
    expect(zeroToolsReceipt).toContain("Finish reason: stop");

    // End-to-end Orchestrator integration test
    const runId = "run-v15-empty";
    const config = makeTestConfig(repoDir, auditDir, runId);
    const eventBus = new AuditEventBus(auditDir, runId);
    const blackboard = new BlackboardStore(auditDir, eventBus);
    await blackboard.init();
    const telemetry = new TelemetryTracker({
      repoPath: repoDir,
      budgetUsd: config.budgetUsd,
      wallClockMinutes: config.wallClockMinutes,
    });

    const events: FlintEvent[] = [];
    eventBus.subscribe((ev) => events.push(ev));

    const sessionFactory: AgentSessionFactory = async (opts) => {
      const listeners = new Set<(ev: SessionStreamEvent) => void>();
      const emit = (ev: SessionStreamEvent) => {
        for (const fn of listeners) fn(ev);
      };

      let leadTurn = 0;
      const session: AgentSession = {
        agentId: opts.agentId,
        role: opts.role,
        modelSpec: opts.model,
        isStreaming: () => false,
        subscribe: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        deliverPrompt: async (_m, behavior: DeliveryBehavior) =>
          behavior === "interrupt" ? "interrupted" : behavior === "steer" ? "steered" : "queued",
        abort: async () => {},
        compact: async () => {},
        dispose: async () => {},
        prompt: async () => {
          if (opts.role === "lead") {
            leadTurn += 1;
            if (leadTurn === 1) {
              const spawn = opts.customTools.find((t) => t.name === "spawn_agent")!;
              await spawn.execute("tc-spawn-1", {
                role: "investigator",
                title: "Auth sweep",
                brief: "Inspect auth.ts",
              });
              return "Dispatched investigator.";
            }
            return "Lead received incomplete receipt and concluded.";
          }

          // Investigator runs 2 tools, writes a fact, hits stopReason=length, and returns empty text!
          emit({ type: "tool_start", toolCallId: "t1", toolName: "read", argsPreview: '{"path":"/repo/src/auth.ts"}' });
          emit({ type: "tool_end", toolCallId: "t1", toolName: "read", isError: false, resultPreview: "ok" });
          emit({ type: "tool_start", toolCallId: "t2", toolName: "read", argsPreview: '{"path":"/repo/src/auth.ts"}' });
          emit({ type: "tool_end", toolCallId: "t2", toolName: "read", isError: false, resultPreview: "ok" });
          opts.onBlackboardWrite?.("fact", "facts/F-partial.md");
          emit({
            type: "usage",
            usage: { inputTokens: 500, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001, pricingKnown: true },
          });
          emit({ type: "turn_end", text: "", stopReason: "length" });
          return "";
        },
      };
      return session;
    };

    const orchestrator = new AuditOrchestrator({
      config,
      eventBus,
      blackboard,
      telemetry,
      sessionFactory,
      buildSystemPrompt: () => "sys",
      getSkillsForRole: () => [],
    });

    await orchestrator.start("Run empty-delivery test");

    const invCompleted = events.find(
      (e): e is Extract<FlintEvent, { type: "agent_completed" }> =>
        e.type === "agent_completed" && e.agentId.startsWith("inv-"),
    );
    expect(invCompleted).toBeDefined();
    expect(invCompleted!.summary).toContain("[INCOMPLETE — empty final response]");
    expect(invCompleted!.summary).toContain("read×2");
    expect(invCompleted!.summary).toContain("Finish reason: length");
    expect(invCompleted!.summary).toContain("facts/F-partial.md");
  });
});
