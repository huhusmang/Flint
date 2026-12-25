import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getSupportedThinkingLevels } from "@mariozechner/pi-ai";
import { AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ALL_THINKING_LEVELS,
  clampThinkingLevelToSupported,
  piClampThinkingLevel,
  resolveModelCapabilities,
} from "../src/model-capabilities.js";
import { clearPricingCatalogCache, getCatalogFilePath } from "../src/pricing.js";
import { resolvePiModel } from "../src/session/pi-session.js";

describe("Model thinking capabilities & Pi proxy metadata preservation", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flint-model-caps-test-"));
    clearPricingCatalogCache();
  });

  afterEach(async () => {
    clearPricingCatalogCache();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("resolves exact per-model thinking levels from @mariozechner/pi-ai across families", () => {
    const gpt4o = resolveModelCapabilities({ provider: "openai", model: "gpt-4o" }, tmpDir);
    expect(gpt4o).toMatchObject({
      reasoning: false,
      thinkingLevels: ["off"],
      source: "pi",
    });

    const opus46 = resolveModelCapabilities({ provider: "anthropic", model: "claude-opus-4-6" }, tmpDir);
    expect(opus46).toMatchObject({
      reasoning: true,
      thinkingLevels: [...ALL_THINKING_LEVELS],
      source: "pi",
    });
    expect(opus46.thinkingLevelMap?.xhigh).toBe("max");

    const sonnet46 = resolveModelCapabilities({ provider: "anthropic", model: "claude-sonnet-4-6" }, tmpDir);
    expect(sonnet46).toMatchObject({
      reasoning: true,
      thinkingLevels: ["off", "minimal", "low", "medium", "high"],
      source: "pi",
    });

    const gemini31 = resolveModelCapabilities({ provider: "google", model: "gemini-3.1-pro-preview" }, tmpDir);
    expect(gemini31).toMatchObject({
      reasoning: true,
      thinkingLevels: ["low", "high"],
      source: "pi",
    });

    const dsV4Flash = resolveModelCapabilities({ provider: "deepseek", model: "deepseek-v4-flash" }, tmpDir);
    expect(dsV4Flash).toMatchObject({
      reasoning: true,
      thinkingLevels: ["off", "high", "xhigh"],
      source: "pi",
    });
    expect(dsV4Flash.thinkingLevelMap?.xhigh).toBe("max");

    const gpt55 = resolveModelCapabilities({ provider: "openai", model: "gpt-5.5" }, tmpDir);
    expect(gpt55).toMatchObject({
      reasoning: true,
      thinkingLevels: ["minimal", "low", "medium", "high", "xhigh"],
      source: "pi",
    });
  });

  it("resolves canonical official Pi metadata for custom relay/proxy provider IDs", () => {
    const relayOpus = resolveModelCapabilities({ provider: "my-proxy", model: "claude-opus-4-6" }, tmpDir);
    expect(relayOpus.source).toBe("pi");
    expect(relayOpus.thinkingLevels).toEqual([...ALL_THINKING_LEVELS]);
    expect(relayOpus.thinkingLevelMap?.xhigh).toBe("max");

    const relayGemini = resolveModelCapabilities({ provider: "my-proxy", model: "gemini-3.1-pro-preview" }, tmpDir);
    expect(relayGemini.source).toBe("pi");
    // Must pick canonical google (["low", "high"]), NOT aggregator gateways like github-copilot
    expect(relayGemini.thinkingLevels).toEqual(["low", "high"]);

    const relayDeepSeek = resolveModelCapabilities({ provider: "my-proxy", model: "deepseek-v4-flash" }, tmpDir);
    expect(relayDeepSeek.source).toBe("pi");
    expect(relayDeepSeek.thinkingLevels).toEqual(["off", "high", "xhigh"]);
    expect((relayDeepSeek.compat as { thinkingFormat?: string } | undefined)?.thinkingFormat).toBe("deepseek");

    const relayGpt4o = resolveModelCapabilities({ provider: "my-proxy", model: "gpt-4o" }, tmpDir);
    expect(relayGpt4o).toMatchObject({
      reasoning: false,
      thinkingLevels: ["off"],
      source: "pi",
    });

    const prefixedSonnet = resolveModelCapabilities(
      { provider: "my-relay", model: "anthropic/claude-sonnet-4-6" },
      tmpDir,
    );
    expect(prefixedSonnet.source).toBe("pi");
    expect(prefixedSonnet.thinkingLevels).toEqual(["off", "minimal", "low", "medium", "high"]);
  });

  it("falls back to synced models.dev reasoning flag and honest unknown passthrough", async () => {
    const catalogPath = getCatalogFilePath(tmpDir);
    await fs.writeFile(
      catalogPath,
      JSON.stringify({
        version: 1,
        sourceUrl: "https://models.dev/api.json",
        syncedAt: new Date().toISOString(),
        providerCount: 1,
        modelCount: 2,
        providers: {
          "custom-lab": {
            "non-reasoning-v1": { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: false },
            "reasoning-v1": { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0, reasoning: true },
          },
        },
      }),
      "utf8",
    );

    const nonReasoning = resolveModelCapabilities(
      { provider: "custom-lab", model: "non-reasoning-v1" },
      tmpDir,
    );
    expect(nonReasoning).toMatchObject({
      reasoning: false,
      thinkingLevels: ["off"],
      source: "models.dev",
    });

    // Even if a full ModelSpec with custom user pricing is passed, reasoning metadata must not be masked
    const reasoningWithUserCost = resolveModelCapabilities(
      {
        provider: "custom-lab",
        model: "reasoning-v1",
        costPer1MInput: 9,
      } as { provider: string; model: string },
      tmpDir,
    );
    expect(reasoningWithUserCost).toMatchObject({
      reasoning: true,
      thinkingLevels: [...ALL_THINKING_LEVELS],
      source: "models.dev",
    });

    const unknown = resolveModelCapabilities(
      { provider: "private-vllm", model: "internal-audit-70b-unlisted" },
      tmpDir,
    );
    expect(unknown).toMatchObject({
      reasoning: "unknown",
      thinkingLevels: [...ALL_THINKING_LEVELS],
      source: "unknown",
    });
  });

  it("clamps requested thinking levels using Pi SDK preference order", () => {
    expect(clampThinkingLevelToSupported(["off"], "high")).toBe("off");
    expect(clampThinkingLevelToSupported(["low", "high"], "off")).toBe("low");
    expect(clampThinkingLevelToSupported(["low", "high"], "medium")).toBe("high");
    expect(clampThinkingLevelToSupported(["off", "minimal", "low", "medium", "high"], "xhigh")).toBe("high");
    expect(clampThinkingLevelToSupported(["off", "high", "xhigh"], "low")).toBe("high");
  });

  it("preserves thinkingLevelMap, compat, and accurate reasoning boolean on custom proxy Pi registrations", () => {
    const opusRegistry = ModelRegistry.inMemory(AuthStorage.inMemory());
    const { model: opusModel } = resolvePiModel(
      opusRegistry,
      {
        provider: "my-anthropic-relay",
        model: "claude-opus-4-6",
        api: "anthropic-messages",
        baseUrl: "https://relay.example.invalid/v1",
        thinkingLevel: "xhigh",
      },
      "sk-test",
    );
    expect(opusModel.reasoning).toBe(true);
    expect(opusModel.thinkingLevelMap?.xhigh).toBe("max");
    expect(getSupportedThinkingLevels(opusModel)).toContain("xhigh");
    expect(piClampThinkingLevel(opusModel, "xhigh")).toBe("xhigh");

    const dsRegistry = ModelRegistry.inMemory(AuthStorage.inMemory());
    const { model: dsModel } = resolvePiModel(
      dsRegistry,
      {
        provider: "my-ds-relay",
        model: "deepseek-v4-flash",
        api: "openai-completions",
        baseUrl: "https://ds-relay.example.invalid/v1",
        thinkingLevel: "xhigh",
      },
      "sk-test",
    );
    expect(dsModel.reasoning).toBe(true);
    expect(dsModel.thinkingLevelMap?.xhigh).toBe("max");
    expect((dsModel.compat as { thinkingFormat?: string } | undefined)?.thinkingFormat).toBe("deepseek");
    expect(getSupportedThinkingLevels(dsModel)).toEqual(["off", "high", "xhigh"]);
    expect(piClampThinkingLevel(dsModel, "medium")).toBe("high");

    const gpt4oRegistry = ModelRegistry.inMemory(AuthStorage.inMemory());
    const { model: gpt4oModel } = resolvePiModel(
      gpt4oRegistry,
      {
        provider: "my-oai-relay",
        model: "gpt-4o",
        api: "openai-completions",
        baseUrl: "https://oai-relay.example.invalid/v1",
        thinkingLevel: "high",
      },
      "sk-test",
    );
    expect(gpt4oModel.reasoning).toBe(false);
    expect(piClampThinkingLevel(gpt4oModel, "high")).toBe("off");

    const unknownRegistry = ModelRegistry.inMemory(AuthStorage.inMemory());
    const { model: unknownModel } = resolvePiModel(
      unknownRegistry,
      {
        provider: "my-custom-relay",
        model: "step-5",
        api: "openai-completions",
        baseUrl: "https://api.stepfun.ai/v1",
        thinkingLevel: "xhigh",
      },
      "sk-test",
    );
    expect(unknownModel.reasoning).toBe(true);
    expect(unknownModel.thinkingLevelMap?.xhigh).toBe("xhigh");
    expect(getSupportedThinkingLevels(unknownModel)).toEqual([...ALL_THINKING_LEVELS]);
    expect(piClampThinkingLevel(unknownModel, "xhigh")).toBe("xhigh");

    // Explicit user thinkingLevelMap passthrough (e.g. mapping step-5 xhigh -> max)
    const stepMaxRegistry = ModelRegistry.inMemory(AuthStorage.inMemory());
    const { model: stepMaxModel } = resolvePiModel(
      stepMaxRegistry,
      {
        provider: "my-custom-relay",
        model: "step-5",
        api: "openai-completions",
        baseUrl: "https://api.stepfun.ai/v1",
        thinkingLevel: "xhigh",
        thinkingLevelMap: { xhigh: "max" },
      },
      "sk-test",
    );
    expect(stepMaxModel.reasoning).toBe(true);
    expect(stepMaxModel.thinkingLevelMap?.xhigh).toBe("max");
    expect(piClampThinkingLevel(stepMaxModel, "xhigh")).toBe("xhigh");

    // Verify known Pi models without xhigh (e.g. claude-sonnet-4-6) do NOT falsely gain xhigh
    const sonnetRegistry = ModelRegistry.inMemory(AuthStorage.inMemory());
    const { model: sonnetModel } = resolvePiModel(
      sonnetRegistry,
      {
        provider: "my-anthropic-relay",
        model: "claude-sonnet-4-6",
        api: "anthropic-messages",
        baseUrl: "https://relay.example.invalid/v1",
        thinkingLevel: "xhigh",
      },
      "sk-test",
    );
    expect(sonnetModel.reasoning).toBe(true);
    expect(getSupportedThinkingLevels(sonnetModel)).not.toContain("xhigh");
    expect(piClampThinkingLevel(sonnetModel, "xhigh")).toBe("high");
  });
});
