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
    return <p className="py-2 text-[12px] leading-relaxed text-danger">读取失败：{error}</p>;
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
          {expanded ? "收起" : `+${rest} 更多`}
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
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);

  const needle = query.trim().toLowerCase();
  const matched = useMemo(
    () => (needle ? anchors.filter((anchor) => anchor.toLowerCase().includes(needle)) : anchors),
    [anchors, needle],
  );
  const collapsible = matched.length > ANCHOR_PREVIEW;
  const shown = expanded || needle ? matched : matched.slice(0, ANCHOR_PREVIEW);

  if (anchors.length === 0) return <p className="text-[12.5px] text-faint">暂无代码锚点</p>;

  return (
    <div>
      {anchors.length > ANCHOR_SEARCH_THRESHOLD ? (
        <div className="relative mb-2">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-faint" />
          <Input
            aria-label="筛选锚点"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="筛选锚点…"
            className="h-7 pl-7 text-[12px]"
          />
        </div>
      ) : null}

      {matched.length === 0 ? (
        <p className="text-[12px] text-faint">没有匹配的锚点</p>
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
          {expanded ? "收起" : `展开全部 ${matched.length} 个锚点`}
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
  const isRealService = verification.proofMode === "real_service";
  const isLocal =
    verification.proofMode === "direct_import" || verification.proofMode === "extracted_harness";
  const isAfterLocalFixes = verification.sourceBasis === "after_local_fixes";
  const replay =
    verification.replayPassed === undefined
      ? "复跑结果未知"
      : verification.replayPassed
        ? "复跑通过"
        : "复跑未通过";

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
              ? "真实实例端到端实锤"
              : isLocal
                ? `局部代码复现（${VERIFICATION_PROOF_MODE_LABELS[verification.proofMode!]}）`
                : "已确认"}
            {isAfterLocalFixes
              ? ` · 修复前置 ${verification.maskedByClaimId ?? "上游漏洞"} 后`
              : ""}
          </p>
          <p className="mt-1 text-[12px] leading-relaxed text-muted">
            全新断网容器内独立复跑 PoC，
            <span className="font-mono tabular-nums text-ink">
              exit_code: {verification.replayExitCode ?? "—"}
            </span>
            ，{replay}
            {verification.runtimeProfile ? ` · 运行时 ${verification.runtimeProfile}` : ""}。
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
              <dt className="text-[11px] text-info">源码基准</dt>
              <dd className="mt-0.5 break-words text-ink">
                在工作副本中局部修复已确认前置漏洞{" "}
                <span className="font-mono">{verification.maskedByClaimId ?? "—"}</span> 后复现
              </dd>
            </div>
          ) : null}
          {isAfterLocalFixes && verification.localFixPatchReviewSummary ? (
            <div>
              <dt className="text-[11px] text-faint">补丁独立复核</dt>
              <dd className="mt-0.5 break-words text-muted">
                {compactHostPaths(verification.localFixPatchReviewSummary)}
              </dd>
            </div>
          ) : null}
          {verification.observedImpact ? (
            <div>
              <dt className="text-[11px] text-faint">实测影响</dt>
              <dd className="mt-0.5 break-words text-ink">{compactHostPaths(verification.observedImpact)}</dd>
            </div>
          ) : null}
          {verification.negativeControl ? (
            <div>
              <dt className="text-[11px] text-faint">负向对照</dt>
              <dd className="mt-0.5 break-words text-muted">{compactHostPaths(verification.negativeControl)}</dd>
            </div>
          ) : null}
          {verification.configDiff ? (
            <div>
              <dt className="text-[11px] text-warn">配置偏离</dt>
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
          <CopyButton value={verification.pocCommand} label="复制" />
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
          <CopyButton value={verification.pocSha256} label="复制哈希" size="xs" />
        </div>
      ) : null}

      {isAfterLocalFixes && verification.localFixPatchSha256 ? (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-subtle px-3 py-1.5">
          <span
            className="min-w-0 truncate font-mono text-[11px] text-muted"
            title={`补丁 SHA-256: ${verification.localFixPatchSha256}`}
          >
            补丁 SHA-256 · {verification.localFixPatchSha256.slice(0, 16)}…
          </span>
          <CopyButton value={verification.localFixPatchSha256} label="复制哈希" size="xs" />
        </div>
      ) : null}

      <FileSection runId={runId} path={verification.pocPath} auditDir={auditDir} label="PoC 脚本" />
      {isAfterLocalFixes && verification.localFixPatchPath ? (
        <FileSection
          runId={runId}
          path={verification.localFixPatchPath}
          auditDir={auditDir}
          label="前置修复补丁"
        />
      ) : null}
      <FileSection
        runId={runId}
        path={verification.replayLogPath}
        auditDir={auditDir}
        label="独立复跑日志"
      />
    </>
  );
}

function EnvBlockedProof({ verification }: { verification: VerificationRecord }) {
  const dependencies = verification.missingDependencies ?? [];
  const selfCheck = verification.selfCheckCommands ?? [];
  const isMasked = verification.blockReason === "masked";

  return (
    <div className="overflow-hidden rounded-lg border border-warn-line bg-warn-tint">
      <div className="flex items-start gap-2.5 px-3 py-3">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn" />
        <div className="min-w-0">
          <p className="text-[13px] font-medium text-warn">
            {isMasked ? "前置漏洞遮蔽" : "环境受限"}
          </p>
          <p className="mt-1 text-[12px] leading-relaxed text-muted">
            {isMasked
              ? `静态证据成立，但上游独立崩溃${verification.maskedByClaimId ? `（${verification.maskedByClaimId}）` : ""}先于目标代码中断了执行。确认前置漏洞后可基于受控局部修复重新验证。`
              : "静态证据成立，但沙箱内无法完成验证。补齐下列依赖后可原样重跑。"}
          </p>
        </div>
      </div>

      {dependencies.length > 0 ? (
        <div className="border-t border-warn-line px-3 py-2.5">
          <p className="text-[12px] text-muted">缺失依赖</p>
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
          <p className="mb-1.5 text-[12px] text-muted">自检命令</p>
          <CodeBlock code={selfCheck.join("\n")} language="shell" maxHeightClass="max-h-40" />
        </div>
      ) : null}
    </div>
  );
}

function ClaimDetail({ claim, detail }: { claim: ClaimRecord; detail: RunDetail }) {
  const { actions } = useApp();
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
        `动态验证：${VERIFICATION_LABELS[result.verdict]}`,
      );
      actions.refreshDetail();
    } catch (cause) {
      actions.notify("danger", "触发验证失败", errorMessage(cause));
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
      actions.notify("ok", "提问已回答", ROLE_LABELS[askRole]);
      actions.refreshDetail();
    } catch (cause) {
      actions.notify("danger", "提问失败", errorMessage(cause));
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
          label: "独立复核",
          description: "证伪优先，异构模型",
          selected: askRole === "adversary",
          onSelect: () => setAskRole("adversary"),
        },
        {
          id: "verifier",
          label: "漏洞验证",
          description: "沙箱复现与 PoC",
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
          复现未成立，静态证据被证伪。详见左侧验证叙述。
        </p>
      </div>
    )
  ) : (
    <div className="rounded-lg border border-line bg-subtle px-3 py-2.5">
      <p className="text-[12.5px] leading-relaxed text-muted">
        {dynamicEnabled
          ? "尚未执行动态验证，可点击顶部「动态验证」在断网容器内独立复现。"
          : "本轮为静态审计模式；仍可点击顶部「动态验证」单独拉起断网容器复现此漏洞。"}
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
                  侧边追问
                </Button>
                <Button
                  size="sm"
                  variant={confirmed ? "secondary" : "primary"}
                  icon={<FlaskConical className="size-3.5" />}
                  loading={verifying}
                  disabled={claim.status === "verifying" || runLive}
                  title={
                    runLive
                      ? "当前运行尚未结束，请等待完成或中止后再执行按需验证"
                      : "在断网容器内独立复现并生成可重跑 PoC"
                  }
                  onClick={() => void verify()}
                >
                  {verification ? "重新验证" : "动态验证"}
                </Button>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <SeverityPill severity={claim.severity} />
              {claim.originalSeverity && claim.originalSeverity !== claim.severity ? (
                <Pill tone="neutral" title="独立复核官依据现实外部攻击面已校准严重度">
                  原申报 {SEVERITY_LABELS[claim.originalSeverity]}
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
                  非默认配置
                </Pill>
              ) : null}
              {verification?.sourceBasis === "after_local_fixes" ? (
                <Pill tone="info">
                  修复前置 {verification.maskedByClaimId ?? "上游"} 后复现
                </Pill>
              ) : null}
              <span className="font-mono text-[11.5px] text-faint">
                {claim.id} · v{claim.version}
              </span>
            </div>
            {claim.configPrecondition ? (
              <p className="mt-2 text-[12px] text-muted">
                触发前提：{compactHostPaths(claim.configPrecondition)}
              </p>
            ) : null}

            {claim.status === "duplicate" && claim.duplicateOf ? (
              <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-subtle px-3 py-2 text-[12px] text-muted">
                <span>
                  已并入 <span className="font-mono text-ink">{claim.duplicateOf}</span>
                  {claim.duplicateReason ? `：${claim.duplicateReason}` : ""}
                </span>
                <button
                  type="button"
                  onClick={() => actions.setInbox({ tab: "high", claimId: claim.duplicateOf ?? null })}
                  className="flint-focus ml-auto shrink-0 font-mono text-[12px] text-ink underline-offset-2 hover:underline"
                >
                  查看 {claim.duplicateOf}
                </button>
              </div>
            ) : null}
          </header>

          <Section title="漏洞描述">
            {claim.content ? (
              <MarkdownView content={compactHostPaths(stripLeadingDuplicateHeading(claim.content, claim.title))} />
            ) : (
              <FileSection runId={runId} path={claim.relPath} auditDir={auditDir} label="漏洞原文" defaultOpen />
            )}
          </Section>

          <Section title="独立复核">
            {adversary ? (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <AdversaryVerdictPill verdict={adversary.verdict} />
                  <Pill tone={adversary.heterogeneous ? "ok" : "warn"} mono>
                    {adversary.heterogeneous ? "异构模型" : "同源模型"}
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
                    独立复核与代码分析同源；可在「Agent 角色」改为异构模型后重新扫描。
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
                  label="复核报告全文"
                />
              </>
            ) : (
              <p className="text-[13px] leading-relaxed text-muted">暂无独立复核结论。</p>
            )}
          </Section>

          <Section title="动态验证">
            {verification ? (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <VerificationPill verdict={verification.verdict} />
                  {verification.verdict === "ENV_BLOCKED" && verification.blockReason === "infra" ? (
                    <Pill tone="warn">基础设施受阻</Pill>
                  ) : null}
                  {verification.verdict === "ENV_BLOCKED" && verification.blockReason === "masked" ? (
                    <Pill tone="warn">
                      前置漏洞遮蔽{verification.maskedByClaimId ? ` · ${verification.maskedByClaimId}` : ""}
                    </Pill>
                  ) : null}
                  {verification.sourceBasis === "after_local_fixes" ? (
                    <Pill tone="info">
                      修复前置 {verification.maskedByClaimId ?? "上游"} 后复现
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
                  label="验证报告全文"
                />
              </>
            ) : (
              <p className="text-[13px] leading-relaxed text-muted">尚未动态验证。</p>
            )}
          </Section>

          <Section title="漏洞问答记录">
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
                      问：{compactHostPaths(entry.question)}
                    </p>
                    <p className="mt-1 whitespace-pre-wrap break-words text-[14px] leading-[1.6] text-ink">
                      答：{compactHostPaths(entry.answer)}
                    </p>
                  </li>
                ))}
              </ol>
            ) : !askComposerOpen ? (
              <p className="text-[12.5px] text-faint">暂无保存的单次问答记录。</p>
            ) : null}

            {askComposerOpen ? (
              <div className="rounded-2xl border border-line-control bg-elevated shadow-card transition-colors duration-150 focus-within:border-line-hover">
                <textarea
                  ref={askRef}
                  aria-label="提问内容"
                  rows={1}
                  value={question}
                  autoFocus
                  placeholder="单次提问，答复将保存在此记录中…"
                  onChange={(event) => setQuestion(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    void ask();
                  }}
                  className="flint-scrollbar-none block max-h-[200px] w-full resize-none bg-transparent px-4 pt-3 pb-2 text-[13.5px] leading-relaxed text-ink outline-none placeholder:text-faint"
                />

                <div className="flex items-center gap-1 px-2 pb-2">
                  <PopoverMenu label="选择提问对象" groups={roleGroups} side="top" align="start" width={240}>
                    {({ ref, open, toggle }) => (
                      <PopoverPill
                        triggerRef={ref}
                        open={open}
                        onToggle={toggle}
                        label="选择提问对象"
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
                    收起
                  </Button>

                  <button
                    type="button"
                    aria-label="发送提问"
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
                  {claim.askHistory.length > 0 ? "继续单次提问" : "添加单次问答"}
                </Button>
              </div>
            )}
          </Section>
        </div>
      </div>

      <aside className="border-t border-line px-6 py-5 xl:min-h-0 xl:overflow-y-auto xl:border-t-0 xl:border-l xl:px-5">
        <RailSection title="验证证据">{evidence}</RailSection>

        <RailSection title="属性摘要">
          <dl className="space-y-2 text-[12.5px]">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="shrink-0 text-faint">严重度</dt>
              <dd className="min-w-0 truncate text-muted">{SEVERITY_LABELS[claim.severity]}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="shrink-0 text-faint">证据等级</dt>
              <dd className="min-w-0 truncate text-muted">{claimStatusLabel(claim, runLive)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="shrink-0 text-faint">作者角色</dt>
              <dd className="min-w-0 truncate text-muted">{author ? ROLE_LABELS[author.role] : "—"}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="shrink-0 text-faint">模型家族</dt>
              <dd className="min-w-0 truncate font-mono text-muted">{claim.authorModelFamily ?? "—"}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="shrink-0 text-faint">更新时间</dt>
              <dd className="min-w-0 truncate font-mono tabular-nums text-muted">
                {formatDateTime(claim.updatedAt)}
              </dd>
            </div>
          </dl>
        </RailSection>

        <RailSection title="代码锚点">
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
          label: "全部严重度",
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
        <PopoverMenu label="严重度筛选" groups={severityGroups} align="start" width={200}>
          {({ ref, open, toggle }) => (
            <PopoverPill
              triggerRef={ref}
              open={open}
              onToggle={toggle}
              label="严重度筛选"
              icon={<Filter className="size-3.5" />}
            >
              {state.inbox.severity === "all" ? "全部严重度" : SEVERITY_LABELS[state.inbox.severity]}
            </PopoverPill>
          )}
        </PopoverMenu>

        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-faint" />
          <Input
            aria-label="搜索漏洞"
            className="h-7 pl-7 text-[12px]"
            value={state.inbox.query}
            placeholder="搜索漏洞"
            onChange={(event) => actions.setInbox({ query: event.target.value, claimId: null }, { replace: true })}
          />
        </div>

        <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-faint">
          {filtered.length} / {claims.length}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {filtered.length === 0 ? (
          <EmptyState icon={<ShieldAlert className="size-6" />} title="没有匹配的漏洞" />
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
                      {claim.defaultConfig === false ? <Pill tone="warn">非默认</Pill> : null}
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
        title="漏洞"
        controls={
          runs.length > 0 ? (
            <>
              <PopoverMenu label="选择审计运行" groups={runGroups} width={360} searchPlaceholder="搜索运行…">
                {({ ref, open, toggle }) => (
                  <PopoverPill
                    triggerRef={ref}
                    open={open}
                    onToggle={toggle}
                    label="选择审计运行"
                    icon={<FolderGit className="size-3.5" />}
                    mono
                  >
                    {detail
                      ? `${runProjectName(detail.summary, state.projects)} · ${shortId(detail.summary.runId, 8)}`
                      : "选择运行"}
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
            刷新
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
            title="还没有漏洞"
            action={
              <Button variant="primary" onClick={() => actions.openNewAudit()}>
                新建审计
              </Button>
            }
          />
        )
      ) : wide ? (
        <div className="grid min-h-0 flex-1 grid-cols-[350px_minmax(0,1fr)] divide-x divide-line">
          <div className="min-h-0 overflow-hidden">{list}</div>
          <div className="flex min-h-0 flex-col">{body ?? <EmptyState title="选择一条漏洞" />}</div>
        </div>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-hidden">{list}</div>
          <Drawer
            open={Boolean(requested)}
            onClose={() => actions.setInbox({ claimId: null })}
            title={selected ? `${selected.id} · 漏洞详情` : "漏洞详情"}
            widthClass="max-w-3xl"
          >
            {body}
          </Drawer>
        </>
      )}
    </div>
  );
}
