/**
 * Pure, React-free timeline & stream reduction helpers shared by `web/src/lib/store.tsx`
 * and directly unit-testable without DOM/React dependencies.
 */

import type { FlintEvent, FlintEventType } from "../types/domain";

export type StreamItem =
  | { id: number; kind: "text"; text: string }
  | { id: number; kind: "thinking"; text: string }
  | {
      id: number;
      kind: "tool";
      toolCallId?: string;
      toolName: string;
      argsPreview: string;
      resultPreview?: string;
      isError?: boolean;
      done: boolean;
      ts: string;
    };

export interface TimelineEntry {
  key: string;
  event: FlintEvent;
}

export const MAX_TIMELINE = 5000;
export const MAX_STREAM_ITEMS = 2000;

export const TIMELINE_SKIP = new Set<FlintEventType>([
  "agent_text_delta",
  "agent_thinking_delta",
  "agent_tool_start",
  "agent_tool_end",
  "telemetry_updated",
]);

let streamSeq = 0;

export function capStream(items: StreamItem[]): StreamItem[] {
  return items.length > MAX_STREAM_ITEMS ? items.slice(items.length - MAX_STREAM_ITEMS) : items;
}

export function appendStreamText(
  streams: Record<string, StreamItem[]>,
  agentId: string,
  kind: "text" | "thinking",
  delta: string,
): Record<string, StreamItem[]> {
  if (!delta) return streams;
  const list = streams[agentId] ?? [];
  const last = list[list.length - 1];
  if (last && last.kind === kind) {
    const merged = [...list.slice(0, -1), { ...last, text: last.text + delta }];
    return { ...streams, [agentId]: capStream(merged) };
  }
  return {
    ...streams,
    [agentId]: capStream([...list, { id: ++streamSeq, kind, text: delta }]),
  };
}

export function pushStreamTool(
  streams: Record<string, StreamItem[]>,
  agentId: string,
  toolName: string,
  argsPreview: string,
  ts: string,
  toolCallId?: string,
): Record<string, StreamItem[]> {
  const list = streams[agentId] ?? [];
  const item: StreamItem = {
    id: ++streamSeq,
    kind: "tool",
    ...(toolCallId ? { toolCallId } : {}),
    toolName,
    argsPreview,
    done: false,
    ts,
  };
  return { ...streams, [agentId]: capStream([...list, item]) };
}

export function completeStreamTool(
  streams: Record<string, StreamItem[]>,
  agentId: string,
  toolName: string,
  isError: boolean,
  resultPreview: string,
  toolCallId?: string,
): Record<string, StreamItem[]> {
  const list = streams[agentId] ?? [];
  // Prefer exact toolCallId pairing so concurrent calls to the same tool (e.g. parallel `read`) never swap outputs.
  if (toolCallId) {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const item = list[index];
      if (item && item.kind === "tool" && item.toolCallId === toolCallId && !item.done) {
        const next = [...list];
        next[index] = { ...item, done: true, isError, resultPreview };
        return { ...streams, [agentId]: next };
      }
    }
  }
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const item = list[index];
    if (
      item &&
      item.kind === "tool" &&
      item.toolName === toolName &&
      !item.done &&
      (!toolCallId || !item.toolCallId)
    ) {
      const next = [...list];
      next[index] = { ...item, done: true, isError, resultPreview };
      return { ...streams, [agentId]: next };
    }
  }
  const fallback: StreamItem = {
    id: ++streamSeq,
    kind: "tool",
    ...(toolCallId ? { toolCallId } : {}),
    toolName,
    argsPreview: "",
    resultPreview,
    isError,
    done: true,
    ts: new Date().toISOString(),
  };
  return { ...streams, [agentId]: capStream([...list, fallback]) };
}

export function mergeBackfillStreamItems(
  backfilled: StreamItem[],
  existingLive: StreamItem[],
): StreamItem[] {
  if (existingLive.length === 0) return capStream(backfilled);
  if (backfilled.length === 0) return capStream(existingLive);
  const liveCopy = [...existingLive];
  const mergedBackfill = backfilled.map((item) => {
    if (item.kind === "tool" && !item.done && item.toolCallId) {
      const liveMatchIdx = liveCopy.findIndex(
        (live) =>
          live.kind === "tool" &&
          live.done &&
          live.toolCallId === item.toolCallId &&
          live.argsPreview === "",
      );
      if (liveMatchIdx >= 0) {
        const [matched] = liveCopy.splice(liveMatchIdx, 1);
        if (matched && matched.kind === "tool") {
          return {
            ...item,
            done: true,
            isError: matched.isError,
            resultPreview: matched.resultPreview,
          };
        }
      }
    }
    return item;
  });
  return capStream([...mergedBackfill, ...liveCopy]);
}

export function appendTimeline(timeline: TimelineEntry[], event: FlintEvent): TimelineEntry[] {
  const key = `${event.runId}:${event.seq}:${event.type}`;
  if (timeline.some((entry) => entry.key === key)) return timeline;
  const next = [...timeline, { key, event }];
  return next.length > MAX_TIMELINE ? next.slice(next.length - MAX_TIMELINE) : next;
}

export interface EventStreamSlice {
  timeline: TimelineEntry[];
  streams: Record<string, StreamItem[]>;
  lastEventSeq: number;
  backfilledSeq: number;
  seenEventSeqs: Set<number>;
}

export function applyLiveStreamEvent(slice: EventStreamSlice, event: FlintEvent): EventStreamSlice | null {
  if (slice.seenEventSeqs.has(event.seq)) return null;

  const seenEventSeqs = new Set(slice.seenEventSeqs);
  seenEventSeqs.add(event.seq);
  const lastEventSeq = Math.max(slice.lastEventSeq, event.seq);
  let streams = slice.streams;

  switch (event.type) {
    case "agent_text_delta":
      streams = appendStreamText(streams, event.agentId, "text", event.delta);
      break;
    case "agent_thinking_delta":
      streams = appendStreamText(streams, event.agentId, "thinking", event.delta);
      break;
    case "agent_tool_start":
      streams = pushStreamTool(
        streams,
        event.agentId,
        event.toolName,
        event.argsPreview,
        event.ts,
        event.toolCallId,
      );
      break;
    case "agent_tool_end":
      streams = completeStreamTool(
        streams,
        event.agentId,
        event.toolName,
        event.isError,
        event.resultPreview,
        event.toolCallId,
      );
      break;
    default:
      break;
  }

  const timeline = TIMELINE_SKIP.has(event.type)
    ? slice.timeline
    : appendTimeline(slice.timeline, event);

  return {
    timeline,
    streams,
    lastEventSeq,
    backfilledSeq: slice.backfilledSeq,
    seenEventSeqs,
  };
}

export function applyBackfillEvents(
  slice: EventStreamSlice,
  events: FlintEvent[],
): EventStreamSlice {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  let maxSeq = slice.backfilledSeq;
  const unseen: FlintEvent[] = [];
  for (const ev of sorted) {
    maxSeq = Math.max(maxSeq, ev.seq);
    if (!slice.seenEventSeqs.has(ev.seq)) {
      unseen.push(ev);
    }
  }
  if (unseen.length === 0) {
    return maxSeq > slice.backfilledSeq ? { ...slice, backfilledSeq: maxSeq } : slice;
  }

  const nextSeen = new Set(slice.seenEventSeqs);
  const timelineKeys = new Set(slice.timeline.map((entry) => entry.key));
  let nextTimeline = [...slice.timeline];
  const isInitialBackfill = slice.backfilledSeq === 0;
  let streamTarget: Record<string, StreamItem[]> = isInitialBackfill ? {} : { ...slice.streams };

  for (const ev of unseen) {
    nextSeen.add(ev.seq);
    switch (ev.type) {
      case "agent_text_delta":
        streamTarget = appendStreamText(streamTarget, ev.agentId, "text", ev.delta);
        break;
      case "agent_thinking_delta":
        streamTarget = appendStreamText(streamTarget, ev.agentId, "thinking", ev.delta);
        break;
      case "agent_tool_start":
        streamTarget = pushStreamTool(
          streamTarget,
          ev.agentId,
          ev.toolName,
          ev.argsPreview,
          ev.ts,
          ev.toolCallId,
        );
        break;
      case "agent_tool_end":
        streamTarget = completeStreamTool(
          streamTarget,
          ev.agentId,
          ev.toolName,
          ev.isError,
          ev.resultPreview,
          ev.toolCallId,
        );
        break;
      default:
        break;
    }
    if (!TIMELINE_SKIP.has(ev.type)) {
      const key = `${ev.runId}:${ev.seq}:${ev.type}`;
      if (!timelineKeys.has(key)) {
        timelineKeys.add(key);
        nextTimeline.push({ key, event: ev });
      }
    }
  }

  let nextStreams = streamTarget;
  if (isInitialBackfill) {
    nextStreams = { ...slice.streams };
    for (const [agentId, bfItems] of Object.entries(streamTarget)) {
      nextStreams[agentId] = mergeBackfillStreamItems(bfItems, slice.streams[agentId] ?? []);
    }
  }

  nextTimeline.sort((a, b) => a.event.seq - b.event.seq);
  if (nextTimeline.length > MAX_TIMELINE) {
    nextTimeline = nextTimeline.slice(nextTimeline.length - MAX_TIMELINE);
  }
  return {
    timeline: nextTimeline,
    streams: nextStreams,
    lastEventSeq: slice.lastEventSeq,
    backfilledSeq: maxSeq,
    seenEventSeqs: nextSeen,
  };
}
