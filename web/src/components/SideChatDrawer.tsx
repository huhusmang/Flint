import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  ArrowUpRight,
  Box,
  Brain,
  ChevronDown,
  ChevronRight,
  FileSearch,
  FlaskConical,
  Loader2,
  Network,
  Plus,
  Scale,
  type LucideIcon,
} from "lucide-react";
import { AnchorList } from "./AnchorList";
import { MarkdownView } from "./MarkdownView";
import { Drawer } from "./ui/Drawer";
import { PopoverMenu, type PopoverGroup } from "./ui/PopoverMenu";
import { ErrorNotice, Spinner, cx } from "./ui/primitives";
import { api } from "../lib/api";
import { ROLE_LABELS, agentDisplayTitle } from "../lib/derive";
import { errorMessage, isAbortError } from "../lib/errors";
import { formatUsd, shortId } from "../lib/format";
import { compactHostPaths } from "../lib/paths";
import { useApp } from "../lib/store";
import { clampThinkingLevel, resolveThinkingSupport, THINKING_LABELS } from "../lib/thinking";
import { useConfig } from "../lib/useConfig";
import type {
  ChatMessageRecord,
  ChatSessionDetail,
  ProviderProfileWithStatus,
  RunDetail,
} from "../types/contract";
import type { AgentTaskRecord, ClaimRecord, RoleName, ThinkingLevel } from "../types/domain";

export interface SideChatDrawerProps {
  open: boolean;
  onClose: () => void;
  runId: string;
  detail: RunDetail;
  focusAgent?: AgentTaskRecord | null;
  focusClaim?: ClaimRecord | null;
  defaultRole?: RoleName;
}

type ScopeMode = "focused" | "run";

interface AgentProfile {
  label: string;
  capability: string;
  icon: LucideIcon;
}

const AGENT_PROFILES: Record<RoleName, AgentProfile> = {
  investigator: { label: ROLE_LABELS.investigator, capability: "只读源码 · 深入追踪", icon: FileSearch },
  lead: { label: ROLE_LABELS.lead, capability: "全局视角 · 架构与覆盖", icon: Network },
  adversary: { label: ROLE_LABELS.adversary, capability: "反方证伪 · 独立审视", icon: Scale },
  provisioner: { label: ROLE_LABELS.provisioner, capability: "镜像构建 · 离线冷启环境", icon: Box },
  verifier: { label: ROLE_LABELS.verifier, capability: "离线复现 · PoC 分析", icon: FlaskConical },
};

const AGENT_ORDER: RoleName[] = ["investigator", "lead", "adversary", "provisioner", "verifier"];

const COMPOSER_PILL_CLASS =
  "flint-focus inline-flex h-7 max-w-[168px] items-center gap-1.5 rounded-lg px-2 text-[12px] text-muted transition-colors duration-150 hover:bg-hover hover:text-ink";

function starterPrompts(
  scope: ScopeMode,
  focusAgent: AgentTaskRecord | null | undefined,
  focusClaim: ClaimRecord | null | undefined,
): string[] {
  if (scope === "focused" && focusClaim) {
    return [
      `评估 ${focusClaim.id} 的真实可利用性与影响面`,
      `给出 ${focusClaim.id} 的最小修复方案与回归检查点`,
      `核查 ${focusClaim.id} 证据链是否存在薄弱环节`,
    ];
  }
  if (scope === "focused" && focusAgent) {
    return [
      "总结该节点的核心发现与尚未完成的部分",
      "分析该节点执行中遇到阻力或报错的原因",
      "基于该节点已读源码，还有哪些关联攻击面值得排查",
    ];
  }
  return [
    "总结本场审计最值得优先修复的高危漏洞",
    "哪些结论环境受限，本地如何补齐验证",
    "当前还有哪些高风险目录尚未覆盖",
  ];
}

function SideToolTraces({ traces }: { traces: NonNullable<ChatMessageRecord["toolTraces"]> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flint-focus flex items-center gap-1 text-[11.5px] text-muted transition-colors duration-150 hover:text-ink"
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        只读工具调用
        <span className="font-mono text-[11px] tabular-nums text-faint">({traces.length})</span>
      </button>
      {open ? (
        <ul className="mt-1.5 divide-y divide-line border-t border-line">
          {traces.map((trace, index) => (
            <li key={index} className="py-1.5">
              <p className={cx("font-mono text-[11px]", trace.isError ? "text-danger" : "text-ink")}>
                {trace.toolName}
              </p>
              <pre className="mt-0.5 overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-muted">
                {compactHostPaths(trace.argsPreview)}
              </pre>
              {trace.resultPreview ? (
                <pre className="mt-1 max-h-36 overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-faint">
                  {compactHostPaths(trace.resultPreview)}
                </pre>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function SideChatDrawer({
  open,
  onClose,
  runId,
  detail,
  focusAgent = null,
  focusClaim = null,
  defaultRole = "investigator",
}: SideChatDrawerProps) {
  const { actions } = useApp();
  const { config } = useConfig();

  const hasFocus = Boolean(focusClaim || focusAgent);
  const [scope, setScope] = useState<ScopeMode>(hasFocus ? "focused" : "run");
  const [session, setSession] = useState<ChatSessionDetail | null>(null);
  const [loadingSession, setLoadingSession] = useState(false);
  const [agentRole, setAgentRole] = useState<RoleName>(defaultRole);
  const [thinkingOverride, setThinkingOverride] = useState<ThinkingLevel | null>(null);
  const [providers, setProviders] = useState<ProviderProfileWithStatus[]>([]);
  const [draft, setDraft] = useState("");
  const [pendingUser, setPendingUser] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const activeFocusClaimId = scope === "focused" && focusClaim ? focusClaim.id : undefined;
  const activeFocusAgentId =
    scope === "focused" && !focusClaim && focusAgent ? focusAgent.agentId : undefined;

  const thinkingForRole = useCallback(
    (role: RoleName): ThinkingLevel => config?.config.roles[role]?.model.thinkingLevel ?? "high",
    [config],
  );
  const activeRoleModel = config?.config.roles[agentRole]?.model;
  const thinkingSupport = useMemo(
    () => resolveThinkingSupport(providers, activeRoleModel?.provider, activeRoleModel?.model),
    [providers, activeRoleModel?.provider, activeRoleModel?.model],
  );
  const activeThinking = clampThinkingLevel(
    thinkingSupport.levels,
    thinkingOverride ?? thinkingForRole(agentRole),
  );

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    api
      .getProviders(controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) setProviders(response.providers);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
      });
    return () => controller.abort();
  }, [open]);

  // Reset scope and preferred role whenever drawer opens or target focus changes
  useEffect(() => {
    if (!open) return;
    setScope(focusClaim || focusAgent ? "focused" : "run");
    setAgentRole(defaultRole);
    setThinkingOverride(null);
    setError(null);
  }, [open, runId, focusAgent?.agentId, focusClaim?.id, defaultRole]);

  // Match & hydrate most recent existing Side Chat for this (runId, focusAgentId, focusClaimId)
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setSession(null);
    setLoadingSession(true);
    setError(null);

    api
      .listChats(controller.signal)
      .then(async (sessions) => {
        const match = sessions
          .filter(
            (item) =>
              item.runId === runId &&
              (item.focusAgentId ?? "") === (activeFocusAgentId ?? "") &&
              (item.focusClaimId ?? "") === (activeFocusClaimId ?? ""),
          )
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];

        if (!match) {
          if (!controller.signal.aborted) {
            setSession(null);
            setLoadingSession(false);
          }
          return;
        }
        const loaded = await api.getChat(match.id, controller.signal);
        if (controller.signal.aborted) return;
        setSession(loaded);
        if (loaded.agentRole) setAgentRole(loaded.agentRole);
        setThinkingOverride(loaded.thinkingLevel ?? null);
        setLoadingSession(false);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setError(errorMessage(cause));
        setLoadingSession(false);
      });

    return () => controller.abort();
  }, [open, runId, activeFocusAgentId, activeFocusClaimId]);

  useLayoutEffect(() => {
    const node = textareaRef.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight, 160)}px`;
  }, [draft]);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [session?.messages.length, pendingUser, sending]);

  const roleGroups = useMemo<PopoverGroup[]>(
    () => [
      {
        id: "roles",
        label: "Agent 角色",
        items: AGENT_ORDER.map((role) => {
          const profile = AGENT_PROFILES[role];
          const Icon = profile.icon;
          const modelName = config?.config.roles[role]?.model.model;
          return {
            id: role,
            label: profile.label,
            description: profile.capability,
            hint: modelName,
            icon: <Icon className="size-3.5" />,
            selected: role === agentRole,
            onSelect: () => {
              setAgentRole(role);
              setThinkingOverride(null);
            },
          };
        }),
      },
    ],
    [agentRole, config],
  );

  const thinkingGroups = useMemo<PopoverGroup[]>(
    () => [
      {
        id: "thinking",
        label: "思考强度",
        items: thinkingSupport.levels.map((level) => ({
          id: level,
          label: THINKING_LABELS[level],
          selected: level === activeThinking,
          onSelect: () => setThinkingOverride(level),
        })),
      },
    ],
    [thinkingSupport.levels, activeThinking],
  );

  const startFreshSession = () => {
    setSession(null);
    setPendingUser(null);
    setError(null);
    textareaRef.current?.focus();
  };

  const openFullChat = () => {
    if (session) {
      actions.selectChat(session.id);
      actions.navigate("chat");
    } else {
      actions.openChat({ runId, agentRole });
    }
    onClose();
  };

  const sendMessage = async (rawText?: string) => {
    const text = (rawText ?? draft).trim();
    if (!text || sending || loadingSession) return;

    setSending(true);
    setPendingUser(text);
    setDraft("");
    setError(null);

    try {
      let targetSession = session;
      if (!targetSession) {
        const prefix = activeFocusClaimId
          ? `${activeFocusClaimId} · `
          : focusAgent && activeFocusAgentId
            ? `${agentDisplayTitle(focusAgent)} · `
            : "";
        const title = `${prefix}${text}`.slice(0, 48);
        targetSession = await api.createChat({
          title,
          agentRole,
          thinkingLevel: activeThinking,
          runId,
          focusAgentId: activeFocusAgentId,
          focusClaimId: activeFocusClaimId,
        });
      }

      const response = await api.sendChatMessage(targetSession.id, {
        content: text,
        agentRole,
        thinkingLevel: activeThinking,
        runId,
        focusAgentId: activeFocusAgentId,
        focusClaimId: activeFocusClaimId,
      });
      setSession(response.session);
      setPendingUser(null);
    } catch (cause) {
      setPendingUser(null);
      setDraft(text);
      setError(errorMessage(cause));
    } finally {
      setSending(false);
    }
  };

  const focusLabel = focusClaim
    ? `漏洞 · ${focusClaim.id}`
    : focusAgent
      ? `节点 · ${agentDisplayTitle(focusAgent)}`
      : null;

  const ActiveRoleIcon = AGENT_PROFILES[agentRole].icon;
  const messages = session?.messages ?? [];
  const starters = starterPrompts(scope, focusAgent, focusClaim);

  return (
    <Drawer open={open} onClose={onClose} title="侧边追问" widthClass="max-w-[560px]">
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-5 py-2">
          <div className="flex min-w-0 items-center gap-1">
            {hasFocus && focusLabel ? (
              <div
                role="group"
                aria-label="追问范围"
                className="inline-flex min-w-0 items-center rounded-lg bg-subtle p-0.5"
              >
                <button
                  type="button"
                  aria-pressed={scope === "focused"}
                  disabled={sending}
                  onClick={() => setScope("focused")}
                  className={cx(
                    "flint-focus max-w-[200px] truncate rounded-md px-2 py-1 text-[12px] transition-colors duration-150",
                    scope === "focused"
                      ? "bg-canvas font-medium text-ink shadow-xs"
                      : "text-muted hover:text-ink",
                  )}
                  title={focusLabel}
                >
                  {focusLabel}
                </button>
                <button
                  type="button"
                  aria-pressed={scope === "run"}
                  disabled={sending}
                  onClick={() => setScope("run")}
                  className={cx(
                    "flint-focus shrink-0 rounded-md px-2 py-1 text-[12px] transition-colors duration-150",
                    scope === "run"
                      ? "bg-canvas font-medium text-ink shadow-xs"
                      : "text-muted hover:text-ink",
                  )}
                >
                  整场运行
                </button>
              </div>
            ) : (
              <span className="truncate font-mono text-[12px] text-muted">
                整场运行 · {shortId(detail.summary.runId, 8)}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {messages.length > 0 ? (
              <button
                type="button"
                disabled={sending}
                onClick={startFreshSession}
                className="flint-focus inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-muted transition-colors duration-150 hover:bg-hover hover:text-ink"
              >
                <Plus className="size-3.5" />
                新会话
              </button>
            ) : null}
            <button
              type="button"
              onClick={openFullChat}
              className="flint-focus inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-muted transition-colors duration-150 hover:bg-hover hover:text-ink"
            >
              对话页
              <ArrowUpRight className="size-3.5" />
            </button>
          </div>
        </div>

        {error ? (
          <div className="shrink-0 px-5 pt-3">
            <ErrorNotice message={error} />
          </div>
        ) : null}

        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {loadingSession ? (
            <div className="flex h-full items-center justify-center">
              <Spinner className="size-4 text-faint" />
            </div>
          ) : messages.length === 0 && !pendingUser ? (
            <div className="flex h-full flex-col justify-center gap-2.5">
              {starters.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => void sendMessage(prompt)}
                  className="flint-focus rounded-xl border border-line-control bg-canvas px-3.5 py-2.5 text-left text-[13px] leading-snug text-muted transition-[background-color,border-color,color] duration-150 hover:border-line-hover hover:bg-hover hover:text-ink"
                >
                  {prompt}
                </button>
              ))}
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              {messages.map((message) =>
                message.role === "user" ? (
                  <div key={message.id} className="flex justify-end">
                    <p className="max-w-[85%] rounded-2xl bg-subtle px-3.5 py-2 text-[13px] leading-relaxed whitespace-pre-wrap text-ink">
                      {message.content}
                    </p>
                  </div>
                ) : (
                  <div key={message.id}>
                    <MarkdownView content={compactHostPaths(message.content)} />
                    {message.anchors && message.anchors.length > 0 ? (
                      <div className="mt-2">
                        <AnchorList anchors={message.anchors} />
                      </div>
                    ) : null}
                    {message.toolTraces && message.toolTraces.length > 0 ? (
                      <SideToolTraces traces={message.toolTraces} />
                    ) : null}
                    <p className="mt-2 font-mono text-[11px] text-faint">
                      {[
                        AGENT_PROFILES[message.agentRole ?? agentRole].label,
                        message.model,
                        message.thinkingLevel ? `思考: ${THINKING_LABELS[message.thinkingLevel]}` : null,
                        message.costUsd ? formatUsd(message.costUsd) : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                ),
              )}

              {pendingUser ? (
                <div className="flex justify-end">
                  <p className="max-w-[85%] rounded-2xl bg-subtle px-3.5 py-2 text-[13px] leading-relaxed whitespace-pre-wrap text-ink">
                    {pendingUser}
                  </p>
                </div>
              ) : null}

              {sending ? (
                <div className="flex items-center gap-2 text-[12.5px] text-muted">
                  <Spinner className="size-3.5" />
                  正在分析
                </div>
              ) : null}
            </div>
          )}
        </div>

        <div className="shrink-0 border-t border-line bg-canvas px-4 py-3">
          <div className="rounded-2xl border border-line-control bg-elevated shadow-card transition-colors duration-150 focus-within:border-line-hover">
            <textarea
              ref={textareaRef}
              aria-label="侧边追问输入"
              rows={1}
              value={draft}
              placeholder={
                scope === "focused" && focusClaim
                  ? `围绕 ${focusClaim.id} 只读追问…`
                  : scope === "focused" && focusAgent
                    ? `围绕「${agentDisplayTitle(focusAgent)}」只读追问…`
                    : "只读追问本场审计，不影响主线执行…"
              }
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
                event.preventDefault();
                void sendMessage();
              }}
              className="flint-scrollbar-none block max-h-[160px] w-full resize-none bg-transparent px-3.5 pt-2.5 pb-1.5 text-[13px] leading-relaxed text-ink outline-none placeholder:text-faint"
            />

            <div className="flex items-center gap-1 px-2 pb-2">
              <PopoverMenu label="选择 Agent 角色" groups={roleGroups} side="top" align="start" width={260}>
                {({ ref, open: menuOpen, toggle }) => (
                  <button
                    ref={ref}
                    type="button"
                    aria-label="选择 Agent 角色"
                    aria-expanded={menuOpen}
                    onClick={toggle}
                    className={cx(COMPOSER_PILL_CLASS, "font-medium text-ink", menuOpen && "bg-hover")}
                  >
                    <ActiveRoleIcon className="size-3.5 shrink-0 text-faint" />
                    <span className="truncate">{AGENT_PROFILES[agentRole].label}</span>
                    <ChevronDown className="size-3 shrink-0 text-faint" />
                  </button>
                )}
              </PopoverMenu>

              {thinkingSupport.unsupported ? (
                <button
                  type="button"
                  disabled
                  aria-label="思考强度"
                  title="当前模型不支持推理思考强度调节"
                  className={cx(
                    COMPOSER_PILL_CLASS,
                    "cursor-not-allowed opacity-50 hover:bg-transparent hover:text-muted",
                  )}
                >
                  <Brain className="size-3.5 shrink-0 text-faint" />
                  <span className="truncate">不支持</span>
                </button>
              ) : (
                <PopoverMenu label="思考强度" groups={thinkingGroups} side="top" align="start" width={150}>
                  {({ ref, open: menuOpen, toggle }) => (
                    <button
                      ref={ref}
                      type="button"
                      aria-label="选择思考强度"
                      aria-expanded={menuOpen}
                      onClick={toggle}
                      className={cx(COMPOSER_PILL_CLASS, menuOpen && "bg-hover text-ink")}
                    >
                      <Brain className="size-3.5 shrink-0 text-faint" />
                      <span className="truncate">{THINKING_LABELS[activeThinking]}</span>
                      <ChevronDown className="size-3 shrink-0 text-faint" />
                    </button>
                  )}
                </PopoverMenu>
              )}

              <span className="flex-1" />

              <button
                type="button"
                aria-label="发送追问"
                disabled={draft.trim().length === 0 || sending || loadingSession}
                onClick={() => void sendMessage()}
                className={cx(
                  "flint-focus flex size-7 shrink-0 items-center justify-center rounded-full bg-cta text-cta-ink",
                  "transition-[background-color,transform,opacity] duration-150 hover:bg-cta-hover active:scale-[0.96]",
                  "disabled:pointer-events-none disabled:opacity-40",
                )}
              >
                {sending ? <Loader2 className="size-3.5 animate-spin" /> : <ArrowUp className="size-3.5" />}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Drawer>
  );
}
