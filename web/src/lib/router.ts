import type { InboxTab } from "./derive";
import { liveRecord, t } from "./i18n";
import type { Severity } from "../types/domain";
import type { LiveCenterTab, ViewId } from "./store";

export interface ParsedRoute {
  view: ViewId;
  projectId?: string | null;
  chatId?: string | null;
  runId?: string | null;
  liveCenterTab?: LiveCenterTab;
  liveAgentId?: string | null;
  claimId?: string | null;
  inboxTab?: InboxTab;
  inboxSeverity?: Severity | "all";
  inboxQuery?: string;
  providerId?: string | null;
  skillSlug?: string | null;
}

export interface RouteStateInput {
  view: ViewId;
  activeProjectId: string | null;
  activeChatId: string | null;
  activeRunId: string | null;
  liveCenterTab: LiveCenterTab;
  liveAgentId: string | null;
  inbox: {
    tab: InboxTab;
    severity: Severity | "all";
    query: string;
    claimId: string | null;
  };
  activeProviderId: string | null;
  activeSkillSlug: string | null;
}

export const VIEW_PATHS: Record<ViewId, string> = {
  overview: "/",
  projects: "/projects",
  chat: "/chats",
  live: "/runs",
  findings: "/findings",
  providers: "/providers",
  roles: "/agents",
  skills: "/skills",
  doctor: "/doctor",
};

const VIEW_IDS: readonly ViewId[] = [
  "overview",
  "projects",
  "chat",
  "live",
  "findings",
  "providers",
  "roles",
  "skills",
  "doctor",
];

export const VIEW_TITLES: Record<ViewId, string> = liveRecord(
  (view) => t(`nav.${view}` as const),
  VIEW_IDS,
);

const VALID_INBOX_TABS = new Set<InboxTab>([
  "high",
  "confirmed",
  "env_blocked",
  "static_pass",
  "pending",
  "excluded",
]);

const VALID_SEVERITIES = new Set<Severity | "all">([
  "all",
  "critical",
  "high",
  "medium",
  "low",
]);

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function splitPath(pathname: string): string[] {
  return pathname
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(safeDecode);
}

export function parseRoute(pathname: string, search = ""): ParsedRoute {
  const segments = splitPath(pathname);
  const head = (segments[0] ?? "").toLowerCase();

  if (!head || head === "overview") {
    return { view: "overview" };
  }

  if (head === "projects") {
    return {
      view: "projects",
      projectId: segments[1] ?? null,
    };
  }

  if (head === "chats" || head === "chat") {
    return {
      view: "chat",
      chatId: segments[1] ?? null,
    };
  }

  if (head === "runs" || head === "live") {
    const runId = segments[1] ?? null;
    const sub = segments[2]?.toLowerCase();
    if (!runId) {
      return { view: "live", runId: null, liveCenterTab: "map", liveAgentId: null };
    }
    if (sub === "report") {
      return { view: "live", runId, liveCenterTab: "report", liveAgentId: null };
    }
    if (sub === "artifacts" || sub === "board") {
      return { view: "live", runId, liveCenterTab: "board", liveAgentId: null };
    }
    if (sub === "map") {
      return { view: "live", runId, liveCenterTab: "map", liveAgentId: null };
    }
    if (sub === "stream") {
      const agentId = segments[3] ?? null;
      return { view: "live", runId, liveCenterTab: "stream", liveAgentId: agentId };
    }
    return { view: "live", runId, liveCenterTab: "timeline", liveAgentId: null };
  }

  if (head === "findings") {
    const params = new URLSearchParams(search);
    const rawTab = params.get("tab") as InboxTab | null;
    const rawSeverity = params.get("severity") as (Severity | "all") | null;
    const rawQuery = params.get("q") ?? "";
    return {
      view: "findings",
      runId: segments[1] ?? null,
      claimId: segments[2] ?? null,
      inboxTab: rawTab && VALID_INBOX_TABS.has(rawTab) ? rawTab : "high",
      inboxSeverity: rawSeverity && VALID_SEVERITIES.has(rawSeverity) ? rawSeverity : "all",
      inboxQuery: rawQuery,
    };
  }

  if (head === "providers") {
    return {
      view: "providers",
      providerId: segments[1] ?? null,
    };
  }

  if (head === "agents" || head === "roles") {
    return { view: "roles" };
  }

  if (head === "skills") {
    return {
      view: "skills",
      skillSlug: segments[1] ?? null,
    };
  }

  if (head === "doctor") {
    return { view: "doctor" };
  }

  return { view: "overview" };
}

export function buildRoute(state: RouteStateInput): string {
  switch (state.view) {
    case "overview":
      return "/";

    case "projects":
      return state.activeProjectId
        ? `/projects/${encodeURIComponent(state.activeProjectId)}`
        : "/projects";

    case "chat":
      return state.activeChatId
        ? `/chats/${encodeURIComponent(state.activeChatId)}`
        : "/chats";

    case "live": {
      if (!state.activeRunId) return "/runs";
      const runSeg = encodeURIComponent(state.activeRunId);
      if (state.liveCenterTab === "report") return `/runs/${runSeg}/report`;
      if (state.liveCenterTab === "board") return `/runs/${runSeg}/artifacts`;
      if (state.liveCenterTab === "map") return `/runs/${runSeg}/map`;
      if (state.liveCenterTab === "stream") {
        return state.liveAgentId
          ? `/runs/${runSeg}/stream/${encodeURIComponent(state.liveAgentId)}`
          : `/runs/${runSeg}/stream`;
      }
      return `/runs/${runSeg}`;
    }

    case "findings": {
      let path = "/findings";
      if (state.activeRunId) {
        path += `/${encodeURIComponent(state.activeRunId)}`;
        if (state.inbox.claimId) {
          path += `/${encodeURIComponent(state.inbox.claimId)}`;
        }
      }
      const params = new URLSearchParams();
      if (state.inbox.tab !== "high") params.set("tab", state.inbox.tab);
      if (state.inbox.severity !== "all") params.set("severity", state.inbox.severity);
      if (state.inbox.query.trim()) params.set("q", state.inbox.query.trim());
      const qs = params.toString();
      return qs ? `${path}?${qs}` : path;
    }

    case "providers":
      return state.activeProviderId
        ? `/providers/${encodeURIComponent(state.activeProviderId)}`
        : "/providers";

    case "roles":
      return "/agents";

    case "skills":
      return state.activeSkillSlug
        ? `/skills/${encodeURIComponent(state.activeSkillSlug)}`
        : "/skills";

    case "doctor":
      return "/doctor";
  }
}

export function routeTitle(view: ViewId): string {
  return `${VIEW_TITLES[view]} · Flint`;
}
