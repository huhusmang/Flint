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
  ModelRegistry,
  SessionManager,
  SettingsManager,
  type AgentSession as PiAgentSessionImpl,
  type ExtensionFactory,
  type ToolDefinition,
} from "@mariozechner/pi-coding-agent";
import type { DeliveryBehavior, ModelSpec } from "../types.js";
import { resolveApiKeyForModel } from "../config.js";
import { calculateUsageCostUsd, resolveModelPricing } from "../pricing.js";
import { buildVirtualSkillMounts } from "../roles/skills.js";
import { StaticSandboxRunner } from "../sandbox/static.js";
import { DockerVerifierRuntime } from "../sandbox/docker.js";
import { createFlintOperations } from "../sandbox/operations.js";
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
 * full bash outputs are also persisted losslessly to `/audit/logs/`).
 */
function formatToolResultEvent(value: unknown, maxLen = 8192): string {
  const str = typeof value === "string" ? value : JSON.stringify(value ?? "");
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen)}\n… (${str.length} chars total)`;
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

function resolvePiModel(registry: ModelRegistry, spec: ModelSpec, apiKey?: string): {
  model: Model<Api>;
  builtinCost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
} {
  const builtin = registry.find(spec.provider, spec.model);
  const resolvedPricing = resolveModelPricing(spec, builtin?.cost);
  if (builtin && !spec.baseUrl && !spec.api) {
    // Patch cost and optional window overrides on a shallow clone
    return {
      model: {
        ...builtin,
        cost: {
          input: resolvedPricing.input,
          output: resolvedPricing.output,
          cacheRead: resolvedPricing.cacheRead,
          cacheWrite: resolvedPricing.cacheWrite,
        },
        contextWindow:
          spec.contextWindow ?? builtin.contextWindow ?? resolvedPricing.contextWindow ?? 1_000_000,
        maxTokens: spec.maxTokens ?? builtin.maxTokens ?? resolvedPricing.maxOutput ?? 65536,
      },
      builtinCost: builtin.cost,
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
        reasoning: builtin?.reasoning ?? spec.thinkingLevel !== "off",
        input: builtin?.input ?? ["text"],
        cost: {
          input: resolvedPricing.input,
          output: resolvedPricing.output,
          cacheRead: resolvedPricing.cacheRead,
          cacheWrite: resolvedPricing.cacheWrite,
        },
        contextWindow:
          spec.contextWindow ?? builtin?.contextWindow ?? resolvedPricing.contextWindow ?? 1_000_000,
        maxTokens: spec.maxTokens ?? builtin?.maxTokens ?? resolvedPricing.maxOutput ?? 65536,
      },
    ],
  });

  const registered = registry.find(spec.provider, spec.model);
  if (!registered) {
    throw new Error(`Failed to register model ${spec.provider}/${spec.model} in Pi ModelRegistry.`);
  }
  return { model: registered, builtinCost: builtin?.cost };
}

/**
 * Seam #1 V1 Implementation:
 * Embeds @mariozechner/pi-coding-agent SDK directly with:
 * - Native Pi read/grep/find/write/edit/bash backed by FlintOperations (with virtual path mapping & grep root guard!)
 * - Isolated DefaultResourceLoader (noContextFiles/noExtensions/noSkills blocks untrusted /repo/AGENTS.md!)
 * - Real workingCwd passed to createAgentSession (P2-6) while ResourceLoader stays on auditDir
 * - Provider error propagation on stopReason === "error" | "aborted" (P0-8)
 * - Clean non-racing interrupt & user_message_started events for unread-steer protection (P0-9, P1-11)
 */
export function createPiAgentSessionFactory(deps: {
  dockerRuntime?: DockerVerifierRuntime;
  staticSandboxMode?: "auto" | "bwrap" | "docker";
  unsafeHostBash?: boolean;
}): AgentSessionFactory {
  return async (opts: AgentSessionCreateOptions): Promise<AgentSession> => {
    const isolatedAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), `flint-pi-${opts.agentId}-`));

    const authStorage = AuthStorage.inMemory();
    const apiKey = resolveApiKeyForModel(opts.model);
    if (apiKey) {
      authStorage.setRuntimeApiKey(opts.model.provider, apiKey);
    }

    const modelRegistry = ModelRegistry.inMemory(authStorage);
    const { model: piModel, builtinCost } = resolvePiModel(modelRegistry, opts.model, apiKey);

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
          return runWithVirtualErrors(() => {
            const mapped = params.path ? { ...params, path: flintOps.resolveVirtualPath(params.path) } : params;
            return baseWrite.execute(toolCallId, mapped, signal, onUpdate, ctx);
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

    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: true },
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
      extensionFactories: [telemetryExtensionFactory],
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
      thinkingLevel: opts.model.thinkingLevel ?? "medium",
      noTools: "builtin",
      customTools: [...piNativeTools, ...flintCustomTools],
      resourceLoader,
      sessionManager: SessionManager.inMemory(opts.auditDir),
      settingsManager,
    });

    return new PiSessionAdapter(
      session,
      opts.agentId,
      opts.role,
      opts.model,
      builtinCost,
      staticSandbox,
      isolatedAgentDir,
    );
  };
}

class PiSessionAdapter implements AgentSession {
  readonly agentId: string;
  readonly role: AgentSession["role"];
  readonly modelSpec: ModelSpec;
  private readonly builtinCost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  private readonly session: PiAgentSessionImpl;
  private readonly staticSandbox?: StaticSandboxRunner;
  private readonly tempAgentDir: string;
  private readonly listeners = new Set<(event: SessionStreamEvent) => void>();
  private readonly unsubPi: () => void;
  private disposed = false;
  private currentAssistantStreamText = "";
  private currentAssistantHadToolCall = false;
  private lastTerminalAssistantText = "";
  private lastAssistantStopReason: string | undefined;
  private lastAssistantErrorMessage: string | undefined;

  constructor(
    session: PiAgentSessionImpl,
    agentId: string,
    role: AgentSession["role"],
    modelSpec: ModelSpec,
    builtinCost: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined,
    staticSandbox: StaticSandboxRunner | undefined,
    tempAgentDir: string,
  ) {
    this.session = session;
    this.agentId = agentId;
    this.role = role;
    this.modelSpec = modelSpec;
    this.builtinCost = builtinCost;
    this.staticSandbox = staticSandbox;
    this.tempAgentDir = tempAgentDir;

    this.unsubPi = session.subscribe((ev: any) => {
      // P1-11 FIX: Emit exact `user_message_started` when Pi actually consumes a user/steer message!
      if (ev.type === "message_start" && ev.message?.role === "user") {
        this.emit({ type: "user_message_started", text: extractMessageText(ev.message) });
      } else if (ev.type === "message_start" && ev.message?.role === "assistant") {
        this.currentAssistantStreamText = "";
        this.currentAssistantHadToolCall = false;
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
        const hadTools = this.currentAssistantHadToolCall || hasAssistantToolCalls(msg);
        this.lastAssistantStopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
        this.lastAssistantErrorMessage = typeof msg.errorMessage === "string" ? msg.errorMessage : undefined;
        if (!hadTools && msg.stopReason !== "error" && msg.stopReason !== "aborted") {
          const frozen = (extractMessageText(msg) || this.currentAssistantStreamText).trim();
          if (frozen) {
            this.lastTerminalAssistantText = frozen;
          }
        }
      } else if (ev.type === "tool_execution_start") {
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
        this.emit({ type: "turn_end", text });
      }
    });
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

  async prompt(message: string): Promise<string> {
    const beforeCount = this.session.messages.length;
    this.currentAssistantStreamText = "";
    this.currentAssistantHadToolCall = false;
    this.lastTerminalAssistantText = "";
    this.lastAssistantStopReason = undefined;
    this.lastAssistantErrorMessage = undefined;
    await this.session.prompt(message, { expandPromptTemplates: false });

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
    if (effectiveStopReason === "error") {
      const reason =
        this.lastAssistantErrorMessage ||
        lastRecentAssistant?.errorMessage ||
        "LLM provider returned stopReason=error";
      this.emit({ type: "error", error: reason });
      throw new Error(reason);
    }
    if (effectiveStopReason === "aborted") {
      throw new Error("aborted");
    }

    return resolveTerminalAssistantDelivery({
      frozenTerminalText: this.lastTerminalAssistantText,
      lastRecentAssistant,
      currentStreamText: this.currentAssistantStreamText,
      currentHadToolCall: this.currentAssistantHadToolCall,
    });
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
    this.unsubPi();
    this.listeners.clear();
    this.session.dispose();
    if (this.staticSandbox) {
      await this.staticSandbox.cleanup();
    }
    await fs.rm(this.tempAgentDir, { recursive: true, force: true }).catch(() => {});
  }
}
