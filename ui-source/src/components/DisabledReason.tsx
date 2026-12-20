import "./usability.css";
import type { ReactNode } from "react";

/**
 * Why a group of buttons is grey, and what to do about it — in the page,
 * where a keyboard, a screen reader and a thumb can all reach it. Hover
 * titles alone were the only explanation before, and a phone has no hover.
 *
 * One line per group of controls, not one per row: pass `id` to the buttons'
 * `aria-describedby` where they are focusable, and render this once above the
 * list. Renders nothing when there is no reason.
 */
export function DisabledReason({ id, children }: { id?: string; children?: ReactNode }) {
  if (!children) return null;
  return (
    <p id={id} className="why-disabled" data-testid="why-disabled">
      <span aria-hidden="true">ⓘ </span>
      {children}
    </p>
  );
}
