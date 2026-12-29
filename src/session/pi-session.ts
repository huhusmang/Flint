import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Api, Model } from "@mariozechner/pi-ai";
import {
  AuthStorage,
  createAgentSession,
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  DefaultResourceLoader,
  estimateTokens,
  ModelRegistry,
  SessionManager,
  SettingsManager,
  type AgentSession as PiAgentSessionImpl,
  type ExtensionFactory,
  type ToolDefinition,
} from "@mariozechner/pi-coding-agent";
import type { DeliveryBehavior, ModelSpec } from "../types.js";
import { auditPath } from "../blackboard/events.js";
import { resolveApiKeyForModel } from "../config.js";
import { piClampThinkingLevel, resolveModelCapabilities } from "../model-capabilities.js";
import { calculateUsageCostUsd, resolveModelPricing } from "../pricing.js";
import { buildVirtualSkillMounts } from "../roles/skills.js";
import { StaticSandboxRunner } from "../sandbox/static.js";
import { DockerVerifierRuntime, type ResolvedExtraRoMount, sanitizePathSegment } from "../sandbox/docker.js";
import { createFlintOperations } from "../sandbox/operations.js";
import {
  buildContextLimitKey,
  isContextWindowOverflowError,
  isTransientProviderGenerationFault,
  parseContextOverflowBounds,
  recordAcceptedContext,
  recordRejectedContext,
  resolveEffectiveContextWindow,
} from "./context-limits.js";
import {
  type CompactionArchiveRef,
  withCompactionArchiveBlock,
  writeCompactionArchive,
} from "./compaction-archive.js";
import type {
  AgentSession,
  AgentSessionCreateOptions,
  AgentSessionFactory,
  SessionStreamEvent,
} from "./types.js";

/**
 * Formats tool call arguments for live UI / events.jsonl without breaking valid JSON.
 * Never affects what the LLM sends or receives — only replaces massive inline file bodies
 * (e.g. >16KB `write.content`) with a size note so WebSocket/JSONL frames stay crisp & parseable.
 */
function formatToolArgsEvent(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 16384) {
        cleaned[k] = `${v.slice(0, 2000)}\n… (${v.length} chars total)`;
      } else {
        cleaned[k] = v;
      }
    }
    return JSON.stringify(cleaned);
  }
  return JSON.stringify(value ?? "");
}

/**
 * Formats tool output for UI / events.jsonl stream (LLM always receives Pi's full native tool output;
 * full unclipped tool args, results, and turns are persisted losslessly to `/audit/logs/trace/<agentId>.jsonl`).
 */
function formatToolResultEvent(value: unknown, maxLen = 8192): string {
  const str = typeof value === "string" ? value : JSON.stringify(value ?? "");
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen)}\n… (${str.length} chars total)`;
}

/**
 * Resolves the symlink-proof path for an agent's lossless JSONL trace under `<auditDir>/logs/trace/<agentId>.jsonl`.
 */
export function resolveAgentTracePath(auditDir: string, agentId: string): string {
  const realAuditDir = fsSync.realpathSync(auditDir);
  const safeAgent = sanitizePathSegment(agentId || "agent");
  const traceDir = auditPath(realAuditDir, "logs/trace");
  fsSync.mkdirSync(traceDir, { recursive: true, mode: 0o700 });
  return auditPath(realAuditDir, `logs/trace/${safeAgent}.jsonl`);
}

/**
 * Appends a single lossless raw trace record to `<auditDir>/logs/trace/<agentId>.jsonl`.
 * Never truncates tool arguments, tool results, or assistant messages.
 */
export function appendLosslessTraceEntry(
  traceFilePath: string | undefined,
  entry: Record<string, unknown>,
): void {
  if (!traceFilePath) return;
  try {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
    fsSync.appendFileSync(traceFilePath, line, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Best-effort lossless audit log; never crash a live agent turn on disk errors.
  }
}

function extractMessageText(message: any): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((c: any) => c?.type === "text" && typeof c.text === "string")
      .map((c: any) => c.text)
      .join("");
  }
  return "";
}

function hasAssistantToolCalls(message: any): boolean {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some((c: any) => c?.type === "toolCall");
}

/**
 * Pure delivery resolution helper (exported for deterministic regression tests):
 * Separates immutable terminal assistant prose from mid-loop tool-calling narration,
 * so `agent_end` compaction/overflow mutations on `session.messages` NEVER erase
 * a completed subagent's final summary or hoist an earlier narration turn instead.
 */
export function resolveTerminalAssistantDelivery(input: {
  frozenTerminalText: string;
  lastRecentAssistant?: any;
  currentStreamText: string;
  currentHadToolCall: boolean;
}): string {
  const frozen = input.frozenTerminalText.trim();
  if (frozen) return frozen;

  if (input.lastRecentAssistant && !hasAssistantToolCalls(input.lastRecentAssistant)) {
    const extracted = extractMessageText(input.lastRecentAssistant).trim();
    if (extracted) return extracted;
  }

  if (!input.currentHadToolCall) {
    const streamed = input.currentStreamText.trim();
    if (streamed) return streamed;
  }

  return "";
}

export function resolvePiModel(
  registry: ModelRegistry,
  spec: ModelSpec,
  apiKey?: string,
  contextLimitsBaseDir?: string,
): {
  model: Model<Api>;
  builtinCost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  contextLimitKey: string;
  userExplicitContextWindow?: number;
  catalogContextWindow?: number;
} {
  const directBuiltin = registry.find(spec.provider, spec.model);
  const capabilities = resolveModelCapabilities(spec, contextLimitsBaseDir);
  const builtin = directBuiltin ?? capabilities.builtin;
  const resolvedPricing = resolveModelPricing(spec, builtin?.cost, new Date(), contextLimitsBaseDir);
  const contextLimitKey = buildContextLimitKey(spec);
  const catalogContextWindow = builtin?.contextWindow ?? resolvedPricing.contextWindow;
  const { contextWindow } = resolveEffectiveContextWindow({
    key: contextLimitKey,
    userExplicit: spec.contextWindow,
    catalogWindow: catalogContextWindow,
    baseDir: contextLimitsBaseDir,
  });

  if (directBuiltin && !spec.baseUrl && !spec.api) {
    // Patch cost, empirically-calibrated context window, and optional thinkingLevelMap on a shallow clone
    const mergedMap = spec.thinkingLevelMap
      ? { ...directBuiltin.thinkingLevelMap, ...spec.thinkingLevelMap }
      : directBuiltin.thinkingLevelMap;
    return {
      model: {
        ...directBuiltin,
        ...(mergedMap ? { thinkingLevelMap: mergedMap } : {}),
        cost: {
          input: resolvedPricing.input,
          output: resolvedPricing.output,
          cacheRead: resolvedPricing.cacheRead,
          cacheWrite: resolvedPricing.cacheWrite,
        },
        contextWindow,
        maxTokens: spec.maxTokens ?? directBuiltin.maxTokens ?? resolvedPricing.maxOutput ?? 65536,
      },
      builtinCost: directBuiltin.cost,
      contextLimitKey,
      userExplicitContextWindow: spec.contextWindow,
      catalogContextWindow,
    };
  }

  const defaultBaseUrls: Record<string, string> = {
    deepseek: "https://api.deepseek.com/v1",
    openrouter: "https://openrouter.ai/api/v1",
    moonshot: "https://api.moonshot.cn/v1",
    zhipu: "https://open.bigmodel.cn/api/paas/v4",
    qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    minimax: "https://api.minimax.chat/v1",
    openai: "https://api.openai.com/v1",
    anthropic: "https://api.anthropic.com",
    google: "https://generativelanguage.googleapis.com/v1beta",
    "openai-compatible": "http://127.0.0.1:11434/v1",
  };

  const baseUrl =
    spec.baseUrl || builtin?.baseUrl || defaultBaseUrls[spec.provider.toLowerCase()] || "https://api.openai.com/v1";
  const api: Api =
    (spec.api as Api | undefined) ??
    builtin?.api ??
    (spec.provider.toLowerCase() === "anthropic"
      ? "anthropic-messages"
      : spec.provider.toLowerCase() === "google"
        ? "google-generative-ai"
        : "openai-completions");

  const resolvedReasoning =
    capabilities.reasoning === true
      ? true
      : capabilities.reasoning === false
        ? false
        : spec.thinkingLevel !== "off";

  // Preserve Pi's native thinkingLevelMap & OpenAI-completions compat across custom proxies/relays
  // (prevents silently clamping `xhigh -> max` to `high` or dropping DeepSeek thinkingFormat on proxies).
  // For models outside Pi's built-in catalog (`source !== "pi"`), Pi's `getSupportedThinkingLevels`
  // gates `xhigh` on `thinkingLevelMap.xhigh !== undefined`, so passthrough `{ xhigh: "xhigh" }`
  // ensures unlisted reasoning models (e.g. `step-5`) are never silently downgraded to `high`.
  const baseThinkingLevelMap =
    capabilities.thinkingLevelMap ??
    builtin?.thinkingLevelMap ??
    (capabilities.source !== "pi" && resolvedReasoning ? { xhigh: "xhigh" } : undefined);
  const inheritedThinkingLevelMap = spec.thinkingLevelMap
    ? { ...baseThinkingLevelMap, ...spec.thinkingLevelMap }
    : baseThinkingLevelMap;
  const inheritedCompat =
    api === "openai-completions" && builtin?.api === "openai-completions"
      ? (capabilities.compat ?? builtin?.compat)
      : undefined;

  registry.registerProvider(spec.provider, {
    baseUrl,
    apiKey: apiKey || "flint-placeholder-key",
    api,
    models: [
      {
        id: spec.model,
        name: builtin?.name ?? spec.model,
        api,
        baseUrl,
        reasoning: resolvedReasoning,
        ...(inheritedThinkingLevelMap ? { thinkingLevelMap: inheritedThinkingLevelMap } : {}),
        ...(inheritedCompat ? { compat: inheritedCompat as any } : {}),
        input: builtin?.input ?? ["text"],
        cost: {
          input: resolvedPricing.input,
          output: resolvedPricing.output,
          cacheRead: resolvedPricing.cacheRead,
          cacheWrite: resolvedPricing.cacheWrite,
        },
        contextWindow,
        maxTokens: spec.maxTokens ?? builtin?.maxTokens ?? resolvedPricing.maxOutput ?? 65536,
      },
    ],
  });

  const registered = registry.find(spec.provider, spec.model);
  if (!registered) {
    throw new Error(`Failed to register model ${spec.provider}/${spec.model} in Pi ModelRegistry.`);
  }
  return {
    model: registered,
    builtinCost: builtin?.cost,
    contextLimitKey,
    userExplicitContextWindow: spec.contextWindow,
    catalogContextWindow,
  };
}

/**
 * Seam #1 V1 Implementation:
 * Embeds @mariozechner/pi-coding-agent SDK directly with:
 * - Native Pi read/grep/find/write/edit/bash backed by FlintOperations (with virtual path mapping & grep root guard!)
 * - Isolated DefaultResourceLoader (noContextFiles/noExtensions/noSkills blocks untrusted /repo/AGENTS.md!)
 * - Real workingCwd passed to createAgentSession (P2-6) while ResourceLoader stays on auditDir
 * - Provider error propagation on stopReason === "error" | "aborted" (P0-8)
 * - Empirical contextWindow self-learning + narrow transient 400 generation-fault recovery + lossless compaction archives
 * - Clean non-racing interrupt & user_message_started events for unread-steer protection (P0-9, P1-11)
 */
export function createPiAgentSessionFactory(deps: {
  dockerRuntime?: DockerVerifierRuntime;
  extraRoMounts?: ResolvedExtraRoMount[];
  staticSandboxMode?: "auto" | "bwrap" | "docker";
  unsafeHostBash?: boolean;
  /** Optional override directory for persisted `context-limits.json` (used for isolated tests). */
  contextLimitsBaseDir?: string;
  /** Optional base delay (ms) for in-session transient generation-fault retries (default 1500ms). */
  transientRetryBaseDelayMs?: number;
}): AgentSessionFactory {
  return async (opts: AgentSessionCreateOptions): Promise<AgentSession> => {
    const isolatedAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), `flint-pi-${opts.agentId}-`));

    const authStorage = AuthStorage.inMemory();
    const apiKey = resolveApiKeyForModel(opts.model);
    if (apiKey) {
      authStorage.setRuntimeApiKey(opts.model.provider, apiKey);
    }

    const modelRegistry = ModelRegistry.inMemory(authStorage);
    const {
      model: piModel,
      builtinCost,
      contextLimitKey,
      userExplicitContextWindow,
      catalogContextWindow,
    } = resolvePiModel(modelRegistry, opts.model, apiKey, deps.contextLimitsBaseDir);

    const effectiveClaimId = opts.targetClaimId ?? opts.dockerContainerId;
    let staticSandbox: StaticSandboxRunner | undefined;
    let verifierWorkDir: string | undefined;

    const skillMounts = buildVirtualSkillMounts(opts.skills).map((m) => ({
      slug: m.slug,
      hostDir: m.hostDir,
    }));

    if (opts.disableNativeTools) {
      // Pure single-turn advisory session (e.g. one-time Fresh-Eyes coverage review): no sandbox or file tools needed.
    } else if (opts.sandboxMode === "docker") {
      // P0-3 FIX: Use `effectiveClaimId` (matching Docker bash mount) instead of `opts.agentId`!
      if (deps.dockerRuntime) {
        verifierWorkDir = await deps.dockerRuntime.getWorkDir(effectiveClaimId ?? opts.agentId);
      }
    } else {
      staticSandbox = new StaticSandboxRunner({
        agentId: opts.agentId,
        role: opts.role,
        repoPath: opts.repoPath,
        auditDir: opts.auditDir,
        hideNotesDir: opts.hideNotesDir,
        allowedNoteAgentId: opts.allowedNoteAgentId,
        targetClaimId: effectiveClaimId,
        targetClaimRelPath: opts.targetClaimRelPath,
        allowFactWrite: opts.allowFactWrite,
        allowClaimWrite: opts.allowClaimWrite,
        allowVerifiedWrite: opts.allowVerifiedWrite,
        extraRoMounts: deps.extraRoMounts,
        skillMounts,
        preferredMode: deps.staticSandboxMode ?? "auto",
        unsafeHostBash: deps.unsafeHostBash ?? false,
      });
    }

    const flintOps = await createFlintOperations({
      agentId: opts.agentId,
      role: opts.role,
      repoPath: opts.repoPath,
      auditDir: opts.auditDir,
      skillDirs: opts.skills.map((s) => s.dirPath),
      skillMounts,
      extraRoMounts: deps.extraRoMounts,
      hideNotesDir: opts.hideNotesDir,
      allowedNoteAgentId: opts.allowedNoteAgentId,
      targetClaimId: effectiveClaimId,
      targetClaimRelPath: opts.targetClaimRelPath,
      allowFactWrite: opts.allowFactWrite,
      allowClaimWrite: opts.allowClaimWrite,
      allowVerifiedWrite: opts.allowVerifiedWrite,
      allowEnvNotesWrite: opts.allowEnvNotesWrite,
      sandboxMode: opts.sandboxMode,
      staticSandbox,
      dockerRuntime: deps.dockerRuntime,
      claimId: effectiveClaimId,
      verifierWorkDir,
      onFileTouched: opts.onFileTouched,
      onBlackboardWrite: opts.onBlackboardWrite,
    });

    const workingCwd = opts.sandboxMode === "docker" && verifierWorkDir ? verifierWorkDir : opts.repoPath;

    // P0-5 FIX: Wrap Pi's native `grep` & `find` definitions so virtual paths (`/repo`, `/audit`, `/work`)
    // are mapped BEFORE execution AND search roots are strictly validated against per-role allowlists
    // (blocking rg from ever grepping raw `/audit` root, `notes/`, `events.jsonl`, or other agents' notes!).
    const baseRead = createReadToolDefinition(workingCwd, { operations: flintOps.read });
    const baseGrep = createGrepToolDefinition(workingCwd, { operations: flintOps.grep });
    const baseFind = createFindToolDefinition(workingCwd, { operations: flintOps.find });
    const baseBash = createBashToolDefinition(workingCwd, { operations: flintOps.bash });

    const useVirtualDisplay =
      opts.sandboxMode === "docker" ||
      !staticSandbox ||
      (await staticSandbox.resolveBackend().catch(() => "bwrap" as const)) !== "unsafe-host";

    const sanitizeToolOutput = <T extends { content?: Array<{ type: string; text?: string }> }>(res: T): T => {
      if (!useVirtualDisplay || !res || !Array.isArray(res.content)) return res;
      return {
        ...res,
        content: res.content.map((block) =>
          block && typeof block.text === "string"
            ? { ...block, text: flintOps.toVirtualDisplay(block.text) }
            : block,
        ),
      };
    };

    const runWithVirtualErrors = async <T extends { content?: Array<{ type: string; text?: string }> }>(
      fn: () => Promise<T>,
    ): Promise<T> => {
      try {
        return sanitizeToolOutput(await fn());
      } catch (err) {
        if (!useVirtualDisplay) throw err;
        if (err instanceof Error) {
          throw new Error(flintOps.toVirtualDisplay(err.message));
        }
        throw new Error(flintOps.toVirtualDisplay(String(err)));
      }
    };

    const safeRead: typeof baseRead = {
      ...baseRead,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        return runWithVirtualErrors(() => {
          const mapped = params.path ? { ...params, path: flintOps.resolveVirtualPath(params.path) } : params;
          return baseRead.execute(toolCallId, mapped, signal, onUpdate, ctx);
        });
      },
    };

    const safeGrep: typeof baseGrep = {
      ...baseGrep,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        return runWithVirtualErrors(async () => {
          const requested = params.path ? params.path : workingCwd;
          const resolved = await flintOps.assertSearchRootSafe(requested);
          return baseGrep.execute(toolCallId, { ...params, path: resolved }, signal, onUpdate, ctx);
        });
      },
    };

    const safeFind: typeof baseFind = {
      ...baseFind,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        return runWithVirtualErrors(async () => {
          const requested = params.path ? params.path : workingCwd;
          const resolved = await flintOps.assertSearchRootSafe(requested);
          return baseFind.execute(toolCallId, { ...params, path: resolved }, signal, onUpdate, ctx);
        });
      },
    };

    const safeBash: typeof baseBash = {
      ...baseBash,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        return runWithVirtualErrors(() => baseBash.execute(toolCallId, params, signal, onUpdate, ctx));
      },
    };

    const piNativeTools: ToolDefinition<any, any>[] = opts.disableNativeTools
      ? []
      : [safeRead, safeGrep, safeFind, safeBash];

    const canWriteAnywhere =
      !opts.disableNativeTools &&
      (opts.allowFactWrite ||
        opts.allowClaimWrite ||
        opts.allowVerifiedWrite ||
        opts.allowEnvNotesWrite ||
        !opts.hideNotesDir ||
        Boolean(verifierWorkDir));

    if (canWriteAnywhere) {
      const baseWrite = createWriteToolDefinition(workingCwd, { operations: flintOps.write });
      const baseEdit = createEditToolDefinition(workingCwd, { operations: flintOps.edit });
      const safeWrite: typeof baseWrite = {
        ...baseWrite,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          return runWithVirtualErrors(async () => {
            const mapped = params.path ? { ...params, path: flintOps.resolveVirtualPath(params.path) } : params;
            const res = await baseWrite.execute(toolCallId, mapped, signal, onUpdate, ctx);
            const receipt = mapped.path ? flintOps.consumeWriteReceipt(mapped.path) : undefined;
            if (receipt && res && Array.isArray(res.content)) {
              return {
                ...res,
                content: [...res.content, { type: "text" as const, text: receipt }],
              };
            }
            return res;
          });
        },
      };
      const safeEdit: typeof baseEdit = {
        ...baseEdit,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          return runWithVirtualErrors(() => {
            const mapped = params.path ? { ...params, path: flintOps.resolveVirtualPath(params.path) } : params;
            return baseEdit.execute(toolCallId, mapped, signal, onUpdate, ctx);
          });
        },
      };
      piNativeTools.push(safeWrite, safeEdit);
    }

    const flintCustomTools: ToolDefinition<any, any>[] = opts.customTools.map((t) => ({
      name: t.name,
      label: t.label ?? t.name,
      description: t.description,
      parameters: t.parameters as any,
      async execute(toolCallId, params, signal, onUpdate) {
        const res = await t.execute(
          toolCallId,
          (params ?? {}) as Record<string, unknown>,
          signal,
          onUpdate as any,
        );
        return { content: res.content, details: res.details ?? {} };
      },
    }));

    const telemetryExtensionFactory: ExtensionFactory = (pi) => {
      if (!opts.getTelemetryBlock) return;
      pi.on("context", (event) => {
        const block = opts.getTelemetryBlock?.();
        if (!block || !event.messages || event.messages.length === 0) return;

        const cloned = [...event.messages];
        for (let i = cloned.length - 1; i >= 0; i--) {
          const msg = cloned[i] as any;
          if (msg && (msg.role === "user" || msg.role === "toolResult")) {
            if (typeof msg.content === "string") {
              cloned[i] = { ...msg, content: `${msg.content}\n\n${block}` };
            } else if (Array.isArray(msg.content)) {
              cloned[i] = {
                ...msg,
                content: [...msg.content, { type: "text", text: `\n\n${block}` }],
              };
            }
            return { messages: cloned };
          }
        }
        return;
      });
    };

    const committedCompactionArchives: CompactionArchiveRef[] = [];
    let pendingCompactionArchive: CompactionArchiveRef | null = null;

    const compactionArchiveExtensionFactory: ExtensionFactory = (pi) => {
      if (opts.disableNativeTools) return;

      pi.on("session_before_compact", (event) => {
        pendingCompactionArchive = null;
        const prep = event.preparation;
        if (!prep) return;
        const folded: unknown[] = [
          ...(Array.isArray(prep.messagesToSummarize) ? prep.messagesToSummarize : []),
          ...(prep.isSplitTurn && Array.isArray(prep.turnPrefixMessages) ? prep.turnPrefixMessages : []),
        ];
        if (folded.length === 0) {
          // Nothing can actually be folded (all messages fall inside `keepRecentTokens`):
          // cancel compaction cleanly instead of wasting a summarizer LLM call that frees 0 tokens.
          return { cancel: true };
        }

        const written = writeCompactionArchive({
          auditDir: opts.auditDir,
          agentId: opts.agentId,
          messages: folded,
          previous: committedCompactionArchives,
          toVirtualDisplay: useVirtualDisplay ? flintOps.toVirtualDisplay : undefined,
        });
        if (written) {
          pendingCompactionArchive = {
            virtualPath: written.virtualPath,
            messageCount: written.messageCount,
          };
        }
        // Return void so Pi runs its unmodified native compact() with fromHook=false.
      });

      pi.on("session_compact", () => {
        if (pendingCompactionArchive) {
          if (
            !committedCompactionArchives.some(
              (a) => a.virtualPath === pendingCompactionArchive!.virtualPath,
            )
          ) {
            committedCompactionArchives.push(pendingCompactionArchive);
          }
          pendingCompactionArchive = null;
        }
      });

      pi.on("context", (event) => {
        if (committedCompactionArchives.length === 0 || !event.messages || event.messages.length === 0) {
          return;
        }
        const cloned = [...event.messages];
        let modified = false;
        for (let i = 0; i < cloned.length; i += 1) {
          const msg = cloned[i] as any;
          if (msg?.role === "compactionSummary" && typeof msg.summary === "string") {
            cloned[i] = {
              ...msg,
              summary: withCompactionArchiveBlock(msg.summary, committedCompactionArchives),
            };
            modified = true;
            break;
          }
        }
        return modified ? { messages: cloned } : undefined;
      });
    };

    const settingsManager = SettingsManager.inMemory({
      compaction: {
        enabled: true,
        reserveTokens: computePiSettingsReserveTokens(piModel.contextWindow, piModel.maxTokens),
        keepRecentTokens: computeCompactionKeepRecentTokens(piModel.contextWindow),
      },
      retry: { enabled: true, maxRetries: 4, baseDelayMs: 1500 },
      steeringMode: "all",
      followUpMode: "all",
    });

    // Security boundary: ResourceLoader stays on `auditDir` with ALL discovery flags disabled
    // so untrusted `/repo/AGENTS.md`, `CLAUDE.md`, hooks, plugins, skills are NEVER loaded!
    const resourceLoader = new DefaultResourceLoader({
      cwd: opts.auditDir,
      agentDir: isolatedAgentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: opts.systemPrompt,
      extensionFactories: [compactionArchiveExtensionFactory, telemetryExtensionFactory],
    });
    await resourceLoader.reload();

    // P2-6 FIX: Pass `workingCwd` to `createAgentSession` so the model's reported cwd matches repo/work,
    // while `resourceLoader` remains safely pointed at `auditDir`!
    const { session } = await createAgentSession({
      cwd: workingCwd,
      agentDir: isolatedAgentDir,
      authStorage,
      modelRegistry,
      model: piModel,
      thinkingLevel: piClampThinkingLevel(piModel, opts.model.thinkingLevel ?? "medium"),
      noTools: "builtin",
      customTools: [...piNativeTools, ...flintCustomTools],
      resourceLoader,
      sessionManager: SessionManager.inMemory(opts.auditDir),
      settingsManager,
    });

    return new PiSessionAdapter(
      session,
      piModel,
      settingsManager,
      opts.agentId,
      opts.role,
      opts.model,
      builtinCost,
      staticSandbox,
      isolatedAgentDir,
      opts.auditDir,
      {
        contextLimitKey,
        userExplicitContextWindow,
        catalogContextWindow,
        contextLimitsBaseDir: deps.contextLimitsBaseDir,
        transientRetryBaseDelayMs: deps.transientRetryBaseDelayMs,
      },
    );
  };
}

const MAX_TRANSIENT_GENERATION_RETRIES = 3;
const MID_LOOP_DEAD_END_COOLDOWN_MSGS = 6;

/**
 * Adaptive proactive compaction headroom (~15% headroom, min 16,384 tokens matching Pi's default,
 * capped at 40% for small context windows) so both 128k and 1M+ models compact proactively
 * around 85% before risking non-standard upstream overflow 400s.
 */
export function computeCompactionReserveTokens(contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 16_384;
  return Math.min(
    Math.floor(contextWindow * 0.4),
    Math.max(16_384, Math.floor(contextWindow * 0.15)),
  );
}

/**
 * Reserve tokens passed to Pi SDK's `SettingsManager.compaction.reserveTokens`.
 * Pi uses `Math.floor(0.8 * reserveTokens)` directly as `maxTokens` for its summarization call
 * without clamping to `model.maxTokens`, so this value MUST stay bounded by both Pi's safe
 * 16,384 summary ceiling and `model.maxTokens` (while proactive ~85% triggering uses
 * `computeCompactionReserveTokens`).
 */
export function computePiSettingsReserveTokens(contextWindow: number, modelMaxTokens?: number): number {
  const triggerReserve = computeCompactionReserveTokens(contextWindow);
  const maxSafeSummaryReserve =
    modelMaxTokens && Number.isFinite(modelMaxTokens) && modelMaxTokens > 0
      ? Math.min(16_384, Math.floor(modelMaxTokens))
      : 16_384;
  return Math.max(1_024, Math.min(triggerReserve, maxSafeSummaryReserve));
}

export function computeCompactionKeepRecentTokens(contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 20_000;
  return Math.min(20_000, Math.max(2_000, Math.floor(contextWindow * 0.25)));
}

function estimateMessagesTokens(messages: readonly any[]): number {
  let total = 0;
  for (const m of messages) {
    try {
      total += estimateTokens(m);
    } catch {
      // ignore non-standard synthetic messages
    }
  }
  return total;
}

interface PiSessionCalibrationOptions {
  contextLimitKey: string;
  userExplicitContextWindow?: number;
  catalogContextWindow?: number;
  contextLimitsBaseDir?: string;
  transientRetryBaseDelayMs?: number;
}

class PiSessionAdapter implements AgentSession {
  readonly agentId: string;
  readonly role: AgentSession["role"];
  readonly modelSpec: ModelSpec;
  private readonly builtinCost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  private readonly session: PiAgentSessionImpl;
  private readonly piModel: Model<Api>;
  private readonly settingsManager: SettingsManager;
  private readonly staticSandbox?: StaticSandboxRunner;
  private readonly tempAgentDir: string;
  private readonly traceFilePath?: string;
  private readonly calibration: PiSessionCalibrationOptions;
  private readonly listeners = new Set<(event: SessionStreamEvent) => void>();
  private readonly unsubPi: () => void;
  private disposed = false;
  private externalAborted = false;
  private currentAssistantStreamText = "";
  private currentAssistantHadToolCall = false;
  private lastTerminalAssistantText = "";
  private lastAssistantStopReason: string | undefined;
  private lastAssistantErrorMessage: string | undefined;
  private lastPromptTokens = 0;
  private compactedDuringPrompt = false;
  private batchToolResultTokens = 0;
  private midLoopCompactionRequested = false;
  private midLoopDeadEndUntilMsgCount = 0;
  private activeAgentEndPromise: Promise<void> | null = null;
  private resolveActiveAgentEnd: (() => void) | null = null;
  private activeCompactionPromise: Promise<{ willRetry: boolean; succeeded: boolean }> | null = null;
  private resolveActiveCompaction: ((res: { willRetry: boolean; succeeded: boolean }) => void) | null = null;
  private activeRetryPromise: Promise<void> | null = null;
  private resolveActiveRetry: (() => void) | null = null;
  private agentStartListeners = new Set<() => void>();
  private retryAbortController: AbortController | undefined;

  constructor(
    session: PiAgentSessionImpl,
    piModel: Model<Api>,
    settingsManager: SettingsManager,
    agentId: string,
    role: AgentSession["role"],
    modelSpec: ModelSpec,
    builtinCost: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined,
    staticSandbox: StaticSandboxRunner | undefined,
    tempAgentDir: string,
    auditDir: string | undefined,
    calibration: PiSessionCalibrationOptions,
  ) {
    this.session = session;
    this.piModel = piModel;
    this.settingsManager = settingsManager;
    this.agentId = agentId;
    this.role = role;
    this.modelSpec = modelSpec;
    this.builtinCost = builtinCost;
    this.staticSandbox = staticSandbox;
    this.tempAgentDir = tempAgentDir;
    this.calibration = calibration;
    if (auditDir) {
      try {
        this.traceFilePath = resolveAgentTracePath(auditDir, agentId);
        appendLosslessTraceEntry(this.traceFilePath, {
          type: "session_init",
          agentId,
          role,
          provider: modelSpec.provider,
          model: modelSpec.model,
          family: modelSpec.family,
        });
      } catch {
        this.traceFilePath = undefined;
      }
    }

    // Mid-loop safe compaction gate (inspired by oh-my-pi & pi-loop-compact):
    // Pi SDK's native `_checkCompaction` runs ONLY on `agent_end`. Wrapping `agent.afterToolCall`
    // lets us return `{ terminate: true }` cleanly at tool-batch boundaries when projected tokens
    // cross the adaptive reserve threshold — zero wasted LLM calls, zero mid-flight abort races,
    // full native `compact()` + lossless compaction archive, then seamless `agent.continue()`.
    const originalAfterToolCall = this.session.agent.afterToolCall;
    this.session.agent.afterToolCall = async (ctx, signal) => {
      const baseResult = originalAfterToolCall
        ? await originalAfterToolCall(ctx, signal)
        : undefined;

      if (this.disposed || this.externalAborted || this.midLoopCompactionRequested) {
        return baseResult;
      }

      const effectiveResult = baseResult?.content ? baseResult : ctx.result;
      const syntheticToolMsg = {
        role: "toolResult",
        toolCallId: ctx.toolCall.id,
        toolName: ctx.toolCall.name,
        content: effectiveResult.content,
        details: effectiveResult.details,
        isError: baseResult?.isError ?? ctx.isError,
        timestamp: Date.now(),
      };
      try {
        this.batchToolResultTokens += estimateTokens(syntheticToolMsg as any);
      } catch {
        // ignore estimation errors on synthetic shapes
      }

      const contextWindow = this.piModel.contextWindow ?? 0;
      if (contextWindow <= 0) return baseResult;
      const msgCount = ctx.context.messages.length;
      if (msgCount < this.midLoopDeadEndUntilMsgCount) return baseResult;

      const reserve = computeCompactionReserveTokens(contextWindow);
      const keepRecent = computeCompactionKeepRecentTokens(contextWindow);
      const messagesTokens = estimateMessagesTokens(ctx.context.messages) + this.batchToolResultTokens;
      // Only pause mid-loop when there is actually more message history than `keepRecentTokens`
      // (otherwise Pi's `findCutPoint` cannot fold anything and would be a dead-end).
      if (messagesTokens <= keepRecent) return baseResult;

      const baseTokens =
        this.session.getContextUsage()?.tokens ?? estimateMessagesTokens(ctx.context.messages);
      const projected = baseTokens + this.batchToolResultTokens;

      if (projected > contextWindow - reserve) {
        this.midLoopCompactionRequested = true;
        return {
          ...(baseResult ?? {}),
          terminate: true,
        };
      }
      return baseResult;
    };

    this.unsubPi = session.subscribe((ev: any) => {
      // Track Pi's asynchronous auto-compaction lifecycle so `prompt()` never races ahead of overflow recovery
      if (ev.type === "agent_start") {
        if (!this.activeAgentEndPromise) {
          this.activeAgentEndPromise = new Promise<void>((resolve) => {
            this.resolveActiveAgentEnd = resolve;
          });
        }
        for (const fn of this.agentStartListeners) {
          try {
            fn();
          } catch {
            // ignore
          }
        }
        this.agentStartListeners.clear();
      } else if (ev.type === "agent_end") {
        if (this.resolveActiveAgentEnd) {
          this.resolveActiveAgentEnd();
          this.resolveActiveAgentEnd = null;
          this.activeAgentEndPromise = null;
        }
      } else if (ev.type === "compaction_start") {
        if (!this.activeCompactionPromise) {
          this.activeCompactionPromise = new Promise((resolve) => {
            this.resolveActiveCompaction = resolve;
          });
        }
      } else if (ev.type === "compaction_end") {
        const succeeded = Boolean(ev.result && !ev.aborted);
        if (succeeded) {
          this.compactedDuringPrompt = true;
        }
        if (this.resolveActiveCompaction) {
          this.resolveActiveCompaction({ willRetry: Boolean(ev.willRetry), succeeded });
          this.resolveActiveCompaction = null;
          this.activeCompactionPromise = null;
        }
      } else if (ev.type === "auto_retry_start") {
        if (!this.activeRetryPromise) {
          this.activeRetryPromise = new Promise<void>((resolve) => {
            this.resolveActiveRetry = resolve;
          });
        }
      } else if (ev.type === "auto_retry_end") {
        if (this.resolveActiveRetry) {
          this.resolveActiveRetry();
          this.resolveActiveRetry = null;
          this.activeRetryPromise = null;
        }
      } else if (ev.type === "message_start" && ev.message?.role === "user") {
        const userText = extractMessageText(ev.message);
        appendLosslessTraceEntry(this.traceFilePath, {
          type: "user_message",
          agentId: this.agentId,
          text: userText,
        });
        this.emit({ type: "user_message_started", text: userText });
      } else if (ev.type === "message_start" && ev.message?.role === "assistant") {
        this.currentAssistantStreamText = "";
        this.currentAssistantHadToolCall = false;
        this.batchToolResultTokens = 0;
        // If a queued steer kept the inner loop alive for one more LLM turn after a terminate request,
        // clear the stale flag so the next tool batch can re-evaluate cleanly.
        if (this.session.isStreaming) {
          this.midLoopCompactionRequested = false;
        }
      } else if (ev.type === "message_update" && ev.assistantMessageEvent) {
        const ame = ev.assistantMessageEvent;
        if (ame.type === "text_delta" && typeof ame.delta === "string") {
          this.currentAssistantStreamText += ame.delta;
          this.emit({ type: "text_delta", delta: ame.delta });
        } else if (ame.type === "thinking_delta" && typeof ame.delta === "string") {
          this.emit({ type: "thinking_delta", delta: ame.delta });
        } else if (
          ame.type === "toolcall_start" ||
          ame.type === "toolcall_delta" ||
          ame.type === "toolcall_end"
        ) {
          this.currentAssistantHadToolCall = true;
        }
      } else if (ev.type === "message_end" && ev.message?.role === "assistant") {
        // V1.2 Delivery Invariant: freeze terminal (non-toolCall) assistant text right at `message_end`,
        // BEFORE `agent_end` auto-compaction or overflow recovery can mutate `session.messages`!
        const msg = ev.message;
        appendLosslessTraceEntry(this.traceFilePath, {
          type: "assistant_message",
          agentId: this.agentId,
          stopReason: typeof msg.stopReason === "string" ? msg.stopReason : undefined,
          errorMessage: typeof msg.errorMessage === "string" ? msg.errorMessage : undefined,
          content: msg.content,
          usage: msg.usage,
        });
        const hadTools = this.currentAssistantHadToolCall || hasAssistantToolCalls(msg);
        this.lastAssistantStopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
        this.lastAssistantErrorMessage = typeof msg.errorMessage === "string" ? msg.errorMessage : undefined;

        if (msg.stopReason === "error") {
          if (isContextWindowOverflowError(this.lastAssistantErrorMessage)) {
            const parsed = parseContextOverflowBounds(this.lastAssistantErrorMessage);
            const fallbackRejected =
              parsed.rejectedTokens === undefined && parsed.exactLimit === undefined
                ? Math.max(this.session.getContextUsage()?.tokens ?? 0, this.lastPromptTokens)
                : undefined;
            recordRejectedContext(
              this.calibration.contextLimitKey,
              {
                exactLimit: parsed.exactLimit,
                rejectedTokens: parsed.rejectedTokens ?? (fallbackRejected && fallbackRejected >= 8_000 ? fallbackRejected : undefined),
              },
              this.calibration.contextLimitsBaseDir,
            );
            this.refreshLiveContextWindow();
          }
        } else if (msg.stopReason !== "aborted") {
          const promptTokens =
            Number(msg.usage?.input ?? 0) +
            Number(msg.usage?.cacheRead ?? 0) +
            Number(msg.usage?.cacheWrite ?? 0);
          if (promptTokens >= 1_000) {
            this.lastPromptTokens = promptTokens;
            recordAcceptedContext(
              this.calibration.contextLimitKey,
              promptTokens,
              this.calibration.contextLimitsBaseDir,
            );
            this.refreshLiveContextWindow();
          }
          if (!hadTools) {
            const frozen = (extractMessageText(msg) || this.currentAssistantStreamText).trim();
            if (frozen) {
              this.lastTerminalAssistantText = frozen;
            }
          }
        }
      } else if (ev.type === "tool_execution_start") {
        appendLosslessTraceEntry(this.traceFilePath, {
          type: "tool_start",
          agentId: this.agentId,
          toolCallId: typeof ev.toolCallId === "string" ? ev.toolCallId : undefined,
          toolName: String(ev.toolName ?? "tool"),
          args: ev.args,
        });
        this.emit({
          type: "tool_start",
          toolCallId: typeof ev.toolCallId === "string" ? ev.toolCallId : undefined,
          toolName: String(ev.toolName ?? "tool"),
          argsPreview: formatToolArgsEvent(ev.args),
        });
      } else if (ev.type === "tool_execution_update") {
        const rawChunk = ev.partialResult?.content?.[0]?.text ?? ev.partialResult;
        const chunk =
          typeof rawChunk === "string"
            ? rawChunk
            : rawChunk !== undefined
              ? String(rawChunk)
              : "";
        if (chunk) {
          this.emit({
            type: "tool_output",
            toolCallId: typeof ev.toolCallId === "string" ? ev.toolCallId : undefined,
            toolName: typeof ev.toolName === "string" ? ev.toolName : undefined,
            chunk,
          });
        }
      } else if (ev.type === "tool_execution_end") {
        appendLosslessTraceEntry(this.traceFilePath, {
          type: "tool_end",
          agentId: this.agentId,
          toolCallId: typeof ev.toolCallId === "string" ? ev.toolCallId : undefined,
          toolName: String(ev.toolName ?? "tool"),
          isError: Boolean(ev.isError),
          result: ev.result,
        });
        this.emit({
          type: "tool_end",
          toolCallId: typeof ev.toolCallId === "string" ? ev.toolCallId : undefined,
          toolName: String(ev.toolName ?? "tool"),
          isError: Boolean(ev.isError),
          resultPreview: formatToolResultEvent(ev.result?.content?.[0]?.text ?? ev.result),
        });
      } else if (ev.type === "turn_end") {
        const usage = ev.message?.usage;
        if (usage) {
          const ctxUsage = this.session.getContextUsage();
          const inputTokens = Number(usage.input ?? 0);
          const outputTokens = Number(usage.output ?? 0);
          const cacheReadTokens = Number(usage.cacheRead ?? 0);
          const cacheWriteTokens = Number(usage.cacheWrite ?? 0);
          // Re-evaluate pricing per turn so UTC Peak/Off-Peak transitions (e.g. DeepSeek) are exact.
          const pricing = resolveModelPricing(this.modelSpec, this.builtinCost, new Date());
          const computedCost = pricing.known
            ? calculateUsageCostUsd(pricing, {
                inputTokens,
                outputTokens,
                cacheReadTokens,
                cacheWriteTokens,
              })
            : Number(usage.cost?.total ?? 0);
          const pricingKnown = pricing.known || computedCost > 0;
          this.emit({
            type: "usage",
            usage: {
              inputTokens,
              outputTokens,
              cacheReadTokens,
              cacheWriteTokens,
              costUsd: computedCost,
              pricingKnown,
              contextUsageRatio:
                ctxUsage?.percent != null ? Math.min(1, Math.max(0, ctxUsage.percent / 100)) : undefined,
            },
          });
        }
        const text = this.session.getLastAssistantText() ?? "";
        const stopReason = typeof ev.message?.stopReason === "string" ? ev.message.stopReason : undefined;
        this.emit({ type: "turn_end", text, stopReason });
      }
    });
  }

  private refreshLiveContextWindow(): void {
    const resolved = resolveEffectiveContextWindow({
      key: this.calibration.contextLimitKey,
      userExplicit: this.calibration.userExplicitContextWindow,
      catalogWindow: this.calibration.catalogContextWindow,
      baseDir: this.calibration.contextLimitsBaseDir,
    });
    this.piModel.contextWindow = resolved.contextWindow;
    this.settingsManager.applyOverrides({
      compaction: {
        enabled: true,
        reserveTokens: computePiSettingsReserveTokens(resolved.contextWindow, this.piModel.maxTokens),
        keepRecentTokens: computeCompactionKeepRecentTokens(resolved.contextWindow),
      },
    });
  }

  private async maybeCompactProactivelyBeforePrompt(incomingMessage: string): Promise<void> {
    if (this.disposed || this.externalAborted) return;
    const contextWindow = this.piModel.contextWindow ?? 0;
    if (contextWindow <= 0) return;
    const msgs = this.session.messages;
    if (msgs.length === 0 || msgs.length < this.midLoopDeadEndUntilMsgCount) return;

    const reserve = computeCompactionReserveTokens(contextWindow);
    const keepRecent = computeCompactionKeepRecentTokens(contextWindow);
    const messagesTokens = estimateMessagesTokens(msgs);
    if (messagesTokens <= keepRecent) return;

    const baseTokens = this.session.getContextUsage()?.tokens ?? messagesTokens;
    const incomingTokens = Math.ceil(incomingMessage.length / 4);
    if (baseTokens + incomingTokens <= contextWindow - reserve) return;

    try {
      await this.session.compact();
    } catch {
      this.midLoopDeadEndUntilMsgCount =
        this.session.messages.length + MID_LOOP_DEAD_END_COOLDOWN_MSGS;
      return;
    }

    if (this.disposed || this.externalAborted) return;
    const msgTokensAfter = estimateMessagesTokens(this.session.messages);
    if (messagesTokens > 0 && msgTokensAfter >= messagesTokens * 0.9) {
      this.midLoopDeadEndUntilMsgCount =
        this.session.messages.length + MID_LOOP_DEAD_END_COOLDOWN_MSGS;
    } else {
      this.midLoopDeadEndUntilMsgCount = 0;
    }
  }

  private dropTrailingErrorAssistant(): void {
    const msgs = this.session.agent.state.messages;
    if (msgs.length > 0) {
      const last = msgs[msgs.length - 1] as any;
      if (last?.role === "assistant" && last?.stopReason === "error") {
        this.session.agent.state.messages = msgs.slice(0, -1);
      }
    }
  }

  private canContinueInPlace(): boolean {
    const msgs = this.session.agent.state.messages;
    if (msgs.length === 0) return false;
    const last = msgs[msgs.length - 1] as any;
    return last?.role !== "assistant";
  }

  private async sleepAbortable(ms: number): Promise<void> {
    if (ms <= 0) return;
    const ac = new AbortController();
    this.retryAbortController = ac;
    try {
      await new Promise<void>((resolve, reject) => {
        if (ac.signal.aborted || this.disposed) {
          reject(new Error("aborted"));
          return;
        }
        const timer = setTimeout(() => {
          ac.signal.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        };
        ac.signal.addEventListener("abort", onAbort, { once: true });
      });
    } finally {
      if (this.retryAbortController === ac) {
        this.retryAbortController = undefined;
      }
    }
  }

  private emit(event: SessionStreamEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  isStreaming(): boolean {
    return this.session.isStreaming;
  }

  private async waitForAgentEventDrain(): Promise<void> {
    if (this.activeAgentEndPromise) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.activeAgentEndPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1000);
            timer.unref();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }

  async prompt(message: string): Promise<string> {
    let beforeCount = this.session.messages.length;
    const baseDelayMs = this.calibration.transientRetryBaseDelayMs ?? 1500;
    let transientAttempts = 0;
    let overflowCompacted = false;
    this.externalAborted = false;

    const resetAttemptState = () => {
      this.currentAssistantStreamText = "";
      this.currentAssistantHadToolCall = false;
      this.lastTerminalAssistantText = "";
      this.lastAssistantStopReason = undefined;
      this.lastAssistantErrorMessage = undefined;
      this.compactedDuringPrompt = false;
      this.batchToolResultTokens = 0;
      this.midLoopCompactionRequested = false;
    };

    resetAttemptState();
    await this.maybeCompactProactivelyBeforePrompt(message);
    if (this.disposed || this.externalAborted) throw new Error("aborted");
    beforeCount = this.session.messages.length;
    await this.session.prompt(message, { expandPromptTemplates: false });

    while (!this.disposed) {
      // Mid-loop safe compaction: tool batch terminated cleanly before issuing the next LLM call.
      // Wait for `_agentEventQueue` to persist all toolResults into SessionManager, run native
      // compaction (triggering lossless archive) if Pi did not already compact on `agent_end`,
      // apply dead-end protection if little/no context was freed, then seamlessly `agent.continue()`.
      if (this.midLoopCompactionRequested && !this.externalAborted) {
        this.midLoopCompactionRequested = false;
        await this.waitForAgentEventDrain();
        if (this.disposed || this.externalAborted) throw new Error("aborted");

        const msgTokensBefore = estimateMessagesTokens(this.session.messages);
        let compacted = false;

        if (this.activeCompactionPromise) {
          const comp = await this.activeCompactionPromise;
          compacted = comp.succeeded;
          if (!compacted) {
            this.midLoopDeadEndUntilMsgCount =
              this.session.messages.length + MID_LOOP_DEAD_END_COOLDOWN_MSGS;
          }
        } else if (this.compactedDuringPrompt) {
          compacted = true;
        } else {
          try {
            await this.session.compact();
            compacted = true;
          } catch {
            // Dead-end (e.g. "Compaction cancelled" / "Nothing to compact" when a single recent turn
            // fills the window) or transient failure: enter cooldown and keep the agent moving.
            this.midLoopDeadEndUntilMsgCount =
              this.session.messages.length + MID_LOOP_DEAD_END_COOLDOWN_MSGS;
          }
        }

        if (this.disposed || this.externalAborted) throw new Error("aborted");

        if (compacted) {
          // Compare apples-to-apples message token sizes before vs after compaction so large fixed
          // system prompts never disguise a no-op compaction as a fake 90% reduction.
          const msgTokensAfter = estimateMessagesTokens(this.session.messages);
          if (msgTokensBefore > 0 && msgTokensAfter >= msgTokensBefore * 0.9) {
            this.midLoopDeadEndUntilMsgCount =
              this.session.messages.length + MID_LOOP_DEAD_END_COOLDOWN_MSGS;
          } else {
            this.midLoopDeadEndUntilMsgCount = 0;
          }
        }

        if (this.canContinueInPlace()) {
          beforeCount = this.session.messages.length;
          resetAttemptState();
          await this.session.agent.continue();
          continue;
        }
      }

      // P0-8 + V1.2 FIX: Inspect both stream-frozen stopReason and newest assistant message in `recent`
      // so provider errors/aborts still propagate even if Pi sliced the failed message on `agent_end`.
      const recent = this.session.messages.slice(beforeCount);
      let lastRecentAssistant: any;
      for (let i = recent.length - 1; i >= 0; i--) {
        if ((recent[i] as any)?.role === "assistant") {
          lastRecentAssistant = recent[i];
          break;
        }
      }

      const effectiveStopReason = this.lastAssistantStopReason ?? lastRecentAssistant?.stopReason;
      if (effectiveStopReason === "aborted") {
        throw new Error("aborted");
      }

      if (effectiveStopReason === "error") {
        const reason =
          this.lastAssistantErrorMessage ||
          lastRecentAssistant?.errorMessage ||
          "LLM provider returned stopReason=error";

        // Narrow in-place retry for transient provider generation faults (e.g. HTTP 400 Floating point NaN)
        if (
          isTransientProviderGenerationFault(reason) &&
          transientAttempts < MAX_TRANSIENT_GENERATION_RETRIES
        ) {
          transientAttempts += 1;
          const delayMs = baseDelayMs * 2 ** (transientAttempts - 1);
          await this.sleepAbortable(delayMs);
          if (this.disposed) throw new Error("aborted");
          this.dropTrailingErrorAssistant();
          if (this.canContinueInPlace()) {
            beforeCount = this.session.messages.length;
            resetAttemptState();
            await this.session.agent.continue();
            continue;
          }
        }

        // Check if Pi's own asynchronous auto-compaction kicked in on `agent_end`
        if (isContextWindowOverflowError(reason)) {
          // Wait for Pi's `_agentEventQueue` to drain `agent_end` so `activeCompactionPromise`
          // or `compactedDuringPrompt` is reliably observed before deciding whether to compact.
          await this.waitForAgentEventDrain();
          let piCompactedWithoutRetry = false;
          if (this.activeCompactionPromise) {
            const comp = await this.activeCompactionPromise;
            if (comp.willRetry && !this.disposed) {
              // Wait for Pi's 100ms-scheduled `agent.continue()` to start, then await idle
              await new Promise<void>((resolve) => {
                if (this.session.isStreaming || this.disposed) {
                  resolve();
                  return;
                }
                const onStart = () => {
                  clearTimeout(timer);
                  resolve();
                };
                const timer = setTimeout(() => {
                  this.agentStartListeners.delete(onStart);
                  resolve();
                }, 500);
                this.agentStartListeners.add(onStart);
              });
              await this.session.agent.waitForIdle();
              if (this.activeRetryPromise) {
                await this.activeRetryPromise;
                await this.session.agent.waitForIdle();
              }
              continue;
            }
            piCompactedWithoutRetry = comp.succeeded;
          } else if (this.compactedDuringPrompt) {
            piCompactedWithoutRetry = true;
          }

          // If Pi already compacted via threshold (`willRetry=false`) on a proxy overflow error
          // whose phrasing missed Pi's English regex, drop the trailing error assistant and
          // resume cleanly without double-compacting.
          if (piCompactedWithoutRetry && !overflowCompacted && !this.disposed) {
            overflowCompacted = true;
            this.dropTrailingErrorAssistant();
            if (this.canContinueInPlace()) {
              beforeCount = this.session.messages.length;
              resetAttemptState();
              await this.session.agent.continue();
              continue;
            }
          }
        }

        // Fallback compact-and-retry when a proxy returns an overflow error missed by Pi's English patterns
        if (
          isContextWindowOverflowError(reason) &&
          !this.compactedDuringPrompt &&
          !overflowCompacted
        ) {
          overflowCompacted = true;
          this.dropTrailingErrorAssistant();
          try {
            await this.session.compact();
          } catch {
            this.emit({ type: "error", error: reason });
            throw new Error(reason);
          }
          if (this.disposed) throw new Error("aborted");
          // `compact()` reloads agent.state.messages from SessionManager, which still retains the persisted
          // error assistant entry — drop it again before resuming with `agent.continue()`.
          this.dropTrailingErrorAssistant();
          if (this.canContinueInPlace()) {
            beforeCount = this.session.messages.length;
            resetAttemptState();
            await this.session.agent.continue();
            continue;
          }
        }

        this.emit({ type: "error", error: reason });
        throw new Error(reason);
      }

      return resolveTerminalAssistantDelivery({
        frozenTerminalText: this.lastTerminalAssistantText,
        lastRecentAssistant,
        currentStreamText: this.currentAssistantStreamText,
        currentHadToolCall: this.currentAssistantHadToolCall,
      });
    }

    throw new Error("aborted");
  }

  /**
   * P0-9 + V1.1 FIX:
   * - `interrupt`: aborts active turn cleanly with a 5s confirmation bound so a wedged tool/provider
   *   never blocks Lead indefinitely (unresponsive aborts continue settling in background).
   * - `steer`: calls `session.steer(message)` when streaming (non-blocking); orchestrator handles unread fallback.
   * - `queue`: calls `session.followUp(message)` when streaming.
   */
  async deliverPrompt(
    message: string,
    behavior: DeliveryBehavior,
  ): Promise<"steered" | "queued" | "interrupted" | "interrupted_unresponsive"> {
    if (behavior === "interrupt") {
      this.externalAborted = true;
      this.retryAbortController?.abort();
      if (this.session.isStreaming) {
        let timer: NodeJS.Timeout | undefined;
        try {
          const settled = await Promise.race([
            this.session.abort().then(() => true),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(false), 5000);
              timer.unref();
            }),
          ]);
          return settled ? "interrupted" : "interrupted_unresponsive";
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      return "interrupted";
    }

    if (behavior === "steer") {
      if (this.session.isStreaming) {
        await this.session.steer(message);
      }
      return "steered";
    }

    if (this.session.isStreaming) {
      await this.session.followUp(message);
    }
    return "queued";
  }

  async abort(): Promise<void> {
    this.externalAborted = true;
    this.retryAbortController?.abort();
    await this.session.abort();
  }

  async compact(instructions?: string): Promise<void> {
    await this.session.compact(instructions);
  }

  subscribe(listener: (event: SessionStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.externalAborted = true;
    this.retryAbortController?.abort();
    this.session.abortCompaction();
    if (this.resolveActiveAgentEnd) {
      this.resolveActiveAgentEnd();
      this.resolveActiveAgentEnd = null;
      this.activeAgentEndPromise = null;
    }
    if (this.resolveActiveCompaction) {
      this.resolveActiveCompaction({ willRetry: false, succeeded: false });
      this.resolveActiveCompaction = null;
      this.activeCompactionPromise = null;
    }
    if (this.resolveActiveRetry) {
      this.resolveActiveRetry();
      this.resolveActiveRetry = null;
      this.activeRetryPromise = null;
    }
    for (const fn of this.agentStartListeners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    this.agentStartListeners.clear();
    this.unsubPi();
    this.listeners.clear();
    this.session.dispose();
    if (this.staticSandbox) {
      await this.staticSandbox.cleanup();
    }
    await fs.rm(this.tempAgentDir, { recursive: true, force: true }).catch(() => {});
  }
}
