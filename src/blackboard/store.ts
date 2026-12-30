import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { RunSummary } from "../api/contract.js";
import type { IAuditEventBus, IBlackboardStore } from "../core-interfaces.js";
import type {
  AdversaryResult,
  AskEntry,
  AttackerClass,
  AuditConfig,
  ClaimRecord,
  FactRecord,
  NoteRecord,
  ResumeScanResult,
  Severity,
  VerificationBlockReason,
  VerificationProofMode,
  VerificationRecord,
  VerificationSourceBasis,
} from "../types.js";
import { auditPath, safeAtomicWriteAuditFileSync } from "./events.js";
import { projectRunEventsFile } from "./projection.js";

type RunMeta = Partial<RunSummary> & { config?: Partial<AuditConfig> };
type Input<K extends keyof IBlackboardStore> = IBlackboardStore[K] extends (input: infer T) => unknown
  ? T
  : never;

const FACTS_INDEX_REL = "facts/.index.json";
const INDEX_REL = "claims/.index.json";
const RUN_META_REL = "run-meta.json";
const TOUCHED_FILES_REL = ".touched-files.json";
const REPORT_REL = "REPORT.md";
const FACT_NAME_RE = /^(F-\d+)-(.+)\.md$/;
const CLAIM_NAME_RE = /^(C-\d+)(\.v(\d+))?\.md$/;
const CANONICAL_CLAIM_ID_RE = /^C-\d+$/i;
const nowIso = () => new Date().toISOString();
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

function normalizeClaimStem(ref: string): string {
  const trimmed = ref.trim().replace(/^`|`$/g, "").replace(/^["']|["']$/g, "");
  const firstToken = trimmed.split(/\s+/)[0] ?? trimmed;
  const base = path.basename(firstToken);
  return base
    .replace(/\.md$/i, "")
    .replace(/\.v\d+$/i, "")
    .toLowerCase();
}

function resolveExistingClaimByRef(claims: ClaimRecord[], ref?: string): ClaimRecord | undefined {
  if (!ref) return undefined;
  const canonicalMatch = ref.match(/\b(C-\d+)\b/i);
  if (canonicalMatch) {
    const byId = claims.find((c) => c.id.toUpperCase() === canonicalMatch[1].toUpperCase());
    if (byId) return byId;
  }
  const targetStem = normalizeClaimStem(ref);
  if (!targetStem) return undefined;
  return claims.find((c) => {
    if (c.id.toLowerCase() === targetStem) return true;
    if (normalizeClaimStem(c.relPath) === targetStem) return true;
    return (c.previousRelPaths ?? []).some((p) => normalizeClaimStem(p) === targetStem);
  });
}

/**
 * Derives a claim-local PoC path from `POC_COMMAND` when a Verifier omits `POC_PATH:`
 * but explicitly invokes `/audit/verified/<CLAIM_ID>/<file>` or `verified/<CLAIM_ID>/<file>`.
 */
export function derivePocPathFromCommand(command?: string, claimId?: string): string | undefined {
  if (!command) return undefined;
  const safeClaim = claimId ? claimId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64) : undefined;
  const pattern = safeClaim
    ? new RegExp(
        `(?:/audit/)?(verified/${safeClaim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[^\\s"'\`;&|<>)]+)`,
      )
    : /(?:\/audit\/)?(verified\/[A-Za-z0-9._-]+\/[^\s"'`;&|<>)]+)/;
  const match = command.match(pattern);
  if (!match?.[1]) return undefined;
  return match[1].replace(/[.,;:]+$/, "");
}

export function extractAnchors(markdown: string): string[] {
  return [...new Set(markdown.match(/(?:[\w@.+-]+\/)*[\w@.+-]+\.[a-zA-Z0-9]+:[1-9]\d*\b/g) ?? [])];
}

function field(text: string, key: string): string | undefined {
  const row = text.match(new RegExp(`^[ \\t#>*_-]*(?:${key})[ \\t*]*[:：=][ \\t*]*(.+)$`, "im"));
  const val = row?.[1]?.replace(/^[`*]+|[`*]+$/g, "").trim();
  if (!val || /^none$/i.test(val) || /^n\/a$/i.test(val)) return undefined;
  return val;
}

function listField(text: string, key: string): string[] | undefined {
  const inline = field(text, key);
  if (inline) {
    const items = inline
      .split(/,\s*/)
      .map((s) => s.trim())
      .filter((s) => s && !/^none$/i.test(s));
    return items.length > 0 ? items : undefined;
  }
  const heading = text.match(new RegExp(`^[ \\t#>*_-]*(?:${key})[ \\t*:：]*$`, "im"));
  if (!heading) return undefined;
  const body = text.slice(heading.index! + heading[0].length).trimStart();
  const values: string[] = [];
  for (const row of body.split(/\r?\n/)) {
    if (!row.trim() || /^(?:#|[\w _-]+:)/.test(row)) break;
    if (!row.startsWith("```")) {
      const cleaned = row
        .trim()
        .replace(/^(?:[-*]|\d+[.)])\s+/, "")
        .replace(/^`|`$/g, "");
      if (cleaned && !/^none$/i.test(cleaned)) values.push(cleaned);
    }
  }
  return values.length > 0 ? values : undefined;
}

export function parseFactMarkdown(content: string, filename = "fact.md") {
  const slug = path.basename(filename, ".md").replace(/^F-(?:\d+-)?/i, "") || "fact";
  const title =
    field(content, "title") ??
    content.match(/^#{1,3}\s+(.+)$/m)?.[1]?.trim() ??
    slug;
  return { title, slug, content, anchors: extractAnchors(content) };
}

function parseAttackerClass(raw: string | undefined): AttackerClass | undefined {
  if (!raw) return undefined;
  const norm = raw.toLowerCase().trim().replace(/[\s-]+/g, "_");
  if (norm === "external_unauth" || norm === "unauthenticated_external" || norm === "unauth_external") {
    return "external_unauth";
  }
  if (norm === "external_interaction" || norm === "external_with_interaction") {
    return "external_interaction";
  }
  if (norm === "authenticated_low" || norm === "low_priv_auth" || norm === "authenticated_user") {
    return "authenticated_low";
  }
  if (norm === "privileged_or_local" || norm === "privileged" || norm === "admin_or_local" || norm === "local_or_privileged") {
    return "privileged_or_local";
  }
  return undefined;
}

function parseOptionalBool(raw: string | undefined): boolean | undefined {
  if (!raw) return undefined;
  const norm = raw.toLowerCase().trim().split(/\s+/)[0];
  if (norm === "true" || norm === "yes") return true;
  if (norm === "false" || norm === "no") return false;
  return undefined;
}

function parseOptionalSeverity(raw: string | undefined): Severity | undefined {
  if (!raw) return undefined;
  const m = raw.toLowerCase().trim().match(/^(critical|high|medium|low)\b/);
  return m ? (m[1] as Severity) : undefined;
}

export function parseClaimMarkdown(content: string, filename = "claim.md") {
  const { title, anchors } = parseFactMarkdown(content, filename);
  const severity =
    field(content, "severity")?.toLowerCase() ??
    title.match(/\[(?:SEVERITY:\s*)?(critical|high|medium|low)\]/i)?.[1]?.toLowerCase() ??
    content.match(/\[(?:SEVERITY:\s*)?(critical|high|medium|low)\]/i)?.[1]?.toLowerCase();
  const attackerClass = parseAttackerClass(field(content, "attacker[ _-]?class|attacker[ _-]?model"));
  const defaultConfig = parseOptionalBool(field(content, "default[ _-]?config(?:uration)?"));
  const configPrecondition = field(content, "config(?:uration)?[ _-]?precondition|requires[ _-]?config");
  const rawResubmit = field(content, "resubmit(?:[ _-]?of)?(?:[ _-]?claim[ _-]?id)?");
  const filenameVMatch = path.basename(filename).match(/^(.+)\.v(\d+)\.md$/i);
  const resubmitRef = rawResubmit ?? filenameVMatch?.[1];
  const resubmitCanonical = resubmitRef?.match(/\b(C-\d+)\b/i)?.[1]?.toUpperCase();
  const headLines = content.split(/\r?\n/).slice(0, 8).join("\n");
  const withdrawnStatus = field(headLines, "status");
  const isWithdrawn =
    /^withdrawn\b/i.test(withdrawnStatus ?? "") ||
    /^#{1,3}\s*\[?\s*withdrawn\b/im.test(headLines) ||
    /^withdrawn\s*[:：-]/im.test(headLines);
  const cleanTitle = title.replace(/^\[(?:SEVERITY:\s*)?(?:critical|high|medium|low)\]\s*/i, "").trim() || title;
  return {
    title: cleanTitle,
    anchors,
    content,
    severity: (severity?.match(/^(critical|high|medium|low)\b/)?.[1] ?? "medium") as Severity,
    attackerClass,
    defaultConfig,
    configPrecondition,
    resubmitOfClaimId: resubmitCanonical ?? resubmitRef,
    resubmitRef,
    isWithdrawn,
  };
}

function tryExtractVerdictHeader(markdown: string, choices: string): string | undefined {
  const explicit = field(markdown, "(?:adversary[ _-]?|verification[ _-]?)?(?:verdict|result|status)");
  const value = (explicit ?? markdown.trim().split("\n")[0] ?? "").replace(/^[#*`\s]+/, "");
  const verdict = value.match(new RegExp(`^(${choices})\\b`, "i"))?.[1]?.toUpperCase();
  if (verdict) return verdict;
  // Case-sensitive fallback so lowercase prose like "does not pass scrutiny" never matches PASS.
  const head = markdown.split(/\r?\n/).slice(0, 15).join("\n");
  return head.match(new RegExp(`\\b(${choices})\\b`))?.[1]?.toUpperCase();
}

function reconcileAuthoritativeVerificationMarkdown(
  markdown: string,
  input: {
    verdict: VerificationRecord["verdict"];
    summary: string;
    replayPassed?: boolean;
    replayExitCode?: number;
    replayLogPath?: string;
  },
): string {
  if (input.verdict === "CONFIRMED") return markdown;
  const reported = tryExtractVerdictHeader(markdown, "CONFIRMED|REFUTED|ENV_BLOCKED");
  if (reported === input.verdict) return markdown;
  if (input.replayPassed !== false && reported !== "CONFIRMED") return markdown;

  const headerLines = [`VERDICT: ${input.verdict}`];
  if (input.replayPassed === false) {
    const exitPart = input.replayExitCode !== undefined ? ` (exit=${input.replayExitCode})` : "";
    const logPart = input.replayLogPath ? ` — see ${input.replayLogPath}` : "";
    headerLines.push(`REPLAY_GATE: FAILED${exitPart}${logPart}`);
  }
  headerLines.push(`SUMMARY: ${oneLine(input.summary)}`);
  headerLines.push("");
  headerLines.push(
    input.replayPassed === false && input.replayLogPath
      ? `> **[Flint Engine Authoritative Verdict: ${input.verdict}]** Deterministic offline replay did not pass; verifier-claimed \`CONFIRMED\` was downgraded. Original verifier report is preserved verbatim below.`
      : `> **[Flint Engine Authoritative Verdict: ${input.verdict}]** Authoritative engine verification gate superseded the verifier-claimed verdict (see SUMMARY above). Original report is preserved verbatim below.`,
  );
  headerLines.push("");
  headerLines.push("---");
  headerLines.push("");
  return `${headerLines.join("\n")}${markdown}`;
}

function verdictHeader(markdown: string, choices: string): string {
  const verdict = tryExtractVerdictHeader(markdown, choices);
  if (!verdict) {
    throw new Error(`Expected verdict header (${choices})`);
  }
  return verdict;
}

function summaryOf(markdown: string): string {
  return field(markdown, "summary") ?? oneLine(markdown);
}

export function parseAdversaryReport(markdown: string) {
  const verdict = verdictHeader(markdown, "PASS|REJECT|NEED_EVIDENCE") as AdversaryResult["verdict"];
  const explicitAnchors = listField(markdown, "counter[ _-]?anchors|counter[ _-]?evidence(?:[ _-]?anchors)?");
  const counterEvidenceAnchors =
    explicitAnchors && explicitAnchors.length > 0 ? explicitAnchors : extractAnchors(markdown);
  const calibratedSeverity = parseOptionalSeverity(field(markdown, "calibrated[ _-]?severity|severity"));
  const attackerClass = parseAttackerClass(field(markdown, "attacker[ _-]?class|attacker[ _-]?model"));
  const defaultConfig = parseOptionalBool(field(markdown, "default[ _-]?config(?:uration)?"));
  const configPrecondition = field(markdown, "config(?:uration)?[ _-]?precondition|requires[ _-]?config");
  return {
    verdict,
    calibratedSeverity,
    attackerClass,
    defaultConfig,
    configPrecondition,
    summary: summaryOf(markdown),
    counterEvidenceAnchors,
  };
}

export function parseVerificationReport(markdown: string) {
  const verdict = verdictHeader(markdown, "CONFIRMED|REFUTED|ENV_BLOCKED") as VerificationRecord["verdict"];
  const tierVal = field(markdown, "tier")?.toUpperCase();
  const rawProofMode = field(markdown, "proof[ _-]?mode")?.toLowerCase().replace(/[\s-]+/g, "_");
  const proofMode: VerificationProofMode | undefined =
    rawProofMode === "real_service" ||
    rawProofMode === "direct_import" ||
    rawProofMode === "extracted_harness"
      ? rawProofMode
      : undefined;
  const rawSourceBasis = field(markdown, "(?:source|snapshot)[ _-]?basis")
    ?.toLowerCase()
    .replace(/[\s-]+/g, "_");
  const sourceBasis: VerificationSourceBasis | undefined =
    rawSourceBasis === "original" || rawSourceBasis === "after_local_fixes"
      ? rawSourceBasis
      : undefined;
  const rawMaskedBy = field(markdown, "masked[ _-]?by(?:[ _-]?claim(?:[ _-]?id)?)?");
  const maskedByClaimId = rawMaskedBy?.match(/\bC-\d+\b/i)?.[0]?.toUpperCase();
  const rawLocalFixPatch = field(markdown, "local[ _-]?fix[ _-]?patch(?:[ _-]?path)?");
  const localFixPatchPath = rawLocalFixPatch
    ? rawLocalFixPatch.replace(/^\/audit\//i, "").replace(/^\.\//, "").trim() || undefined
    : undefined;
  const rawBlockReason = field(markdown, "block[ _-]?reason")?.toLowerCase().replace(/[\s-]+/g, "_");
  const blockReason: VerificationBlockReason | undefined =
    rawBlockReason === "target" ||
    rawBlockReason === "platform" ||
    rawBlockReason === "harness" ||
    rawBlockReason === "infra" ||
    rawBlockReason === "masked"
      ? rawBlockReason
      : undefined;
  const runtimeProfile = field(markdown, "runtime[ _-]?profile");
  const defaultConfig = parseOptionalBool(field(markdown, "default[ _-]?config(?:uration)?"));
  const configDiff = field(markdown, "config[ _-]?diff");
  const observedImpact = field(markdown, "observed[ _-]?impact");
  const negativeControl = field(markdown, "negative[ _-]?control");
  return {
    verdict,
    summary: summaryOf(markdown),
    tier: (tierVal === "L2" ? "L2" : "L1") as VerificationRecord["tier"],
    proofMode,
    sourceBasis,
    maskedByClaimId,
    localFixPatchPath,
    blockReason,
    runtimeProfile,
    defaultConfig,
    configDiff,
    observedImpact,
    negativeControl,
    pocPath: field(markdown, "poc(?:[ _-]?(?:path|script))?"),
    pocCommand: field(markdown, "(?:(?:poc|replay)[ _-]?)?(?:command|cmd)"),
    missingDependencies: listField(markdown, "missing(?:[ _-]?(?:dependencies|deps))?"),
    selfCheckCommands: listField(markdown, "self[ _-]?check(?:[ _-]?commands)?"),
  };
}

function extractSupersedes(markdown: string): string[] {
  const head = markdown.split(/\r?\n/).slice(0, 20).join("\n");
  const raw = listField(head, "supersedes");
  if (!raw || raw.length === 0) return [];
  const ids: string[] = [];
  for (const item of raw) {
    const matches = item.match(/\bF-\d+\b/gi);
    if (matches) {
      for (const m of matches) {
        const norm = m.toUpperCase();
        if (!ids.includes(norm)) ids.push(norm);
      }
    }
  }
  return ids;
}

function wrapMetadata<T extends object>(record: T, content: string): string {
  return `<!-- flint ${JSON.stringify(record)} -->\n${content}`;
}

function parseStored<T>(raw: string): { content: string; meta?: T } {
  const header = raw.match(/^<!-- flint (.+) -->\r?\n/);
  if (!header) return { content: raw, meta: undefined };
  try {
    return { content: raw.slice(header[0].length), meta: JSON.parse(header[1]) as T };
  } catch {
    return { content: raw, meta: undefined };
  }
}

function nextSequentialId(dir: string, prefix: string, existingIds: Iterable<string> = []): string {
  let max = 0;
  // For claims, scan only canonical `C-00N(.v2)?.md` filenames on disk so slug files like
  // `C-001-xss.md` don't bump the counter before they're indexed (existingIds covers all indexed claims).
  const dirPattern =
    prefix === "C"
      ? /^C-(\d+)(?:\.v\d+)?\.md$/
      : new RegExp(`^${prefix}-(\\d+)(?:-|\\.|\\b)`);
  const idPattern = new RegExp(`^${prefix}-(\\d+)(?:-|\\.|\\b)`);
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      const match = name.match(dirPattern);
      if (match) max = Math.max(max, Number(match[1]));
    }
  }
  for (const id of existingIds) {
    const match = id.match(idPattern);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `${prefix}-${String(max + 1).padStart(3, "0")}`;
}

function sanitizeSegment(raw: string, fallback: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_-]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || fallback
  );
}

export class BlackboardStore implements IBlackboardStore {
  readonly auditDir: string;
  private root: string;

  constructor(
    auditDir: string,
    private readonly eventBus?: IAuditEventBus,
  ) {
    this.auditDir = path.resolve(auditDir);
    this.root = this.auditDir;
  }

  private file(relPath: string): string {
    return auditPath(this.root, relPath);
  }

  private read(relPath: string): string {
    return fs.readFileSync(this.file(relPath), "utf8");
  }

  private replace(relPath: string, data: string): void {
    const target = this.file(relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const tmp = this.file(path.join(path.dirname(relPath), `.${randomUUID()}.tmp`));
    try {
      fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, target);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  async init(): Promise<void> {
    fs.mkdirSync(this.auditDir, { recursive: true, mode: 0o700 });
    this.root = fs.realpathSync(this.auditDir);
    for (const dir of ["facts", "claims", "notes", "verified", "verified/_env", "logs"]) {
      fs.mkdirSync(this.file(dir), { recursive: true, mode: 0o700 });
    }
    this.reconcileFacts();
    this.reconcileClaims();
  }

  private loadFactsIndex(): FactRecord[] {
    if (!fs.existsSync(this.file(FACTS_INDEX_REL))) return [];
    try {
      return JSON.parse(this.read(FACTS_INDEX_REL)) as FactRecord[];
    } catch {
      return [];
    }
  }

  private saveFactsIndex(facts: FactRecord[]): void {
    const sorted = [...facts].sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
    this.replace(FACTS_INDEX_REL, JSON.stringify(sorted, null, 2) + "\n");
  }

  private reconcileFacts(): FactRecord[] {
    const facts = this.loadFactsIndex();
    const byRelPath = new Map(facts.map((f) => [f.relPath, f]));
    const usedIds = new Set(facts.map((f) => f.id));
    const dir = this.file("facts");
    if (!fs.existsSync(dir)) return facts;

    let changed = false;
    for (const name of fs.readdirSync(dir).sort()) {
      if (!name.endsWith(".md") || name.startsWith(".")) continue;
      const relPath = `facts/${name}`;
      if (byRelPath.has(relPath)) continue;

      const filePath = this.file(relPath);
      if (!fs.statSync(filePath).isFile()) continue;
      const { meta, content } = parseStored<FactRecord>(this.read(relPath));
      const match = FACT_NAME_RE.exec(name);
      const parsed = parseFactMarkdown(content, name);
      const candidateId = meta?.id ?? match?.[1];
      const id =
        candidateId && !usedIds.has(candidateId)
          ? candidateId
          : nextSequentialId(dir, "F", usedIds);
      usedIds.add(id);

      const rec: FactRecord = {
        id,
        slug: meta?.slug ?? match?.[2] ?? parsed.slug,
        relPath,
        filePath,
        title: oneLine(meta?.title ?? parsed.title),
        authorId: meta?.authorId ?? "unknown",
        anchors: meta?.anchors ?? parsed.anchors,
        createdAt: meta?.createdAt ?? fs.statSync(filePath).mtime.toISOString(),
      };
      facts.push(rec);
      byRelPath.set(relPath, rec);
      changed = true;
    }

    const sorted = facts.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
    if (changed || !fs.existsSync(this.file(FACTS_INDEX_REL))) {
      this.saveFactsIndex(sorted);
    }
    return sorted;
  }

  private applySupersedes(facts: FactRecord[], newFact: FactRecord): void {
    const targets = newFact.supersedes;
    if (!targets || targets.length === 0) return;
    for (const targetId of targets) {
      if (targetId === newFact.id) continue;
      const target = facts.find((f) => f.id.toUpperCase() === targetId.toUpperCase());
      if (!target || target.status === "superseded") continue;
      const reason = `Superseded by ${newFact.id}: ${newFact.title}`;
      target.status = "superseded";
      target.supersededBy = newFact.id;
      target.supersededReason = reason;
      this.eventBus?.emit({
        type: "fact_superseded",
        factId: target.id,
        supersededBy: newFact.id,
        reason,
      });
    }
  }

  async writeFact(input: Input<"writeFact">): Promise<FactRecord> {
    const existing = this.reconcileFacts();
    const id = nextSequentialId(
      this.file("facts"),
      "F",
      existing.map((f) => f.id),
    );
    const slug = sanitizeSegment(input.slug, "fact");
    const relPath = `facts/${id}-${slug}.md`;
    const supersedes =
      input.supersedes && input.supersedes.length > 0
        ? input.supersedes.map((s) => s.toUpperCase())
        : extractSupersedes(input.content);
    const fact: FactRecord = {
      id,
      slug,
      relPath,
      filePath: this.file(relPath),
      title: oneLine(input.title),
      authorId: input.authorId,
      anchors: input.anchors ?? extractAnchors(input.content),
      createdAt: nowIso(),
      status: "active",
      supersedes: supersedes.length > 0 ? supersedes : undefined,
    };
    fs.writeFileSync(fact.filePath, wrapMetadata(fact, input.content), { flag: "wx", mode: 0o400 });
    existing.push(fact);
    this.applySupersedes(existing, fact);
    this.saveFactsIndex(existing);
    this.eventBus?.emit({ type: "fact_written", fact });
    return fact;
  }

  async supersedeFact(input: {
    factId: string;
    supersededBy: string;
    reason: string;
  }): Promise<FactRecord> {
    const existing = this.reconcileFacts();
    const target = existing.find((f) => f.id.toUpperCase() === input.factId.trim().toUpperCase());
    if (!target) {
      throw new Error(`Unknown fact ${input.factId}`);
    }
    const reason = oneLine(input.reason || "Superseded");
    const by = input.supersededBy.trim() || "lead";
    target.status = "superseded";
    target.supersededBy = by;
    target.supersededReason = reason;
    this.saveFactsIndex(existing);
    this.eventBus?.emit({
      type: "fact_superseded",
      factId: target.id,
      supersededBy: by,
      reason,
    });
    return { ...target };
  }

  /**
   * Indexes a fact file written directly by an agent via Pi's native `write` tool.
   * Persists the assigned permanent sequential ID in `facts/.index.json` so IDs never collide or drift.
   */
  async indexExternalFactWrite(relPath: string, authorId: string): Promise<FactRecord> {
    const normalizedRel = relPath.replace(/\\/g, "/");
    const base = path.basename(normalizedRel);
    if (!/^facts\/[^/]+\.md$/i.test(normalizedRel) || base.startsWith(".")) {
      throw new Error(`Blackboard invariant: fact path must be a top-level Markdown file under facts/ (${relPath}).`);
    }
    const existing = this.loadFactsIndex();
    const already = existing.find((f) => f.relPath === normalizedRel);
    if (already) {
      // V1.2 FIX: When an agent writes multiple facts in parallel, `listFacts() -> reconcileFacts()`
      // triggered by the 1st write can pre-index the 2nd on-disk file as `authorId: "unknown"` with no event.
      // Claim that placeholder cleanly here so author attribution and `fact_written` are never lost!
      if (already.authorId === "unknown" && authorId && authorId !== "unknown") {
        already.authorId = authorId;
        this.applySupersedes(existing, already);
        this.saveFactsIndex(existing);
        this.eventBus?.emit({ type: "fact_written", fact: already });
      }
      return already;
    }

    const filePath = this.file(normalizedRel);
    const raw = fs.readFileSync(filePath, "utf8");
    const { meta, content } = parseStored<FactRecord>(raw);
    const match = FACT_NAME_RE.exec(base);
    const usedIds = new Set(existing.map((f) => f.id));
    const candidateId = meta?.id ?? match?.[1];
    const id =
      candidateId && !usedIds.has(candidateId)
        ? candidateId
        : nextSequentialId(this.file("facts"), "F", usedIds);
    const parsed = parseFactMarkdown(content, base);
    const supersedes = meta?.supersedes ?? extractSupersedes(content);
    const fact: FactRecord = {
      id,
      slug: meta?.slug ?? match?.[2] ?? parsed.slug,
      relPath: normalizedRel,
      filePath,
      title: oneLine(meta?.title ?? parsed.title),
      authorId: meta?.authorId ?? authorId,
      anchors: meta?.anchors ?? parsed.anchors,
      createdAt: meta?.createdAt ?? nowIso(),
      status: meta?.status ?? "active",
      supersedes: supersedes.length > 0 ? supersedes : undefined,
    };
    existing.push(fact);
    this.applySupersedes(existing, fact);
    this.saveFactsIndex(existing);
    this.eventBus?.emit({ type: "fact_written", fact });
    return fact;
  }

  async listFacts(includeContent = false): Promise<FactRecord[]> {
    const indexed = this.reconcileFacts();
    const results: FactRecord[] = [];
    for (const rec of indexed) {
      if (!fs.existsSync(rec.filePath)) continue;
      if (includeContent) {
        const { content } = parseStored<FactRecord>(this.read(rec.relPath));
        results.push({ ...rec, content });
      } else {
        results.push({ ...rec });
      }
    }
    return results;
  }

  private loadIndex(): ClaimRecord[] {
    if (!fs.existsSync(this.file(INDEX_REL))) return [];
    try {
      return JSON.parse(this.read(INDEX_REL)) as ClaimRecord[];
    } catch {
      return [];
    }
  }

  private saveIndex(claims: ClaimRecord[]): void {
    this.replace(INDEX_REL, JSON.stringify(claims, null, 2) + "\n");
  }

  /**
   * Single unified claim state transition shared by both live `indexExternalClaimWrite`
   * and disk-recovery `reconcileClaims` (eliminates drift between live and resume paths).
   *
   * Hard invariants:
   * - Never implicitly treat an unrelated `C-001.md` (without `meta.id`, `RESUBMIT_OF:`, or `.v2.md`)
   *   as upgrading an already-indexed `C-001` — allocate a fresh sequential ID instead.
   * - Never allow withdrawal or resubmission to downgrade or clobber a `confirmed` claim.
   * - Enforce `^C-\d+$` canonical claim IDs on all claims.
   */
  private applyExternalClaimFile(
    claims: ClaimRecord[],
    relPath: string,
    opts: { authorId: string; authorModelFamily?: string; strict: boolean },
  ): { claim?: ClaimRecord; changed: boolean; emitSubmitted: boolean } {
    const normalizedRel = relPath.replace(/\\/g, "/");
    const owned = claims.find(
      (c) => c.relPath === normalizedRel || (c.previousRelPaths ?? []).includes(normalizedRel),
    );
    if (owned) {
      if (
        owned.relPath === normalizedRel &&
        owned.authorId === "unknown" &&
        opts.authorId &&
        opts.authorId !== "unknown"
      ) {
        owned.authorId = opts.authorId;
        if (!owned.authorModelFamily && opts.authorModelFamily) {
          owned.authorModelFamily = opts.authorModelFamily;
        }
        return { claim: owned, changed: true, emitSubmitted: true };
      }
      return { claim: owned, changed: false, emitSubmitted: false };
    }

    const filePath = this.file(normalizedRel);
    const base = path.basename(normalizedRel);
    const { meta, content } = parseStored<ClaimRecord>(this.read(normalizedRel));
    const parsed = parseClaimMarkdown(content, base);

    // Match an existing claim ONLY via explicit Flint metadata (`meta.id`) or explicit
    // resubmission reference (`RESUBMIT_OF:` / `.v2.md` stem). A plain `C-001.md` written by
    // another investigator when `C-001` already exists MUST NOT clobber `C-001`.
    const matchedPrevious =
      (meta?.id ? claims.find((c) => c.id.toUpperCase() === meta.id!.toUpperCase()) : undefined) ??
      resolveExistingClaimByRef(claims, parsed.resubmitRef);

    if (matchedPrevious) {
      // Confirmed claims are immutable against withdrawal or resubmission in BOTH live & reconcile paths.
      if (matchedPrevious.status === "confirmed") {
        if (!parsed.isWithdrawn && opts.strict) {
          throw new Error(`Cannot resubmit already confirmed claim ${matchedPrevious.id}.`);
        }
        matchedPrevious.previousRelPaths = [
          ...new Set([...(matchedPrevious.previousRelPaths ?? []), normalizedRel]),
        ];
        return { claim: matchedPrevious, changed: true, emitSubmitted: false };
      }

      if (parsed.isWithdrawn) {
        matchedPrevious.status = "rejected";
        matchedPrevious.withdrawnReason = oneLine(parsed.title || "Withdrawn by investigator");
        matchedPrevious.previousRelPaths = [
          ...new Set([...(matchedPrevious.previousRelPaths ?? []), normalizedRel]),
        ];
        matchedPrevious.updatedAt = opts.strict ? nowIso() : fs.statSync(filePath).mtime.toISOString();
        return { claim: matchedPrevious, changed: true, emitSubmitted: false };
      }

      if (matchedPrevious.version >= 2) {
        if (opts.strict) {
          throw new Error(`Claim ${matchedPrevious.id} already reached v2; resubmission cap exceeded.`);
        }
        return { claim: undefined, changed: false, emitSubmitted: false };
      }

      const version = matchedPrevious.version + 1;
      const createdAt =
        meta?.createdAt ?? (opts.strict ? nowIso() : fs.statSync(filePath).mtime.toISOString());
      const previousRelPaths = [
        ...new Set([...(matchedPrevious.previousRelPaths ?? []), matchedPrevious.relPath]),
      ];
      const upgraded: ClaimRecord = {
        id: matchedPrevious.id,
        version,
        relPath: normalizedRel,
        previousRelPaths,
        filePath,
        authorId: meta?.authorId ?? opts.authorId,
        authorModelFamily: meta?.authorModelFamily ?? opts.authorModelFamily,
        title: oneLine(meta?.title ?? parsed.title),
        anchors: meta?.anchors ?? parsed.anchors,
        severity: meta?.severity ?? parsed.severity,
        ...(meta?.attackerClass ?? parsed.attackerClass
          ? { attackerClass: meta?.attackerClass ?? parsed.attackerClass }
          : {}),
        ...(typeof (meta?.defaultConfig ?? parsed.defaultConfig) === "boolean"
          ? { defaultConfig: meta?.defaultConfig ?? parsed.defaultConfig }
          : {}),
        ...(meta?.configPrecondition ?? parsed.configPrecondition
          ? { configPrecondition: meta?.configPrecondition ?? parsed.configPrecondition }
          : {}),
        status: "pending",
        askHistory: matchedPrevious.askHistory ?? [],
        createdAt,
        updatedAt: createdAt,
      };
      claims[claims.indexOf(matchedPrevious)] = upgraded;
      return { claim: upgraded, changed: true, emitSubmitted: true };
    }

    // Brand-new claim: enforce canonical ^C-\d+$ ID without colliding with existing IDs.
    const usedIds = new Set(claims.map((c) => c.id.toUpperCase()));
    const baseMatch = CLAIM_NAME_RE.exec(base);
    const canonicalFromMeta =
      meta?.id && CANONICAL_CLAIM_ID_RE.test(meta.id) && !usedIds.has(meta.id.toUpperCase())
        ? meta.id.toUpperCase()
        : undefined;
    const canonicalFromName =
      baseMatch?.[1] &&
      CANONICAL_CLAIM_ID_RE.test(baseMatch[1]) &&
      !usedIds.has(baseMatch[1].toUpperCase())
        ? baseMatch[1].toUpperCase()
        : undefined;
    const id =
      canonicalFromMeta ??
      canonicalFromName ??
      nextSequentialId(
        this.file("claims"),
        "C",
        claims.map((c) => c.id),
      );

    const version = baseMatch?.[3] ? Number(baseMatch[3]) : meta?.version ?? 1;
    if (version > 2) {
      if (opts.strict) {
        throw new Error(`Claim ${id} version v${version} exceeds v2 cap.`);
      }
      return { claim: undefined, changed: false, emitSubmitted: false };
    }

    const createdAt =
      meta?.createdAt ?? (opts.strict ? nowIso() : fs.statSync(filePath).mtime.toISOString());
    const claim: ClaimRecord = {
      id,
      version,
      relPath: normalizedRel,
      ...(meta?.previousRelPaths && meta.previousRelPaths.length > 0
        ? { previousRelPaths: meta.previousRelPaths }
        : {}),
      filePath,
      authorId: meta?.authorId ?? opts.authorId,
      authorModelFamily: meta?.authorModelFamily ?? opts.authorModelFamily,
      title: oneLine(meta?.title ?? parsed.title),
      anchors: meta?.anchors ?? parsed.anchors,
      severity: meta?.severity ?? parsed.severity,
      ...(meta?.originalSeverity ? { originalSeverity: meta.originalSeverity } : {}),
      ...(meta?.attackerClass ?? parsed.attackerClass
        ? { attackerClass: meta?.attackerClass ?? parsed.attackerClass }
        : {}),
      ...(typeof (meta?.defaultConfig ?? parsed.defaultConfig) === "boolean"
        ? { defaultConfig: meta?.defaultConfig ?? parsed.defaultConfig }
        : {}),
      ...(meta?.configPrecondition ?? parsed.configPrecondition
        ? { configPrecondition: meta?.configPrecondition ?? parsed.configPrecondition }
        : {}),
      status: meta?.status ?? "pending",
      adversaryVerdict: meta?.adversaryVerdict,
      verification: meta?.verification,
      askHistory: meta?.askHistory ?? [],
      createdAt,
      updatedAt: createdAt,
    };
    claims.push(claim);
    return { claim, changed: true, emitSubmitted: true };
  }

  private reconcileClaims(): void {
    const claims = this.loadIndex();
    const dir = this.file("claims");
    if (!fs.existsSync(dir)) return;

    let changed = false;
    for (const name of fs.readdirSync(dir).sort()) {
      if (!name.endsWith(".md") || name.startsWith(".")) continue;
      const relPath = `claims/${name}`;
      if (!fs.statSync(this.file(relPath)).isFile()) continue;
      const result = this.applyExternalClaimFile(claims, relPath, {
        authorId: "unknown",
        strict: false,
      });
      if (result.changed) changed = true;
    }

    const restored = claims.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
    if (changed || !fs.existsSync(this.file(INDEX_REL))) {
      this.saveIndex(restored);
    }
  }

  async submitClaim(input: Input<"submitClaim">): Promise<ClaimRecord> {
    const claims = this.loadIndex();
    const rawId = input.resubmitOfClaimId ?? nextSequentialId(this.file("claims"), "C", claims.map((c) => c.id));
    const previous = claims.find((c) => c.id.toUpperCase() === rawId.toUpperCase());
    const id = previous?.id ?? rawId;

    if (input.resubmitOfClaimId !== undefined) {
      if (!previous || !fs.existsSync(this.file(previous.relPath))) {
        throw new Error(`Unknown original claim ${id}`);
      }
      if (previous.version >= 2 || fs.existsSync(this.file(`claims/${id}.v2.md`))) {
        throw new Error(`${id} already has v2. Only one resubmission is allowed (no v3).`);
      }
    }

    const version = previous ? 2 : 1;
    const relPath = `claims/${id}${version === 2 ? ".v2" : ""}.md`;
    const createdAt = nowIso();
    const previousRelPaths = previous
      ? [...new Set([...(previous.previousRelPaths ?? []), previous.relPath])]
      : undefined;
    const claim: ClaimRecord = {
      id,
      version,
      relPath,
      ...(previousRelPaths && previousRelPaths.length > 0 ? { previousRelPaths } : {}),
      filePath: this.file(relPath),
      authorId: input.authorId,
      authorModelFamily: input.authorModelFamily,
      title: oneLine(input.title),
      severity: input.severity,
      ...(input.attackerClass ? { attackerClass: input.attackerClass } : {}),
      ...(typeof input.defaultConfig === "boolean" ? { defaultConfig: input.defaultConfig } : {}),
      ...(input.configPrecondition ? { configPrecondition: input.configPrecondition } : {}),
      anchors: input.anchors ?? extractAnchors(input.content),
      status: "pending",
      askHistory: previous?.askHistory ?? [],
      createdAt,
      updatedAt: createdAt,
    };

    fs.writeFileSync(claim.filePath, wrapMetadata(claim, input.content), { flag: "wx", mode: 0o400 });
    if (previous) {
      claims[claims.indexOf(previous)] = claim;
    } else {
      claims.push(claim);
    }
    this.saveIndex(claims);
    this.eventBus?.emit({ type: "claim_submitted", claim });
    return claim;
  }

  /**
   * Indexes a claim markdown file written directly by an investigator via Pi's native `write` tool.
   * Preserves the immutable file while registering it in `.index.json` and emitting `claim_submitted`.
   */
  async indexExternalClaimWrite(
    relPath: string,
    authorId: string,
    authorModelFamily?: string,
  ): Promise<ClaimRecord> {
    const normalizedRel = relPath.replace(/\\/g, "/");
    const base = path.basename(normalizedRel);
    if (!/^claims\/[^/]+\.md$/i.test(normalizedRel) || base.startsWith(".")) {
      throw new Error(`Blackboard invariant: claim path must be a top-level Markdown file under claims/ (${relPath}).`);
    }
    const claims = this.loadIndex();
    const { claim, changed, emitSubmitted } = this.applyExternalClaimFile(claims, relPath, {
      authorId,
      authorModelFamily,
      strict: true,
    });
    if (!claim) {
      throw new Error(`Failed to index claim file: ${relPath}`);
    }
    if (changed) {
      claims.sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
      this.saveIndex(claims);
    }
    if (emitSubmitted) {
      this.eventBus?.emit({ type: "claim_submitted", claim });
    }
    return { ...claim };
  }

  private attachContent(claim: ClaimRecord, includeContent: boolean): ClaimRecord {
    const clone = { ...claim };
    if (includeContent && fs.existsSync(this.file(claim.relPath))) {
      clone.content = parseStored(this.read(claim.relPath)).content;
    }
    return clone;
  }

  async getClaim(claimId: string, includeContent = false): Promise<ClaimRecord | undefined> {
    const claim = this.loadIndex().find((c) => c.id === claimId);
    return claim ? this.attachContent(claim, includeContent) : undefined;
  }

  async listClaims(includeContent = false): Promise<ClaimRecord[]> {
    return this.loadIndex().map((c) => this.attachContent(c, includeContent));
  }

  async getClaimsTitleIndex(): Promise<string> {
    const claims = this.loadIndex();
    if (claims.length === 0) return "(no claims submitted yet)";
    return claims
      .map((c) => {
        const statusLabel =
          c.status === "duplicate" && c.duplicateOf ? `duplicate->${c.duplicateOf}` : c.status;
        const sevLabel =
          c.originalSeverity && c.originalSeverity !== c.severity
            ? `${c.originalSeverity}->${c.severity}`
            : c.severity;
        const postureTags = [
          c.attackerClass,
          c.defaultConfig === false ? "non-default" : undefined,
        ]
          .filter(Boolean)
          .join("|");
        const meta = postureTags ? `${sevLabel}|${statusLabel}|${postureTags}` : `${sevLabel}|${statusLabel}`;
        return `${c.id} (v${c.version}) [${meta}] (${c.relPath}) ${oneLine(c.title)} — ${c.anchors.join(", ") || "no anchors"}`;
      })
      .join("\n");
  }

  /**
   * Marks a concurrently filed duplicate claim as merged into a canonical claim.
   * Guardrails:
   * - Original claim `.md` file remains strictly immutable on disk for human auditability.
   * - `duplicateOf` must point to another existing claim that is NOT rejected/refuted/duplicate.
   * - A deterministically confirmed claim cannot be silently overwritten as duplicate.
   */
  async markClaimDuplicate(input: {
    claimId: string;
    duplicateOf: string;
    reason: string;
  }): Promise<ClaimRecord> {
    const claims = this.loadIndex();
    const target = claims.find((c) => c.id.toUpperCase() === input.claimId.trim().toUpperCase());
    if (!target) {
      throw new Error(`Unknown claim ${input.claimId}`);
    }
    const canonical = claims.find((c) => c.id.toUpperCase() === input.duplicateOf.trim().toUpperCase());
    if (!canonical) {
      throw new Error(`Unknown canonical claim ${input.duplicateOf}`);
    }
    if (target.id === canonical.id) {
      throw new Error(`Cannot mark ${target.id} as a duplicate of itself`);
    }
    if (target.status === "confirmed") {
      throw new Error(`Cannot mark confirmed claim ${target.id} as duplicate`);
    }
    if (canonical.status === "duplicate" || canonical.status === "rejected" || canonical.status === "refuted") {
      throw new Error(
        `Cannot merge ${target.id} into ${canonical.id} whose status is ${canonical.status}; point to an active canonical claim instead`,
      );
    }

    const reason = oneLine(input.reason || `Same root cause and entrypoint as ${canonical.id}`);
    target.status = "duplicate";
    target.duplicateOf = canonical.id;
    target.duplicateReason = reason;
    target.updatedAt = nowIso();
    this.saveIndex(claims);
    this.eventBus?.emit({
      type: "claim_duplicated",
      claimId: target.id,
      duplicateOf: canonical.id,
      reason,
    });
    return { ...target };
  }

  async recordAdversaryResult(
    input: Omit<AdversaryResult, "reportPath" | "createdAt"> & { reportMarkdown: string },
  ): Promise<AdversaryResult> {
    const claims = this.loadIndex();
    const claim = claims.find((c) => c.id === input.claimId);
    if (!claim) {
      throw new Error(`Cannot record adversary result for unknown claim ${input.claimId}`);
    }

    const safeId = input.claimId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64) || "claim";
    const relReport = `verified/${safeId}/adversary.md`;
    const reportPath = this.file(relReport);
    fs.mkdirSync(path.dirname(reportPath), { recursive: true, mode: 0o700 });
    this.replace(relReport, input.reportMarkdown);

    const result: AdversaryResult = {
      claimId: input.claimId,
      claimVersion: input.claimVersion,
      verdict: input.verdict,
      ...(input.calibratedSeverity ? { calibratedSeverity: input.calibratedSeverity } : {}),
      ...(input.attackerClass ? { attackerClass: input.attackerClass } : {}),
      ...(typeof input.defaultConfig === "boolean" ? { defaultConfig: input.defaultConfig } : {}),
      ...(input.configPrecondition ? { configPrecondition: input.configPrecondition } : {}),
      agentId: input.agentId,
      model: input.model,
      family: input.family,
      heterogeneous: input.heterogeneous,
      sameFamilyWarning: input.sameFamilyWarning,
      summary: oneLine(input.summary),
      counterEvidenceAnchors: input.counterEvidenceAnchors,
      reportPath: relReport,
      createdAt: nowIso(),
    };

    claim.adversaryVerdict = result;
    if (result.calibratedSeverity && result.calibratedSeverity !== claim.severity) {
      if (!claim.originalSeverity) {
        claim.originalSeverity = claim.severity;
      }
      claim.severity = result.calibratedSeverity;
    }
    if (result.attackerClass) {
      claim.attackerClass = result.attackerClass;
    }
    if (typeof result.defaultConfig === "boolean") {
      claim.defaultConfig = result.defaultConfig;
    }
    if (result.configPrecondition !== undefined) {
      claim.configPrecondition = result.configPrecondition;
    } else if (result.defaultConfig === true) {
      claim.configPrecondition = undefined;
    }
    claim.status =
      result.verdict === "PASS"
        ? "passed"
        : result.verdict === "REJECT"
          ? "rejected"
          : "need_evidence";
    claim.updatedAt = result.createdAt;
    this.saveIndex(claims);
    this.eventBus?.emit({ type: "adversary_verdict", result });
    return result;
  }

  async recordVerificationResult(
    input: Omit<VerificationRecord, "reportPath" | "createdAt"> & { reportMarkdown: string },
  ): Promise<VerificationRecord> {
    // P0-2 HARD INVARIANT GUARD: CONFIRMED is impossible at the storage layer without deterministic replay passing!
    if (input.verdict === "CONFIRMED" && input.replayPassed !== true) {
      throw new Error(
        `Invariant violation: cannot persist CONFIRMED for ${input.claimId} without deterministic replay passing (replayPassed=${String(input.replayPassed)}).`,
      );
    }

    const claims = this.loadIndex();
    const claim = claims.find((c) => c.id === input.claimId);
    if (!claim) {
      throw new Error(`Cannot record verification result for unknown claim ${input.claimId}`);
    }

    const safeId = input.claimId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64) || "claim";
    const relReport = `verified/${safeId}/verification.md`;
    // Symlink-proof atomic write with lossless archiving of prior genuine verification reports
    safeAtomicWriteAuditFileSync(
      this.root,
      relReport,
      reconcileAuthoritativeVerificationMarkdown(input.reportMarkdown, input),
      { archivePrevious: true },
    );

    // Keep optional verifier-authored verified/<C>/verdict.md consistent when engine overrides CONFIRMED -> ENV_BLOCKED/REFUTED.
    // Guarded inside try + lstatSync so a hostile symlink at verdict.md can NEVER escape `/audit` or abort persistence.
    if (input.verdict !== "CONFIRMED") {
      try {
        const relVerdictAlias = `verified/${safeId}/verdict.md`;
        const verdictAliasPath = this.file(relVerdictAlias);
        const st = fs.lstatSync(verdictAliasPath, { throwIfNoEntry: false });
        if (st && st.isFile() && !st.isSymbolicLink() && st.nlink === 1) {
          const rawAlias = fs.readFileSync(verdictAliasPath, "utf8");
          const reconciledAlias = reconcileAuthoritativeVerificationMarkdown(rawAlias, input);
          if (reconciledAlias !== rawAlias) {
            safeAtomicWriteAuditFileSync(this.root, relVerdictAlias, reconciledAlias, {
              archivePrevious: false,
            });
          }
        }
      } catch {
        // non-fatal consistency sync
      }
    }

    const result: VerificationRecord = {
      claimId: input.claimId,
      verdict: input.verdict,
      ...(input.blockReason ? { blockReason: input.blockReason } : {}),
      ...(input.proofMode ? { proofMode: input.proofMode } : {}),
      ...(input.sourceBasis ? { sourceBasis: input.sourceBasis } : {}),
      ...(input.maskedByClaimId ? { maskedByClaimId: input.maskedByClaimId } : {}),
      ...(input.localFixPatchPath ? { localFixPatchPath: input.localFixPatchPath } : {}),
      ...(input.localFixPatchSha256 ? { localFixPatchSha256: input.localFixPatchSha256 } : {}),
      ...(input.localFixPatchReviewSummary
        ? { localFixPatchReviewSummary: oneLine(input.localFixPatchReviewSummary) }
        : {}),
      ...(input.runtimeProfile ? { runtimeProfile: input.runtimeProfile } : {}),
      ...(typeof input.defaultConfig === "boolean" ? { defaultConfig: input.defaultConfig } : {}),
      ...(input.configDiff ? { configDiff: input.configDiff } : {}),
      ...(input.observedImpact ? { observedImpact: oneLine(input.observedImpact) } : {}),
      ...(input.negativeControl ? { negativeControl: oneLine(input.negativeControl) } : {}),
      agentId: input.agentId,
      model: input.model,
      tier: input.tier,
      pocPath: input.pocPath,
      pocCommand: input.pocCommand,
      pocSha256: input.pocSha256,
      pocBytes: input.pocBytes,
      replayExitCode: input.replayExitCode,
      replayPassed: input.replayPassed,
      replayLogPath: input.replayLogPath,
      replayLogSha256: input.replayLogSha256,
      summary: oneLine(input.summary),
      missingDependencies: input.missingDependencies,
      selfCheckCommands: input.selfCheckCommands,
      reportPath: relReport,
      createdAt: nowIso(),
    };

    claim.verification = result;
    claim.status =
      result.verdict === "CONFIRMED"
        ? "confirmed"
        : result.verdict === "REFUTED"
          ? "refuted"
          : "env_blocked";
    claim.updatedAt = result.createdAt;
    this.saveIndex(claims);
    this.eventBus?.emit({ type: "verification_result", result });
    return result;
  }

  async recordAskEntry(claimId: string, entry: AskEntry): Promise<void> {
    const claims = this.loadIndex();
    const claim = claims.find((c) => c.id === claimId);
    if (!claim) {
      throw new Error(`Unknown claim ${claimId}`);
    }
    claim.askHistory = [...(claim.askHistory ?? []), entry];
    claim.updatedAt = entry.createdAt;
    this.saveIndex(claims);
    this.eventBus?.emit({ type: "ask_completed", claimId, entry });
  }

  async writeNote(agentId: string, content: string, append = false): Promise<NoteRecord> {
    const safeAgent = sanitizeSegment(agentId, "agent");
    const relPath = `notes/${safeAgent}.md`;
    const filePath = this.file(relPath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    if (append && fs.existsSync(filePath)) {
      fs.appendFileSync(filePath, `\n${content}`, { mode: 0o600 });
    } else {
      this.replace(relPath, content);
    }
    const stat = fs.statSync(filePath);
    const note: NoteRecord = {
      agentId,
      relPath,
      filePath,
      updatedAt: stat.mtime.toISOString(),
      sizeBytes: stat.size,
    };
    this.eventBus?.emit({ type: "note_written", agentId, relPath });
    return note;
  }

  async listNotes(hideNotes = false): Promise<NoteRecord[]> {
    if (hideNotes) return [];
    const dir = this.file("notes");
    if (!fs.existsSync(dir)) return [];
    const notes: NoteRecord[] = [];
    for (const name of fs.readdirSync(dir).sort()) {
      if (!name.endsWith(".md") || name.startsWith(".")) continue;
      const relPath = `notes/${name}`;
      const filePath = this.file(relPath);
      const stat = fs.statSync(filePath);
      notes.push({
        agentId: name.replace(/\.md$/, ""),
        relPath,
        filePath,
        updatedAt: stat.mtime.toISOString(),
        sizeBytes: stat.size,
      });
    }
    return notes;
  }

  async readSafeFile(relPath: string): Promise<{ relPath: string; content: string }> {
    const cleaned = relPath.replace(/^\/+/, "");
    const abs = this.file(cleaned);
    const real = fs.realpathSync(abs);
    if (real !== this.root && !real.startsWith(this.root + path.sep)) {
      throw new Error(`Path escapes audit directory: ${relPath}`);
    }
    const raw = fs.readFileSync(real, "utf8");
    const { content } = parseStored(raw);
    return { relPath: path.relative(this.root, real).replace(/\\/g, "/"), content };
  }

  async writeReport(markdown: string): Promise<string> {
    this.replace(REPORT_REL, markdown);
    return this.file(REPORT_REL);
  }

  async readReport(): Promise<string> {
    const target = this.file(REPORT_REL);
    if (!fs.existsSync(target)) return "";
    return fs.readFileSync(target, "utf8");
  }

  async saveRunMeta(meta: RunMeta): Promise<void> {
    const existing = (await this.loadRunMeta()) ?? {};
    const merged: RunMeta = { ...existing, ...meta, updatedAt: nowIso() };
    for (const [k, v] of Object.entries(meta)) {
      if (v === undefined) {
        delete (merged as Record<string, unknown>)[k];
      }
    }
    this.replace(RUN_META_REL, JSON.stringify(merged, null, 2) + "\n");
  }

  async loadRunMeta(): Promise<RunMeta | null> {
    const target = this.file(RUN_META_REL);
    if (!fs.existsSync(target)) return null;
    try {
      return JSON.parse(fs.readFileSync(target, "utf8")) as RunMeta;
    } catch {
      return null;
    }
  }

  async saveTouchedFiles(relPaths: string[]): Promise<void> {
    const clean = [
      ...new Set(
        relPaths
          .map((p) => p.replace(/\\/g, "/").replace(/^\/+/, "").trim())
          .filter((p) => p && !p.startsWith("..") && !p.includes("\0") && !path.isAbsolute(p)),
      ),
    ].sort();
    this.replace(TOUCHED_FILES_REL, JSON.stringify({ files: clean }) + "\n");
  }

  async loadTouchedFiles(): Promise<string[]> {
    const target = this.file(TOUCHED_FILES_REL);
    if (!fs.existsSync(target)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as { files?: unknown };
      if (!Array.isArray(parsed?.files)) return [];
      return parsed.files
        .filter((f): f is string => typeof f === "string")
        .map((p) => p.replace(/\\/g, "/").replace(/^\/+/, "").trim())
        .filter((p) => p && !p.startsWith("..") && !p.includes("\0") && !path.isAbsolute(p));
    } catch {
      return [];
    }
  }

  async scanForResume(): Promise<ResumeScanResult> {
    await this.init();
    const [existingFacts, existingClaims, existingNotes, meta, priorTouchedFiles] = await Promise.all([
      this.listFacts(false),
      this.listClaims(false),
      this.listNotes(false),
      this.loadRunMeta(),
      this.loadTouchedFiles(),
    ]);

    const pendingReviewClaims = existingClaims.filter(
      (c) => c.status === "pending" || c.status === "in_review",
    );
    const passedUnverifiedClaims = existingClaims.filter(
      (c) => c.status === "passed" || c.status === "verifying",
    );

    const eventsPath = path.join(this.root, "events.jsonl");
    const projected = fs.existsSync(eventsPath) ? projectRunEventsFile(eventsPath) : null;
    const spentCostUsd = Math.max(projected?.totalCostUsd ?? 0, meta?.totalCostUsd ?? 0);
    const priorInputTokens = Math.max(projected?.totalInputTokens ?? 0, meta?.totalInputTokens ?? 0);
    const priorOutputTokens = Math.max(projected?.totalOutputTokens ?? 0, meta?.totalOutputTokens ?? 0);
    const priorCacheReadTokens = Math.max(projected?.totalCacheReadTokens ?? 0, meta?.totalCacheReadTokens ?? 0);
    const priorCacheWriteTokens = Math.max(projected?.totalCacheWriteTokens ?? 0, meta?.totalCacheWriteTokens ?? 0);
    const priorElapsedSec = Math.max(projected?.elapsedSec ?? 0, meta?.elapsedSec ?? 0);
    const priorHasUnpricedUsage = Boolean(projected?.hasUnpricedUsage || meta?.hasUnpricedUsage);
    const lastEventSeq = projected?.lastEventSeq ?? 0;

    const lines: string[] = [
      "## Audit Resume State (Reconstructed from Disk Blackboard)",
      `- Existing Facts: ${existingFacts.length}`,
      `- Existing Claims: ${existingClaims.length} (pending review: ${pendingReviewClaims.length}, passed awaiting dynamic verification: ${passedUnverifiedClaims.length})`,
      `- Prior Spent Cost: $${spentCostUsd.toFixed(3)}`,
    ];

    const activeFacts = existingFacts.filter((f) => f.status !== "superseded");
    const supersededFacts = existingFacts.filter((f) => f.status === "superseded");
    if (activeFacts.length > 0) {
      lines.push(
        "### Active Facts",
        ...activeFacts.map((f) => `- ${f.id} (${f.relPath}): ${f.title}`),
      );
    }
    if (supersededFacts.length > 0) {
      lines.push(
        `### Superseded / Retired Facts (${supersededFacts.length} — historical only, do NOT treat as active truth)`,
        ...supersededFacts.map(
          (f) => `- ~~${f.id}~~ (${f.relPath}): ${f.title} [superseded by ${f.supersededBy ?? "update"}: ${f.supersededReason ?? ""}]`,
        ),
      );
    }
    if (pendingReviewClaims.length > 0) {
      lines.push(
        "### Claims Pending Adversary Review",
        ...pendingReviewClaims.map((c) => `- ${c.id} (v${c.version}) [${c.severity}]: ${c.title}`),
      );
    }
    if (passedUnverifiedClaims.length > 0) {
      lines.push(
        "### Passed Claims Awaiting Dynamic Verification",
        ...passedUnverifiedClaims.map((c) => `- ${c.id} [${c.severity}]: ${c.title}`),
      );
    }
    const duplicateClaims = existingClaims.filter((c) => c.status === "duplicate");
    if (duplicateClaims.length > 0) {
      lines.push(
        `### Merged / Duplicate Claims (${duplicateClaims.length} — already deduplicated, do NOT re-verify)`,
        ...duplicateClaims.map(
          (c) =>
            `- ~~${c.id}~~ -> ${c.duplicateOf ?? "canonical"}: ${c.title}${c.duplicateReason ? ` (${c.duplicateReason})` : ""}`,
        ),
      );
    }
    if (existingNotes.length > 0) {
      lines.push(
        `### Prior Round Notes (${existingNotes.length} files)`,
        existingNotes.map((n) => n.relPath).join(", "),
      );
    }

    return {
      auditDir: this.root,
      existingFacts,
      existingClaims,
      pendingReviewClaims,
      passedUnverifiedClaims,
      existingNotes,
      spentCostUsd,
      priorInputTokens,
      priorOutputTokens,
      priorCacheReadTokens,
      priorCacheWriteTokens,
      priorElapsedSec,
      priorHasUnpricedUsage,
      priorTouchedFiles,
      lastEventSeq,
      resumeBrief: lines.join("\n"),
    };
  }
}
