import "./usability.css";
import type { ReactNode } from "react";

import type { LeagueState } from "@/domain";
import { tradedPickLabel } from "@/state/draftPicks";
import { millions, posLabel } from "@/util/format";

import { useDialog } from "./useDialog.ts";

type Assets = LeagueState["trades"][number]["fromAssets"];

interface Line {
  key: string;
  name: string;
  detail: string;
  capHit: number;
}

/** What a package is, from the league's own data: names, contracts, this year's cap hits. Display only. */
export function describePackage(
  s: Pick<LeagueState, "players">,
  assets: Assets,
  sender: string,
): { lines: Line[]; capHit: number } {
  const lines: Line[] = [];
  assets.forEach((a, i) => {
    if (a.kind === "pick" && a.pick) {
      lines.push({
        key: `pick${i}`,
        name: a.pick.originalTeam === sender ? `${a.pick.year + 1} Round ${a.pick.round}` : tradedPickLabel(a.pick),
        detail: "Draft pick",
        capHit: 0,
      });
      return;
    }
    const p = s.players[a.playerId ?? ""];
    if (!p) return;
    const hit = p.contract?.cap_hit_by_year[0] ?? 0;
    lines.push({
      key: p.id,
      name: p.name,
      detail: `${posLabel(p.position)} · ${p.overall} OVR · age ${p.age}${
        p.contract ? ` · ${millions(hit)} cap · ${p.contract.years_remaining}y left` : ""
      }`,
      capHit: hit,
    });
  });
  return { lines, capHit: lines.reduce((n, l) => n + l.capHit, 0) };
}

/**
 * The confirmation for accepting a trade. It replaces a bare browser
 * `confirm()` that named the players in one run-on sentence (and, at the
 * deadline, named nothing). It changes no rule: the same accept runs on
 * Confirm, and the server still decides. It lists what goes each way, what
 * each side's contracts cost on this year's cap, and the league's own value
 * read, so the GM sees what they are agreeing to before it cannot be undone.
 */
export function TradeAcceptConfirm({
  send,
  get,
  valueNote,
  warning,
  busy,
  onConfirm,
  onCancel,
}: {
  send: { lines: Line[]; capHit: number };
  get: { lines: Line[]; capHit: number };
  /** e.g. "By the league's value chart: about even" */
  valueNote?: ReactNode;
  warning?: ReactNode;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const ref = useDialog(onCancel);
  const net = Math.round((get.capHit - send.capHit) * 10) / 10;
  const side = (title: string, pkg: typeof send) => (
    <section className="tac-side" aria-label={title}>
      <h3>{title}</h3>
      {pkg.lines.length === 0 ? (
        <p className="decision-muted">Nothing</p>
      ) : (
        <ul>
          {pkg.lines.map((l) => (
            <li key={l.key}>
              <strong>{l.name}</strong>
              <span>{l.detail}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
  return (
    <div className="modal-scrim" onClick={onCancel}>
      <div
        ref={ref}
        className="modal-card tac"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="tac-title"
        aria-describedby="tac-body"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <h2 id="tac-title" className="modal-title">Accept this trade?</h2>
        </div>
        <div id="tac-body" className="modal-body tac-body">
          <div className="tac-grid">
            {side("You send", send)}
            {side("You get", get)}
          </div>
          <p className="tac-cap">
            This year&rsquo;s cap hits: you send {millions(send.capHit)}, you take on {millions(get.capHit)}
            {net !== 0 && <> — {net > 0 ? `${millions(net)} more` : `${millions(-net)} less`} on your cap</>}.
          </p>
          {valueNote && <p className="tac-value">{valueNote}</p>}
          {warning && <p className="tac-warning form-error">{warning}</p>}
          <p className="tac-final">Once accepted it can&rsquo;t be undone.</p>
        </div>
        <div className="modal-foot tac-actions">
          <button type="button" className="btnlink" onClick={onCancel}>
            Keep negotiating
          </button>
          <button type="button" className="btn-primary" disabled={busy} onClick={onConfirm}>
            {busy ? "Working…" : "Accept trade"}
          </button>
        </div>
      </div>
    </div>
  );
}
