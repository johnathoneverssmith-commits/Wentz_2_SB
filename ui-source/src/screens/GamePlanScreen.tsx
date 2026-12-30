import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { Footer } from "@/components/primitives";
import { GameDayMasthead } from "@/design/GameDayMasthead";
import { GdPage } from "@/design/GdPage";
import { TEAMS_BY_CODE } from "@/data/teams";
import { getMotionLevel } from "@/motion/level";
import { cleanPlan, DEFAULT_PLAN, type GamePlan, isDefaultPlan } from "@/state/gamePlan";
import { viewerTeamCode } from "@/state/selectors";
import { useStore } from "@/state/store";
import { useLeagueActions } from "@/state/useLeagueActions";
import type { PlanPreviewAnswer } from "@/state/planPreview";
import { requestPlanPreview } from "@/state/planPreviewClient";

import "@/design/gameday.css";
import "@/design/gameday-blocks.css";
import "./game-days-gameday.css";

/** What each personnel group is, for the labels. */
const PERSONNEL: { key: "p11" | "p12" | "p13"; label: string; note: string }[] = [
  { key: "p11", label: "11 personnel", note: "one back, one tight end, three receivers" },
  { key: "p12", label: "12 personnel", note: "one back, two tight ends, two receivers" },
  { key: "p13", label: "13 personnel", note: "one back, three tight ends, one receiver" },
];

const signed = (n: number, unit = ""): string => (n > 0 ? `+${n}${unit}` : n < 0 ? `−${Math.abs(n)}${unit}` : `0${unit}`);

/** Raises one share of the mix and takes the difference from the other two, in proportion, so it always sums to 100. */
function setMix(plan: GamePlan, key: "p11" | "p12" | "p13", value: number): GamePlan {
  const others = (["p11", "p12", "p13"] as const).filter((k) => k !== key);
  const rest = 100 - value;
  const have = others.reduce((n, k) => n + plan[k], 0);
  const next = { ...plan, [key]: value } as GamePlan;
  others.forEach((k, i) => {
    next[k] = have > 0 ? Math.round((plan[k] / have) * rest) : Math.round(rest / 2);
    if (i === others.length - 1) next[k] = rest - next[others[0]!];
  });
  return next;
}

function Dial({
  label,
  value,
  min,
  max,
  onChange,
  display,
  low,
  high,
  note,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (n: number) => void;
  display: string;
  low: string;
  high: string;
  note: string;
}) {
  const quiet = value === 0 || display.startsWith("0");
  return (
    <div className="gdy-dial">
      <div className="gdy-dial-head">
        <label>{label}</label>
        <span className={"gdy-dial-value" + (quiet ? " gdy-dial-value--quiet" : "")}>{display}</span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={1}
        value={value}
        aria-label={label}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <div className="gdy-dial-ends">
        <span>← {low}</span>
        <span>{high} →</span>
      </div>
      <p className="gdy-dial-note">{note}</p>
    </div>
  );
}

function Group({ title, blurb, children }: { title: string; blurb: string; children: React.ReactNode }) {
  return (
    <section className="gdy-group">
      <h3 data-group={title} tabIndex={-1}>{title}</h3>
      <p>{blurb}</p>
      {children}
    </section>
  );
}

/** The page's sections, in order: the links at the top go to them. */
const GROUPS = ["Pass or run", "Fourth down", "After touchdowns", "Defense", "Personnel", "Special teams", "Young players", "Running backs"];

function goToGroup(title: string) {
  const heading = document.querySelector<HTMLElement>(`.gdy-group h3[data-group="${title}"]`);
  heading?.focus({ preventScroll: true });
  heading?.scrollIntoView({ block: "start", behavior: getMotionLevel() === "off" ? "auto" : "smooth" });
}

/**
 * The game plan: the dials a coach sets before a set of games. Saved on the
 * GM's team and read by the engine for every game it simulates from then on;
 * games already played aren't touched. A default plan is the engine as it
 * always was, so a GM who never opens this plays exactly as before.
 */
export function GamePlanScreen() {
  const nav = useNavigate();
  const s = useStore();
  const actions = useLeagueActions();
  const code = viewerTeamCode(s);
  const saved = useMemo(() => cleanPlan(code ? s.gamePlans?.[code] : undefined), [s.gamePlans, code]);
  const [plan, setPlan] = useState<GamePlan>(saved);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const status = useRef<HTMLSpanElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);

  // Pick up a plan saved elsewhere (another device, online) when nothing is being edited. Compared by its dials, not
  // by object: online, every league refresh (another GM's move, a refused save) is a new object holding the same plan,
  // and resetting on that threw away whatever the GM was in the middle of setting.
  const savedKey = JSON.stringify(saved);
  const loaded = useRef({ code, key: savedKey });
  useEffect(() => {
    const was = loaded.current;
    loaded.current = { code, key: savedKey };
    if (was.code !== code) setPlan(saved);
    else if (was.key !== savedKey) setPlan((p) => (JSON.stringify(p) === was.key ? saved : p));
  }, [savedKey, code]);
  const dirty = JSON.stringify(plan) !== savedKey;
  const set = (patch: Partial<GamePlan>) => {
    setNote(null);
    setPlan((p) => cleanPlan({ ...p, ...patch }));
  };

  if (!code) {
    return (
      <GdPage code={null} className="gdy">
        <GameDayMasthead code="" compact title="Game plan" heading="Game plan" sub="No team selected." />
        <div className="emptystate">Pick a team in League Setup first.</div>
      </GdPage>
    );
  }
  const meta = TEAMS_BY_CODE[code]!;
  const fourthNote = (zone: string) =>
    `Higher means more fourth downs ${zone} are gone for rather than punted or kicked. It never applies in the final two minutes, where the clock decides.`;

  return (
    <GdPage code={code} className="gdy">
      <GameDayMasthead code={code} compact title="Game plan" heading="Game plan" sub={`${meta.label}. Applies to games not yet simulated.`} />
      <nav className="gdy-jump" aria-label="Parts of the game plan">
        {GROUPS.map((title) => (
          <button key={title} type="button" onClick={() => goToGroup(title)}>
            {title}
          </button>
        ))}
      </nav>
      <div className="gdy-plan">
        <Group title="Pass or run" blurb="How the offense calls its game.">
          <Dial
            label="Pass rate"
            value={plan.passRate}
            min={-15}
            max={15}
            onChange={(n) => set({ passRate: n })}
            display={signed(plan.passRate, " pts")}
            low="more runs"
            high="more passes"
            note="Points added to or taken off the share of plays that are passes. More throws means more yards a play and more sacks and interceptions; more runs shortens the game, and pays only if the back and line turn the extra carries into yards: a running style costs on a roster built to pass."
          />
          <Dial
            label="Quarterback runs"
            value={plan.qbRun}
            min={-100}
            max={100}
            onChange={(n) => set({ qbRun: n })}
            display={signed(plan.qbRun)}
            low="stay in the pocket"
            high="run him"
            note="Scrambles and designed keepers. It is only as good as his legs: an athletic quarterback turns them into yards and slips the rush, one without speed loses yards and takes the sack. Pocket passers should stay put."
          />
        </Group>

        <Group title="Fourth down" blurb="Going for it, by where the ball is. None of these applies in the last two minutes of the game.">
          <Dial
            label="Opponent's red zone"
            value={plan.fourthRedZone}
            min={-100}
            max={100}
            onChange={(n) => set({ fourthRedZone: n })}
            display={signed(plan.fourthRedZone)}
            low="always kick"
            high="always go"
            note={fourthNote("inside the opponent's 20")}
          />
          <Dial
            label="Opponent's territory"
            value={plan.fourthOpp}
            min={-100}
            max={100}
            onChange={(n) => set({ fourthOpp: n })}
            display={signed(plan.fourthOpp)}
            low="always kick"
            high="always go"
            note={fourthNote("between the opponent's 20 and midfield")}
          />
          <Dial
            label="Own territory"
            value={plan.fourthOwn}
            min={-100}
            max={100}
            onChange={(n) => set({ fourthOwn: n })}
            display={signed(plan.fourthOwn)}
            low="always punt"
            high="always go"
            note={fourthNote("in your own half")}
          />
          <Dial
            label="Fourth and short (1-3 yards)"
            value={plan.fourthShort}
            min={-100}
            max={100}
            onChange={(n) => set({ fourthShort: n })}
            display={signed(plan.fourthShort)}
            low="kick or punt"
            high="go for it"
            note="Added on top of the zone dials when there is only a yard or two to get. Nothing here will send the offense out from deep in its own end."
          />
          <Dial
            label="Fourth and long (7+ yards)"
            value={plan.fourthLong}
            min={-100}
            max={100}
            onChange={(n) => set({ fourthLong: n })}
            display={signed(plan.fourthLong)}
            low="kick or punt"
            high="go for it"
            note="Added on top of the zone dials when it is a long way to go. Past fourth-and-14 the offense kicks no matter what, unless it is behind late and has to score."
          />
        </Group>

        <Group title="After touchdowns" blurb="Kick the point, or go for two.">
          <Dial
            label="Two-point tries"
            value={plan.twoPoint}
            min={-100}
            max={100}
            onChange={(n) => set({ twoPoint: n })}
            display={plan.twoPoint === 0 ? "kick it" : signed(plan.twoPoint)}
            low="kick unless a tie is on the line"
            high="go whenever it makes sense"
            note="At zero the team kicks every time, even down 2 at the very end. Higher goes for two where the chart says to (down 2, 5 or 10; up 1, 5 or 8, late in the game), then more and more often in the second half. It never goes for two with a big lead. At any setting but zero, the situation alone decides in the last two minutes."
          />
        </Group>

        <Group title="Defense" blurb="What the defense sends.">
          <Dial
            label="Blitz rate"
            value={plan.blitz}
            min={-100}
            max={100}
            onChange={(n) => set({ blitz: n })}
            display={signed(plan.blitz)}
            low="sit back"
            high="send the house"
            note="More blitzing gets home more often and costs you when it's picked up: the big play behind it. It works best with a strong pass rush first (the D-line), then linebackers who can fly to the ball, then corners and safeties who can cover while the rush gets there. It works worst against a great quarterback behind a great line."
          />
        </Group>

        <Group title="Personnel" blurb="How often the offense lines up each way. The three always add to 100.">
          {PERSONNEL.map((p) => (
            <Dial
              key={p.key}
              label={`${p.label}: ${p.note}`}
              value={plan[p.key]}
              min={0}
              max={100}
              onChange={(n) => {
                setNote(null);
                setPlan((cur) => cleanPlan(setMix(cur, p.key, n)));
              }}
              display={`${plan[p.key]}%`}
              low="never"
              high="every snap"
              note={
                p.key === "p11"
                  ? "The spread look: the most receivers, the most completions, the least help for the run."
                  : p.key === "p12"
                    ? "A second tight end blocks for the run and the passer, and takes a receiver off the field. Only as good as your tight ends: good blockers and a second tight end who can catch make it pay."
                    : "The heavy package: the best run blocking and the least passing game. Three tight ends is only worth it if they can block."
              }
            />
          ))}
        </Group>

        <Group title="Special teams" blurb="Kickoffs and returns. Neither applies in the last two minutes of the game.">
          <Dial
            label="Kickoffs"
            value={plan.kickoff}
            min={-100}
            max={100}
            onChange={(n) => set({ kickoff: n })}
            display={signed(plan.kickoff)}
            low="pin them short"
            high="deep for the touchback"
            note="Deep kicks end up touchbacks more often, and the odd one sails out of bounds. Pinning them short and covering gives them a worse start the better your kicker's leg, but more live returns, and one in a while goes the distance."
          />
          <Dial
            label="Returns"
            value={plan.returns}
            min={-100}
            max={100}
            onChange={(n) => set({ returns: n })}
            display={signed(plan.returns)}
            low="fair catch, take the knee"
            high="bring everything back"
            note="Bringing it back pays if you have a fast, elusive returner and costs if you don't. Fair catching and taking the touchback takes the risk and the big play off the table."
          />
        </Group>

        <Group title="Young players" blurb="Rookies and snaps.">
          <Dial
            label="Rookie playing time"
            value={plan.rookies}
            min={-100}
            max={100}
            onChange={(n) => set({ rookies: n })}
            display={signed(plan.rookies)}
            low="veterans first"
            high="play the rookies"
            note="Higher puts a rookie ahead of a veteran who is only a few points better, so he starts. You give up a little now (never more than four points at a position), and the rookies it plays, the ones starting ahead of a better veteran, grow faster at training camp. Lower keeps the veteran in, and a rookie who would have started grows more slowly for sitting. A rookie on the bench either way is unaffected."
          />
        </Group>

        <Group title="Running backs" blurb="Who carries it.">
          <Dial
            label="Second back's share of runs"
            value={plan.rbCommittee}
            min={0}
            max={50}
            onChange={(n) => set({ rbCommittee: n })}
            display={`${plan.rbCommittee}%`}
            low="one workhorse"
            high="even committee"
            note="A back who shares the work is fresher, but the one behind him is usually worse. Your lead back's numbers rise when he carries more, and your second back's when he does."
          />
        </Group>
      </div>

      <PlanLab plan={plan} />

      {/* Sixteen dials is a long page and Save was at the very end of it. The bar stays at the bottom of the screen while
          the dials scroll, and comes to rest above the footer. What saving did is said beside the button that did it. */}
      <div className="gdy-savebar">
        <span className="gdy-plan-status" role="status" ref={status} tabIndex={-1}>
          {note ?? (isDefaultPlan(plan) ? "This is the standard plan: the game as it's always been played." : dirty ? "Unsaved changes." : "Saved. It applies to every game from the next one simulated.")}
        </span>
        <button
          ref={saveButton}
          type="button"
          className="btn-primary"
          disabled={!dirty || busy}
          onClick={() => {
            setBusy(true);
            void actions
              .saveGamePlan(plan)
              .then((r) => setNote(r.ok ? "Saved. It applies to every game from the next one simulated." : (r.reason ?? "Couldn't save the plan.")))
              .finally(() => {
                setBusy(false);
                // Save is disabled once it has worked, which drops the keyboard back to the top of the page
                const at = document.activeElement;
                if (!at || at === document.body || at === saveButton.current) status.current?.focus({ preventScroll: true });
              });
          }}
        >
          Save plan
        </button>
      </div>

      <Footer>
        <button type="button" disabled={isDefaultPlan(plan)} onClick={() => set(DEFAULT_PLAN)}>
          Reset to standard
        </button>
        <button type="button" onClick={() => nav("/hub")}>
          Back to hub
        </button>
      </Footer>
    </GdPage>
  );
}

/**
 * The preseason lab: play the next game both ways and see what this plan does
 * to the chance of winning it. Only in the preseason — from Week 1 on, a plan
 * is a call made without the answer key, and the win chances shown elsewhere
 * are the standard plan's.
 */
function PlanLab({ plan }: { plan: GamePlan }) {
  const stage = useStore((s) => s.stage);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<PlanPreviewAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tried = useMemo(() => JSON.stringify(plan), [plan]);
  const [measured, setMeasured] = useState<string | null>(null);
  if (stage !== "preseason") return null;
  const stale = answer && measured !== tried;
  const opp = answer ? (TEAMS_BY_CODE[answer.opponent]?.label ?? answer.opponent) : "";
  const delta = answer ? answer.withPlan - answer.standard : 0;
  return (
    <div className="gdy-lab">
      <div className="gdy-lab-head">
        <strong>Preseason lab</strong>
        <span>Test this plan against your next opponent before it counts.</span>
        <button
          type="button"
          className="gdy-lab-go"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            void requestPlanPreview(plan)
              .then((a) => {
                setAnswer(a);
                setMeasured(tried);
                if (!a) setError("There's no game left to test against.");
              })
              .catch((e: unknown) => setError(e instanceof Error ? e.message : "Couldn't run the test. Try again."))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? "Playing it out…" : answer ? "Test again" : "Test this plan"}
        </button>
      </div>
      {answer && (
        <div className="gdy-lab-answer" style={{ opacity: stale ? 0.55 : 1 }}>
          <p>
            vs {opp} ({answer.game}): <span className="oswald">{answer.standard}%</span> with the standard plan,{" "}
            <span className={"oswald" + (delta > 0 ? " gdy-up" : delta < 0 ? " gdy-down" : "")}>
              {answer.withPlan}%
            </span>{" "}
            with this one ({signed(delta, " pts")} chance, {signed(answer.marginDelta)} points a game).
          </p>
          <p className="gdy-lab-basis">
            {answer.tooClose
              ? `Too close to call: the difference is inside the noise of ${answer.games} games each way (±${answer.plusMinus} points).`
              : `Measured over ${answer.games} games each way, ±${answer.plusMinus} points.`}
            {stale ? " You've changed the plan since; test again." : ""}
          </p>
        </div>
      )}
      {error && (
        <p className="form-error gdy-lab-error" role="status">
          {error}
        </p>
      )}
    </div>
  );
}
