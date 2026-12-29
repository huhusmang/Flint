import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Box,
  Brain,
  ChevronDown,
  ChevronRight,
  FileSearch,
  FlaskConical,
  Folder,
  Loader2,
  Network,
  PanelRight,
  Plus,
  Scale,
  Search,
  Trash2,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { AnchorList } from "../components/AnchorList";
import { MarkdownView } from "../components/MarkdownView";
import { PageHeader } from "../components/ui/PageHeader";
import { PopoverMenu, type PopoverGroup } from "../components/ui/PopoverMenu";
import { Button, ErrorNotice, IconButton, LeadStatePill, Pill, Spinner, cx } from "../components/ui/primitives";
import { api } from "../lib/api";
import { ROLE_LABELS } from "../lib/derive";
import { errorMessage, isAbortError } from "../lib/errors";
import { formatRelative, formatUsd, shortId } from "../lib/format";
import { compactHostPaths } from "../lib/paths";
import { findProjectForRun, projectHasRun, projectSourceSummary, runProjectName } from "../lib/projectDisplay";
import { buildRunPopoverGroups } from "../lib/runMenu";
import { useApp } from "../lib/store";
import { clampThinkingLevel, resolveThinkingSupport, THINKING_LABELS } from "../lib/thinking";
import { useConfig } from "../lib/useConfig";
import { useMediaQuery } from "../lib/useMediaQuery";
import type {
  ChatMessageRecord,
  ChatSessionDetail,
  ChatSessionSummary,
  ProjectRecord,
  ProviderProfileWithStatus,
  RunSummary,
} from "../types/contract";
import type { RoleName, ThinkingLevel } from "../types/domain";

const PILL_CLASS =
  "flint-focus inline-flex h-7 min-w-0 max-w-[132px] items-center gap-1.5 rounded-lg px-2 text-[12.5px] text-muted transition-colors duration-150 hover:bg-hover hover:text-ink";

const AGENT_PILL_CLASS =
  "flint-focus inline-flex h-7 max-w-[168px] items-center gap-1.5 rounded-lg px-2 text-[12.5px] font-medium text-ink transition-colors duration-150 hover:bg-hover";

const OVERRIDE_PILL_CLASS =
  "flint-focus inline-flex h-7 max-w-[148px] items-center gap-1.5 rounded-lg px-2 text-[12.5px] text-muted transition-colors duration-150 hover:bg-hover hover:text-ink";

interface AgentProfile {
  label: string;
  capability: string;
  icon: LucideIcon;
}

/** The user's primary subject in Chat: an Agent Profile, not a raw model. */
const AGENT_PROFILES: Record<RoleName, AgentProfile> = {
  investigator: { label: ROLE_LABELS.investigator, capability: "只读源码沙箱 · 深度追踪", icon: FileSearch },
  lead: { label: ROLE_LABELS.lead, capability: "全局视角 · 架构与覆盖分析", icon: Network },
  adversary: { label: ROLE_LABELS.adversary, capability: "反方证伪 · 零偏见屏蔽笔记", icon: Scale },
  provisioner: { label: ROLE_LABELS.provisioner, capability: "镜像构建 · 离线冷启环境", icon: Box },
  verifier: { label: ROLE_LABELS.verifier, capability: "离线 Docker · PoC 动态验证", icon: FlaskConical },
};

const AGENT_ORDER: RoleName[] = ["investigator", "lead", "adversary", "provisioner", "verifier"];

/** Survives remounts, so re-entering Chat never replays an intent that was already consumed. */
let consumedIntentNonce = 0;

function runLabel(run: RunSummary, projects: readonly ProjectRecord[]): string {
  return `${runProjectName(run, projects)} · ${shortId(run.runId, 8)}`;
}

function starterPrompts(
  role: RoleName,
  project: ProjectRecord | undefined,
  run: RunSummary | undefined,
): string[] {
  const name = project?.name;
  switch (role) {
    case "lead":
      return run
        ? [
            "总结这次审计的高危漏洞与修复方案",
            "哪些结论环境受限，原因是什么",
            "这次审计的覆盖盲区在哪里",
            "下一步应该优先补哪些方向",
          ]
        : [
            name ? `总结 ${name} 的整体风险面与优先修复顺序` : "总结最近一次审计的高危漏洞与修复方案",
            "这次审计的覆盖盲区在哪里",
            "哪些结论环境受限，原因是什么",
            "下一步应该优先补哪些方向",
          ];
    case "adversary":
      return run
        ? [
            "质疑这次审计中最薄弱的结论",
            "哪些结论缺少可验证的证据链",
            "给出反例证明这条路径不可利用",
            "哪些结论可能是误报",
          ]
        : [
            name ? `质疑 ${name} 现有结论中最薄弱的一条` : "质疑现有结论中最薄弱的一条",
            "哪些结论缺少可验证的证据链",
            "给出反例证明这条路径不可利用",
            "哪些结论可能是误报",
          ];
    case "provisioner":
      return [
        name ? `分析 ${name} 的 Dockerfile 与本地离线冷启方案` : "分析目标项目的 Dockerfile 与本地离线冷启方案",
        "服务启动需要哪些外部依赖或环境变量",
        "如何以非 root 方式把运行时数据定向到 /work",
        "编写健康检查命令确认服务监听就绪",
      ];
    case "verifier":
      return run
        ? [
            "为已确认漏洞写出可复现的 PoC",
            "列出已确认漏洞的复现步骤",
            "这条结论在断网容器内能否复现",
            "复现受阻需要补哪些依赖",
          ]
        : [
            name ? `为 ${name} 的高危结论编写 PoC` : "为高危结论编写可复现的 PoC",
            "列出已确认漏洞的复现步骤",
            "这条结论在断网容器内能否复现",
            "复现受阻需要补哪些依赖",
          ];
    default:
      return run
        ? [
            "梳理这次审计中已确认漏洞的触发路径",
            "找出可能存在的越权与注入点",
            "还有哪些目录没有被覆盖",
            "这条结论的最小修复方案是什么",
          ]
        : [
            name ? `梳理 ${name} 的核心鉴权与输入边界` : "梳理项目核心鉴权与输入边界",
            "找出可能存在的越权与注入点",
            "还有哪些目录没有被覆盖",
            "总结最近一次审计的结论",
          ];
  }
}

function ToolTraces({ traces }: { traces: NonNullable<ChatMessageRecord["toolTraces"]> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flint-focus flex items-center gap-1 text-[12px] text-muted transition-colors duration-150 hover:text-ink"
      >
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        工具调用
        <span className="font-mono text-[11px] tabular-nums text-faint">({traces.length})</span>
      </button>
      {open ? (
        <ul className="mt-2 divide-y divide-line border-t border-line">
          {traces.map((trace, index) => (
            <li key={index} className="py-2">
              <p className={cx("font-mono text-[11.5px]", trace.isError ? "text-danger" : "text-ink")}>
                {trace.toolName}
              </p>
              <pre className="mt-1 overflow-auto font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-muted">
                {compactHostPaths(trace.argsPreview)}
              </pre>
              {trace.resultPreview ? (
                <pre className="mt-1 max-h-40 overflow-auto font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-faint">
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

export function ChatView() {
  const { state, actions } = useApp();
  const { config } = useConfig();
  const wide = useMediaQuery("(min-width: 1280px)");

  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const activeId = state.activeChatId;
  const activeIdRef = useRef<string | null>(activeId);
  activeIdRef.current = activeId;
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [session, setSession] = useState<ChatSessionDetail | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [providers, setProviders] = useState<ProviderProfileWithStatus[]>([]);
  const [projectId, setProjectId] = useState("");
  const [runId, setRunId] = useState("");
  const [agentRole, setAgentRole] = useState<RoleName>("investigator");
  const [modelKey, setModelKey] = useState("");
  const [thinkingOverride, setThinkingOverride] = useState<ThinkingLevel | null>(null);
  const [drafts, setDrafts] = useState(new Map<string | null, string>());
  const draft = drafts.get(activeId) ?? "";
  const setDraft = useCallback((text: string, id: string | null) => {
    setDrafts((current) => {
      const next = new Map(current);
      if (text) next.set(id, text);
      else next.delete(id);
      return next;
    });
  }, []);
  const [sidebarQuery, setSidebarQuery] = useState("");
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [pending, setPending] = useState<{ id: string | null; text: string } | null>(null);
  const pendingUser = pending?.id === activeId ? pending.text : null;
  const sending = pendingUser !== null;
  const canSend = !pending && (!activeId || session?.id === activeId);
  const [loading, setLoading] = useState(true);
  const [listReady, setListReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const bootstrapped = useRef(false);
  const intentRole = useRef<RoleName | null>(null);

  const roleModel = useCallback(
    (role: RoleName) => config?.config.roles[role]?.model,
    [config],
  );

  const thinkingForRole = useCallback(
    (role: RoleName): ThinkingLevel => {
      const spec = roleModel(role);
      const support = resolveThinkingSupport(providers, spec?.provider, spec?.model);
      return clampThinkingLevel(support.levels, spec?.thinkingLevel ?? "high");
    },
    [roleModel, providers],
  );

  const loadList = useCallback(async (signal?: AbortSignal) => {
    const [list, projectList, providerResponse] = await Promise.all([
      api.listChats(signal),
      api.listProjects(signal),
      api.getProviders(signal),
    ]);
    setSessions(list);
    setProjects(projectList);
    setProviders(providerResponse.providers.filter((provider) => provider.enabled));
    return list;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    loadList(controller.signal)
      .then((list) => {
        setLoading(false);
        setListReady(true);
        if (!bootstrapped.current && list.length > 0) {
          bootstrapped.current = true;
          const current = activeIdRef.current;
          if (!current || !list.some((item) => item.id === current)) {
            actions.selectChat(list[0].id, { replace: true });
          }
        }
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setError(errorMessage(cause));
        setLoading(false);
        setListReady(true);
      });
    return () => controller.abort();
  }, [loadList, token]);

  useEffect(() => {
    setConfirmDelete(null);
    setSession(null);
    setProjectId("");
    setRunId("");
    setThinkingOverride(null);
    if (!activeId) {
      return;
    }
    const controller = new AbortController();
    api
      .getChat(activeId, controller.signal)
      .then((detail) => {
        if (controller.signal.aborted) return;
        setSession(detail);
        setProjectId(detail.projectId ?? "");
        setRunId(detail.runId ?? "");
        const pendingRole = intentRole.current;
        intentRole.current = null;
        setAgentRole(pendingRole ?? detail.agentRole ?? "investigator");
        setModelKey("");
        setThinkingOverride(detail.thinkingLevel ?? null);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [activeId]);

  useEffect(() => {
    const intent = state.chatIntent;
    if (!intent || intent.nonce <= consumedIntentNonce) return;
    // Never resolve the session before the list is known, or a bound session that
    // already exists would be duplicated by a fresh empty one.
    if (!listReady) return;
    consumedIntentNonce = intent.nonce;
    if (intent.projectId) setProjectId(intent.projectId);
    if (intent.runId) setRunId(intent.runId);
    const role = intent.agentRole ?? agentRole;
    if (intent.agentRole) {
      setAgentRole(intent.agentRole);
      setModelKey("");
      setThinkingOverride(null);
    }
    void (async () => {
      try {
        const standalone = sessions.filter((item) => !item.focusAgentId && !item.focusClaimId);
        const existing = intent.runId
          ? standalone.find((item) => item.runId === intent.runId)
          : intent.projectId
            ? standalone.find((item) => item.projectId === intent.projectId && !item.runId)
            : undefined;
        if (existing) {
          // The detail load owns the role when the active session actually changes.
          intentRole.current = existing.id === activeId ? null : role;
          if (intent.draft) setDraft(intent.draft, existing.id);
          actions.selectChat(existing.id);
          return;
        }
        intentRole.current = null;
        const created = await api.createChat({
          agentRole: role,
          thinkingLevel: thinkingForRole(role),
          projectId: intent.projectId,
          runId: intent.runId,
        });
        setSessions((current) => [created, ...current]);
        if (intent.draft) setDraft(intent.draft, created.id);
        actions.selectChat(created.id);
        setSession(created);
      } catch (cause) {
        actions.notify("danger", "无法创建对话", errorMessage(cause));
      }
    })();
  }, [state.chatIntent, sessions, listReady, actions, agentRole, activeId, thinkingForRole, setDraft]);

  useEffect(() => {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [session?.messages.length, pendingUser, sending]);

  const hasThreadMessages = (session?.messages.length ?? 0) > 0 || Boolean(pendingUser);

  useLayoutEffect(() => {
    const node = textareaRef.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight, 200)}px`;
  }, [draft, hasThreadMessages, inspectorOpen, wide]);

  const boundRun = useMemo(
    () => state.runs.find((run) => run.runId === runId),
    [state.runs, runId],
  );
  const boundProject = boundRun
    ? findProjectForRun(boundRun, projects)
    : projects.find((project) => project.id === projectId || project.aliasProjectIds?.includes(projectId));
  const availableRuns = useMemo(
    () => boundProject ? state.runs.filter((run) => projectHasRun(boundProject, run)) : state.runs,
    [state.runs, boundProject],
  );
  useEffect(() => {
    if (boundProject && boundProject.id !== projectId) setProjectId(boundProject.id);
  }, [boundProject, projectId]);

  const selectedModel = useMemo(() => {
    if (!modelKey) return null;
    const [provider, model] = modelKey.split("::");
    return { provider, model: model ?? "" };
  }, [modelKey]);

  const agentSpec = roleModel(agentRole);
  const agentDefaultModel = agentSpec?.model ?? "";
  const activeProviderKey = selectedModel?.provider || agentSpec?.provider;
  const activeModelId = selectedModel?.model || agentDefaultModel;
  const thinkingSupport = useMemo(
    () => resolveThinkingSupport(providers, activeProviderKey, activeModelId),
    [providers, activeProviderKey, activeModelId],
  );
  const effectiveThinking: ThinkingLevel = clampThinkingLevel(
    thinkingSupport.levels,
    thinkingOverride ?? thinkingForRole(agentRole),
  );
  const profile = AGENT_PROFILES[agentRole];
  const AgentIcon = profile.icon;

  const selectAgent = (role: RoleName) => {
    setAgentRole(role);
    setModelKey("");
    setThinkingOverride(null);
  };

  const projectGroups = useMemo<PopoverGroup[]>(
    () => [
      {
        id: "projects",
        label: "绑定项目",
        items: [
          {
            id: "none",
            label: "不绑定项目",
            selected: !projectId,
            onSelect: () => { setProjectId(""); setRunId(""); },
          },
          ...projects.map((project) => ({
            id: project.id,
            label: project.name,
            description: projectSourceSummary(project),
            icon: <Folder className="size-3.5" />,
            selected: project.id === projectId,
            onSelect: () => {
              setProjectId(project.id);
              if (project.id !== projectId) setRunId("");
            },
          })),
        ],
      },
    ],
    [projects, projectId],
  );

  const runGroups = useMemo<PopoverGroup[]>(
    () =>
      buildRunPopoverGroups({
        runs: availableRuns,
        projects,
        selectedRunId: runId,
        flatGroupLabel: boundProject ? `${boundProject.name} 的运行` : "全部运行",
        includeNone: {
          label: "不绑定运行",
          selected: !runId,
          onSelect: () => setRunId(""),
        },
        onSelect: (run) => {
          setRunId(run.runId);
          setProjectId(findProjectForRun(run, projects)?.id ?? "");
        },
      }),
    [availableRuns, boundProject, projects, runId],
  );

  const agentGroups = useMemo<PopoverGroup[]>(
    () => [
      {
        id: "agents",
        label: "Agent 角色",
        items: AGENT_ORDER.map((role) => {
          const item = AGENT_PROFILES[role];
          const Icon = item.icon;
          const defaultModel = roleModel(role)?.model;
          return {
            id: role,
            label: item.label,
            description: item.capability,
            hint: defaultModel,
            icon: <Icon className="size-3.5" />,
            selected: role === agentRole,
            onSelect: () => selectAgent(role),
          };
        }),
      },
    ],
    [agentRole, roleModel],
  );

  const modelGroups = useMemo<PopoverGroup[]>(
    () => [
      {
        id: "agent-default",
        items: [
          {
            id: "agent-default",
            label: `跟随 Agent 默认（${agentDefaultModel || "未配置"}）`,
            selected: !modelKey,
            onSelect: () => setModelKey(""),
          },
        ],
      },
      ...providers.map((provider) => ({
        id: provider.id,
        label: provider.name,
        items: provider.models.map((model) => ({
          id: `${provider.id}::${model}`,
          label: model,
          mono: true,
          dot: provider.hasApiKey ? ("ok" as const) : ("warn" as const),
          hint: provider.hasApiKey ? undefined : "未配置密钥",
          selected: modelKey === `${provider.id}::${model}`,
          onSelect: () => setModelKey(`${provider.id}::${model}`),
        })),
      })),
    ],
    [providers, modelKey, agentDefaultModel],
  );

  const thinkingGroups = useMemo<PopoverGroup[]>(
    () => [
      {
        id: "thinking",
        label: "思考强度",
        items: thinkingSupport.levels.map((level) => ({
          id: level,
          label: THINKING_LABELS[level],
          selected: effectiveThinking === level,
          onSelect: () => setThinkingOverride(level),
        })),
      },
    ],
    [thinkingSupport.levels, effectiveThinking],
  );

  const activeModelLabel = selectedModel?.model || agentDefaultModel || "未配置";

  const executionMode = !boundProject && !boundRun
    ? "纯问答模式（未绑定项目）"
    : agentRole === "verifier"
      ? "离线 Docker 沙箱"
      : "只读源码沙箱";

  const groupedSessions = useMemo(() => {
    const needle = sidebarQuery.trim().toLowerCase();
    const visible = needle
      ? sessions.filter(
          (item) =>
            item.title.toLowerCase().includes(needle) ||
            (item.lastMessagePreview ?? "").toLowerCase().includes(needle),
        )
      : sessions;

    const buckets = new Map<string, ChatSessionSummary[]>();
    for (const item of visible) {
      const run = item.runId ? state.runs.find((r) => r.runId === item.runId) : undefined;
      const owner = run ? findProjectForRun(run, projects)
        : projects.find((p) => p.id === item.projectId || (item.projectId && p.aliasProjectIds?.includes(item.projectId)));
      const key = owner?.id ?? "";
      const list = buckets.get(key) ?? [];
      list.push(item);
      buckets.set(key, list);
    }

    return Array.from(buckets.entries())
      .map(([key, items]) => ({
        key,
        project: projects.find((project) => project.id === key),
        items: [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
        latest: items.reduce((max, item) => (item.updatedAt > max ? item.updatedAt : max), ""),
      }))
      .sort((a, b) => b.latest.localeCompare(a.latest));
  }, [sessions, projects, sidebarQuery, state.runs]);

  const createSession = async (bindProjectId?: string) => {
    const nextProjectId = bindProjectId ?? projectId;
    selectAgent("investigator");
    try {
      const created = await api.createChat({
        agentRole: "investigator",
        thinkingLevel: thinkingForRole("investigator"),
        projectId: nextProjectId || undefined,
        runId: nextProjectId === projectId && runId ? runId : undefined,
      });
      setSidebarQuery("");
      setSessions((current) => [created, ...current]);
      actions.selectChat(created.id);
      setSession(created);
      setProjectId(created.projectId ?? "");
      setRunId(created.runId ?? "");
    } catch (cause) {
      actions.notify("danger", "无法创建对话", errorMessage(cause));
    }
  };

  const removeSession = async (id: string) => {
    setDeleting(true);
    try {
      await api.deleteChat(id);
      setDraft("", id);
      setSessions((current) => current.filter((item) => item.id !== id));
      if (activeIdRef.current === id) actions.selectChat(sessions.find((item) => item.id !== id)?.id ?? null, { replace: true });
      actions.notify("ok", "对话已删除");
    } catch (cause) {
      actions.notify("danger", "删除失败", errorMessage(cause));
    } finally {
      setDeleting(false);
      setConfirmDelete(null);
    }
  };

  const send = async (content: string) => {
    const text = content.trim();
    if (!text || !canSend) return;
    let targetId = activeId;
    setPending({ id: targetId, text });
    setDraft("", targetId);
    try {
      if (!targetId) {
        const created = await api.createChat({
          agentRole,
          thinkingLevel: effectiveThinking,
          projectId: projectId || undefined,
          runId: runId || undefined,
        });
        targetId = created.id;
        setPending({ id: targetId, text });
        setSessions((current) => [created, ...current]);
        if (!activeIdRef.current) {
          actions.selectChat(created.id);
          setSession(created);
        }
      }
      const [provider, model] = modelKey ? modelKey.split("::") : [undefined, undefined];
      const response = await api.sendChatMessage(targetId, {
        content: text,
        agentRole,
        thinkingLevel: effectiveThinking,
        projectId: boundProject?.id ?? "",
        runId,
        provider,
        model,
      });
      if (activeIdRef.current === targetId) setSession(response.session);
      setSessions((current) => {
        const rest = current.filter((item) => item.id !== response.session.id);
        return [response.session, ...rest];
      });
    } catch (cause) {
      actions.notify("danger", "发送失败", errorMessage(cause));
      setDrafts((current) => new Map(current).set(targetId, [text, current.get(targetId)].filter(Boolean).join("\n")));
    } finally {
      setPending(null);
    }
  };

  const fillDraft = (text: string) => {
    setDraft(text, activeId);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const messages = session?.id === activeId ? session.messages : [];
  const prompts = starterPrompts(agentRole, boundProject, boundRun);
  const showInspector = inspectorOpen && wide;

  const composer = (
    <div className="mx-auto w-full max-w-[780px] px-6 pt-2 pb-5">
      <div className="@container rounded-2xl border border-line-control bg-elevated shadow-card transition-colors duration-150 focus-within:border-line-hover">
        <textarea
          ref={textareaRef}
          aria-label="输入消息"
          rows={1}
          value={draft}
          onChange={(event) => setDraft(event.target.value, activeId)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void send(draft);
          }}
          placeholder="问点什么，支持针对项目源码与审计报告分析…"
          className="flint-scrollbar-none block max-h-[200px] w-full resize-none bg-transparent px-4 pt-3 pb-2 text-[13.5px] leading-relaxed text-ink outline-none placeholder:text-faint"
        />

        <div className="flex flex-wrap items-center gap-1 px-2 pb-2 @min-[600px]:flex-nowrap">
          <div className="flex min-w-0 items-center gap-1 @min-[600px]:flex-1">
            <PopoverMenu label="绑定项目" groups={projectGroups} align="start" side="top" width={280}>
              {({ ref, open, toggle }) => (
                <button
                  ref={ref}
                  type="button"
                  onClick={toggle}
                  aria-expanded={open}
                  aria-label="绑定项目"
                  className={PILL_CLASS}
                >
                  <Folder className="size-3.5 shrink-0 text-faint" />
                  <span className="truncate">{boundProject ? boundProject.name : "绑定项目"}</span>
                </button>
              )}
            </PopoverMenu>

            <PopoverMenu label="绑定运行" groups={runGroups} align="start" side="top" width={360}>
              {({ ref, open, toggle }) => (
                <button
                  ref={ref}
                  type="button"
                  onClick={toggle}
                  aria-expanded={open}
                  aria-label="绑定运行"
                  className={PILL_CLASS}
                >
                  <Zap className="size-3.5 shrink-0 text-faint" />
                  <span className="truncate">{boundRun ? runLabel(boundRun, projects) : "绑定运行"}</span>
                </button>
              )}
            </PopoverMenu>
          </div>

          <div className="ml-auto flex shrink-0 items-center gap-1">
            <PopoverMenu label="Agent 角色" groups={agentGroups} align="end" side="top" width={360}>
              {({ ref, open, toggle }) => (
                <button
                  ref={ref}
                  type="button"
                  onClick={toggle}
                  aria-expanded={open}
                  aria-haspopup="menu"
                  aria-label="Agent 角色"
                  className={AGENT_PILL_CLASS}
                >
                  <AgentIcon className="size-3.5 shrink-0 text-faint" />
                  <span className="truncate">{profile.label}</span>
                  <ChevronDown className="size-3.5 shrink-0 text-faint" />
                </button>
              )}
            </PopoverMenu>

            <PopoverMenu label="选择模型" groups={modelGroups} align="end" side="top" width={300}>
              {({ ref, open, toggle }) => (
                <button
                  ref={ref}
                  type="button"
                  onClick={toggle}
                  aria-expanded={open}
                  aria-haspopup="menu"
                  aria-label="选择模型"
                  className={OVERRIDE_PILL_CLASS}
                >
                  <span className={cx("truncate", !selectedModel && "font-mono text-[12px]")}>
                    {activeModelLabel}
                  </span>
                  <ChevronDown className="size-3.5 shrink-0 text-faint" />
                </button>
              )}
            </PopoverMenu>

            {thinkingSupport.unsupported ? (
              <button
                type="button"
                disabled
                aria-label="思考强度"
                title="当前模型不支持推理思考强度调节"
                className={cx(OVERRIDE_PILL_CLASS, "cursor-not-allowed opacity-50 hover:bg-transparent hover:text-muted")}
              >
                <Brain className="size-3.5 shrink-0 text-faint" />
                <span className="truncate">不支持</span>
              </button>
            ) : (
              <PopoverMenu label="思考强度" groups={thinkingGroups} align="end" side="top" width={180}>
                {({ ref, open, toggle }) => (
                  <button
                    ref={ref}
                    type="button"
                    onClick={toggle}
                    aria-expanded={open}
                    aria-haspopup="menu"
                    aria-label="思考强度"
                    className={OVERRIDE_PILL_CLASS}
                  >
                    <Brain className="size-3.5 shrink-0 text-faint" />
                    <span className="truncate">{THINKING_LABELS[effectiveThinking]}</span>
                    <ChevronDown className="size-3.5 shrink-0 text-faint" />
                  </button>
                )}
              </PopoverMenu>
            )}

            <button
              type="button"
              aria-label="发送"
              disabled={!draft.trim() || !canSend}
              onClick={() => void send(draft)}
              className={cx(
                "flint-focus flex size-8 shrink-0 items-center justify-center rounded-full bg-cta text-cta-ink",
                "transition-[background-color,transform,opacity] duration-150 hover:bg-cta-hover active:scale-[0.96]",
                "disabled:pointer-events-none disabled:opacity-40",
              )}
            >
              {sending ? <Loader2 className="size-3.5 animate-spin" /> : <ArrowUp className="size-4" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <PageHeader
        title={
          <div className="flex min-w-0 items-center gap-1.5 text-[13.5px]">
            {boundProject ? (
              <>
                <span className="min-w-0 truncate text-muted" title={boundProject.name}>{boundProject.name}</span>
                <span aria-hidden="true" className="shrink-0 text-faint">
                  /
                </span>
              </>
            ) : null}
            <span className="min-w-0 truncate font-medium text-ink">
              {session?.title ?? (activeId ? "对话" : "新对话")}
            </span>
          </div>
        }
        actions={
          <>
            {boundRun ? (
              <>
                <button
                  type="button"
                  onClick={() => actions.openRun(boundRun.runId, "live")}
                  className="flint-focus inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12.5px] text-muted transition-colors duration-150 hover:bg-hover hover:text-ink"
                >
                  查看运行
                </button>
                <button
                  type="button"
                  onClick={() => actions.openRun(boundRun.runId, "findings")}
                  className="flint-focus inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12.5px] text-muted transition-colors duration-150 hover:bg-hover hover:text-ink"
                >
                  查看漏洞
                </button>
              </>
            ) : null}
            {wide ? (
              <IconButton
                label={showInspector ? "收起上下文" : "展开上下文"}
                size="sm"
                aria-pressed={showInspector}
                onClick={() => setInspectorOpen((current) => !current)}
                className={cx(showInspector && "bg-hover text-ink")}
              >
                <PanelRight className="size-4" />
              </IconButton>
            ) : null}
          </>
        }
      />

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-[256px] shrink-0 flex-col border-r border-line">
          <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-3 py-2.5">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-faint" />
              <input
                value={sidebarQuery}
                onChange={(event) => setSidebarQuery(event.target.value)}
                placeholder="搜索对话…"
                aria-label="搜索对话"
                className="flint-focus h-7 w-full rounded-lg border border-line-control bg-canvas pr-2 pl-7 text-[12.5px] text-ink transition-colors duration-150 placeholder:text-faint hover:border-line-hover"
              />
            </div>
            <IconButton label="新建对话" size="sm" onClick={() => void createSession()}>
              <Plus className="size-4" />
            </IconButton>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading && sessions.length === 0 ? (
              <div className="space-y-1.5 p-3">
                {Array.from({ length: 4 }, (_, index) => (
                  <div key={index} className="h-11 w-full animate-pulse rounded-lg bg-hover" />
                ))}
              </div>
            ) : groupedSessions.length === 0 ? (
              <p className="px-4 py-10 text-center text-[12.5px] text-faint">
                {sidebarQuery ? "没有匹配的对话" : "还没有对话"}
              </p>
            ) : (
              <div className="p-2">
                {groupedSessions.map((group) => (
                  <div key={group.key || "unbound"} className="mb-2 last:mb-0">
                    <div className="group flex h-7 items-center gap-1.5 px-2">
                      <Folder className="size-3.5 shrink-0 text-faint" />
                      <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-faint">
                        {group.project?.name ?? "未绑定项目"}
                      </span>
                      {group.project ? (
                        <button
                          type="button"
                          aria-label={`在 ${group.project.name} 下新建对话`}
                          title={`在 ${group.project.name} 下新建对话`}
                          onClick={() => void createSession(group.project?.id)}
                          className="flint-focus hidden size-6 items-center justify-center rounded-md text-faint transition-colors duration-150 hover:bg-hover hover:text-ink group-hover:flex focus-visible:flex"
                        >
                          <Plus className="size-3.5" />
                        </button>
                      ) : null}
                    </div>

                    <ul className="space-y-0.5">
                      {group.items.map((item) => {
                        const active = item.id === activeId;
                        return (
                          <li key={item.id} className="group/row relative">
                            <button
                              type="button"
                              onClick={() => actions.selectChat(item.id)}
                              className={cx(
                                "flint-focus-inset flex w-full flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150",
                                active ? "bg-active" : "hover:bg-hover",
                              )}
                            >
                              <span className="truncate pr-6 text-[13px] text-ink">{item.title}</span>
                              <span className="truncate text-[11.5px] text-faint">
                                {item.focusClaimId || item.focusAgentId
                                  ? `侧边追问 · ${item.focusClaimId ?? item.focusAgentId}`
                                  : AGENT_PROFILES[item.agentRole ?? "investigator"].label} ·{" "}
                                {formatRelative(item.updatedAt)}
                              </span>
                            </button>
                            {confirmDelete === item.id ? (
                              <div className="flex items-center gap-1 px-2 pb-1">
                                <Button size="xs" variant="danger" loading={deleting} disabled={pending?.id === item.id} onClick={() => void removeSession(item.id)}>确认删除</Button>
                                <Button size="xs" variant="ghost" disabled={deleting} onClick={() => setConfirmDelete(null)}>取消</Button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                aria-label={`删除 ${item.title}`}
                                title="删除对话"
                                disabled={deleting || pending?.id === item.id}
                                onClick={() => setConfirmDelete(item.id)}
                                className="flint-focus absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-md text-faint opacity-0 transition-colors duration-150 group-hover/row:opacity-100 hover:bg-hover hover:text-danger focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                              >
                                <Trash2 className="size-3.5" />
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          {error ? (
            <ErrorNotice
              message={error}
              onRetry={() => setToken((current) => current + 1)}
              className="mx-6 mt-5"
            />
          ) : null}

          {messages.length === 0 && !pendingUser ? (
            <div className="flex min-h-0 flex-1 flex-col justify-center">
              <div className="mx-auto w-full max-w-[780px] px-6 pb-3">
                <h2 className="text-[22px] font-semibold tracking-[-0.02em] text-ink">你想排查什么？</h2>
                <div className="mt-4 flex flex-wrap gap-2">
                  {prompts.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => fillDraft(prompt)}
                      className="flint-focus rounded-lg border border-line-control bg-canvas px-3 py-1.5 text-[12.5px] text-muted transition-[background-color,border-color,color] duration-150 hover:border-line-hover hover:bg-hover hover:text-ink"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
              {composer}
            </div>
          ) : (
            <>
              <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto flex w-full max-w-[780px] flex-col gap-6 px-6 py-5">
                  {messages.map((message) =>
                    message.role === "user" ? (
                      <div key={message.id} className="flex justify-end">
                        <p className="max-w-[80%] rounded-2xl bg-subtle px-3.5 py-2 text-[13.5px] leading-relaxed whitespace-pre-wrap text-ink">
                          {message.content}
                        </p>
                      </div>
                    ) : (
                      <div key={message.id}>
                        <MarkdownView content={compactHostPaths(message.content)} className="max-w-[75ch]" />
                        {message.anchors && message.anchors.length > 0 ? (
                          <div className="mt-2">
                            <AnchorList anchors={message.anchors} />
                          </div>
                        ) : null}
                        {message.toolTraces && message.toolTraces.length > 0 ? (
                          <ToolTraces traces={message.toolTraces} />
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
                      <p className="max-w-[80%] rounded-2xl bg-subtle px-3.5 py-2 text-[13.5px] leading-relaxed whitespace-pre-wrap text-ink">
                        {pendingUser}
                      </p>
                    </div>
                  ) : null}

                  {sending ? (
                    <div className="flex items-center gap-2 text-[12.5px] text-muted">
                      <Spinner className="size-3.5" />
                      正在思考
                    </div>
                  ) : null}
                </div>
              </div>
              {composer}
            </>
          )}
        </div>

        {showInspector ? (
          <aside className="flex w-[268px] shrink-0 flex-col overflow-y-auto border-l border-line">
            <div className="border-b border-line px-4 py-4">
              <p className="text-[11.5px] font-medium text-faint">当前 Agent 角色</p>
              <div className="mt-2 flex items-center gap-2">
                <AgentIcon className="size-4 shrink-0 text-faint" />
                <p className="text-[13px] font-medium text-ink">{profile.label}</p>
              </div>
              <dl className="mt-3 space-y-2">
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="shrink-0 text-[11.5px] text-faint">执行模式</dt>
                  <dd className="min-w-0 truncate text-[12px] text-muted" title={executionMode}>
                    {executionMode}
                  </dd>
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="shrink-0 text-[11.5px] text-faint">模型</dt>
                  <dd className="min-w-0 truncate font-mono text-[11.5px] text-muted" title={activeModelLabel}>
                    {activeModelLabel}
                  </dd>
                </div>
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="shrink-0 text-[11.5px] text-faint">思考强度</dt>
                  <dd className="text-[12px] text-muted">
                    {thinkingSupport.unsupported ? "不支持" : THINKING_LABELS[effectiveThinking]}
                  </dd>
                </div>
              </dl>
              <button
                type="button"
                onClick={() => actions.navigate("roles")}
                className="flint-focus mt-3 rounded-md px-1.5 py-1 text-[12px] text-muted transition-colors duration-150 hover:bg-hover hover:text-ink"
              >
                前往 Agent 角色
              </button>
            </div>

            <div className="border-b border-line px-4 py-4">
              <p className="text-[11.5px] font-medium text-faint">绑定项目</p>
              {boundProject ? (
                <div className="mt-2">
                  <p className="text-[13px] font-medium text-ink">{boundProject.name}</p>
                  <p className="mt-1 truncate font-mono text-[11.5px] text-faint">
                    {projectSourceSummary(boundProject)}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {boundProject.gitBranch ? <Pill mono>{boundProject.gitBranch}</Pill> : null}
                    {boundProject.gitCommit ? (
                      <Pill mono>{boundProject.gitCommit.slice(0, 8)}</Pill>
                    ) : null}
                  </div>
                  <p className="mt-3 line-clamp-4 text-[12px] leading-relaxed text-muted">
                    {boundProject.businessContextText?.trim() || "未填写业务边界说明"}
                  </p>
                </div>
              ) : (
                <p className="mt-2 text-[12.5px] text-faint">未绑定</p>
              )}
            </div>

            <div className="border-b border-line px-4 py-4">
              <p className="text-[11.5px] font-medium text-faint">绑定运行</p>
              {boundRun ? (
                <div className="mt-2">
                  <div className="flex items-center gap-2">
                    <LeadStatePill state={boundRun.status} />
                    <span className="truncate text-[11.5px] text-faint">{runLabel(boundRun, projects)}</span>
                  </div>
                  <dl className="mt-3 grid grid-cols-2 gap-3">
                    <div>
                      <dt className="text-[11.5px] text-faint">已确认</dt>
                      <dd className="mt-0.5 font-mono text-[15px] tabular-nums text-ink">
                        {boundRun.confirmedCount}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11.5px] text-faint">环境受限</dt>
                      <dd className="mt-0.5 font-mono text-[15px] tabular-nums text-ink">
                        {boundRun.envBlockedCount}
                      </dd>
                    </div>
                  </dl>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => actions.openRun(boundRun.runId, "findings")}
                      className="flint-focus rounded-lg border border-line-control bg-canvas px-2 py-1 text-[12px] text-muted transition-colors duration-150 hover:border-line-hover hover:bg-hover hover:text-ink"
                    >
                      查看漏洞
                    </button>
                    <button
                      type="button"
                      onClick={() => actions.openRun(boundRun.runId, "live")}
                      className="flint-focus rounded-lg border border-line-control bg-canvas px-2 py-1 text-[12px] text-muted transition-colors duration-150 hover:border-line-hover hover:bg-hover hover:text-ink"
                    >
                      查看运行
                    </button>
                  </div>
                </div>
              ) : (
                <p className="mt-2 text-[12.5px] text-faint">未绑定</p>
              )}
            </div>

            <div className="px-4 py-4">
              <p className="text-[11.5px] font-medium text-faint">一键带入</p>
              <div className="mt-2 flex flex-col items-start gap-1">
                {prompts.slice(0, 3).map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => fillDraft(prompt)}
                    className="flint-focus max-w-full truncate rounded-md px-1.5 py-1 text-left text-[12px] text-muted transition-colors duration-150 hover:bg-hover hover:text-ink"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          </aside>
        ) : null}
      </div>
    </>
  );
}
