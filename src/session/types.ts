import type {
  DeliveryBehavior,
  ModelSpec,
  RoleName,
  SkillInfo,
  TokenUsageDelta,
} from "../types.js";

/**
 * Seam #1 (V1 -> V2):
 * Thin session abstraction over any underlying agent harness.
 * V1 implements this directly via @mariozechner/pi-coding-agent SDK.
 * V2 adds ClaudeCodeSession, CodexSession, and ACPSession side-by-side.
 */
export type SessionStreamEvent =
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "tool_start"; toolCallId?: string; toolName: string; argsPreview: string }
  | { type: "tool_output"; toolCallId?: string; toolName?: string; chunk: string }
  | { type: "tool_end"; toolCallId?: string; toolName: string; isError: boolean; resultPreview: string }
  | { type: "user_message_started"; text: string }
  | { type: "usage"; usage: TokenUsageDelta }
  | { type: "turn_end"; text: string; stopReason?: string }
  | { type: "error"; error: string };

export interface SessionToolDefinition {
  name: string;
  label?: string;
  description: string;
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (update: { content: Array<{ type: "text"; text: string }>; details?: unknown }) => void,
  ) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    details?: Record<string, unknown>;
  }>;
}

export interface AgentSession {
  readonly agentId: string;
  readonly role: RoleName;
  readonly modelSpec: ModelSpec;
  isStreaming(): boolean;
  prompt(message: string): Promise<string>;
  deliverPrompt(
    message: string,
    behavior: DeliveryBehavior,
  ): Promise<"steered" | "queued" | "interrupted" | "interrupted_unresponsive">;
  abort(): Promise<void>;
  compact(instructions?: string): Promise<void>;
  subscribe(listener: (event: SessionStreamEvent) => void): () => void;
  dispose(): Promise<void>;
}

export interface AgentSessionCreateOptions {
  agentId: string;
  role: RoleName;
  repoPath: string;
  auditDir: string;
  model: ModelSpec;
  systemPrompt: string;
  skills: SkillInfo[];
  customTools: SessionToolDefinition[];
  getTelemetryBlock?: () => string;
  onFileTouched?: (absPath: string) => void;
  sandboxMode: "static" | "docker";
  dockerContainerId?: string;
  targetClaimId?: string;
  targetClaimRelPath?: string;
  staticSandboxBackend?: "bwrap" | "docker" | "unsafe-host";
  hideNotesDir: boolean;
  allowedNoteAgentId?: string;
  allowFactWrite: boolean;
  allowClaimWrite: boolean;
  allowVerifiedWrite: boolean;
  allowEnvNotesWrite?: boolean;
  /** When true, omits Pi native file/bash tools (used for pure single-turn advisory reviews). */
  disableNativeTools?: boolean;
  onBlackboardWrite?: (
    kind: "fact" | "claim" | "note" | "verified" | "env_note",
    relPath: string,
  ) => Promise<string | void> | string | void;
}

export type AgentSessionFactory = (opts: AgentSessionCreateOptions) => Promise<AgentSession>;
