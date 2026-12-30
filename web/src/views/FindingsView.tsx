import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowUp,
  ChevronRight,
  Filter,
  FlaskConical,
  FolderGit,
  Loader2,
  MessageSquare,
  RefreshCw,
  Scale,
  Search,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { AnchorChip } from "../components/AnchorChip";
import { CodeBlock } from "../components/CodeBlock";
import { MarkdownView } from "../components/MarkdownView";
import { SideChatDrawer } from "../components/SideChatDrawer";
import { Drawer } from "../components/ui/Drawer";
import { PageHeader } from "../components/ui/PageHeader";
import { PopoverMenu, PopoverPill, type PopoverGroup } from "../components/ui/PopoverMenu";
import {
  AdversaryVerdictPill,
  Button,
  CopyButton,
  EmptyState,
  ErrorNotice,
  Input,
  LeadStatePill,
  Pill,
  SeverityDot,
  SeverityPill,
  Skeleton,
  Tabs,
  VerificationPill,
  cx,
  type Tone,
} from "../components/ui/primitives";
import { api } from "../lib/api";
import { parseAnchor } from "../lib/anchors";
import {
  ATTACKER_CLASS_LABELS,
  INBOX_TABS,
  ROLE_LABELS,
  SEVERITY_LABELS,
  SEVERITY_ORDER,
  VERIFICATION_LABELS,
  VERIFICATION_PROOF_MODE_LABELS,
  VERIFICATION_TIER_LABELS,
  claimKey,
  claimStatusLabel,
  evidenceTier,
  findClaim,
  isLocalReproduced,
  isRunLive,
  matchesInboxTab,
  relativeToAudit,
  sortClaims,
  type EvidenceTier,
} from "../lib/derive";
import { errorMessage } from "../lib/errors";
import { formatDateTime, formatRelative, shortId } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { compactHostPaths } from "../lib/paths";
import { runProjectName } from "../lib/projectDisplay";
import { buildRunPopoverGroups } from "../lib/runMenu";
import { useApp } from "../lib/store";
import { useBlackboardFile } from "../lib/useBlackboardFile";
import { useMediaQuery } from "../lib/useMediaQuery";
import type { RunDetail } from "../types/contract";
import type { ClaimRecord, VerificationRecord } from "../types/domain";

const TIER_TONE: Record<EvidenceTier, Tone> = {
  confirmed: "ok",
  env_blocked: "warn",
  static_pass: "neutral",
  pending: "neutral",
  excluded: "danger",
};

const TIER_DOT: Record<EvidenceTier, string> = {
  confirmed: "bg-ok",
  env_blocked: "bg-warn",
  static_pass: "bg-faint",
  pending: "bg-faint",
  excluded: "bg-danger",
};

const ANCHOR_PREVIEW = 5;

function claimTierTone(claim: ClaimRecord): Tone {
  if (claim.status === "duplicate") return "neutral";
  if (isLocalReproduced(claim)) return "info";
  return TIER_TONE[evidenceTier(claim)];
}

function TierStatusPill({ claim, runLive }: { claim: ClaimRecord; runLive: boolean }) {
  useI18n();
  const tier = evidenceTier(claim);
  const tone = claimTierTone(claim);
  const dot =
    claim.status === "duplicate"
      ? "bg-faint"
      : isLocalReproduced(claim)
        ? "bg-info"
        : TIER_DOT[tier];
  return (
    <Pill tone={tone}>
      <span aria-hidden="true" className={cx("size-1.5 shrink-0 rounded-full", dot)} />
      {claimStatusLabel(claim, runLive)}
    </Pill>
  );
}

/**
 * Claims are authored as `# [SEVERITY: …] <title>`; the drawer already shows the
 * title, so a leading heading that repeats it is dropped to start reading at the
 * substance. Anything that is not a duplicate is left untouched.
 */
function stripLeadingDuplicateHeading(content: string, title: string): string {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  let index = 0;
  while (index < lines.length && !(lines[index] ?? "").trim()) index += 1;

  const first = lines[index];
  if (first === undefined) return content;

  const heading = /^#{1,6}\s+(.*)$/.exec(first.trim());
  if (!heading) return content;

  const text = (heading[1] ?? "")
    .trim()
    .replace(/^\[SEVERITY:\s*[^\]]+\]\s*/i, "")
    .trim();
  const target = title.trim();
  if (!text || !target) return content;

  const duplicate =
    text.toLowerCase() === target.toLowerCase() ||
    text.toLowerCase().startsWith(target.toLowerCase()) ||
    target.toLowerCase().startsWith(text.toLowerCase());
  if (!duplicate) return content;

  return lines.slice(index + 1).join("\n").replace(/^\n+/, "");
}

function FileBody({ runId, relPath }: { runId: string; relPath: string }) {
  const { t } = useI18n();
  const { content, loading, error } = useBlackboardFile(runId, relPath);
  const isMarkdown = /\.mdx?$/i.test(relPath);

  if (loading) {
    return (
      <div className="space-y-2 py-2">
        <Skeleton className="h-3 w-2/3" />
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-4/5" />
      </div>
    );
  }
  if (error) {
    return <p className="py-2 text-[12px] leading-relaxed text-danger">{t("findings.readFailed", { error })}</p>;
  }
  if (content === null) return null;
  const safe = compactHostPaths(content);
  return isMarkdown ? (
    <div className="py-2">
      <MarkdownView content={safe} />
    </div>
  ) : (
    <div className="py-2">
      <CodeBlock code={safe} language={relPath.split(".").pop()} maxHeightClass="max-h-[420px]" />
    </div>
  );
}

function FileSection({
  runId,
  path,
  auditDir,
  label,
  defaultOpen = false,
}: {
  runId: string;
  path: string | undefined;
  auditDir: string;
  label: string;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const relPath = relativeToAudit(path, auditDir);
  if (!relPath) return null;

  return (
    <div className="overflow-hidden rounded-lg border border-line bg-elevated">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="flint-focus-inset flex w-full items-center justify-between gap-3 px-3 py-2 text-left transition-colors duration-150 hover:bg-hover"
      >
        <span className="min-w-0">
          <span className="block text-[13px] text-ink">{label}</span>
          <span className="mt-0.5 block truncate font-mono text-[11px] text-faint" title={relPath}>
            {relPath}
          </span>
        </span>
        <ChevronRight
          className={cx(
            "size-3.5 shrink-0 text-faint transition-transform duration-150",
            open && "rotate-90",
          )}
        />
      </button>
      {open ? (
        <div className="border-t border-line px-3 py-2">
          <FileBody runId={runId} relPath={relPath} />
        </div>
      ) : null}
    </div>
  );
}

function AnchorStrip({ anchors }: { anchors: string[] }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  if (anchors.length === 0) return null;

  const shown = expanded ? anchors : anchors.slice(0, ANCHOR_PREVIEW);
  const rest = anchors.length - ANCHOR_PREVIEW;

  return (
    <div className="mt-4 flex flex-wrap items-center gap-1">
      {shown.map((anchor) => {
        const parsed = parseAnchor(anchor);
        return parsed ? (
          <AnchorChip key={anchor} path={parsed.path} line={parsed.line} endLine={parsed.endLine} />
        ) : (
          <span
            key={anchor}
            className="inline-flex max-w-full items-center rounded-md bg-hover px-1.5 py-0.5 font-mono text-[11.5px] leading-none text-faint"
          >
            <span className="truncate">{anchor}</span>
          </span>
        );
      })}
      {rest > 0 ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          className="flint-focus rounded-md px-1.5 py-0.5 font-mono text-[11.5px] leading-none text-muted transition-colors duration-150 hover:bg-hover hover:text-ink"
        >
          {expanded ? t("findings.collapse") : t("findings.moreCount", { count: rest })}
        </button>
      ) : null}
    </div>
  );
}

function RailSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-t border-line py-4 first:border-t-0 first:pt-0 last:pb-0">
      <h3 className="mb-2.5 text-[12.5px] font-medium text-muted">{title}</h3>
      <div className="space-y-2.5">{children}</div>
    </section>
  );
}

const ANCHOR_SEARCH_THRESHOLD = 8;

/** Every cited `file:line` stays scannable: filterable, and expandable past the preview. */
function AnchorRail({ anchors }: { anchors: string[] }) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);

  const needle = query.trim().toLowerCase();
  const matched = useMemo(
    () => (needle ? anchors.filter((anchor) => anchor.toLowerCase().includes(needle)) : anchors),
    [anchors, needle],
  );
  const collapsible = matched.length > ANCHOR_PREVIEW;
  const shown = expanded || needle ? matched : matched.slice(0, ANCHOR_PREVIEW);

  if (anchors.length === 0) return <p className="text-[12.5px] text-faint">{t("findings.noAnchors")}</p>;

  return (
    <div>
      {anchors.length > ANCHOR_SEARCH_THRESHOLD ? (
        <div className="relative mb-2">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-faint" />
          <Input
            aria-label={t("findings.filterAnchorsAria")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("findings.filterAnchorsPlaceholder")}
            className="h-7 pl-7 text-[12px]"
          />
        </div>
      ) : null}

      {matched.length === 0 ? (
        <p className="text-[12px] text-faint">{t("findings.noMatchingAnchors")}</p>
      ) : (
        <ul
          className={cx(
            "flex flex-col items-start gap-1",
            (expanded || needle) && "max-h-[320px] overflow-y-auto",
          )}
        >
          {shown.map((anchor) => {
            const parsed = parseAnchor(anchor);
            return (
              <li key={anchor} className="max-w-full">
                {parsed ? (
                  <AnchorChip path={parsed.path} line={parsed.line} endLine={parsed.endLine} />
                ) : (
                  <span className="inline-flex max-w-full items-center rounded-md bg-hover px-1.5 py-0.5 font-mono text-[11.5px] leading-none text-faint">
                    <span className="truncate">{anchor}</span>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {collapsible && !needle ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          className="flint-focus mt-1.5 text-[11.5px] text-faint transition-colors duration-150 hover:text-ink"
        >
          {expanded ? t("findings.collapse") : t("findings.expandAllAnchors", { count: matched.length })}
        </button>
      ) : null}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-8 border-t border-line pt-6">
      <h3 className="mb-3 text-[15px] font-semibold tracking-[-0.01em] text-ink">{title}</h3>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

function ConfirmedProof({
  runId,
  auditDir,
  verification,
}: {
  runId: string;
  auditDir: string;
  verification: VerificationRecord;
}) {
  const { t } = useI18n();
  const isRealService = verification.proofMode === "real_service";
  const isLocal =
    verification.proofMode === "direct_import" || verification.proofMode === "extracted_harness";
  const isAfterLocalFixes = verification.sourceBasis === "after_local_fixes";
  const replay =
    verification.replayPassed === undefined
      ? t("findings.replay.unknown")
      : verification.replayPassed
        ? t("findings.replay.passed")
        : t("findings.replay.failed");

  return (
    <>
      <div
        className={cx(
          "flex items-start gap-2.5 rounded-lg px-3 py-2.5",
          isLocal ? "border border-line bg-subtle" : "bg-ok-tint",
        )}
      >
        <ShieldCheck className={cx("mt-0.5 size-4 shrink-0", isLocal ? "text-info" : "text-ok")} />
        <div className="min-w-0">
          <p className={cx("text-[13px] font-medium", isLocal ? "text-info" : "text-ok")}>
            {isRealService
              ? t("findings.proof.realService")
              : isLocal
                ? t("findings.proof.localMode", {
                    mode: VERIFICATION_PROOF_MODE_LABELS[verification.proofMode!],
                  })
                : t("tier.confirmed")}
            {isAfterLocalFixes
              ? ` · ${t("findings.proof.afterFixSuffix", { id: verification.maskedByClaimId ?? t("findings.upstreamBug") })}`
              : ""}
          </p>
          <p className="mt-1 text-[12px] leading-relaxed text-muted">
            {t("findings.proof.replayIntro")}
            <span className="font-mono tabular-nums text-ink">
              exit_code: {verification.replayExitCode ?? "—"}
            </span>
            {t("findings.proof.replayTail", { replay })}
            {verification.runtimeProfile
              ? t("findings.proof.runtimeProfile", { profile: verification.runtimeProfile })
              : ""}
            {t("findings.proof.period")}
          </p>
        </div>
      </div>

      {verification.observedImpact ||
      verification.negativeControl ||
      verification.configDiff ||
      isAfterLocalFixes ? (
        <dl className="grid gap-2 rounded-lg bg-subtle px-3 py-2.5 text-[12px]">
          {isAfterLocalFixes ? (
            <div>
              <dt className="text-[11px] text-info">{t("findings.proof.sourceBasis")}</dt>
              <dd className="mt-0.5 break-words text-ink">
                {t("findings.proof.afterFixBasisPrefix")}
                <span className="font-mono">{verification.maskedByClaimId ?? "—"}</span>
                {t("findings.proof.afterFixBasisSuffix")}
              </dd>
            </div>
          ) : null}
          {isAfterLocalFixes && verification.localFixPatchReviewSummary ? (
            <div>
              <dt className="text-[11px] text-faint">{t("findings.proof.patchReview")}</dt>
              <dd className="mt-0.5 break-words text-muted">
                {compactHostPaths(verification.localFixPatchReviewSummary)}
              </dd>
            </div>
          ) : null}
          {verification.observedImpact ? (
            <div>
              <dt className="text-[11px] text-faint">{t("findings.proof.observedImpact")}</dt>
              <dd className="mt-0.5 break-words text-ink">{compactHostPaths(verification.observedImpact)}</dd>
            </div>
          ) : null}
          {verification.negativeControl ? (
            <div>
              <dt className="text-[11px] text-faint">{t("findings.proof.negativeControl")}</dt>
              <dd className="mt-0.5 break-words text-muted">{compactHostPaths(verification.negativeControl)}</dd>
            </div>
          ) : null}
          {verification.configDiff ? (
            <div>
              <dt className="text-[11px] text-warn">{t("findings.proof.configDiff")}</dt>
              <dd className="mt-0.5 break-words text-ink">{compactHostPaths(verification.configDiff)}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {verification.pocCommand ? (
        <div className="flex items-start gap-2 rounded-lg bg-subtle px-3 py-2">
          <code className="min-w-0 flex-1 break-all font-mono text-[11.5px] leading-relaxed text-ink">
            {verification.pocCommand}
          </code>
          <CopyButton value={verification.pocCommand} label={t("action.copy")} />
        </div>
      ) : null}

      {verification.pocSha256 ? (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-subtle px-3 py-1.5">
          <span
            className="min-w-0 truncate font-mono text-[11px] text-muted"
            title={`PoC SHA-256: ${verification.pocSha256}`}
          >
            PoC SHA-256 · {verification.pocSha256.slice(0, 16)}…
          </span>
          <CopyButton value={verification.pocSha256} label={t("findings.copyHash")} size="xs" />
        </div>
      ) : null}

      {isAfterLocalFixes && verification.localFixPatchSha256 ? (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-subtle px-3 py-1.5">
          <span
            className="min-w-0 truncate font-mono text-[11px] text-muted"
            title={t("findings.proof.patchShaTitle", { sha: verification.localFixPatchSha256 })}
          >
            {t("findings.proof.patchShaShort", { sha: verification.localFixPatchSha256.slice(0, 16) })}
          </span>
          <CopyButton value={verification.localFixPatchSha256} label={t("findings.copyHash")} size="xs" />
        </div>
      ) : null}

      <FileSection runId={runId} path={verification.pocPath} auditDir={auditDir} label={t("findings.proof.pocScript")} />
      {isAfterLocalFixes && verification.localFixPatchPath ? (
        <FileSection
          runId={runId}
          path={verification.localFixPatchPath}
          auditDir={auditDir}
          label={t("findings.proof.localFixPatch")}
        />
      ) : null}
      <FileSection
        runId={runId}
        path={verification.replayLogPath}
        auditDir={auditDir}
        label={t("findings.proof.replayLog")}
      />
    </>
  );
}

function EnvBlockedProof({ verification }: { verification: VerificationRecord }) {
  const { t } = useI18n();
  const dependencies = verification.missingDependencies ?? [];
  const selfCheck = verification.selfCheckCommands ?? [];
  const isMasked = verification.blockReason === "masked";

  return (
    <div className="overflow-hidden rounded-lg border border-warn-line bg-warn-tint">
      <div className="flex items-start gap-2.5 px-3 py-3">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" />
        <div className="min-w-0">
          <p className="text-[13px] font-medium text-warn">
            {isMasked ? t("findings.envBlocked.maskedTitle") : t("tier.env_blocked")}
          </p>
          <p className="mt-1 text-[12px] leading-relaxed text-muted">
            {isMasked
              ? verification.maskedByClaimId
                ? t("findings.envBlocked.maskedDescWithId", { id: verification.maskedByClaimId })
                : t("findings.envBlocked.maskedDesc")
              : t("findings.envBlocked.infraDesc")}
          </p>
        </div>
      </div>

      {dependencies.length > 0 ? (
        <div className="border-t border-warn-line px-3 py-2.5">
          <p className="text-[12px] text-muted">{t("findings.envBlocked.missingDeps")}</p>
          <ul className="mt-1.5 space-y-1">
            {dependencies.map((dependency) => (
              <li key={dependency} className="font-mono text-[11.5px] break-all text-ink">
                {dependency}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {selfCheck.length > 0 ? (
        <div className="border-t border-warn-line px-3 py-2.5">
          <p className="mb-1.5 text-[12px] text-muted">{t("findings.envBlocked.selfCheck")}</p>
          <CodeBlock code={selfCheck.join("\n")} language="shell" maxHeightClass="max-h-40" />
        </div>
      ) : null}
    </div>
  );
}

function ClaimDetail({ claim, detail }: { claim: ClaimRecord; detail: RunDetail }) {
  const { actions } = useApp();
  const { t } = useI18n();
  const [verifying, setVerifying] = useState(false);
  const [question, setQuestion] = useState("");
  const [askRole, setAskRole] = useState<"adversary" | "verifier">("adversary");
  const [asking, setAsking] = useState(false);
  const [askComposerOpen, setAskComposerOpen] = useState(false);
  const [sideChatOpen, setSideChatOpen] = useState(false);
  const askRef = useRef<HTMLTextAreaElement>(null);

  const runId = detail.summary.runId;
  const auditDir = detail.summary.auditDir;
  const author = detail.agents.find((agent) => agent.agentId === claim.authorId);
  const runLive = isRunLive(detail.summary);
  const dynamicEnabled = detail.config?.enableDynamicVerification !== false;
  const verification = claim.verification;
  const adversary = claim.adversaryVerdict;
  const confirmed = verification?.verdict === "CONFIRMED";

  useLayoutEffect(() => {
    const node = askRef.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight, 200)}px`;
  }, [question]);

  const verify = async () => {
    setVerifying(true);
    try {
      const result = await api.verifyClaim(runId, claim.id);
      actions.notify(
        result.verdict === "CONFIRMED" ? "ok" : result.verdict === "REFUTED" ? "danger" : "warn",
        t("findings.notify.verifyResult", { verdict: VERIFICATION_LABELS[result.verdict] }),
      );
      actions.refreshDetail();
    } catch (cause) {
      actions.notify("danger", t("findings.notify.verifyFailed"), errorMessage(cause));
    } finally {
      setVerifying(false);
    }
  };

  const ask = async () => {
    const text = question.trim();
    if (!text || asking) return;
    setAsking(true);
    try {
      await api.askClaim(runId, claim.id, { question: text, role: askRole });
      setQuestion("");
      actions.notify("ok", t("findings.notify.askAnswered"), ROLE_LABELS[askRole]);
      actions.refreshDetail();
    } catch (cause) {
      actions.notify("danger", t("findings.notify.askFailed"), errorMessage(cause));
    } finally {
      setAsking(false);
    }
  };

  const digInChat = () => {
    setSideChatOpen(true);
  };

  const roleGroups: PopoverGroup[] = [
    {
      id: "roles",
      items: [
        {
          id: "adversary",
          label: ROLE_LABELS.adversary,
          description: t("findings.ask.adversaryDesc"),
          selected: askRole === "adversary",
          onSelect: () => setAskRole("adversary"),
        },
        {
          id: "verifier",
          label: ROLE_LABELS.verifier,
          description: t("findings.ask.verifierDesc"),
          selected: askRole === "verifier",
          onSelect: () => setAskRole("verifier"),
        },
      ],
    },
  ];

  const evidence = verification ? (
    verification.verdict === "CONFIRMED" ? (
      <ConfirmedProof runId={runId} auditDir={auditDir} verification={verification} />
    ) : verification.verdict === "ENV_BLOCKED" ? (
      <EnvBlockedProof verification={verification} />
    ) : (
      <div className="rounded-lg border border-line bg-subtle px-3 py-2.5">
        <VerificationPill verdict={verification.verdict} />
        <p className="mt-1.5 text-[12px] leading-relaxed text-muted">
          {t("findings.evidence.refuted")}
        </p>
      </div>
    )
  ) : (
    <div className="rounded-lg border border-line bg-subtle px-3 py-2.5">
      <p className="text-[12.5px] leading-relaxed text-muted">
        {dynamicEnabled
          ? t("findings.evidence.notVerifiedDynamic")
          : t("findings.evidence.notVerifiedStatic")}
      </p>
    </div>
  );

  return (
    <div className="min-h-0 flex-1 overflow-y-auto xl:grid xl:grid-rows-[minmax(0,1fr)] xl:grid-cols-[minmax(0,1fr)_360px] xl:overflow-hidden 2xl:grid-cols-[minmax(0,1fr)_400px]">
      <div className="min-h-0 xl:overflow-y-auto">
        <div className="px-6 py-5 2xl:px-8">
          <header>
            <div className="flex items-start justify-between gap-4">
              <h2 className="min-w-0 text-[20px] font-semibold leading-snug tracking-[-0.02em] text-ink">
                {compactHostPaths(claim.title)}
              </h2>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<MessageSquare className="size-3.5" />}
                  onClick={digInChat}
                >
                  {t("findings.sideChat")}
                </Button>
                <Button
                  size="sm"
                  variant={confirmed ? "secondary" : "primary"}
                  icon={<FlaskConical className="size-3.5" />}
                  loading={verifying}
                  disabled={claim.status === "verifying" || runLive}
                  title={
                    runLive
                      ? t("findings.verifyDisabledLive")
                      : t("findings.verifyTooltip")
                  }
                  onClick={() => void verify()}
                >
                  {verification ? t("findings.reverify") : t("findings.verify")}
                </Button>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <SeverityPill severity={claim.severity} />
              {claim.originalSeverity && claim.originalSeverity !== claim.severity ? (
                <Pill tone="neutral" title={t("findings.originalSeverityHint")}>
                  {t("findings.originalSeverity", { severity: SEVERITY_LABELS[claim.originalSeverity] })}
                </Pill>
              ) : null}
              <TierStatusPill claim={claim} runLive={runLive} />
              {claim.attackerClass ? (
                <Pill tone={claim.attackerClass === "privileged_or_local" ? "warn" : "neutral"}>
                  {ATTACKER_CLASS_LABELS[claim.attackerClass]}
                </Pill>
              ) : null}
              {claim.defaultConfig === false ? (
                <Pill tone="warn" title={claim.configPrecondition}>
                  {t("findings.nonDefaultConfig")}
                </Pill>
              ) : null}
              {verification?.sourceBasis === "after_local_fixes" ? (
                <Pill tone="info">
                  {t("findings.verifiedAfterFix", {
                    id: verification.maskedByClaimId ?? t("findings.upstreamShort"),
                  })}
                </Pill>
              ) : null}
              <span className="font-mono text-[11.5px] text-faint">
                {claim.id} · v{claim.version}
              </span>
            </div>
            {claim.configPrecondition ? (
              <p className="mt-2 text-[12px] text-muted">
                {t("findings.precondition", { text: compactHostPaths(claim.configPrecondition) })}
              </p>
            ) : null}

            {claim.status === "duplicate" && claim.duplicateOf ? (
              <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-subtle px-3 py-2 text-[12px] text-muted">
                <span>
                  {t("findings.mergedIntoPrefix")}
                  <span className="font-mono text-ink">{claim.duplicateOf}</span>
                  {claim.duplicateReason
                    ? t("findings.reasonSuffix", { reason: claim.duplicateReason })
                    : ""}
                </span>
                <button
                  type="button"
                  onClick={() => actions.setInbox({ tab: "high", claimId: claim.duplicateOf ?? null })}
                  className="flint-focus ml-auto shrink-0 font-mono text-[12px] text-ink underline-offset-2 hover:underline"
                >
                  {t("findings.viewDuplicate", { id: claim.duplicateOf })}
                </button>
              </div>
            ) : null}
          </header>

          <Section title={t("findings.section.description")}>
            {claim.content ? (
              <MarkdownView content={compactHostPaths(stripLeadingDuplicateHeading(claim.content, claim.title))} />
            ) : (
              <FileSection
                runId={runId}
                path={claim.relPath}
                auditDir={auditDir}
                label={t("findings.rawClaim")}
                defaultOpen
              />
            )}
          </Section>

          <Section title={t("findings.section.adversary")}>
            {adversary ? (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <AdversaryVerdictPill verdict={adversary.verdict} />
                  <Pill tone={adversary.heterogeneous ? "ok" : "warn"} mono>
                    {adversary.heterogeneous
                      ? t("findings.heterogeneousModel")
                      : t("findings.sameFamilyModel")}
                  </Pill>
                  <span className="font-mono text-[11.5px] text-faint">
                    {adversary.model} · {adversary.family}
                  </span>
                  <span className="font-mono text-[11.5px] tabular-nums text-faint">
                    {formatDateTime(adversary.createdAt)}
                  </span>
                </div>
                {adversary.sameFamilyWarning ? (
                  <p className="flex items-start gap-1.5 text-[12px] leading-relaxed text-warn">
                    <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                    {t("findings.sameFamilyWarning")}
                  </p>
                ) : null}
                <p className="whitespace-pre-wrap break-words text-[14px] leading-[1.6] text-ink">
                  {compactHostPaths(adversary.summary)}
                </p>
                {adversary.counterEvidenceAnchors.length > 0 ? (
                  <AnchorStrip anchors={adversary.counterEvidenceAnchors} />
                ) : null}
                <FileSection
                  runId={runId}
                  path={adversary.reportPath}
                  auditDir={auditDir}
                  label={t("findings.adversaryReport")}
                />
              </>
            ) : (
              <p className="text-[13px] leading-relaxed text-muted">{t("findings.noAdversaryYet")}</p>
            )}
          </Section>

          <Section title={t("findings.section.verification")}>
            {verification ? (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <VerificationPill verdict={verification.verdict} />
                  {verification.verdict === "ENV_BLOCKED" && verification.blockReason === "infra" ? (
                    <Pill tone="warn">{t("findings.blockReason.infra")}</Pill>
                  ) : null}
                  {verification.verdict === "ENV_BLOCKED" && verification.blockReason === "masked" ? (
                    <Pill tone="warn">
                      {verification.maskedByClaimId
                        ? t("findings.blockReason.maskedWithId", { id: verification.maskedByClaimId })
                        : t("findings.blockReason.masked")}
                    </Pill>
                  ) : null}
                  {verification.sourceBasis === "after_local_fixes" ? (
                    <Pill tone="info">
                      {t("findings.verifiedAfterFix", {
                        id: verification.maskedByClaimId ?? t("findings.upstreamShort"),
                      })}
                    </Pill>
                  ) : null}
                  {verification.proofMode ? (
                    <Pill tone="neutral">{VERIFICATION_PROOF_MODE_LABELS[verification.proofMode]}</Pill>
                  ) : null}
                  <Pill tone="neutral">{VERIFICATION_TIER_LABELS[verification.tier]}</Pill>
                  <span className="font-mono text-[11.5px] text-faint">{verification.model}</span>
                  <span className="font-mono text-[11.5px] tabular-nums text-faint">
                    {formatDateTime(verification.createdAt)}
                  </span>
                </div>

                <p className="whitespace-pre-wrap break-words text-[14px] leading-[1.6] text-ink">
                  {compactHostPaths(verification.summary)}
                </p>

                <FileSection
                  runId={runId}
                  path={verification.reportPath}
                  auditDir={auditDir}
                  label={t("findings.verificationReport")}
                />
              </>
            ) : (
              <p className="text-[13px] leading-relaxed text-muted">{t("findings.noVerificationYet")}</p>
            )}
          </Section>

          <Section title={t("findings.section.qa")}>
            {claim.askHistory.length > 0 ? (
              <ol className="space-y-4">
                {claim.askHistory.map((entry) => (
                  <li key={entry.id} className="border-l border-line-control pl-3.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Pill tone="neutral">{ROLE_LABELS[entry.role]}</Pill>
                      <span className="font-mono text-[11.5px] text-faint">{entry.model}</span>
                      <span className="font-mono text-[11.5px] tabular-nums text-faint">
                        {formatDateTime(entry.createdAt)}
                      </span>
                    </div>
                    <p className="mt-1.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-muted">
                      {t("findings.qa.questionPrefix", { text: compactHostPaths(entry.question) })}
                    </p>
                    <p className="mt-1 whitespace-pre-wrap break-words text-[14px] leading-[1.6] text-ink">
                      {t("findings.qa.answerPrefix", { text: compactHostPaths(entry.answer) })}
                    </p>
                  </li>
                ))}
              </ol>
            ) : !askComposerOpen ? (
              <p className="text-[12.5px] text-faint">{t("findings.qa.empty")}</p>
            ) : null}

            {askComposerOpen ? (
              <div className="rounded-2xl border border-line-control bg-elevated shadow-card transition-colors duration-150 focus-within:border-line-hover">
                <textarea
                  ref={askRef}
                  aria-label={t("findings.qa.inputAria")}
                  rows={1}
                  value={question}
                  autoFocus
                  placeholder={t("findings.qa.placeholder")}
                  onChange={(event) => setQuestion(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    void ask();
                  }}
                  className="flint-scrollbar-none block max-h-[200px] w-full resize-none bg-transparent px-4 pt-3 pb-2 text-[13.5px] leading-relaxed text-ink outline-none placeholder:text-faint"
                />

                <div className="flex items-center gap-1 px-2 pb-2">
                  <PopoverMenu label={t("findings.qa.selectRole")} groups={roleGroups} side="top" align="start" width={240}>
                    {({ ref, open, toggle }) => (
                      <PopoverPill
                        triggerRef={ref}
                        open={open}
                        onToggle={toggle}
                        label={t("findings.qa.selectRole")}
                        icon={
                          askRole === "adversary" ? (
                            <Scale className="size-3.5" />
                          ) : (
                            <FlaskConical className="size-3.5" />
                          )
                        }
                      >
                        {ROLE_LABELS[askRole]}
                      </PopoverPill>
                    )}
                  </PopoverMenu>

                  <span className="flex-1" />

                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={asking}
                    onClick={() => {
                      setQuestion("");
                      setAskComposerOpen(false);
                    }}
                  >
                    {t("findings.collapse")}
                  </Button>

                  <button
                    type="button"
                    aria-label={t("findings.qa.sendAria")}
                    disabled={question.trim().length === 0 || asking}
                    onClick={() => void ask()}
                    className={cx(
                      "flint-focus flex size-8 shrink-0 items-center justify-center rounded-full bg-cta text-cta-ink",
                      "transition-[background-color,transform,opacity] duration-150 hover:bg-cta-hover active:scale-[0.96]",
                      "disabled:pointer-events-none disabled:opacity-40",
                    )}
                  >
                    {asking ? <Loader2 className="size-3.5 animate-spin" /> : <ArrowUp className="size-4" />}
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <Button size="xs" variant="ghost" onClick={() => setAskComposerOpen(true)}>
                  {claim.askHistory.length > 0 ? t("findings.qa.askMore") : t("findings.qa.addNew")}
                </Button>
              </div>
            )}
          </Section>
        </div>
      </div>

      <aside className="border-t border-line px-6 py-5 xl:min-h-0 xl:overflow-y-auto xl:border-t-0 xl:border-l xl:px-5">
        <RailSection title={t("findings.rail.evidence")}>{evidence}</RailSection>

        <RailSection title={t("findings.rail.metadata")}>
          <dl className="space-y-2 text-[12.5px]">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="shrink-0 text-faint">{t("findings.meta.severity")}</dt>
              <dd className="min-w-0 truncate text-muted">{SEVERITY_LABELS[claim.severity]}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="shrink-0 text-faint">{t("findings.meta.tier")}</dt>
              <dd className="min-w-0 truncate text-muted">{claimStatusLabel(claim, runLive)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="shrink-0 text-faint">{t("findings.meta.authorRole")}</dt>
              <dd className="min-w-0 truncate text-muted">{author ? ROLE_LABELS[author.role] : "—"}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="shrink-0 text-faint">{t("findings.meta.modelFamily")}</dt>
              <dd className="min-w-0 truncate font-mono text-muted">{claim.authorModelFamily ?? "—"}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="shrink-0 text-faint">{t("findings.meta.updatedAt")}</dt>
              <dd className="min-w-0 truncate font-mono tabular-nums text-muted">
                {formatDateTime(claim.updatedAt)}
              </dd>
            </div>
          </dl>
        </RailSection>

        <RailSection title={t("findings.rail.anchors")}>
          <AnchorRail anchors={claim.anchors} />
        </RailSection>
      </aside>

      <SideChatDrawer
        open={sideChatOpen}
        onClose={() => setSideChatOpen(false)}
        runId={runId}
        detail={detail}
        focusClaim={claim}
        defaultRole={
          claim.status === "rejected" || claim.status === "need_evidence" ? "adversary" : "investigator"
        }
      />
    </div>
  );
}

export function FindingsView() {
  const { state, actions } = useApp();
  const { t } = useI18n();
  const wide = useMediaQuery("(min-width: 1100px)");
  const detail = state.detail;

  useEffect(() => {
    if (state.activeRunId || state.runs.length === 0) return;
    const latest = [...state.runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    if (latest) actions.selectRun(latest.runId, { replace: true });
  }, [state.activeRunId, state.runs, actions]);

  const claims = useMemo(() => detail?.claims ?? [], [detail]);

  const tabCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const tab of INBOX_TABS) {
      counts[tab.id] = claims.filter((claim) => matchesInboxTab(claim, tab.id)).length;
    }
    return counts;
  }, [claims]);

  const filtered = useMemo(() => {
    const { tab, severity, query } = state.inbox;
    const needle = query.trim().toLowerCase();
    return sortClaims(
      claims.filter((claim) => {
        if (!matchesInboxTab(claim, tab)) return false;
        if (severity !== "all" && claim.severity !== severity) return false;
        if (!needle) return true;
        return (
          claim.title.toLowerCase().includes(needle) ||
          claim.id.toLowerCase().includes(needle) ||
          claim.relPath.toLowerCase().includes(needle) ||
          claim.anchors.some((anchor) => anchor.toLowerCase().includes(needle))
        );
      }),
    );
  }, [claims, state.inbox]);

  const requested = state.inbox.claimId ? findClaim(claims, state.inbox.claimId) : undefined;
  const selected = requested ?? (wide ? filtered[0] : null);

  useEffect(() => {
    if (!requested || filtered.includes(requested)) return;
    actions.setInbox({ tab: evidenceTier(requested), severity: "all", query: "" }, { replace: true });
  }, [actions, filtered, requested]);

  const runs = state.runs.length > 0 ? state.runs : detail ? [detail.summary] : [];
  const runGroups: PopoverGroup[] = buildRunPopoverGroups({
    runs,
    projects: state.projects,
    selectedRunId: detail?.summary.runId,
    onSelect: (run) => actions.selectRun(run.runId),
  });

  const severityGroups: PopoverGroup[] = [
    {
      id: "severity",
      items: [
        {
          id: "all",
          label: t("severity.all"),
          selected: state.inbox.severity === "all",
          onSelect: () => actions.setInbox({ severity: "all", claimId: null }),
        },
        ...SEVERITY_ORDER.map((severity) => ({
          id: severity,
          label: SEVERITY_LABELS[severity],
          selected: state.inbox.severity === severity,
          onSelect: () => actions.setInbox({ severity, claimId: null }),
        })),
      ],
    },
  ];

  const list = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2.5">
        <PopoverMenu label={t("findings.filterSeverity")} groups={severityGroups} align="start" width={200}>
          {({ ref, open, toggle }) => (
            <PopoverPill
              triggerRef={ref}
              open={open}
              onToggle={toggle}
              label={t("findings.filterSeverity")}
              icon={<Filter className="size-3.5" />}
            >
              {state.inbox.severity === "all" ? t("severity.all") : SEVERITY_LABELS[state.inbox.severity]}
            </PopoverPill>
          )}
        </PopoverMenu>

        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-faint" />
          <Input
            aria-label={t("findings.searchPlaceholder")}
            className="h-7 pl-7 text-[12px]"
            value={state.inbox.query}
            placeholder={t("findings.searchPlaceholder")}
            onChange={(event) => actions.setInbox({ query: event.target.value, claimId: null }, { replace: true })}
          />
        </div>

        <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-faint">
          {filtered.length} / {claims.length}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {filtered.length === 0 ? (
          <EmptyState icon={<ShieldAlert className="size-6" />} title={t("findings.noMatch")} />
        ) : (
          <ul>
            {filtered.map((claim) => {
              const active = selected ? claimKey(selected) === claimKey(claim) : false;
              return (
                <li key={claimKey(claim)}>
                  <button
                    type="button"
                    aria-current={active ? "true" : undefined}
                    onClick={() => actions.setInbox({ claimId: claim.id })}
                    className={cx(
                      "flint-focus-inset block w-full rounded-lg px-3 py-2.5 text-left transition-colors duration-150",
                      active ? "bg-active" : "hover:bg-hover",
                    )}
                  >
                    <div className="flex items-start gap-2">
                      <span className="mt-[7px] flex shrink-0">
                        <SeverityDot severity={claim.severity} />
                      </span>
                      <span className="line-clamp-2 min-w-0 flex-1 text-[13px] leading-snug text-ink">
                        {compactHostPaths(claim.title)}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 pl-3.5">
                      <Pill tone={claimTierTone(claim)}>
                        {claimStatusLabel(claim, detail ? isRunLive(detail.summary) : false)}
                      </Pill>
                      {claim.attackerClass ? (
                        <Pill tone={claim.attackerClass === "privileged_or_local" ? "warn" : "neutral"}>
                          {ATTACKER_CLASS_LABELS[claim.attackerClass]}
                        </Pill>
                      ) : null}
                      {claim.defaultConfig === false ? (
                        <Pill tone="warn">{t("findings.nonDefaultShort")}</Pill>
                      ) : null}
                      <span className="font-mono text-[11px] text-faint">
                        {claim.id} · v{claim.version}
                      </span>
                      <span className="ml-auto shrink-0 text-[11px] text-faint">
                        {formatRelative(claim.updatedAt)}
                      </span>
                    </div>
                    {claim.anchors.length > 0 ? (
                      <p className="mt-1 truncate pl-3.5 font-mono text-[11px] text-faint">
                        {claim.anchors[0]}
                        {claim.anchors.length > 1 ? ` +${claim.anchors.length - 1}` : ""}
                      </p>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );

  const body = detail && selected ? <ClaimDetail key={`${detail.summary.runId}:${claimKey(selected)}`} claim={selected} detail={detail} /> : null;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        title={t("nav.findings")}
        controls={
          runs.length > 0 ? (
            <>
              <PopoverMenu
                label={t("findings.selectRun")}
                groups={runGroups}
                width={360}
                searchPlaceholder={t("findings.searchRunPlaceholder")}
              >
                {({ ref, open, toggle }) => (
                  <PopoverPill
                    triggerRef={ref}
                    open={open}
                    onToggle={toggle}
                    label={t("findings.selectRun")}
                    icon={<FolderGit className="size-3.5" />}
                    mono
                  >
                    {detail
                      ? `${runProjectName(detail.summary, state.projects)} · ${shortId(detail.summary.runId, 8)}`
                      : t("findings.selectRunShort")}
                  </PopoverPill>
                )}
              </PopoverMenu>
              {detail ? <LeadStatePill state={detail.summary.status} /> : null}
            </>
          ) : null
        }
        actions={
          <Button
            size="sm"
            variant="ghost"
            icon={<RefreshCw className="size-3.5" />}
            loading={state.detailLoading || state.runsLoading}
            onClick={state.activeRunId ? actions.refreshDetail : () => void actions.refreshRuns()}
          >
            {t("action.refresh")}
          </Button>
        }
      />

      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-6">
        <Tabs
          className="min-w-0 flex-1"
          items={INBOX_TABS.map((tab) => ({
            id: tab.id,
            label: tab.label,
            count: tabCounts[tab.id] ?? 0,
            hint: tab.hint,
          }))}
          value={state.inbox.tab}
          onChange={(tab) => actions.setInbox({ tab, claimId: null })}
        />
      </div>

      {state.detailError ? (
        <div className="px-6 py-3">
          <ErrorNotice message={state.detailError} onRetry={actions.refreshDetail} />
        </div>
      ) : null}

      {!detail ? (
        state.runsLoading || state.detailLoading ? (
          <div className="grid min-h-0 flex-1 gap-3 p-6 lg:grid-cols-[350px_minmax(0,1fr)]">
            <Skeleton className="h-full min-h-[240px]" />
            <Skeleton className="h-full min-h-[240px]" />
          </div>
        ) : state.detailError ? null : (
          <EmptyState
            icon={<Scale className="size-6" />}
            title={t("findings.empty")}
            action={
              <Button variant="primary" onClick={() => actions.openNewAudit()}>
                {t("action.newAudit")}
              </Button>
            }
          />
        )
      ) : wide ? (
        <div className="grid min-h-0 flex-1 grid-cols-[350px_minmax(0,1fr)] divide-x divide-line">
          <div className="min-h-0 overflow-hidden">{list}</div>
          <div className="flex min-h-0 flex-col">{body ?? <EmptyState title={t("findings.selectOne")} />}</div>
        </div>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-hidden">{list}</div>
          <Drawer
            open={Boolean(requested)}
            onClose={() => actions.setInbox({ claimId: null })}
            title={
              selected
                ? t("findings.drawerTitleWithId", { id: selected.id })
                : t("findings.drawerTitle")
            }
            widthClass="max-w-3xl"
          >
            {body}
          </Drawer>
        </>
      )}
    </div>
  );
}
