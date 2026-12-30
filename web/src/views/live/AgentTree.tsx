import { useMemo, useState } from "react";
import {
  Activity,
  Box,
  ChevronDown,
  ChevronRight,
  Compass,
  FlaskConical,
  Scale,
  Search,
  Square,
  type LucideIcon,
} from "lucide-react";
import {
  AgentStatusPill,
  Button,
  EmptyState,
  LeadStatePill,
  LiveDot,
  PanelHeader,
  Pill,
  cx,
} from "../../components/ui/primitives";
import { api } from "../../lib/api";
import { ROLE_LABELS, agentDisplayTitle, childAgents, leadNode, sortAgents } from "../../lib/derive";
import { errorMessage, scrubHostPaths } from "../../lib/errors";
import {
  agentTokenTotal,
  formatAgentRuntime,
  formatTokens,
  formatUsd,
  isAgentActive,
} from "../../lib/format";
import { compactHostPaths } from "../../lib/paths";
import { useI18n } from "../../lib/i18n";
import { useApp } from "../../lib/store";
import { useNow } from "../../lib/useNow";
import type { AgentTaskRecord, RoleName } from "../../types/domain";
import type { RunDetail } from "../../types/contract";

const ROLE_ICON: Record<RoleName, LucideIcon> = {
  lead: Compass,
  investigator: Search,
  adversary: Scale,
  provisioner: Box,
  verifier: FlaskConical,
};

const GROUP_ORDER: RoleName[] = ["investigator", "adversary", "provisioner", "verifier"];

function AgentRow({
  agent,
  selected,
  now,
  onSelect,
  onCancel,
  cancelling,
}: {
  agent: AgentTaskRecord;
  selected: boolean;
  now: number;
  onSelect: () => void;
  onCancel: () => void;
  cancelling: boolean;
}) {
  const { t } = useI18n();
  const Icon = ROLE_ICON[agent.role];
  const cancellable =
    agent.role !== "lead" && (agent.status === "running" || agent.status === "queued");
  const tokens = agentTokenTotal(agent);
  const runtime = formatAgentRuntime(agent, now);
  const metaParts: string[] = [];
  if (runtime !== "—") metaParts.push(runtime);
  if (agent.turns > 0) {
    metaParts.push(
      t(agent.turns === 1 ? "live.turnSingular" : "live.turnPlural", { count: agent.turns }),
    );
  }
  if (agent.costUsd > 0) metaParts.push(formatUsd(agent.costUsd));
  else if (tokens > 0) metaParts.push(`${formatTokens(tokens)} tok`);
  const metaLine = metaParts.join(" · ");

  return (
    <div
      className={cx(
        "rounded-lg transition-colors duration-150",
        selected ? "bg-active" : "hover:bg-hover",
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected ? "true" : undefined}
        className="flint-focus block w-full px-2.5 py-1.5 text-left"
      >
        <div className="flex items-center gap-2">
          <Icon className={cx("size-3.5 shrink-0", selected ? "text-ink" : "text-faint")} />
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">
            {compactHostPaths(agentDisplayTitle(agent))}
          </span>
          {agent.role === "lead" ? (
            <LeadStatePill state={agent.workState ?? "working"} />
          ) : (
            <AgentStatusPill status={agent.status} />
          )}
        </div>

        <div className="mt-0.5 flex items-center gap-2 pl-[22px] font-mono text-[11px] tabular-nums text-faint">
          <span className="min-w-0 flex-1 truncate" title={agent.model}>
            {metaLine || (agent.status === "cancelled" ? t("live.cancelledByLead") : agent.model || "—")}
          </span>
        </div>

        {agent.status === "failed" && agent.error ? (
          <p
            className="mt-1 line-clamp-1 pl-[22px] text-[11px] text-danger"
            title={scrubHostPaths(agent.error)}
          >
            {scrubHostPaths(agent.error)}
          </p>
        ) : null}
      </button>

      {cancellable ? (
        <div className="flex items-center justify-end px-2.5 pb-1.5">
          <Button
            size="sm"
            variant="ghost"
            icon={<Square className="size-3" />}
            loading={cancelling}
            onClick={onCancel}
          >
            {t("action.cancel")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function AgentTree({
  detail,
  selectedId,
  timelineActive,
  eventCount,
  onSelect,
}: {
  detail: RunDetail;
  selectedId: string | null;
  timelineActive: boolean;
  eventCount: number;
  onSelect: (agentId: string | null) => void;
}) {
  const { actions } = useApp();
  const { t } = useI18n();
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const lead = leadNode(detail);
  const children = sortAgents(childAgents(detail));

  const anyActive = useMemo(() => detail.agents.some((agent) => isAgentActive(agent)), [detail.agents]);
  const now = useNow(anyActive);

  const cancel = async (agent: AgentTaskRecord) => {
    setCancellingId(agent.agentId);
    try {
      await api.cancelAgent(detail.summary.runId, agent.agentId, t("live.tree.cancelReason"));
      actions.notify("warn", t("live.tree.cancelledNotice"), agentDisplayTitle(agent));
    } catch (cause) {
      actions.notify("danger", t("live.tree.cancelFailed"), errorMessage(cause));
    } finally {
      setCancellingId(null);
    }
  };

  const totalNodes = children.length + 1;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PanelHeader
        title={t("live.tree.title")}
        meta={
          <Pill tone="neutral" mono>
            {t(totalNodes === 1 ? "live.tree.nodeCountOne" : "live.tree.nodeCount", {
              count: totalNodes,
            })}
          </Pill>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        <button
          type="button"
          onClick={() => onSelect(null)}
          aria-current={timelineActive ? "true" : undefined}
          className={cx(
            "flint-focus-inset flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors duration-150",
            timelineActive ? "bg-active" : "hover:bg-hover",
          )}
        >
          <Activity className={cx("size-3.5 shrink-0", timelineActive ? "text-ink" : "text-faint")} />
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">
            {t("live.tab.timeline")}
          </span>
          <Pill tone="neutral" mono className="shrink-0">
            {eventCount}
          </Pill>
        </button>

        <div className="mt-2.5 border-t border-line pt-2.5">
          <AgentRow
            agent={lead}
            selected={selectedId === lead.agentId}
            now={now}
            onSelect={() => onSelect(lead.agentId)}
            onCancel={() => void cancel(lead)}
            cancelling={cancellingId === lead.agentId}
          />
        </div>

        {children.length === 0 ? (
          <EmptyState title={t("live.tree.noChildren")} />
        ) : (
          GROUP_ORDER.map((role) => {
            const group = children.filter((agent) => agent.role === role);
            if (group.length === 0) return null;
            const isCollapsed = collapsed[role] === true;
            const running = group.filter((agent) => isAgentActive(agent)).length;
            const failed = group.filter((agent) => agent.status === "failed").length;

            return (
              <div key={role} className="mt-2.5">
                <button
                  type="button"
                  aria-expanded={!isCollapsed}
                  onClick={() =>
                    setCollapsed((current) => ({ ...current, [role]: !current[role] }))
                  }
                  className="flint-focus-inset flex w-full items-center gap-1.5 rounded-md px-2.5 py-1 text-left transition-colors duration-150 hover:bg-hover"
                >
                  {isCollapsed ? (
                    <ChevronRight className="size-3.5 shrink-0 text-faint" />
                  ) : (
                    <ChevronDown className="size-3.5 shrink-0 text-faint" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-faint">
                    {ROLE_LABELS[role]} · {group.length}
                  </span>
                  {isCollapsed && running > 0 ? (
                    <span className="flex shrink-0 items-center gap-1 text-[11px] text-muted">
                      <LiveDot tone="info" />
                      {t("live.tree.runningCount", { count: running })}
                    </span>
                  ) : null}
                  {isCollapsed && running === 0 && failed > 0 ? (
                    <span className="shrink-0 text-[11px] text-danger">
                      {t("live.tree.failedCount", { count: failed })}
                    </span>
                  ) : null}
                </button>

                {isCollapsed ? null : (
                  <div className="space-y-0.5">
                    {group.map((agent) => (
                      <AgentRow
                        key={agent.agentId}
                        agent={agent}
                        selected={selectedId === agent.agentId}
                        now={now}
                        onSelect={() => onSelect(agent.agentId)}
                        onCancel={() => void cancel(agent)}
                        cancelling={cancellingId === agent.agentId}
                      />
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
