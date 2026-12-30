import type { ReactNode } from "react";

import "@/design/next-step.css";

/** The next-step bar for a screen whose next step is a plain button: what is ready, a line about it, and the button. */
export function NextStep({ title, note, children }: { title: ReactNode; note?: ReactNode; children: ReactNode }) {
  return (
    <div className="gd-next" role="region" aria-label="Next step">
      <div className="readiness">
        <div className="readiness-top">
          <p>{title}</p>
          {note && <span className="gd-next-note">{note}</span>}
        </div>
        {children}
      </div>
    </div>
  );
}
