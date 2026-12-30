import { useEffect } from "react";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { useApp, type Toast, type ToastTone } from "../../lib/store";
import { IconButton, cx } from "./primitives";

const TONE_ICON: Record<ToastTone, typeof Info> = {
  ok: CheckCircle2,
  danger: XCircle,
  warn: AlertTriangle,
  info: Info,
};

const TONE_ICON_COLOR: Record<ToastTone, string> = {
  ok: "text-ok",
  danger: "text-danger",
  warn: "text-warn",
  info: "text-info",
};

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: (id: number) => void }) {
  const { t } = useI18n();
  useEffect(() => {
    const timer = window.setTimeout(() => onDismiss(toast.id), 6500);
    return () => window.clearTimeout(timer);
  }, [toast.id, onDismiss]);

  const Icon = TONE_ICON[toast.tone];
  const urgent = toast.tone === "danger" || toast.tone === "warn";
  return (
    <div
      role={urgent ? "alert" : "status"}
      className="flint-toast pointer-events-auto flex w-full items-start gap-2.5 rounded-xl border border-line bg-elevated px-3.5 py-3 shadow-pop"
    >
      <Icon className={cx("mt-0.5 size-4 shrink-0", TONE_ICON_COLOR[toast.tone])} />
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-medium text-ink">{toast.title}</p>
        {toast.description ? (
          <p className="mt-0.5 break-words text-[12px] leading-relaxed text-muted">{toast.description}</p>
        ) : null}
      </div>
      <IconButton label={t("ui.toast.dismiss")} size="sm" onClick={() => onDismiss(toast.id)}>
        <X className="size-3.5" />
      </IconButton>
    </div>
  );
}

export function ToastViewport() {
  const { state, actions } = useApp();
  if (state.toasts.length === 0) return null;
  return (
    <div className="pointer-events-none fixed top-16 right-5 z-50 flex w-full max-w-sm flex-col gap-2">
      {state.toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={actions.dismissToast} />
      ))}
    </div>
  );
}
