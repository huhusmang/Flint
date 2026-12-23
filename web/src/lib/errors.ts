/**
 * Single gate for every user-facing failure string. Backend text is English and
 * sometimes embeds host paths, so nothing reaches a toast, an inline notice or
 * the run banner without passing through here first.
 */

import { ApiError } from "./api";
import { HOST_PATH_RE } from "./paths";

const NETWORK_MESSAGE = "无法连接 Flint 服务，请确认服务正在运行";
const DEFAULT_MESSAGE = "操作失败，请稍后重试";

const CJK_RE = /[\u3400-\u9fff]/;

/** Known backend phrases, mapped to what the operator can actually do about them. */
const KNOWN_MESSAGES: Array<[RegExp, string]> = [
  [/run is already (active|live)/i, "该审计正在运行中，请先中止或等待其结束"],
  [/invalid json/i, "请求内容格式不正确"],
  [/content-type must be application\/json/i, "请求格式不受支持"],
  [/request body (is required|must be a json object)/i, "请求内容不完整"],
  [/request body exceeds/i, "提交的内容超出大小限制"],
  [/skill file exceeds/i, "技能文件超过 1MB 上限"],
  [/invalid skill slug/i, "技能标识不合法，请使用小写字母、数字、连字符或下划线"],
  [/outside managed skills directory|invalid skill directory/i, "只能管理内置技能目录中的技能"],
  [/skill file (path escapes|not found)|target is not a file/i, "技能文件不存在或不在允许的目录内"],
  [/target repository directory does not exist/i, "目标仓库目录不存在"],
  [/(repo)?path must exist and be a directory|not a directory/i, "目标目录不存在或不是目录"],
  [/missing repopath|cannot resume|cannot start fresh round/i, "该审计缺少仓库信息，无法继续"],
  [/claim .* not found/i, "未找到对应的候选漏洞"],
  [/budgetusd|wallclockminutes/i, "预算与时长必须为非负数（0 表示不限）"],
  [/maxconcurrentagents/i, "并发子代理数必须为正整数"],
  [/childbudgetshare/i, "子代理预算占比需在 0 到 1 之间"],
  [/staticSandboxMode/i, "静态沙箱模式无效"],
  [/behavior must be/i, "投递方式无效"],
  [/role must be adversary or verifier/i, "提问对象无效"],
  [/failed to register model/i, "模型注册失败，请检查模型配置"],
  [/escapes the static directory/i, "路径超出允许范围"],
  [/\bnot found\b/i, "请求的内容不存在"],
  [/^aborted$/i, "操作已取消"],
];

const STATUS_MESSAGES: Record<number, string> = {
  400: "请求参数不正确",
  401: "没有访问权限",
  403: "没有权限执行该操作",
  404: "请求的内容不存在",
  409: "当前状态不允许该操作",
  413: "提交的内容超出大小限制",
  415: "请求格式不受支持",
  429: "操作过于频繁，请稍后重试",
  500: "服务内部错误，请稍后重试",
  502: "上游服务不可用",
  503: "服务暂时不可用",
  504: "服务响应超时",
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
  for (const [pattern, message] of KNOWN_MESSAGES) {
    if (pattern.test(text)) return message;
  }
  return null;
}

/**
 * Backend messages are trusted only when they are already written for humans in
 * Chinese; English jargon degrades to a known phrase or a status-level sentence.
 */
export function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const status = error instanceof ApiError ? error.status : undefined;

  if (status === 0) return NETWORK_MESSAGE;

  const cleaned = scrub(raw);
  if (cleaned && CJK_RE.test(cleaned)) return cleaned;

  const known = cleaned ? translate(cleaned) : null;
  if (known) return known;

  if (status !== undefined && STATUS_MESSAGES[status]) return STATUS_MESSAGES[status];
  return DEFAULT_MESSAGE;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

const UPSTREAM_STATUS_RE = /\bHTTP\s+(\d{3})\b/i;
const UPSTREAM_NETWORK_RE =
  /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPROTO|ENETUNREACH|EHOSTUNREACH|UND_ERR|aborted|timeout|certificate|self[- ]signed/i;

/**
 * Provider probes answer with raw transport text (upstream bodies, Node fetch
 * errors). Only the actionable part survives: a Chinese hint from the backend,
 * the upstream HTTP status, or a plain connectivity sentence.
 */
export function upstreamDetail(detail: string | undefined | null, fallback: string): string {
  const cleaned = scrub(detail ?? "");
  if (!cleaned) return fallback;

  const status = UPSTREAM_STATUS_RE.exec(cleaned);
  if (status) return `上游服务返回 HTTP ${status[1]}`;
  if (CJK_RE.test(cleaned)) return cleaned;
  if (UPSTREAM_NETWORK_RE.test(cleaned)) return "无法连接上游服务，请检查网络与接口地址";
  return fallback;
}
