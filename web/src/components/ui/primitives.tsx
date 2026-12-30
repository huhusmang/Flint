import {
  forwardRef,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
} from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { useCopy } from "../../lib/useCopy";
import type {
  AdversaryVerdict,
  ChildTaskStatus,
  LeadWorkState,
  Severity,
  VerificationVerdict,
} from "../../types/domain";

export function cx(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

const TRANSITION = "transition-[background-color,border-color,color,box-shadow,opacity] duration-150";
const PRESSABLE =
  "transition-[background-color,border-color,color,box-shadow,opacity,transform] duration-150 active:scale-[0.98]";

/* ------------------------------- buttons -------------------------------- */

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
type ButtonSize = "xs" | "sm" | "md";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: "bg-cta text-cta-ink shadow-cta hover:bg-cta-hover",
  secondary: "border border-line-control bg-canvas text-ink hover:border-line-hover hover:bg-hover",
  ghost: "text-muted hover:bg-hover hover:text-ink",
  danger: "border border-danger/25 bg-danger-tint text-danger hover:border-danger/45",
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  xs: "h-7 gap-1 px-2 text-[12px]",
  sm: "h-7 gap-1.5 px-2.5 text-[12.5px]",
  md: "h-8 gap-2 px-3 text-[13px]",
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
  trailing?: ReactNode;
}

export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  icon,
  trailing,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={cx(
        "flint-focus inline-flex shrink-0 items-center justify-center rounded-lg font-medium whitespace-nowrap select-none",
        PRESSABLE,
        "disabled:pointer-events-none disabled:opacity-45",
        BUTTON_VARIANTS[variant],
        BUTTON_SIZES[size],
        className,
      )}
      {...rest}
    >
      {loading ? <Loader2 className="size-3.5 animate-spin" /> : icon}
      {children}
      {trailing}
    </button>
  );
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  {
    label,
    variant = "ghost",
    size = "md",
    loading = false,
    className,
    children,
    disabled,
    type = "button",
    ...rest
  },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      title={label}
      aria-label={label}
      disabled={disabled || loading}
      className={cx(
        "flint-focus inline-flex items-center justify-center rounded-lg select-none",
        PRESSABLE,
        "disabled:pointer-events-none disabled:opacity-45",
        BUTTON_VARIANTS[variant],
        size === "md" ? "size-8" : "size-7",
        className,
      )}
      {...rest}
    >
      {loading ? <Loader2 className="size-3.5 animate-spin" /> : children}
    </button>
  );
});

/* --------------------------------- pills -------------------------------- */

export type Tone = "neutral" | "ok" | "danger" | "warn" | "info";

const PILL_TONES: Record<Tone, string> = {
  neutral: "bg-hover text-muted",
  ok: "bg-ok-tint text-ok",
  danger: "bg-danger-tint text-danger",
  warn: "bg-warn-tint text-warn",
  info: "bg-info-tint text-info",
};

export function Pill({
  tone = "neutral",
  children,
  className,
  mono = false,
  title,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
  mono?: boolean;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cx(
        "inline-flex h-5 items-center gap-1 rounded-full px-2 text-[11.5px] leading-none font-medium whitespace-nowrap",
        mono && "font-mono",
        PILL_TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function LiveDot({ tone = "info", pulse = true }: { tone?: Tone; pulse?: boolean }) {
  const color =
    tone === "ok"
      ? "bg-ok"
      : tone === "danger"
        ? "bg-danger"
        : tone === "warn"
          ? "bg-warn"
          : tone === "info"
            ? "bg-info"
            : "bg-faint";
  return (
    <span className="relative flex size-2 shrink-0 items-center justify-center">
      {pulse ? <span className={cx("absolute inset-0 animate-ping rounded-full opacity-55", color)} /> : null}
      <span className={cx("size-1.5 rounded-full", color)} />
    </span>
  );
}

export function LeadStatePill({ state }: { state: LeadWorkState }) {
  const { t } = useI18n();
  const tone: Tone =
    state === "working"
      ? "info"
      : state === "waiting_for_children"
        ? "info"
        : state === "completed"
          ? "ok"
          : state === "failed"
            ? "danger"
            : "neutral";
  const live = state === "working" || state === "waiting_for_children";
  return (
    <Pill tone={tone}>
      {live ? <LiveDot tone={tone} /> : null}
      {t(`leadState.${state}`)}
    </Pill>
  );
}

export function AgentStatusPill({ status }: { status: ChildTaskStatus }) {
  const { t } = useI18n();
  const tone: Tone =
    status === "running" ? "info" : status === "completed" ? "ok" : status === "failed" ? "danger" : "neutral";
  return (
    <Pill tone={tone}>
      {status === "running" ? <LiveDot tone="info" /> : null}
      {t(`childStatus.${status}`)}
    </Pill>
  );
}

export function SeverityDot({ severity }: { severity: Severity }) {
  const color =
    severity === "critical" ? "bg-danger" : severity === "high" ? "bg-warn" : severity === "medium" ? "bg-info" : "bg-faint";
  return <span className={cx("size-1.5 shrink-0 rounded-full", color)} aria-hidden="true" />;
}

export function SeverityPill({ severity }: { severity: Severity }) {
  const { t } = useI18n();
  const tone: Tone = severity === "critical" ? "danger" : severity === "high" ? "warn" : "neutral";
  return <Pill tone={tone}>{t(`severity.${severity}`)}</Pill>;
}

export function AdversaryVerdictPill({ verdict }: { verdict: AdversaryVerdict }) {
  const { t } = useI18n();
  const tone: Tone = verdict === "PASS" ? "ok" : verdict === "REJECT" ? "danger" : "warn";
  return <Pill tone={tone}>{t(`adversaryVerdict.${verdict}`)}</Pill>;
}

export function VerificationPill({ verdict }: { verdict: VerificationVerdict }) {
  const { t } = useI18n();
  const tone: Tone = verdict === "CONFIRMED" ? "ok" : verdict === "REFUTED" ? "danger" : "warn";
  return <Pill tone={tone}>{t(`verification.${verdict}`)}</Pill>;
}

export function FamilyPill({
  family,
  warning = false,
}: {
  family: string | undefined;
  warning?: boolean;
}) {
  const { t } = useI18n();
  if (!family) return null;
  return (
    <Pill
      tone={warning ? "warn" : "neutral"}
      mono
      title={warning ? t("ui.family.sameFamilyTitle") : t("ui.family.title")}
    >
      {family}
      {warning ? ` · ${t("ui.family.sameTag")}` : ""}
    </Pill>
  );
}

/* -------------------------------- inputs -------------------------------- */

export function Field({
  label,
  hint,
  children,
  htmlFor,
  className,
}: {
  label: string;
  hint?: ReactNode;
  children: ReactNode;
  htmlFor?: string;
  className?: string;
}) {
  return (
    <div className={cx("flex flex-col gap-1.5", className)}>
      <label htmlFor={htmlFor} className="text-[12.5px] font-medium text-muted">
        {label}
      </label>
      {children}
      {hint ? <p className="text-[11.5px] leading-relaxed text-faint">{hint}</p> : null}
    </div>
  );
}

const CONTROL_BASE = cx(
  "flint-focus w-full rounded-lg border border-line-control bg-canvas px-2.5 text-[13px] text-ink",
  "placeholder:text-faint hover:border-line-hover disabled:opacity-50",
  TRANSITION,
);

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  function Input({ className, ...rest }, ref) {
    return <input ref={ref} className={cx(CONTROL_BASE, "h-8", className)} {...rest} />;
  },
);

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, ...rest }, ref) {
    return (
      <textarea ref={ref} className={cx(CONTROL_BASE, "resize-y py-2 leading-relaxed", className)} {...rest} />
    );
  },
);

export function SwitchControl({
  checked,
  onChange,
  label,
  disabled,
  size = "md",
  className,
}: {
  checked: boolean;
  onChange: () => void;
  label: string;
  disabled?: boolean;
  size?: "sm" | "md";
  className?: string;
}) {
  const compact = size === "sm";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onChange}
      className={cx(
        "flint-focus relative shrink-0 rounded-full border disabled:opacity-50",
        compact ? "h-4 w-7" : "mt-0.5 h-5 w-9",
        TRANSITION,
        checked ? "border-cta bg-cta" : "border-line-control bg-subtle hover:border-line-hover",
        className,
      )}
    >
      <span
        className={cx(
          "absolute top-1/2 left-0 -translate-y-1/2 rounded-full transition-transform duration-150",
          compact ? "size-3" : "size-3.5",
          checked
            ? compact
              ? "translate-x-[12px] bg-cta-ink"
              : "translate-x-[18px] bg-cta-ink"
            : "translate-x-[2px] bg-faint",
        )}
      />
    </button>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  description,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p className="text-[13px] text-ink">{label}</p>
        {description ? (
          <p className="mt-1 text-[12px] leading-relaxed text-muted">{description}</p>
        ) : null}
      </div>
      <SwitchControl
        checked={checked}
        onChange={() => onChange(!checked)}
        label={label}
        disabled={disabled}
      />
    </div>
  );
}

export interface SegmentOption<T extends string> {
  id: T;
  label: string;
  hint?: string;
  icon?: ReactNode;
  disabled?: boolean;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className,
  fullWidth = false,
}: {
  options: Array<SegmentOption<T>>;
  value: T;
  onChange: (id: T) => void;
  ariaLabel: string;
  className?: string;
  fullWidth?: boolean;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className={cx(
        fullWidth ? "flex w-full items-center gap-1 rounded-lg bg-subtle p-1" : "inline-flex items-center gap-1 rounded-lg bg-subtle p-1",
        className,
      )}
    >
      {options.map((option) => {
        const active = option.id === value;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={option.disabled}
            title={option.hint}
            onClick={() => onChange(option.id)}
            className={cx(
              "flint-focus inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2.5 text-[12px] whitespace-nowrap",
              fullWidth && "flex-1",
              TRANSITION,
              "disabled:cursor-not-allowed disabled:opacity-40",
              active
                ? "bg-elevated font-medium text-ink shadow-card ring-1 ring-line"
                : "text-muted hover:text-ink",
            )}
          >
            {option.icon}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------- feedback ------------------------------- */

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cx("size-4 animate-spin text-muted", className)} />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx("animate-pulse rounded-md bg-hover", className)} />;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
      {icon ? <div className="text-faint">{icon}</div> : null}
      <div className="space-y-1">
        <p className="text-[13.5px] font-medium text-ink">{title}</p>
        {description ? (
          <p className="mx-auto max-w-md text-[12.5px] leading-relaxed text-muted">{description}</p>
        ) : null}
      </div>
      {action}
    </div>
  );
}

export function CopyButton({
  value,
  label,
  size = "sm",
}: {
  value: string;
  label?: string;
  size?: ButtonSize;
}) {
  const { t } = useI18n();
  const { copied, copy } = useCopy();
  return (
    <Button
      size={size}
      variant="ghost"
      onClick={() => copy(value)}
      icon={copied ? <Check className="size-3.5 text-ok" /> : <Copy className="size-3.5" />}
    >
      {copied ? t("action.copied") : (label ?? t("action.copy"))}
    </Button>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded border border-line bg-subtle px-1 py-0.5 font-mono text-[10px] leading-none text-faint">
      {children}
    </kbd>
  );
}

export function Card({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx("rounded-xl border border-line bg-elevated shadow-card", className)}>{children}</div>
  );
}

export function ErrorNotice({
  message,
  onRetry,
  className,
}: {
  message: string;
  onRetry?: () => void;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <div
      className={cx(
        "flex items-start justify-between gap-3 rounded-lg bg-danger-tint px-3 py-2 text-[12.5px] text-danger",
        className,
      )}
    >
      <span className="min-w-0 break-words leading-relaxed">{message}</span>
      {onRetry ? (
        <Button size="sm" variant="danger" onClick={onRetry}>
          {t("action.retry")}
        </Button>
      ) : null}
    </div>
  );
}

/* --------------------------------- tabs --------------------------------- */

export interface TabItem<T extends string> {
  id: T;
  label: string;
  count?: number;
  hint?: string;
}

export function Tabs<T extends string>({
  items,
  value,
  onChange,
  className,
  compact = false,
}: {
  items: Array<TabItem<T>>;
  value: T;
  onChange: (id: T) => void;
  className?: string;
  compact?: boolean;
}) {
  return (
    <div
      role="tablist"
      className={cx(
        "flint-scrollbar-none flex items-center overflow-x-auto",
        compact ? "gap-3" : "gap-5",
        className,
      )}
    >
      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            title={item.hint}
            onClick={() => onChange(item.id)}
            className={cx(
              "flint-focus relative flex h-9 shrink-0 items-center gap-1.5 border-b-2 whitespace-nowrap",
              TRANSITION,
              compact ? "text-[12px]" : "text-[13px]",
              active
                ? "border-ink text-ink"
                : "border-transparent text-muted hover:text-ink",
            )}
          >
            {item.label}
            {typeof item.count === "number" ? (
              <span className={cx("font-mono text-[11px] tabular-nums", active ? "text-muted" : "text-faint")}>
                {item.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/* -------------------------------- layout -------------------------------- */

export function PanelHeader({
  title,
  meta,
  actions,
  className,
}: {
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx("flex h-11 shrink-0 items-center justify-between gap-3 border-b border-line px-3", className)}>
      <div className="flex min-w-0 items-center gap-2">
        <h2 className="truncate text-[13px] font-medium text-ink">{title}</h2>
        {meta}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
    </div>
  );
}

export function Metric({
  label,
  value,
  tone = "default",
  hint,
}: {
  label: string;
  value: ReactNode;
  tone?: "default" | "ok" | "danger" | "warn" | "info";
  hint?: string;
}) {
  const toneClass =
    tone === "ok"
      ? "text-ok"
      : tone === "danger"
        ? "text-danger"
        : tone === "warn"
          ? "text-warn"
          : tone === "info"
            ? "text-info"
            : "text-ink";
  return (
    <div className="min-w-0">
      <p className="truncate text-[12px] text-muted" title={hint}>
        {label}
      </p>
      <p className={cx("mt-1 font-mono text-[13px] tabular-nums", toneClass)}>{value}</p>
    </div>
  );
}

export function ProgressBar({
  ratio,
  tone = "ink",
  label,
  className,
}: {
  ratio: number;
  tone?: "ink" | "ok" | "danger" | "warn";
  label?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const clamped = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
  const fill =
    tone === "ok" ? "bg-ok" : tone === "danger" ? "bg-danger" : tone === "warn" ? "bg-warn" : "bg-ink";
  return (
    <div
      role="progressbar"
      aria-valuenow={Math.round(clamped * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label ?? t("ui.progress.defaultLabel")}
      className={cx("h-1 w-full overflow-hidden rounded-full bg-hover", className)}
    >
      <div className={cx("h-full transition-[width] duration-300", fill)} style={{ width: `${clamped * 100}%` }} />
    </div>
  );
}
