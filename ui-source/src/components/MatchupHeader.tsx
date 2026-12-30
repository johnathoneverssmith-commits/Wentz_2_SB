import { useMemo, useState, type CSSProperties, type ReactNode } from "react";

import { TEAMS_BY_CODE } from "@/data/teams";
import { gdStyle, SKYLINE_VIEWBOX, skylineSvg, STADIUM_PHOTO_CREDITS, stadiumPhotoFocus, stadiumPhotoUrl } from "@/design/teamArt";
import type { GameResult } from "@/domain";
import { raceIn, raceLine } from "@/state/race";
import { useStore } from "@/state/store";

import "./matchup-header.css";

/**
 * The week's game as the page's masthead: both teams in their own colours over their own stadiums, when and where,
 * and one line on what the week is about. The stand-in for `GameDayMasthead` on a screen that has an opponent to show.
 */
export function MatchupHeader({ code, opponent, kicker, when, ours, theirs, note, odds }: {
  code: string;
  opponent: string;
  /** what this screen is, as in the masthead */
  kicker: string;
  /** "Week 17, at home" */
  when: string;
  /** a line under each name: record and place */
  ours: string;
  theirs: string;
  note?: ReactNode;
  odds?: ReactNode;
}) {
  const [shown, setShown] = useState<readonly string[]>([]);
  const show = (c: string) => setShown((x) => (x.includes(c) ? x : [...x, c]));
  const credits = [code, opponent].filter((c) => shown.includes(c) && STADIUM_PHOTO_CREDITS[c]);
  return (
    <header className="mu" data-team={code} data-opponent={opponent}>
      <h1 className="mu-teams">
        <span className="mu-kicker">{kicker}</span>
        <span className="sr-only">, </span>
        <Half key={code} code={code} line={ours} onPhoto={show} />
        <span className="mu-when">
          <span className="sr-only">, </span>
          {when}
          <span className="sr-only">, against </span>
        </span>
        <Half key={opponent} code={opponent} line={theirs} onPhoto={show} right />
      </h1>
      {(note || odds) && (
        <div className="mu-strip">
          {note && <p>{note}</p>}
          {odds && <p className="mu-odds">{odds}</p>}
        </div>
      )}
      {credits.length > 0 && (
        <p className="mu-credit">
          Photos:{" "}
          {credits.map((c, i) => {
            const k = STADIUM_PHOTO_CREDITS[c]!;
            return (
              <span key={c}>
                {i > 0 && "; "}
                <a href={k.source} target="_blank" rel="noreferrer">
                  {k.title}
                </a>
                , {k.author}, {k.license}
              </span>
            );
          })}
          , via Wikimedia Commons
        </p>
      )}
    </header>
  );
}

function Half({ code, line, right = false, onPhoto }: { code: string; line: string; right?: boolean; onPhoto: (code: string) => void }) {
  const [photo, setPhoto] = useState<"loading" | "shown" | "missing">("loading");
  const name = TEAMS_BY_CODE[code]?.name ?? code;
  return (
    <span className={"mu-half" + (right ? " mu-half--right" : "")} style={gdStyle(code) as CSSProperties} data-photo={photo}>
      {/* drawn first, as in the masthead: the photo replaces it only once it has loaded */}
      <svg className="mu-sky" viewBox={SKYLINE_VIEWBOX} preserveAspectRatio="xMaxYMax slice" aria-hidden="true"
        // generated from constants in teamArt.ts, never from user data
        dangerouslySetInnerHTML={{ __html: skylineSvg(code) }} />
      {photo !== "missing" && (
        <img className="mu-photo" src={stadiumPhotoUrl(code)} alt="" decoding="async" style={{ objectPosition: stadiumPhotoFocus(code) }}
          onLoad={() => {
            setPhoto("shown");
            onPhoto(code);
          }}
          onError={() => setPhoto("missing")} />
      )}
      {/* sized to its half by its length, so "Commanders" is one line where "Jets" could be twice the size */}
      <span className="mu-name" style={{ "--n": Math.max(6, name.length) } as CSSProperties}>{name}</span>
      <span className="sr-only">, </span>
      <span className="mu-line">{line}</span>
    </span>
  );
}

/** Games behind (or ahead), and games to play, from the games this GM has seen. */
export function RaceLine({ code, seen }: { code: string; seen: readonly GameResult[] }) {
  const teams = useStore((s) => s.teams);
  const schedule = useStore((s) => s.schedule);
  const config = useStore((s) => s.config);
  const line = useMemo(() => {
    const r = raceIn({ teams, schedule, config, games: [] }, code, seen);
    return r ? raceLine(r) : "Nobody has played yet: everyone starts level.";
  }, [teams, schedule, config, code, seen]);
  return <>{line}</>;
}
