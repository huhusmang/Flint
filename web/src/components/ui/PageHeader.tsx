import type { ReactNode } from "react";

/**
 * The single page header grammar shared by every view: fixed 52px, full width,
 * title left, compact view controls in the middle, actions on the right.
 */
export function PageHeader({
  title,
  controls,
  actions,
}: {
  title: ReactNode;
  controls?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="flex h-[52px] shrink-0 items-center justify-between gap-4 border-b border-line px-6">
      <div className="flex min-w-0 items-center gap-2">
        {typeof title === "string" ? (
          <h1 className="shrink-0 text-[15px] font-semibold tracking-[-0.01em] text-ink">{title}</h1>
        ) : (
          title
        )}
      </div>
      <div className="flex min-w-0 flex-1 items-center gap-2">{controls}</div>
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </header>
  );
}

/** Full-width workspace body: edge-to-edge, never a centered blog column. */
export function PageBody({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={`flex min-h-0 flex-1 flex-col ${className ?? ""}`}>{children}</div>;
}
