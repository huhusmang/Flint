import {
  Activity,
  Blocks,
  FolderGit,
  LayoutDashboard,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  ShieldAlert,
  Stethoscope,
  Sun,
  Users,
  type LucideIcon,
} from "lucide-react";
import { isRunLive } from "../lib/derive";
import { latestProjectRuns } from "../lib/projectDisplay";
import { VIEW_PATHS } from "../lib/router";
import { useApp, type ViewId } from "../lib/store";
import { useTheme } from "../lib/theme";
import type { WsStatus } from "../lib/ws";
import { IconButton, LiveDot, Pill, cx } from "./ui/primitives";

export function FlintMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <rect width="32" height="32" rx="8" className="fill-cta" />
      <path d="M16 7.5 22 20l-6-3.4L10 20l6-12.5Z" className="fill-cta-ink" />
      <path d="M16 15.2 18.4 20 16 18.6 13.6 20 16 15.2Z" className="fill-brand" />
    </svg>
  );
}

interface NavItem {
  id: ViewId;
  label: string;
  icon: LucideIcon;
  shortcut: string;
  group: "workbench" | "config";
}

const NAV_ITEMS: NavItem[] = [
  { id: "overview", label: "概览", icon: LayoutDashboard, shortcut: "1", group: "workbench" },
  { id: "projects", label: "项目", icon: FolderGit, shortcut: "2", group: "workbench" },
  { id: "chat", label: "对话", icon: MessageSquare, shortcut: "3", group: "workbench" },
  { id: "live", label: "运行", icon: Activity, shortcut: "4", group: "workbench" },
  { id: "findings", label: "漏洞", icon: ShieldAlert, shortcut: "5", group: "workbench" },
  { id: "providers", label: "模型配置", icon: Plug, shortcut: "6", group: "config" },
  { id: "roles", label: "Agent 角色", icon: Users, shortcut: "7", group: "config" },
  { id: "skills", label: "技能管理", icon: Blocks, shortcut: "8", group: "config" },
  { id: "doctor", label: "环境检查", icon: Stethoscope, shortcut: "9", group: "config" },
];

const GROUP_LABELS: Record<NavItem["group"], string> = {
  workbench: "工作台",
  config: "配置",
};

const CONNECTION_LABEL: Record<WsStatus, string> = {
  open: "已连接",
  connecting: "连接中",
  reconnecting: "重连中",
  closed: "已断开",
};

const CONNECTION_TONE = {
  open: "ok",
  connecting: "warn",
  reconnecting: "warn",
  closed: "danger",
} as const;

export function NavRail({
  collapsed,
  onToggleCollapse,
}: {
  collapsed: boolean;
  onToggleCollapse: () => void;
}) {
  const { state, actions } = useApp();
  const { theme, setTheme } = useTheme();

  const confirmedTotal = latestProjectRuns(state.runs, state.projects).reduce((total, run) => total + run.confirmedCount, 0);
  const liveRunCount = state.runs.filter(isRunLive).length;
  const degraded = state.connection === "reconnecting" || state.connection === "closed";

  const renderItem = (item: NavItem) => {
    const Icon = item.icon;
    const active = state.view === item.id;
    const confirmed = item.id === "findings" && confirmedTotal > 0 ? confirmedTotal : null;
    const liveCount = item.id === "live" && liveRunCount > 0 ? liveRunCount : null;
    return (
      <li key={item.id}>
        <a
          href={VIEW_PATHS[item.id]}
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
              return;
            }
            event.preventDefault();
            actions.navigate(item.id);
          }}
          title={
            liveCount
              ? `运行：当前有 ${liveCount} 项审计正在执行`
              : confirmed
                ? `漏洞：各项目最近一次已完成或进行中的运行，共 ${confirmed} 项已确认`
                : collapsed
                  ? `${item.label}（${item.shortcut}）`
                  : undefined
          }
          aria-current={active ? "page" : undefined}
          className={cx(
            "flint-focus group relative flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-[13px]",
            "transition-[background-color,color] duration-150",
            collapsed && "justify-center px-0",
            active ? "bg-active font-medium text-ink" : "text-muted hover:bg-hover hover:text-ink",
          )}
        >
          <Icon className={cx("size-4 shrink-0", active ? "text-ink" : "text-faint")} />
          {collapsed && liveCount !== null ? (
            <span className="pointer-events-none absolute top-1.5 right-1.5">
              <LiveDot tone="info" />
            </span>
          ) : null}
          {collapsed ? null : <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>}
          {collapsed ? null : liveCount !== null ? (
            <Pill tone="info" className="font-mono tabular-nums">
              <LiveDot tone="info" />
              {liveCount}
            </Pill>
          ) : confirmed !== null ? (
            <Pill tone="ok" className="font-mono tabular-nums">
              {confirmed}
            </Pill>
          ) : null}
        </a>
      </li>
    );
  };

  return (
    <nav
      aria-label="主导航"
      className={cx(
        "flex h-full shrink-0 flex-col border-r border-line bg-subtle transition-[width] duration-200",
        collapsed ? "w-[56px]" : "w-[224px]",
      )}
    >
      <div className={cx("flex h-[52px] shrink-0 items-center gap-2 px-3", collapsed && "justify-center px-0")}>
        <a
          href="/"
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
              return;
            }
            event.preventDefault();
            actions.navigate("overview");
          }}
          className="flint-focus flex min-w-0 items-center gap-2 rounded-lg py-1 text-left"
          aria-label="Flint 首页"
        >
          <FlintMark className="size-6 shrink-0" />
          {collapsed ? null : (
            <span className="truncate text-[14px] font-semibold tracking-[-0.01em] text-ink">Flint</span>
          )}
        </a>
        {collapsed ? null : (
          <IconButton label="收起导航" size="sm" className="ml-auto" onClick={onToggleCollapse}>
            <PanelLeftClose className="size-4" />
          </IconButton>
        )}
      </div>

      {collapsed ? (
        <div className="flex shrink-0 flex-col items-center gap-1 px-2">
          <IconButton label="展开导航" size="sm" onClick={onToggleCollapse}>
            <PanelLeftOpen className="size-4" />
          </IconButton>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {(["workbench", "config"] as const).map((group) => (
          <div key={group} className="mb-5 last:mb-0">
            {collapsed ? null : (
              <p className="mb-1 px-2 text-[11.5px] font-medium text-faint">{GROUP_LABELS[group]}</p>
            )}
            <ul className="space-y-0.5">{NAV_ITEMS.filter((item) => item.group === group).map(renderItem)}</ul>
          </div>
        ))}
      </div>

      <div className="shrink-0 border-t border-line px-3 py-3">
        {degraded ? (
          <div
            className={cx("flex items-center gap-2 px-1", collapsed && "justify-center px-0")}
            title={CONNECTION_LABEL[state.connection]}
          >
            <LiveDot tone={CONNECTION_TONE[state.connection]} pulse={state.connection === "reconnecting"} />
            {collapsed ? null : (
              <span className="min-w-0 flex-1 truncate text-[12px] text-muted">
                {CONNECTION_LABEL[state.connection]}
              </span>
            )}
          </div>
        ) : null}

        {collapsed ? (
          <div className={cx("flex justify-center", degraded && "mt-2")}>
            <IconButton
              label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
              size="sm"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            >
              {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
            </IconButton>
          </div>
        ) : (
          <div
            role="radiogroup"
            aria-label="主题"
            className={cx(
              "grid grid-cols-2 gap-1 rounded-lg border border-line bg-canvas p-1",
              degraded && "mt-2.5",
            )}
          >
            <button
              type="button"
              role="radio"
              aria-checked={theme === "light"}
              aria-label="浅色主题"
              onClick={() => setTheme("light")}
              className={cx(
                "flint-focus inline-flex h-7 items-center justify-center gap-1.5 rounded-md text-[12px] transition-[background-color,color,box-shadow] duration-150",
                theme === "light"
                  ? "bg-subtle font-medium text-ink shadow-card ring-1 ring-line"
                  : "text-muted hover:text-ink",
              )}
            >
              <Sun className="size-3.5" />
              浅色
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={theme === "dark"}
              aria-label="深色主题"
              onClick={() => setTheme("dark")}
              className={cx(
                "flint-focus inline-flex h-7 items-center justify-center gap-1.5 rounded-md text-[12px] transition-[background-color,color,box-shadow] duration-150",
                theme === "dark"
                  ? "bg-subtle font-medium text-ink shadow-card ring-1 ring-line"
                  : "text-muted hover:text-ink",
              )}
            >
              <Moon className="size-3.5" />
              深色
            </button>
          </div>
        )}
      </div>
    </nav>
  );
}

export const NAV_SHORTCUTS = NAV_ITEMS;
