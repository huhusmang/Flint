import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditEventBus, readAgentTraceFromFile } from "../src/blackboard/events.js";
import {
  calculateUsageCostUsd,
  clearPricingCatalogCache,
  getCatalogFilePath,
  getPricingCatalogStatus,
  isDeepSeekPeakUtc,
  resolveModelPricing,
} from "../src/pricing.js";

describe("Dynamic pricing catalog, DeepSeek peak/off-peak, delta coalescing & agent trace", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flint-pricing-test-"));
    clearPricingCatalogCache();
  });

  afterEach(async () => {
    clearPricingCatalogCache();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("detects DeepSeek UTC peak vs off-peak windows accurately", () => {
    // Wednesday 02:30 UTC -> Peak (01:00–04:00)
    expect(isDeepSeekPeakUtc(new Date("2026-12-23T02:30:00Z"))).toBe(true);
    // Wednesday 07:15 UTC -> Peak (06:00–10:00)
    expect(isDeepSeekPeakUtc(new Date("2026-12-23T07:15:00Z"))).toBe(true);
    // Wednesday 05:30 UTC -> Off-Peak
    expect(isDeepSeekPeakUtc(new Date("2026-12-23T05:30:00Z"))).toBe(false);
    // Saturday 07:30 UTC -> Off-Peak (weekend)
    expect(isDeepSeekPeakUtc(new Date("2026-12-26T07:30:00Z"))).toBe(false);
  });

  it("resolves models.dev cached catalog with alias matching, context_over_200k tiers, and honest unknown", async () => {
    const catalogPath = getCatalogFilePath(tmpDir);
    await fs.writeFile(
      catalogPath,
      JSON.stringify({
        version: 1,
        sourceUrl: "https://models.dev/api.json",
        syncedAt: new Date().toISOString(),
        providerCount: 3,
        modelCount: 3,
        providers: {
          deepseek: {
            "deepseek-flash": { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
            "deepseek-v4-pro": { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0 },
          },
          openai: {
            "gpt-5.4": {
              input: 2.5,
              output: 15,
              cacheRead: 0.25,
              cacheWrite: 0,
              contextOver200k: { input: 5, output: 22.5, cacheRead: 0.5, cacheWrite: 0 },
            },
          },
          moonshotai: {
            "kimi-k3.1-pro": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
          },
        },
      }),
      "utf8",
    );

    const status = getPricingCatalogStatus(tmpDir);
    expect(status.cached).toBe(true);
    expect(status.stale).toBe(false);
    expect(status.modelCount).toBe(3);

    // DeepSeek flash off-peak vs peak (2x)
    const offPeak = resolveModelPricing(
      { provider: "deepseek", model: "deepseek-flash" },
      undefined,
      new Date("2026-12-23T05:30:00Z"),
      tmpDir,
    );
    expect(offPeak).toMatchObject({ known: true, source: "models.dev", tier: "off-peak", input: 0.15, output: 0.6, cacheRead: 0.003 });

    const peak = resolveModelPricing(
      { provider: "deepseek", model: "deepseek-flash" },
      undefined,
      new Date("2026-12-23T07:30:00Z"),
      tmpDir,
    );
    expect(peak).toMatchObject({ known: true, source: "models.dev", tier: "peak", input: 0.3, output: 1.2, cacheRead: 0.006 });

    // Provider alias resolution: moonshot -> moonshotai
    const kimi = resolveModelPricing({ provider: "moonshot", model: "kimi-k3.1-pro" }, undefined, new Date(), tmpDir);
    expect(kimi).toMatchObject({ known: true, source: "models.dev", input: 2, output: 10 });

    // Long context (>200k prompt) pricing tier
    const gpt = resolveModelPricing({ provider: "openai", model: "gpt-5.4" }, undefined, new Date(), tmpDir);
    const shortCost = calculateUsageCostUsd(gpt, { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const longCost = calculateUsageCostUsd(gpt, { inputTokens: 250_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(shortCost).toBeCloseTo(0.4, 6); // 0.1 * 2.5 + 0.01 * 15
    expect(longCost).toBeCloseTo(1.475, 6); // 0.25 * 5 + 0.01 * 22.5

    // User override takes highest priority
    const custom = resolveModelPricing(
      { provider: "deepseek", model: "deepseek-flash", costPer1MInput: 9, costPer1MOutput: 18 },
      undefined,
      new Date(),
      tmpDir,
    );
    expect(custom).toMatchObject({ known: true, source: "user", input: 9, output: 18 });

    // Unknown private model stays honestly unpriced (never lies with known: true)
    const unknown = resolveModelPricing({ provider: "vllm", model: "internal-audit-70b" }, undefined, new Date(), tmpDir);
    expect(unknown).toMatchObject({ known: false, source: "unknown" });
    expect(calculateUsageCostUsd(unknown, { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 })).toBe(0);
  });

  it("coalesces consecutive thinking/text deltas on disk while streaming immediately & builds accurate agent trace", async () => {
    const auditDir = path.join(tmpDir, "run-coalesce");
    const bus = new AuditEventBus(auditDir, "run-coalesce");
    const liveEvents: string[] = [];
    bus.subscribe((ev) => liveEvents.push(ev.type));

    // Simulate 100 token thinking chunks + tool call + 50 text chunks
    for (let i = 0; i < 100; i += 1) {
      bus.emit({ type: "agent_thinking_delta", agentId: "inv-1", delta: `t${i} ` });
    }
    bus.emit({ type: "agent_tool_start", agentId: "inv-1", toolName: "read", argsPreview: '{"path":"src/auth.ts"}' });
    bus.emit({ type: "agent_tool_end", agentId: "inv-1", toolName: "read", isError: false, resultPreview: "ok" });
    for (let i = 0; i < 50; i += 1) {
      bus.emit({ type: "agent_text_delta", agentId: "inv-1", delta: `w${i} ` });
    }
    bus.emit({ type: "agent_completed", agentId: "inv-1", role: "investigator", summary: "done", costUsd: 0.12, inputTokens: 1000, outputTokens: 200, pricingKnown: true });

    // Live subscribers still received all 153 events immediately!
    expect(liveEvents.length).toBe(153);

    // On disk, 150 token deltas were coalesced into just 2 compact lines (+3 non-delta lines = 5 total lines!)
    const rawLines = (await fs.readFile(bus.eventsFilePath, "utf8")).trim().split("\n");
    expect(rawLines.length).toBe(5);

    // Per-agent trace reconstructs full lossless thinking + paired tool + text + completion milestone
    const trace = readAgentTraceFromFile(bus.eventsFilePath, "inv-1");
    expect(trace.map((t) => t.kind)).toEqual(["thinking", "tool", "text", "milestone"]);
    expect(trace[0].text).toContain("t0 ");
    expect(trace[0].text).toContain("t99 ");
    expect(trace[1]).toMatchObject({ toolName: "read", done: true, isError: false, resultPreview: "ok" });
    expect(trace[2].text).toContain("w0 ");
    expect(trace[2].text).toContain("w49 ");
    expect(trace[3].title).toContain("完成");
  });
});
