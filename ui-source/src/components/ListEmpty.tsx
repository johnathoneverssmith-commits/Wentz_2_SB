import "./usability.css";
import type { ReactNode } from "react";

/**
 * The four reasons a list shows no rows, said apart: still loading, the
 * request failed, there is genuinely nothing, or filters are hiding what
 * there is. Each offers the one action that fits (retry, clear filters).
 * A failure is never worded as "nothing here", and stale rows are never shown
 * as current: pass `kind="error"` and render this instead of the rows.
 */
export type ListEmptyKind = "loading" | "error" | "none" | "filtered";

export function ListEmpty({
  kind,
  children,
  onRetry,
  onClear,
}: {
  kind: ListEmptyKind;
  children: ReactNode;
  onRetry?: (() => void) | undefined;
  onClear?: (() => void) | undefined;
}) {
  return (
    <div
      className={`emptystate emptystate--${kind}`}
      role={kind === "error" ? "alert" : "status"}
      aria-busy={kind === "loading" || undefined}
    >
      <p>{children}</p>
      {kind === "error" && onRetry && (
        <button type="button" className="btnlink" onClick={onRetry}>
          Try again
        </button>
      )}
      {kind === "filtered" && onClear && (
        <button type="button" className="btnlink" onClick={onClear}>
          Clear filters
        </button>
      )}
    </div>
  );
}
