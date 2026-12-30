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
import { useI18n, type MessageKey } from "../lib/i18n";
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
  labelKey: MessageKey;
  icon: LucideIcon;
  shortcut: string;
  group: "workbench" | "config";
}

const NAV_ITEMS: NavItem[] = [
  { id: "overview", labelKey: "nav.overview", icon: LayoutDashboard, shortcut: "1", group: "workbench" },
  { id: "projects", labelKey: "nav.projects", icon: FolderGit, shortcut: "2", group: "workbench" },
  { id: "chat", labelKey: "nav.chat", icon: MessageSquare, shortcut: "3", group: "workbench" },
  { id: "live", labelKey: "nav.live", icon: Activity, shortcut: "4", group: "workbench" },
  { id: "findings", labelKey: "nav.findings", icon: ShieldAlert, shortcut: "5", group: "workbench" },
  { id: "providers", labelKey: "nav.providers", icon: Plug, shortcut: "6", group: "config" },
  { id: "roles", labelKey: "nav.roles", icon: Users, shortcut: "7", group: "config" },
  { id: "skills", labelKey: "nav.skills", icon: Blocks, shortcut: "8", group: "config" },
  { id: "doctor", labelKey: "nav.doctor", icon: Stethoscope, shortcut: "9", group: "config" },
];

const CONNECTION_KEY: Record<WsStatus, MessageKey> = {
  open: "conn.open",
  connecting: "conn.connecting",
  reconnecting: "conn.reconnecting",
  closed: "conn.closed",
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
  const { locale, setLocale, toggleLocale, t } = useI18n();

  const confirmedTotal = latestProjectRuns(state.runs, state.projects).reduce((total, run) => total + run.confirmedCount, 0);
  const liveRunCount = state.runs.filter(isRunLive).length;
  const degraded = state.connection === "reconnecting" || state.connection === "closed";

  const renderItem = (item: NavItem) => {
    const Icon = item.icon;
    const label = t(item.labelKey);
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
              ? t("nav.liveTooltip", { count: liveCount })
              : confirmed
                ? t("nav.findingsTooltip", { count: confirmed })
                : collapsed
                  ? t("nav.collapsedItemTooltip", { label, shortcut: item.shortcut })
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
          {collapsed ? null : <span className="min-w-0 flex-1 truncate text-left">{label}</span>}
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
      aria-label={t("nav.mainAria")}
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
          aria-label={t("nav.homeAria")}
        >
          <FlintMark className="size-6 shrink-0" />
          {collapsed ? null : (
            <span className="truncate text-[14px] font-semibold tracking-[-0.01em] text-ink">Flint</span>
          )}
        </a>
        {collapsed ? null : (
          <IconButton label={t("nav.collapse")} size="sm" className="ml-auto" onClick={onToggleCollapse}>
            <PanelLeftClose className="size-4" />
          </IconButton>
        )}
      </div>

      {collapsed ? (
        <div className="flex shrink-0 flex-col items-center gap-1 px-2">
          <IconButton label={t("nav.expand")} size="sm" onClick={onToggleCollapse}>
            <PanelLeftOpen className="size-4" />
          </IconButton>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {(["workbench", "config"] as const).map((group) => (
          <div key={group} className="mb-5 last:mb-0">
            {collapsed ? null : (
              <p className="mb-1 px-2 text-[11.5px] font-medium text-faint">
                {t(`nav.group.${group}` as const)}
              </p>
            )}
            <ul className="space-y-0.5">{NAV_ITEMS.filter((item) => item.group === group).map(renderItem)}</ul>
          </div>
        ))}
      </div>

      <div className="shrink-0 border-t border-line px-3 py-3">
        {degraded ? (
          <div
            className={cx("flex items-center gap-2 px-1", collapsed && "justify-center px-0")}
            title={t(CONNECTION_KEY[state.connection])}
          >
            <LiveDot tone={CONNECTION_TONE[state.connection]} pulse={state.connection === "reconnecting"} />
            {collapsed ? null : (
              <span className="min-w-0 flex-1 truncate text-[12px] text-muted">
                {t(CONNECTION_KEY[state.connection])}
              </span>
            )}
          </div>
        ) : null}

        {collapsed ? (
          <div className={cx("flex flex-col items-center gap-1.5", degraded && "mt-2")}>
            <IconButton label={t("lang.switchAria")} size="sm" onClick={toggleLocale}>
              <span className="font-mono text-[11px] font-semibold">{locale === "zh" ? "中" : "EN"}</span>
            </IconButton>
            <IconButton
              label={theme === "dark" ? t("theme.switchToLight") : t("theme.switchToDark")}
              size="sm"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            >
              {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
            </IconButton>
          </div>
        ) : (
          <div className={cx("space-y-2", degraded && "mt-2.5")}>
            <div
              role="radiogroup"
              aria-label={t("lang.groupAria")}
              className="grid grid-cols-2 gap-1 rounded-lg border border-line bg-canvas p-1"
            >
              <button
                type="button"
                role="radio"
                aria-checked={locale === "en"}
                onClick={() => setLocale("en")}
                className={cx(
                  "flint-focus inline-flex h-7 items-center justify-center rounded-md text-[12px] transition-[background-color,color,box-shadow] duration-150",
                  locale === "en"
                    ? "bg-subtle font-medium text-ink shadow-card ring-1 ring-line"
                    : "text-muted hover:text-ink",
                )}
              >
                EN
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={locale === "zh"}
                onClick={() => setLocale("zh")}
                className={cx(
                  "flint-focus inline-flex h-7 items-center justify-center rounded-md text-[12px] transition-[background-color,color,box-shadow] duration-150",
                  locale === "zh"
                    ? "bg-subtle font-medium text-ink shadow-card ring-1 ring-line"
                    : "text-muted hover:text-ink",
                )}
              >
                中文
              </button>
            </div>
            <div
              role="radiogroup"
              aria-label={t("theme.groupAria")}
              className="grid grid-cols-2 gap-1 rounded-lg border border-line bg-canvas p-1"
            >
              <button
                type="button"
                role="radio"
                aria-checked={theme === "light"}
                aria-label={t("theme.lightAria")}
                onClick={() => setTheme("light")}
                className={cx(
                  "flint-focus inline-flex h-7 items-center justify-center gap-1.5 rounded-md text-[12px] transition-[background-color,color,box-shadow] duration-150",
                  theme === "light"
                    ? "bg-subtle font-medium text-ink shadow-card ring-1 ring-line"
                    : "text-muted hover:text-ink",
                )}
              >
                <Sun className="size-3.5" />
                {t("theme.light")}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={theme === "dark"}
                aria-label={t("theme.darkAria")}
                onClick={() => setTheme("dark")}
                className={cx(
                  "flint-focus inline-flex h-7 items-center justify-center gap-1.5 rounded-md text-[12px] transition-[background-color,color,box-shadow] duration-150",
                  theme === "dark"
                    ? "bg-subtle font-medium text-ink shadow-card ring-1 ring-line"
                    : "text-muted hover:text-ink",
                )}
              >
                <Moon className="size-3.5" />
                {t("theme.dark")}
              </button>
            </div>
          </div>
        )}
      </div>
    </nav>
  );
}

export const NAV_SHORTCUTS = NAV_ITEMS;
