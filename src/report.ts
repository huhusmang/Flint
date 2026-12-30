import path from "node:path";
import type { AttackerClass, AuditConfig, ClaimRecord, FactRecord, TelemetrySnapshot } from "./types.js";

const SEVERITY_ORDER: Record<string, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const STATUS_ORDER: Record<string, number> = {
  confirmed: 0,
  env_blocked: 1,
  passed: 2,
  verifying: 3,
  need_evidence: 4,
  pending: 5,
  in_review: 6,
  refuted: 7,
  rejected: 8,
  duplicate: 9,
};

const ATTACKER_CLASS_ORDER: Record<AttackerClass, number> = {
  external_unauth: 0,
  external_interaction: 1,
  authenticated_low: 2,
  privileged_or_local: 3,
};

const ATTACKER_CLASS_LABELS: Record<AttackerClass, string> = {
  external_unauth: "外部未认证",
  external_interaction: "外部需交互",
  authenticated_low: "低权已认证",
  privileged_or_local: "高权/内部",
};

const PROOF_MODE_LABELS: Record<string, string> = {
  real_service: "真实服务实例",
  direct_import: "直接导入（局部）",
  extracted_harness: "源码抽取（局部）",
};

function isRealServiceConfirmed(c: ClaimRecord): boolean {
  return c.status === "confirmed" && c.verification?.proofMode === "real_service";
}

function formatAttackerPrecondition(c: ClaimRecord): string {
  const parts: string[] = [];
  if (c.attackerClass) {
    parts.push(ATTACKER_CLASS_LABELS[c.attackerClass]);
  }
  if (c.defaultConfig === false) {
    parts.push("非默认配置");
  } else if (c.defaultConfig === true && parts.length > 0) {
    parts.push("默认配置");
  }
  return parts.length > 0 ? parts.join(" · ") : "—";
}

function formatSeverityCell(c: ClaimRecord): string {
  if (c.originalSeverity && c.originalSeverity !== c.severity) {
    return `${c.severity.toUpperCase()} *(原 ${c.originalSeverity.toUpperCase()})*`;
  }
  return c.severity.toUpperCase();
}

export interface GenerateReportInput {
  config: AuditConfig;
  telemetry: TelemetrySnapshot;
  facts: FactRecord[];
  claims: ClaimRecord[];
  leadSummary: string;
}

/**
 * Generates a decision-grade /audit/REPORT.md:
 * 1. Concise posture headline distinguishing real-service E2E proofs vs local reproductions
 * 2. Honest coverage & blind-spot declaration (untouched dirs, same-family warning, dynamic status)
 * 3. Tiered actionable findings table (Real-Service E2E -> Local Repro -> ENV_BLOCKED -> Static PASS),
 *    prioritizing external default-config threats over privileged/non-default preconditions
 * 4. Detailed finding dossiers (threat posture, Adversary calibration, Verifier PoC + configDiff + negativeControl)
 * 5. Excluded/Refuted log with counter-evidence anchors for human spot-checking
 */
export function generateAuditReport(input: GenerateReportInput): string {
  const { config, telemetry, facts, claims, leadSummary } = input;
  const sorted = [...claims].sort((a, b) => {
    const sDiff = (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9);
    if (sDiff !== 0) return sDiff;
    // Within confirmed claims, real-service E2E proofs always rank above local module reproductions
    if (a.status === "confirmed" && b.status === "confirmed") {
      const pDiff = (isRealServiceConfirmed(a) ? 0 : 1) - (isRealServiceConfirmed(b) ? 0 : 1);
      if (pDiff !== 0) return pDiff;
    }
    // External attacker threats rank ahead of privileged/local preconditions
    const aAtk = a.attackerClass ? ATTACKER_CLASS_ORDER[a.attackerClass] : 2;
    const bAtk = b.attackerClass ? ATTACKER_CLASS_ORDER[b.attackerClass] : 2;
    if (aAtk !== bAtk) return aAtk - bAtk;
    // Default-config exploitable findings rank ahead of non-default config findings
    const aDef = a.defaultConfig === false ? 1 : 0;
    const bDef = b.defaultConfig === false ? 1 : 0;
    if (aDef !== bDef) return aDef - bDef;
    return (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9);
  });

  const confirmed = sorted.filter((c) => c.status === "confirmed");
  const realServiceConfirmed = confirmed.filter(isRealServiceConfirmed);
  const localReproConfirmed = confirmed.filter((c) => !isRealServiceConfirmed(c));
  const afterLocalFixesConfirmed = confirmed.filter(
    (c) => c.verification?.sourceBasis === "after_local_fixes",
  );
  const envBlocked = sorted.filter((c) => c.status === "env_blocked");
  const infraBlocked = envBlocked.filter((c) => c.verification?.blockReason === "infra");
  const maskedBlocked = envBlocked.filter((c) => c.verification?.blockReason === "masked");
  const targetEnvBlocked = envBlocked.filter(
    (c) => c.verification?.blockReason !== "infra" && c.verification?.blockReason !== "masked",
  );
  const staticPassed = sorted.filter((c) => c.status === "passed" || c.status === "verifying");
  const excluded = sorted.filter((c) => c.status === "rejected" || c.status === "refuted");
  const duplicates = sorted.filter((c) => c.status === "duplicate");
  const actionable = [...confirmed, ...envBlocked, ...staticPassed];
  const externalActionable = actionable.filter(
    (c) => c.attackerClass !== "privileged_or_local" && c.defaultConfig !== false,
  );
  const conditionalOrPrivileged = actionable.filter(
    (c) => c.attackerClass === "privileged_or_local" || c.defaultConfig === false,
  );

  const repoDisplayName = path.basename(config.repoPath.replace(/[\\/]+$/, "")) || "repo";
  const maskedClause = maskedBlocked.length > 0 ? `、${maskedBlocked.length} 条前置漏洞遮蔽待解封项` : "";
  const infraClause = infraBlocked.length > 0 ? `、${infraBlocked.length} 条验证基础设施受阻待重跑项` : "";
  const condClause =
    conditionalOrPrivileged.length > 0
      ? `（其中 ${externalActionable.length} 条属外部/默认配置可触达，${conditionalOrPrivileged.length} 条需高权/内部或非默认配置前提）`
      : "";

  const confirmedSummaryParts: string[] = [];
  if (realServiceConfirmed.length > 0) {
    confirmedSummaryParts.push(`${realServiceConfirmed.length} 条真实实例端到端实锤`);
  }
  if (localReproConfirmed.length > 0) {
    confirmedSummaryParts.push(`${localReproConfirmed.length} 条局部代码复现`);
  }
  if (afterLocalFixesConfirmed.length > 0) {
    confirmedSummaryParts.push(`含 ${afterLocalFixesConfirmed.length} 条修复前置漏洞后复现`);
  }

  const postureHeadline =
    confirmed.length > 0
      ? `发现 ${confirmed.length} 条经断网容器独立复跑通过的漏洞（${confirmedSummaryParts.join("，")}），另保留 ${targetEnvBlocked.length} 条目标/平台环境受限项${maskedClause}${infraClause}与 ${staticPassed.length} 条静态放行待验项${condClause}。`
      : envBlocked.length + staticPassed.length > 0
        ? `未产生动态复跑通过的 PoC，但有 ${targetEnvBlocked.length} 条目标/平台环境受限项（ENV_BLOCKED）${maskedClause}${infraClause}与 ${staticPassed.length} 条经反方证伪放行（PASS）的静态候选洞需结合现场环境确认${condClause}。`
        : `本次审计共审阅 ${telemetry.touchedFilesCount}/${telemetry.totalSourceFilesCount} 个源码文件，未发现穿过独立证伪官的高确定性漏洞（已排除 ${excluded.length} 条误报/撤回/运行时拦截线索）。`;

  const totalInput = telemetry.totalInputTokens ?? 0;
  const totalOutput = telemetry.totalOutputTokens ?? 0;
  const totalCacheRead = telemetry.totalCacheReadTokens ?? 0;
  const totalTokens = totalInput + totalOutput + totalCacheRead + (telemetry.totalCacheWriteTokens ?? 0);
  const fmtTok = (n: number) =>
    n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : String(n);

  const lines: string[] = [
    `# Flint 安全审计报告`,
    ``,
    `> **态势定调**：${postureHeadline}`,
    ``,
    `## 1. 审计概况与盲区诚实声明`,
    ``,
    `| 维度 | 实测值 |`,
    `| :--- | :--- |`,
    `| **目标仓库** | \`${repoDisplayName}\` |`,
    `| **Run ID** | \`${config.runId}\` |`,
    `| **总花费 / 预算** | ${telemetry.budgetUsd > 0 ? `$${telemetry.totalCostUsd.toFixed(3)} / $${telemetry.budgetUsd.toFixed(2)}` : `$${telemetry.totalCostUsd.toFixed(3)}（不限预算）`} |`,
    ...(totalTokens > 0
      ? [
          `| **Token 用量** | 总计 ${fmtTok(totalTokens)}（输入 ${fmtTok(totalInput)} · 缓存读取 ${fmtTok(totalCacheRead)} · 输出 ${fmtTok(totalOutput)} · 缓存命中 ${Math.round(telemetry.cacheHitRate * 100)}%） |`,
        ]
      : []),
    `| **墙钟耗时** | ${Math.floor(telemetry.elapsedSec / 60)}m${String(telemetry.elapsedSec % 60).padStart(2, "0")}s |`,
    `| **源码文件触达** | ${telemetry.touchedFilesCount} / ${telemetry.totalSourceFilesCount} |`,
    `| **动态验证开关** | ${config.enableDynamicVerification ? "已开启（断网 Docker + 独立复跑验真）" : "未开启（仅静态异构证伪）"} |`,
    `| **实证分级统计** | 真实实例实锤 ${realServiceConfirmed.length} · 局部代码复现 ${localReproConfirmed.length} · 环境受限 ${envBlocked.length} · 静态放行 ${staticPassed.length} |`,
    `| **异构证伪状态** | ${telemetry.sameFamilyWarning ? "**⚠ 同源证伪模式**（Investigator 与 Adversary 同模型家族，建议配第二模型家族以消除同源盲区）" : "已启用跨模型家族异构证伪"} |`,
    `| **去锚定复探轮次** | ${config.freshRound ? "是（物理屏蔽上一轮 notes/）" : "否（常规轮次）"} |`,
    ``,
  ];

  if (telemetry.untouchedDirs.length > 0) {
    lines.push(
      `> [!WARNING]`,
      `> **未触达盲区目录（${telemetry.untouchedDirs.length} 个）**：\`${telemetry.untouchedDirs.join("`, `")}\`。建议视业务暴露面决定是否追加定向审计或 \`--fresh-round\` 补盲。`,
      ``,
    );
  }

  if (leadSummary.trim()) {
    lines.push(`### 总审计官收口摘要`, ``, leadSummary.trim(), ``);
  }

  lines.push(`## 2. 高确定性漏洞总表`, ``);
  if (actionable.length === 0) {
    lines.push(`*无穿过独立证伪官的高确定性漏洞。*`, ``);
  } else {
    lines.push(
      `| ID | 严重度 | 攻击前提 | 证据状态 | 标题 | 关键源码锚点 | 一键复现 / 自检 |`,
      `| :--- | :---: | :---: | :---: | :--- | :--- | :--- |`,
    );
    for (const c of actionable) {
      const afterFixSuffix =
        c.status === "confirmed" && c.verification?.sourceBasis === "after_local_fixes"
          ? `（修复前置 ${c.verification.maskedByClaimId ?? "上游漏洞"} 后）`
          : "";
      const badge =
        c.status === "confirmed"
          ? `${
              isRealServiceConfirmed(c)
                ? "**CONFIRMED** (真实服务)"
                : c.verification?.proofMode
                  ? `**局部复现** (${PROOF_MODE_LABELS[c.verification.proofMode] ?? c.verification.proofMode})`
                  : "**CONFIRMED**"
            }${afterFixSuffix}`
          : c.status === "env_blocked"
            ? c.verification?.blockReason === "infra"
              ? "`ENV_BLOCKED (INFRA)`"
              : c.verification?.blockReason === "masked"
                ? `\`ENV_BLOCKED (前置遮蔽${c.verification.maskedByClaimId ? `: ${c.verification.maskedByClaimId}` : ""})\``
                : "`ENV_BLOCKED`"
            : "`STATIC_PASS`";
      const anchors = c.anchors.map((a) => `\`${a}\``).join(", ") || "—";
      const action =
        c.verification?.pocCommand
          ? `\`${c.verification.pocCommand}\``
          : c.verification?.selfCheckCommands?.[0]
            ? `自检: \`${c.verification.selfCheckCommands[0]}\``
            : "—";
      lines.push(
        `| ${c.id} (v${c.version}) | ${formatSeverityCell(c)} | ${formatAttackerPrecondition(c)} | ${badge} | ${c.title} | ${anchors} | ${action} |`,
      );
    }
    lines.push(``);
  }

  lines.push(`## 3. 详细漏洞档案`, ``);
  if (actionable.length === 0) {
    lines.push(`*无高确定性漏洞详情。*`, ``);
  } else {
    for (const c of actionable) {
      const sevLine =
        c.originalSeverity && c.originalSeverity !== c.severity
          ? `\`${c.severity.toUpperCase()}\`（独立复核校准，原申报 \`${c.originalSeverity.toUpperCase()}\`）`
          : `\`${c.severity.toUpperCase()}\``;
      lines.push(
        `### ${c.id} — ${c.title}`,
        ``,
        `- **严重度**：${sevLine} | **状态**：\`${c.status.toUpperCase()}\` | **版本**：v${c.version}`,
        ...(c.attackerClass || c.defaultConfig !== undefined || c.configPrecondition
          ? [
              `- **攻击前提**：${formatAttackerPrecondition(c)}${c.configPrecondition ? `（${c.configPrecondition}）` : ""}`,
            ]
          : []),
        `- **源码锚点**：${c.anchors.length > 0 ? c.anchors.map((a) => `\`${a}\``).join(", ") : "无"}`,
        `- **声明文件**：\`${c.relPath}\``,
      );
      if (c.adversaryVerdict) {
        const advCal = [
          c.adversaryVerdict.calibratedSeverity
            ? `校准严重度 \`${c.adversaryVerdict.calibratedSeverity.toUpperCase()}\``
            : null,
          c.adversaryVerdict.attackerClass
            ? `攻击者身份 \`${ATTACKER_CLASS_LABELS[c.adversaryVerdict.attackerClass]}\``
            : null,
          c.adversaryVerdict.defaultConfig === false
            ? "非默认配置"
            : c.adversaryVerdict.defaultConfig === true
              ? "默认配置"
              : null,
        ]
          .filter(Boolean)
          .join(" · ");
        lines.push(
          `- **独立证伪官裁决**：\`${c.adversaryVerdict.verdict}\`（模型 \`${c.adversaryVerdict.model}\`，${c.adversaryVerdict.heterogeneous ? "异构家族" : "⚠ 同源模型"}${advCal ? ` · ${advCal}` : ""}）— ${c.adversaryVerdict.summary}`,
        );
      }
      if (c.verification) {
        const blockTag = c.verification.blockReason ? ` (${c.verification.blockReason})` : "";
        const proofDetail = c.verification.proofMode
          ? ` · 验证形态：${PROOF_MODE_LABELS[c.verification.proofMode] ?? c.verification.proofMode}`
          : "";
        const runtimeDetail = c.verification.runtimeProfile
          ? ` · 运行时：\`${c.verification.runtimeProfile}\``
          : "";
        lines.push(
          `- **动态验证官裁决**：\`${c.verification.verdict}\`${blockTag} [${c.verification.tier}]${proofDetail}${runtimeDetail} — ${c.verification.summary}`,
        );
        if (c.verification.sourceBasis === "after_local_fixes") {
          lines.push(
            `- **源码基准**：修复已确认前置漏洞 \`${c.verification.maskedByClaimId ?? "unknown"}\` 后复现（\`after_local_fixes\`）`,
          );
          if (c.verification.localFixPatchPath) {
            const patchHashPart = c.verification.localFixPatchSha256
              ? `（SHA-256: \`${c.verification.localFixPatchSha256}\`）`
              : "";
            lines.push(`- **前置修复补丁**：\`${c.verification.localFixPatchPath}\`${patchHashPart}`);
          }
          if (c.verification.localFixPatchReviewSummary) {
            lines.push(`- **补丁独立复核**：${c.verification.localFixPatchReviewSummary}`);
          }
        } else if (c.verification.blockReason === "masked") {
          lines.push(
            `- **遮蔽前置漏洞**：${c.verification.maskedByClaimId ? `\`${c.verification.maskedByClaimId}\`` : "上游崩溃尚未归档（需先确认前置崩溃后重验）"}`,
          );
        }
        if (c.verification.observedImpact) {
          lines.push(`- **实测影响**：${c.verification.observedImpact}`);
        }
        if (c.verification.negativeControl) {
          lines.push(`- **负向对照**：${c.verification.negativeControl}`);
        }
        if (c.verification.configDiff || c.verification.defaultConfig === false) {
          lines.push(
            `- **验证配置偏离**：${c.verification.configDiff || "非默认配置（详见验证报告）"}`,
          );
        }
        if (c.verification.pocPath) {
          const hashPart = c.verification.pocSha256
            ? `（SHA-256: \`${c.verification.pocSha256}\`${c.verification.pocBytes ? `, ${c.verification.pocBytes} B` : ""}）`
            : "";
          lines.push(`- **PoC 脚本**：\`${c.verification.pocPath}\`${hashPart}`);
        }
        if (c.verification.pocCommand) {
          lines.push(`- **一键复现命令**：\`${c.verification.pocCommand}\``);
        }
        if (c.verification.replayPassed !== undefined) {
          const logHashPart = c.verification.replayLogSha256
            ? `，日志 SHA-256: \`${c.verification.replayLogSha256}\``
            : "";
          lines.push(
            `- **Flint 独立断网复跑验真**：${c.verification.replayPassed ? "通过" : "未通过"}（exitCode=${c.verification.replayExitCode ?? "unknown"}，日志 \`${c.verification.replayLogPath ?? ""}\`${logHashPart}）`,
          );
        }
        if (c.verification.missingDependencies && c.verification.missingDependencies.length > 0) {
          lines.push(`- **缺失环境/外部依赖**：${c.verification.missingDependencies.join(", ")}`);
        }
        if (c.verification.selfCheckCommands && c.verification.selfCheckCommands.length > 0) {
          lines.push(
            `- **给研发的最小现场自检步骤**：`,
            ...c.verification.selfCheckCommands.map((cmd) => `  - \`${cmd}\``),
          );
        }
      }
      if (c.content) {
        lines.push(``, `<details><summary>原始声明详情</summary>`, ``, c.content.trim(), ``, `</details>`);
      }
      lines.push(``);
    }
  }

  lines.push(`## 4. 关键客观事实板（/audit/facts）`, ``);
  if (facts.length === 0) {
    lines.push(`*无记录事实。*`, ``);
  } else {
    const activeFacts = facts.filter((f) => f.status !== "superseded");
    const retiredFacts = facts.filter((f) => f.status === "superseded");
    for (const f of activeFacts) {
      lines.push(
        `- **${f.id}** (\`${f.relPath}\`): ${f.title}${f.anchors.length ? ` — ${f.anchors.map((a) => `\`${a}\``).join(", ")}` : ""}`,
      );
    }
    if (retiredFacts.length > 0) {
      lines.push(``, `<details><summary>已退役 / 被修正事实（${retiredFacts.length} 条）</summary>`, ``);
      for (const f of retiredFacts) {
        lines.push(
          `- ~~**${f.id}**~~ (\`${f.relPath}\`): ${f.title} — 被 \`${f.supersededBy ?? "更新"}\` 替代（${f.supersededReason ?? "已修正"}）`,
        );
      }
      lines.push(``, `</details>`);
    }
    lines.push(``);
  }

  lines.push(`## 5. 排除与证伪记录（供人工抽检防误杀）`, ``);
  if (excluded.length === 0 && duplicates.length === 0) {
    lines.push(`*无被排除或合并条目。*`, ``);
  } else {
    for (const c of excluded) {
      const reason = c.withdrawnReason
        ? `调查员主动撤回（${c.withdrawnReason}）`
        : c.status === "refuted"
          ? `运行时证伪（${c.verification?.summary ?? ""}）`
          : `静态证伪（${c.adversaryVerdict?.summary ?? ""}）`;
      const counter =
        c.adversaryVerdict?.counterEvidenceAnchors?.map((a) => `\`${a}\``).join(", ") || "—";
      lines.push(`- **${c.id}** [${c.severity}] ${c.title} — ${reason} | 反证锚点：${counter}`);
    }
    for (const c of duplicates) {
      lines.push(
        `- ~~**${c.id}**~~ [${c.severity}] ${c.title} — 已并入 **${c.duplicateOf ?? "主条目"}**（${c.duplicateReason ?? "同根因重复提交"}，原文 \`${c.relPath}\`）`,
      );
    }
    lines.push(``);
  }

  return lines.join("\n");
}
