/**
 * Single gate for every user-facing failure string. Backend text is normalized and
 * scrubbed of host paths, then localized to the active UI locale before reaching
 * any toast, inline notice, or run banner.
 */

import { ApiError } from "./api";
import { getLocale, t, type MessageKey } from "./i18n";
import { HOST_PATH_RE } from "./paths";

const CJK_RE = /[\u3400-\u9fff]/;

/** Known backend phrases (English & legacy Chinese), mapped to localized actionable messages. */
const KNOWN_MESSAGES: Array<[RegExp, MessageKey]> = [
  [/run is already (active|live)/i, "err.runAlreadyActive"],
  [/invalid json/i, "err.invalidJson"],
  [/content-type must be application\/json/i, "err.unsupportedMedia"],
  [/request body (is required|must be a json object)/i, "err.incompleteBody"],
  [/request body exceeds/i, "err.bodyTooLarge"],
  [/skill file exceeds/i, "err.skillTooLarge"],
  [/invalid skill slug|技能标识必须为/i, "err.invalidSkillSlug"],
  [/outside managed skills directory|invalid skill directory|无权读取该技能文件/i, "err.outsideManagedSkills"],
  [/skill file (path escapes|not found)|target is not a file|技能文件不存在/i, "err.skillFileMissing"],
  [/target repository directory does not exist/i, "err.repoDirMissing"],
  [/(repo)?path must exist and be a directory|not a directory|必须是存在的本地目录/i, "err.dirMissing"],
  [/missing repopath|cannot resume|cannot start fresh round/i, "err.missingRepo"],
  [/claim .* not found/i, "err.claimNotFound"],
  [/budgetusd|wallclockminutes|预算和时长必须为非负数/i, "err.invalidBudget"],
  [/maxconcurrentagents/i, "err.invalidConcurrency"],
  [/childbudgetshare/i, "err.invalidBudgetShare"],
  [/staticSandboxMode/i, "err.invalidSandbox"],
  [/behavior must be/i, "err.invalidBehavior"],
  [/role must be adversary or verifier/i, "err.invalidAskRole"],
  [/failed to register model/i, "err.modelRegisterFailed"],
  [/escapes the static directory/i, "err.pathEscapes"],
  [/目录配置已变化|directory configuration changed/i, "err.dirConfigChanged"],
  [/消息内容不能为空|message content cannot be empty/i, "err.emptyMessage"],
  [/no api key configured for role|未配置 API 密钥/i, "err.roleMissingKey"],
  [/上传文件超过上限|uploaded file exceeds/i, "err.uploadTooLarge"],
  [/上传文件内容为空|uploaded file is empty/i, "err.uploadEmpty"],
  [/同步 models\.dev 价格表失败|failed to sync models\.dev/i, "err.pricingSyncFailed"],
  [/分支名称不合法|版本标识不合法|目标版本不合法|invalid git ref/i, "err.gitRefInvalid"],
  [/请输入有效的 HTTPS Git|valid HTTPS Git repository URL/i, "err.gitUrlInvalid"],
  [/仅支持通过 HTTPS\/HTTP 协议|only HTTPS\/HTTP Git/i, "err.gitHttpOnly"],
  [/克隆 Git 仓库失败|failed to clone git/i, "err.gitCloneFailed"],
  [/仅 Git 仓库项目支持同步|only git projects support syncing/i, "err.gitSyncOnly"],
  [/仅 Git 仓库项目支持按分支|only git projects support branch/i, "err.gitBranchOnly"],
  [/仅 Git 仓库项目支持按指定版本|only git projects support ref/i, "err.gitRefOnly"],
  [/拉取目标版本.*失败|拉取分支.*失败|failed to fetch (ref|branch)/i, "err.gitRefFetchFailed"],
  [/正在审计运行中.*同步|audit is running.*sync/i, "err.gitBusy"],
  [/项目缺少 Git 仓库地址|missing git repository url/i, "err.gitMissingUrl"],
  [/仅支持同步由 Flint 托管|only flint-managed git/i, "err.gitManagedOnly"],
  [/不是有效的 Git 仓库|not a valid git repository/i, "err.gitInvalidWorkspace"],
  [/同步 Git 仓库失败|failed to sync git/i, "err.gitSyncFailed"],
  [/未检测到有效源码文件|no valid source files/i, "err.archiveEmpty"],
  [/解压体积超过 1GB|exceeds 1GB/i, "err.archiveTooLarge"],
  [/仅支持 \.zip|only \.zip/i, "err.archiveUnsupported"],
  [/安全拦截：压缩包|安全拦截：归档|unsafe archive/i, "err.archiveUnsafePath"],
  [/解压导入失败|无法解压该文件|failed to extract archive/i, "err.archiveExtractFailed"],
  [/SKILL\.md 内容不能为空|skill\.md content cannot be empty/i, "err.skillEmpty"],
  [/仅允许从 HTTPS 链接导入|请输入有效的 HTTPS 链接|valid HTTPS URL/i, "err.skillUrlInvalid"],
  [/拉取失败|网络拉取失败|failed to fetch skill/i, "err.skillFetchFailed"],
  [/超过 512KB|exceeds 512KB/i, "err.skillRemoteTooLarge"],
  [/使用访问令牌时必须通过 HTTPS|access tokens require https/i, "err.tokenNeedsHttps"],
  [/网络请求超时|request timed out/i, "err.timeout"],
  [/模型请求失败|model request failed/i, "err.modelFailed"],
  [/模型连接异常|model connection/i, "err.modelConn"],
  [/\bnot found\b/i, "err.notFound"],
  [/^aborted$/i, "err.aborted"],
];

const STATUS_KEYS: Record<number, MessageKey> = {
  400: "err.status.400",
  401: "err.status.401",
  403: "err.status.403",
  404: "err.status.404",
  409: "err.status.409",
  413: "err.status.413",
  415: "err.status.415",
  429: "err.status.429",
  500: "err.status.500",
  502: "err.status.502",
  503: "err.status.503",
  504: "err.status.504",
};

function scrub(text: string): string {
  return text
    .replace(HOST_PATH_RE, "")
    .replace(/\s{2,}/g, " ")
    .replace(/[（(]\s*[）)]/g, "")
    .trim();
}

/** Strips host paths from prose that must stay verbatim (timeline details, run errors). */
export function scrubHostPaths(text: string): string {
  return scrub(text);
}

function translate(text: string): string | null {
  for (const [pattern, key] of KNOWN_MESSAGES) {
    if (pattern.test(text)) return t(key);
  }
  return null;
}

export function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const status = error instanceof ApiError ? error.status : undefined;

  if (status === 0) return t("err.network");

  const cleaned = scrub(raw);
  const known = cleaned ? translate(cleaned) : null;
  if (known) return known;

  const locale = getLocale();
  if (locale === "zh" && cleaned && CJK_RE.test(cleaned)) return cleaned;
  if (locale === "en" && cleaned && !CJK_RE.test(cleaned) && cleaned.length <= 160 && !/^(\d{3}\s)/.test(cleaned)) {
    return cleaned;
  }

  if (status !== undefined && STATUS_KEYS[status]) return t(STATUS_KEYS[status]);
  return t("err.default");
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

const UPSTREAM_STATUS_RE = /\bHTTP\s+(\d{3})\b/i;
const UPSTREAM_NETWORK_RE =
  /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPROTO|ENETUNREACH|EHOSTUNREACH|UND_ERR|aborted|timeout|certificate|self[- ]signed/i;

export function upstreamDetail(detail: string | undefined | null, fallback: string): string {
  const cleaned = scrub(detail ?? "");
  if (!cleaned) return fallback;

  const status = UPSTREAM_STATUS_RE.exec(cleaned);
  if (status) return t("err.upstreamHttp", { status: status[1] });
  if (getLocale() === "zh" && CJK_RE.test(cleaned)) return cleaned;
  if (UPSTREAM_NETWORK_RE.test(cleaned)) return t("err.upstreamNetwork");
  if (getLocale() === "en" && !CJK_RE.test(cleaned) && cleaned.length <= 140) return cleaned;
  return fallback;
}
