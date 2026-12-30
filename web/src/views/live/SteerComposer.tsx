import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, Loader2, Lock, Target } from "lucide-react";
import { PopoverMenu, PopoverPill, type PopoverGroup } from "../../components/ui/PopoverMenu";
import { Kbd, Pill, cx } from "../../components/ui/primitives";
import { api } from "../../lib/api";
import {
  CHILD_STATUS_LABELS,
  DELIVERED_LABELS,
  DELIVERY_HINTS,
  DELIVERY_LABELS,
  ROLE_LABELS,
  childAgents,
  isAdversary,
  leadNode,
  sortAgents,
} from "../../lib/derive";
import { errorMessage } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { useApp } from "../../lib/store";
import type { RunDetail, SteerResponse } from "../../types/contract";
import type { AgentTaskRecord, DeliveryBehavior } from "../../types/domain";

const BEHAVIORS: DeliveryBehavior[] = ["steer", "queue", "interrupt"];

interface Feedback {
  delivered: SteerResponse["delivered"];
  behavior: DeliveryBehavior;
  targetId: string;
}

export function SteerComposer({
  detail,
  focusedAgentId = null,
}: {
  detail: RunDetail;
  focusedAgentId?: string | null;
}) {
  const { actions } = useApp();
  const { locale, t } = useI18n();
  const [targetId, setTargetId] = useState<string>("");
  const [behavior, setBehavior] = useState<DeliveryBehavior>("steer");
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const targets = useMemo<AgentTaskRecord[]>(() => {
    void locale;
    const children = sortAgents(childAgents(detail)).filter(
      (agent) => agent.status === "running" || agent.status === "queued",
    );
    return [leadNode(detail), ...children];
  }, [detail, locale]);

  const target = targets.find((agent) => agent.agentId === targetId) ?? targets[0];
  const adversaryTarget = isAdversary(target);

  useEffect(() => {
    setFeedback(null);
  }, [detail.summary.runId]);

  useEffect(() => {
    if (!focusedAgentId) {
      setTargetId(targets[0]?.agentId ?? "");
      return;
    }
    const matched = targets.find((agent) => agent.agentId === focusedAgentId);
    if (matched && !isAdversary(matched)) {
      setTargetId(matched.agentId);
    } else {
      setTargetId(targets[0]?.agentId ?? "");
    }
  }, [focusedAgentId, detail.summary.runId]);

  useEffect(() => {
    if (!targets.some((agent) => agent.agentId === targetId)) {
      setTargetId(targets[0]?.agentId ?? "");
    }
  }, [targets, targetId]);

  useLayoutEffect(() => {
    const node = textareaRef.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight, 200)}px`;
  }, [message]);

  const send = async () => {
    const text = message.trim();
    if (!text || !target || adversaryTarget || sending) return;
    setSending(true);
    try {
      const response = await api.steer(detail.summary.runId, {
        targetAgentId: target.agentId,
        message: text,
        behavior,
      });
      setFeedback({
        delivered: response.delivered,
        behavior: response.behavior,
        targetId: response.targetAgentId,
      });
      setMessage("");
      actions.notify("ok", t("live.steer.deliveredTitle"), DELIVERED_LABELS[response.delivered]);
    } catch (cause) {
      actions.notify("danger", t("live.steer.failedTitle"), errorMessage(cause));
    } finally {
      setSending(false);
    }
  };

  const adversaryLockHint = t("live.steer.adversaryLockHint");

  const targetGroups: PopoverGroup[] = [
    {
      id: "targets",
      items: targets.map((agent) => {
        const lead = agent.role === "lead";
        return {
          id: agent.agentId,
          label: lead
            ? t("live.steer.leadDefault", { role: ROLE_LABELS.lead })
            : agent.title || ROLE_LABELS[agent.role],
          description: lead ? t("live.steer.leadDefaultDesc") : CHILD_STATUS_LABELS[agent.status],
          hint: isAdversary(agent) ? t("live.steer.locked") : undefined,
          selected: agent.agentId === target?.agentId,
          onSelect: () => setTargetId(agent.agentId),
        };
      }),
    },
  ];

  const feedbackTarget = targets.find((agent) => agent.agentId === feedback?.targetId);

  return (
    <div className="shrink-0 border-t border-line bg-canvas px-6 py-3">
      <div className="rounded-2xl border border-line-control bg-elevated shadow-card transition-colors duration-150 focus-within:border-line-hover">
        <textarea
          ref={textareaRef}
          aria-label={t("live.steer.inputAria")}
          rows={1}
          disabled={adversaryTarget}
          value={message}
          placeholder={
            adversaryTarget ? t("live.steer.placeholderLocked") : t("live.steer.placeholder")
          }
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void send();
          }}
          className="flint-scrollbar-none block max-h-[200px] w-full resize-none bg-transparent px-4 pt-3 pb-2 text-[13.5px] leading-relaxed text-ink outline-none placeholder:text-faint disabled:cursor-not-allowed"
        />

        <div className="flex items-center gap-1 px-2 pb-2">
          <PopoverMenu
            label={t("live.steer.selectTargetAria")}
            groups={targetGroups}
            side="top"
            align="start"
            width={300}
          >
            {({ ref, open, toggle }) => (
              <PopoverPill
                triggerRef={ref}
                open={open}
                onToggle={toggle}
                label={t("live.steer.selectTargetAria")}
                icon={<Target className="size-3.5" />}
              >
                {target ? target.title || ROLE_LABELS[target.role] : t("live.steer.selectTargetFallback")}
              </PopoverPill>
            )}
          </PopoverMenu>

          <div
            role="radiogroup"
            aria-label={t("live.steer.deliveryAria")}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-subtle p-0.5"
          >
            {BEHAVIORS.map((item) => {
              const active = !adversaryTarget && item === behavior;
              return (
                <button
                  key={item}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={adversaryTarget}
                  title={adversaryTarget ? adversaryLockHint : DELIVERY_HINTS[item]}
                  onClick={() => setBehavior(item)}
                  className={cx(
                    "flint-focus inline-flex h-7 items-center rounded-md px-2 font-mono text-[11.5px] whitespace-nowrap",
                    "transition-[background-color,color,box-shadow,opacity] duration-150",
                    "disabled:cursor-not-allowed disabled:opacity-40",
                    active ? "bg-canvas text-ink shadow-card" : "text-muted hover:text-ink",
                  )}
                >
                  {DELIVERY_LABELS[item]}
                </button>
              );
            })}
          </div>

          <span className="flex-1" />

          {feedback ? (
            <Pill tone={feedback.delivered === "queued" ? "info" : "ok"} mono className="shrink-0">
              {DELIVERED_LABELS[feedback.delivered]}
              {feedbackTarget ? ` · ${feedbackTarget.title || ROLE_LABELS[feedbackTarget.role]}` : ""}
            </Pill>
          ) : null}

          <button
            type="button"
            aria-label={t("live.steer.sendAria")}
            disabled={adversaryTarget || message.trim().length === 0 || sending}
            onClick={() => void send()}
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

      <div className="mt-2 flex items-center gap-2 text-[11.5px] text-faint">
        {adversaryTarget ? (
          <>
            <Lock className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{adversaryLockHint}</span>
          </>
        ) : (
          <>
            <span className="min-w-0 flex-1 truncate">{DELIVERY_HINTS[behavior]}</span>
            <span className="flex shrink-0 items-center gap-1">
              <Kbd>Enter</Kbd>
              <span>{t("live.steer.keySend")}</span>
              <Kbd>Shift</Kbd>
              <span>{t("live.steer.keyNewline")}</span>
            </span>
          </>
        )}
      </div>
    </div>
  );
}
