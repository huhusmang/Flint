import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Box, Compass, FlaskConical, Maximize2, Minus, Plus, Scale, Search, type LucideIcon } from "lucide-react";
import { LiveDot, Pill, SeverityDot, cx, type Tone } from "../../components/ui/primitives";
import {
  ADVERSARY_VERDICT_LABELS,
  LEAD_STATE_LABELS,
  ROLE_LABELS,
  VERIFICATION_LABELS,
  agentDisplayTitle,
  claimStatusLabel,
  evidenceTier,
  isRunLive,
  leadNode,
  type EvidenceTier,
} from "../../lib/derive";
import { formatAgentRuntime, isAgentActive } from "../../lib/format";
import { t, useI18n } from "../../lib/i18n";
import { compactHostPaths } from "../../lib/paths";
import { useNow } from "../../lib/useNow";
import type { RunDetail } from "../../types/contract";
import type {
  AdversaryVerdict,
  AgentTaskRecord,
  ClaimRecord,
  LeadWorkState,
  RoleName,
  VerificationVerdict,
} from "../../types/domain";

const NODE_W = 224;
const NODE_H = 54;
const ROW_GAP = 10;
const COL_GAP = 84;
const PADDING = 28;
const HEADER_H = 30;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 2;

type ColumnId = "lead" | "investigator" | "claim" | "adversary" | "provisioner" | "verifier";

const COLUMN_IDS: readonly ColumnId[] = [
  "lead",
  "investigator",
  "claim",
  "adversary",
  "provisioner",
  "verifier",
];

const ROLE_ICON: Record<RoleName, LucideIcon> = {
  lead: Compass,
  investigator: Search,
  adversary: Scale,
  provisioner: Box,
  verifier: FlaskConical,
};

const TIER_TONE: Record<EvidenceTier, Tone> = {
  confirmed: "ok",
  env_blocked: "warn",
  static_pass: "neutral",
  pending: "neutral",
  excluded: "danger",
};

const VERDICT_TONE: Record<AdversaryVerdict, Tone> = {
  PASS: "ok",
  REJECT: "danger",
  NEED_EVIDENCE: "warn",
};

const VERIFICATION_TONE: Record<VerificationVerdict, Tone> = {
  CONFIRMED: "ok",
  REFUTED: "danger",
  ENV_BLOCKED: "warn",
};

const LEAD_TONE: Record<LeadWorkState, Tone> = {
  idle: "neutral",
  working: "info",
  waiting_for_children: "info",
  completed: "ok",
  failed: "danger",
  aborted: "warn",
};

interface MapNode {
  id: string;
  column: number;
  row: number;
  x: number;
  y: number;
  agent?: AgentTaskRecord;
  claim?: ClaimRecord;
}

interface MapEdge {
  id: string;
  from: string;
  to: string;
}

interface MapGraph {
  nodes: MapNode[];
  edges: MapEdge[];
  columns: Array<{ id: ColumnId; label: string; x: number; count: number }>;
  width: number;
  height: number;
}

const agentNodeId = (agent: AgentTaskRecord): string => `agent:${agent.agentId}`;
const claimNodeId = (claim: ClaimRecord): string => `claim:${claim.id}`;

function byCreated(a: AgentTaskRecord, b: AgentTaskRecord): number {
  return a.createdAt.localeCompare(b.createdAt) || a.agentId.localeCompare(b.agentId);
}

/** Layered L→R causal DAG: lead → investigator → claim → adversary / verifier. */
function buildGraph(detail: RunDetail, hideCancelled: boolean, translate: typeof t = t): MapGraph {
  const lead = leadNode(detail);
  const children = detail.agents.filter(
    (agent) => agent.role !== "lead" && !(hideCancelled && agent.status === "cancelled"),
  );

  const investigators = children.filter((agent) => agent.role === "investigator").sort(byCreated);
  const investigatorRank = new Map(investigators.map((agent, index) => [agent.agentId, index]));

  const claims = [...detail.claims].sort((a, b) => {
    const rank = (investigatorRank.get(a.authorId) ?? Number.MAX_SAFE_INTEGER) -
      (investigatorRank.get(b.authorId) ?? Number.MAX_SAFE_INTEGER);
    return rank !== 0 ? rank : a.id.localeCompare(b.id);
  });
  const claimRank = new Map(claims.map((claim, index) => [claim.id, index]));

  const byClaim = (a: AgentTaskRecord, b: AgentTaskRecord): number => {
    const rank = (claimRank.get(a.claimId ?? "") ?? Number.MAX_SAFE_INTEGER) -
      (claimRank.get(b.claimId ?? "") ?? Number.MAX_SAFE_INTEGER);
    return rank !== 0 ? rank : byCreated(a, b);
  };

  const adversaries = children.filter((agent) => agent.role === "adversary").sort(byClaim);
  const provisioners = children.filter((agent) => agent.role === "provisioner").sort(byCreated);
  const verifiers = children.filter((agent) => agent.role === "verifier").sort(byClaim);

  const grouped: Record<ColumnId, Array<{ agent?: AgentTaskRecord; claim?: ClaimRecord }>> = {
    lead: [{ agent: lead }],
    investigator: investigators.map((agent) => ({ agent })),
    claim: claims.map((claim) => ({ claim })),
    adversary: adversaries.map((agent) => ({ agent })),
    provisioner: provisioners.map((agent) => ({ agent })),
    verifier: verifiers.map((agent) => ({ agent })),
  };

  const activeColumns = COLUMN_IDS.filter((id) => grouped[id].length > 0);
  const maxRows = Math.max(1, ...activeColumns.map((id) => grouped[id].length));

  const nodes: MapNode[] = [];
  const columns: MapGraph["columns"] = [];

  activeColumns.forEach((columnId, columnIndex) => {
    const entries = grouped[columnId];
    const x = PADDING + columnIndex * (NODE_W + COL_GAP);
    const offset = (maxRows - entries.length) / 2;
    const label = columnId === "claim" ? translate("live.board.tab.claims") : ROLE_LABELS[columnId];
    columns.push({ id: columnId, label, x, count: entries.length });
    entries.forEach((entry, row) => {
      nodes.push({
        id: entry.agent ? agentNodeId(entry.agent) : claimNodeId(entry.claim as ClaimRecord),
        column: columnIndex,
        row,
        x,
        y: PADDING + HEADER_H + (offset + row) * (NODE_H + ROW_GAP),
        agent: entry.agent,
        claim: entry.claim,
      });
    });
  });

  const present = new Set(nodes.map((node) => node.id));
  const edges: MapEdge[] = [];
  const link = (from: string, to: string) => {
    if (!present.has(from) || !present.has(to)) return;
    const id = `${from}->${to}`;
    if (edges.some((edge) => edge.id === id)) return;
    edges.push({ id, from, to });
  };

  const leadId = agentNodeId(lead);
  for (const agent of investigators) link(leadId, agentNodeId(agent));
  for (const agent of provisioners) link(leadId, agentNodeId(agent));
  for (const claim of claims) {
    link(
      investigatorRank.has(claim.authorId) ? `agent:${claim.authorId}` : leadId,
      claimNodeId(claim),
    );
  }
  for (const agent of [...adversaries, ...verifiers]) {
    link(agent.claimId && present.has(`claim:${agent.claimId}`) ? `claim:${agent.claimId}` : leadId, agentNodeId(agent));
  }

  return {
    nodes,
    edges,
    columns,
    width: PADDING * 2 + activeColumns.length * NODE_W + Math.max(0, activeColumns.length - 1) * COL_GAP,
    height: PADDING * 2 + HEADER_H + maxRows * (NODE_H + ROW_GAP) - ROW_GAP,
  };
}

function edgePath(from: MapNode, to: MapNode): string {
  const x1 = from.x + NODE_W;
  const y1 = from.y + NODE_H / 2;
  const x2 = to.x;
  const y2 = to.y + NODE_H / 2;
  const dx = Math.max(24, (x2 - x1) * 0.45);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

function AgentNodeBody({ agent, now }: { agent: AgentTaskRecord; now: number }) {
  const { t: translate } = useI18n();
  const Icon = ROLE_ICON[agent.role];
  return (
    <>
      <div className="flex items-center gap-1.5">
        <Icon className="size-3.5 shrink-0 text-faint" />
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">
          {compactHostPaths(agentDisplayTitle(agent))}
        </span>
      </div>
      <div className="mt-1 flex items-center gap-1.5 font-mono text-[11px] tabular-nums text-faint">
        <span className="truncate">{formatAgentRuntime(agent, now)}</span>
        <span aria-hidden="true">·</span>
        <span>
          {translate(agent.turns === 1 ? "live.turnSingular" : "live.turnPlural", {
            count: agent.turns,
          })}
        </span>
      </div>
    </>
  );
}

function AgentOutcomePill({
  agent,
  outcome,
}: {
  agent: AgentTaskRecord;
  outcome: { verdict?: AdversaryVerdict; verification?: VerificationVerdict } | undefined;
}) {
  const { t: translate } = useI18n();
  if (agent.role === "lead") {
    const state = agent.workState ?? "working";
    return (
      <Pill tone={LEAD_TONE[state]} className="shrink-0">
        {LEAD_STATE_LABELS[state]}
      </Pill>
    );
  }
  if (agent.status === "cancelled") {
    return (
      <Pill tone="neutral" className="shrink-0">
        {translate("childStatus.cancelled")}
      </Pill>
    );
  }
  if (agent.status === "failed") {
    return (
      <Pill tone="danger" className="shrink-0">
        {translate("childStatus.failed")}
      </Pill>
    );
  }
  if (outcome?.verdict) {
    return (
      <Pill tone={VERDICT_TONE[outcome.verdict]} className="shrink-0">
        {ADVERSARY_VERDICT_LABELS[outcome.verdict]}
      </Pill>
    );
  }
  if (outcome?.verification) {
    return (
      <Pill tone={VERIFICATION_TONE[outcome.verification]} className="shrink-0">
        {VERIFICATION_LABELS[outcome.verification]}
      </Pill>
    );
  }
  if (agent.status === "running") {
    return (
      <Pill tone="info" className="shrink-0">
        <LiveDot tone="info" />
        {translate("childStatus.running")}
      </Pill>
    );
  }
  if (agent.status === "queued") {
    return (
      <Pill tone="neutral" className="shrink-0">
        {translate("format.queued")}
      </Pill>
    );
  }
  if (agent.status === "completed") {
    return (
      <Pill tone="ok" className="shrink-0">
        {translate("leadState.completed")}
      </Pill>
    );
  }
  return null;
}

export function ExecutionMap({
  detail,
  selectedAgentId,
  onSelectAgent,
  onOpenClaim,
}: {
  detail: RunDetail;
  selectedAgentId: string | null;
  onSelectAgent: (agentId: string) => void;
  onOpenClaim: (claimId: string) => void;
}) {
  const { t: translate } = useI18n();
  const [hideCancelled, setHideCancelled] = useState(false);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [transform, setTransform] = useState({ x: 0, y: 0, k: 1 });
  const containerRef = useRef<HTMLDivElement>(null);
  const transformRef = useRef(transform);
  transformRef.current = transform;
  const fittedRunRef = useRef<string | null>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(
    null,
  );

  const graph = useMemo(() => buildGraph(detail, hideCancelled, translate), [detail, hideCancelled, translate]);
  const nodeById = useMemo(() => new Map(graph.nodes.map((node) => [node.id, node])), [graph.nodes]);

  const verdictByAgent = useMemo(() => {
    const map = new Map<string, { verdict?: AdversaryVerdict; verification?: VerificationVerdict }>();
    for (const claim of detail.claims) {
      if (claim.adversaryVerdict) {
        map.set(claim.adversaryVerdict.agentId, { verdict: claim.adversaryVerdict.verdict });
      }
      if (claim.verification) {
        map.set(claim.verification.agentId, { verification: claim.verification.verdict });
      }
    }
    return map;
  }, [detail.claims]);

  const anyActive = useMemo(() => detail.agents.some((agent) => isAgentActive(agent)), [detail.agents]);
  const now = useNow(anyActive);

  const chain = useMemo(() => {
    if (!hoverId) return null;
    const forward = new Map<string, MapEdge[]>();
    const backward = new Map<string, MapEdge[]>();
    for (const edge of graph.edges) {
      forward.set(edge.from, [...(forward.get(edge.from) ?? []), edge]);
      backward.set(edge.to, [...(backward.get(edge.to) ?? []), edge]);
    }
    const nodeIds = new Set<string>([hoverId]);
    const edgeIds = new Set<string>();
    const walk = (start: string, adjacency: Map<string, MapEdge[]>, pick: (edge: MapEdge) => string) => {
      const queue = [start];
      while (queue.length > 0) {
        const current = queue.shift() as string;
        for (const edge of adjacency.get(current) ?? []) {
          edgeIds.add(edge.id);
          const next = pick(edge);
          if (nodeIds.has(next)) continue;
          nodeIds.add(next);
          queue.push(next);
        }
      }
    };
    walk(hoverId, backward, (edge) => edge.from);
    walk(hoverId, forward, (edge) => edge.to);
    return { nodeIds, edgeIds };
  }, [hoverId, graph.edges]);

  const clampZoom = (value: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));

  const zoomAt = useCallback((nextK: number, clientX: number, clientY: number) => {
    const element = containerRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const current = transformRef.current;
    const k = clampZoom(nextK);
    const ratio = k / current.k;
    setTransform({
      k,
      x: px - (px - current.x) * ratio,
      y: py - (py - current.y) * ratio,
    });
  }, []);

  const fit = useCallback(() => {
    const element = containerRef.current;
    if (!element) return;
    const vw = element.clientWidth;
    const vh = element.clientHeight;
    if (vw === 0 || vh === 0) return;
    const k = Math.min(vw / graph.width, vh / graph.height, 1);
    setTransform({
      k,
      x: (vw - graph.width * k) / 2,
      y: (vh - graph.height * k) / 2,
    });
  }, [graph.width, graph.height]);

  useEffect(() => {
    if (graph.nodes.length === 0) return;
    if (fittedRunRef.current === detail.summary.runId) return;
    fittedRunRef.current = detail.summary.runId;
    fit();
  }, [detail.summary.runId, graph.nodes.length, fit]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = Math.exp(-event.deltaY * 0.0015);
      zoomAt(transformRef.current.k * factor, event.clientX, event.clientY);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  const zoomBy = (factor: number) => {
    const element = containerRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    zoomAt(transform.k * factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest("[data-map-node]")) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: transform.x,
      originY: transform.y,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setTransform((current) => ({
      ...current,
      x: drag.originX + (event.clientX - drag.startX),
      y: drag.originY + (event.clientY - drag.startY),
    }));
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const zoomTo100 = () => {
    const element = containerRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    zoomAt(1, rect.left + rect.width / 2, rect.top + rect.height / 2);
  };

  const cancelledCount = useMemo(
    () => detail.agents.filter((agent) => agent.role !== "lead" && agent.status === "cancelled").length,
    [detail.agents],
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-3 border-b border-line px-4 py-2">
        <div role="group" aria-label={translate("live.map.filterAria")} className="flex items-center gap-1 rounded-full bg-subtle p-0.5">
          <button
            type="button"
            aria-pressed={!hideCancelled}
            onClick={() => setHideCancelled(false)}
            className={cx(
              "flint-focus h-6 rounded-full px-2 text-[12px] whitespace-nowrap transition-[background-color,color] duration-150",
              !hideCancelled ? "bg-elevated font-medium text-ink ring-1 ring-line" : "text-muted hover:text-ink",
            )}
          >
            {translate("live.map.filterAll")}
          </button>
          <button
            type="button"
            aria-pressed={hideCancelled}
            onClick={() => setHideCancelled(true)}
            className={cx(
              "flint-focus h-6 rounded-full px-2 text-[12px] whitespace-nowrap transition-[background-color,color] duration-150",
              hideCancelled ? "bg-elevated font-medium text-ink ring-1 ring-line" : "text-muted hover:text-ink",
            )}
          >
            {cancelledCount > 0
              ? translate("live.map.hideCancelledCount", { count: cancelledCount })
              : translate("live.map.hideCancelled")}
          </button>
        </div>

        <span className="flex-1" />

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label={translate("live.map.zoomOut")}
            onClick={() => zoomBy(1 / 1.2)}
            className="flint-focus flex size-7 items-center justify-center rounded-md text-muted transition-colors duration-150 hover:bg-hover hover:text-ink"
          >
            <Minus className="size-3.5" />
          </button>
          <span className="w-11 text-center font-mono text-[11.5px] tabular-nums text-muted">
            {Math.round(transform.k * 100)}%
          </span>
          <button
            type="button"
            aria-label={translate("live.map.zoomIn")}
            onClick={() => zoomBy(1.2)}
            className="flint-focus flex size-7 items-center justify-center rounded-md text-muted transition-colors duration-150 hover:bg-hover hover:text-ink"
          >
            <Plus className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={fit}
            className="flint-focus inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12px] text-muted transition-colors duration-150 hover:bg-hover hover:text-ink"
          >
            <Maximize2 className="size-3.5" />
            {translate("live.map.fitToView")}
          </button>
          <button
            type="button"
            onClick={zoomTo100}
            className="flint-focus inline-flex h-7 items-center rounded-md px-2 text-[12px] text-muted transition-colors duration-150 hover:bg-hover hover:text-ink"
          >
            100%
          </button>
        </div>
      </div>

      <div
        ref={containerRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        className="relative min-h-0 flex-1 cursor-grab overflow-hidden bg-canvas active:cursor-grabbing"
      >
        <div
          style={{
            transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.k})`,
            transformOrigin: "0 0",
            width: graph.width,
            height: graph.height,
          }}
          className="relative"
        >
          <svg
            aria-hidden="true"
            width={graph.width}
            height={graph.height}
            className="pointer-events-none absolute inset-0 overflow-visible"
          >
            {graph.edges.map((edge) => {
              const from = nodeById.get(edge.from);
              const to = nodeById.get(edge.to);
              if (!from || !to) return null;
              const active = chain ? chain.edgeIds.has(edge.id) : false;
              return (
                <path
                  key={edge.id}
                  d={edgePath(from, to)}
                  fill="none"
                  strokeWidth={active ? 1.5 : 1}
                  style={{
                    stroke: active ? "var(--flint-ink)" : "var(--flint-line-control)",
                    opacity: chain && !active ? 0.2 : 1,
                  }}
                />
              );
            })}
          </svg>

          {graph.columns.map((column) => (
            <div
              key={column.id}
              style={{ left: column.x, top: PADDING, width: NODE_W }}
              className="absolute flex h-6 items-center gap-1.5 px-0.5 text-[11.5px] text-faint"
            >
              <span className="truncate">{column.label}</span>
              <span className="font-mono text-[11px] tabular-nums">{column.count}</span>
            </div>
          ))}

          {graph.nodes.map((node) => {
            const dimmed = chain !== null && !chain.nodeIds.has(node.id);
            const selected = node.agent ? node.agent.agentId === selectedAgentId : false;
            const outcome = node.agent ? verdictByAgent.get(node.agent.agentId) : undefined;

            return (
              <button
                key={node.id}
                type="button"
                data-map-node="true"
                style={{ left: node.x, top: node.y, width: NODE_W, height: NODE_H }}
                onMouseEnter={() => setHoverId(node.id)}
                onMouseLeave={() => setHoverId((current) => (current === node.id ? null : current))}
                onFocus={() => setHoverId(node.id)}
                onBlur={() => setHoverId((current) => (current === node.id ? null : current))}
                onClick={() => {
                  if (node.agent) onSelectAgent(node.agent.agentId);
                  else if (node.claim) onOpenClaim(node.claim.id);
                }}
                className={cx(
                  "flint-focus absolute flex flex-col justify-center overflow-hidden rounded-lg border px-2.5 text-left",
                  "transition-[opacity,background-color,border-color] duration-150",
                  selected ? "border-line-hover bg-active" : "border-line bg-elevated hover:bg-hover",
                  dimmed && "opacity-30",
                )}
              >
                {node.claim ? (
                  <>
                    <div className="flex items-center gap-1.5">
                      <SeverityDot severity={node.claim.severity} />
                      <span className="font-mono text-[11.5px] text-muted">{node.claim.id}</span>
                      <Pill
                        tone={node.claim.status === "duplicate" ? "neutral" : TIER_TONE[evidenceTier(node.claim)]}
                        className="ml-auto shrink-0"
                      >
                        {claimStatusLabel(node.claim, isRunLive(detail.summary))}
                      </Pill>
                    </div>
                    <p
                      className={cx(
                        "mt-1 truncate text-[12px]",
                        node.claim.status === "duplicate" ? "text-muted line-through" : "text-ink",
                      )}
                    >
                      {compactHostPaths(node.claim.title)}
                    </p>
                  </>
                ) : node.agent ? (
                  <div className="flex items-center gap-1.5">
                    <div className="min-w-0 flex-1">
                      <AgentNodeBody agent={node.agent} now={now} />
                    </div>
                    <AgentOutcomePill agent={node.agent} outcome={outcome} />
                  </div>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
