import { CONTRACT_ROUND_CHOICES, RESIGN_ROUND_CHOICES } from "@/components/OffseasonRounds";
import { useSetupCreating } from "@/components/journey/SetupCreationNotice";
import { ScoutingBrief } from "@/components/ScoutingBrief";
import { UniversePicker } from "@/components/journey/UniversePicker";
import { GdPage } from "@/design/GdPage";
import { SetupMasthead } from "@/components/stages/SetupMasthead";
import { mastheadPalette } from "@/design/teamArt";
import { gameTitle } from "@/state/gameTitle";
import "@/design/gameday.css";
import "@/design/gameday-blocks.css";
import "./stages-gameday.css";
import { RankChip } from "@/visual/RankChip";
import { SideGamesPanel } from "@/components/SideGamesPanel";
import { ManualPicksInput } from "@/components/ManualPicksInput";
import { GmIdentityPicker } from "@/components/GmIdentity";
import { CopyButton, inviteLink } from "@/components/CopyButton";
import { cloneElement, isValidElement, useId, useState, type ReactElement } from "react";
import { Link, useNavigate } from "react-router-dom";

import { Footer, Panel, Tabs, Ticker, useTabs } from "@/components/primitives";
import { ReadinessGate } from "@/components/ReadinessGate";
import { isOnline, lastLeagueId, onlineSession } from "@/state/online";
import { useLeagueActions } from "@/state/useLeagueActions";
import { DIVISIONS, TEAMS_BY_CODE, teamFullName } from "@/data/teams";
import type { Difficulty, EventFrequency, LeagueConfig } from "@/domain";
import {
  formatOf,
  humansOnlyLeagueSize,
  playoffFieldSize,
  seasonShapeFor,
} from "@/state/leagueFormat";
import { currentScreen, STAGE_LABEL } from "@/state/stageMachine";
import { stepOf } from "@/state/reveal";
import { SimulatorStatus } from "@/components/SimulatorStatus";
import { eventsUnavailableNotice, EVENT_FREQUENCIES, EVENT_FREQUENCY_HINT, EVENT_FREQUENCY_LABEL } from "@/state/randomEvents";
import { TALENT_IMPACT_HINT, TALENT_IMPACT_LABEL, type TalentImpact } from "@/state/talentImpact";
import { useStore } from "@/state/store";

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function LeagueSetup() {
  const nav = useNavigate();
  const { active, setActive } = useTabs("lobby");

  const stage = useStore((s) => s.stage);
  const step = useStore((s) => stepOf(s, s.viewerGmId));
  const config = useStore((s) => s.config);
  const eventsNotice = useStore((s) => eventsUnavailableNotice(s));
  const seed = useStore((s) => s.seed);
  const profile = useStore((s) => s.dna?.profile);
  const seedBusy = useSetupCreating();
  const humansOnly = formatOf(config) === "humansOnly";
  const leagueSize = humansOnlyLeagueSize(config.humanGmCount);
  const seasonGames = seasonShapeFor("humansOnly", leagueSize).regularSeasonWeeks;
  const gms = useStore((s) => s.gms);
  const viewerGmId = useStore((s) => s.viewerGmId);
  const actions = useLeagueActions();
  // online these are the league's settings, saved by the commissioner on the
  // server; the local store alone changed only this viewer's copy
  const [configError, setConfigError] = useState<string | null>(null);
  const setConfig = (patch: Partial<LeagueConfig>): void => {
    setConfigError(null);
    void actions.setConfig(patch).then((res) => {
      if (!res.ok) setConfigError(res.reason ?? "That setting didn't save.");
    });
  };
  const pickTeam = useStore((s) => s.pickTeam);

  // Once the league has started, this screen is a read-only summary: switching
  // teams or rules mid-dynasty would corrupt the season in progress.
  const locked = stage !== "setup";
  // the same screen serves both modes, and almost every sentence on it means
  // something different depending on which one you are in
  const online = isOnline();
  const commissioner = onlineSession()?.isCommissioner ?? false;
  // everyone sees the settings; only the commissioner changes them online
  const settingsLocked = locked || seedBusy || (online && !commissioner);

  const viewer = gms.find((g) => g.id === viewerGmId)!;
  /**
   * Everyone with a seat at this league, whether or not they are a person.
   *
   * Solo, the rival GM slots are named AI opponents holding real teams —
   * they are not human, because nothing is going to take their turns, but
   * they are still the franchises you are scored against and the lobby is
   * where you meet them. Filtering this list on `isHuman` left a solo
   * dynasty showing a lobby of one and every rival's team marked
   * "Available". Online it is unchanged: an unclaimed slot has no team and
   * is not human, so it stays out of here and `LeagueRoster` shows the
   * empty seats instead.
   */
  const lobby = gms.filter((g) => g.isHuman || g.teamCode);
  const takenBy = new Map<string, string>();
  for (const g of gms) {
    if (g.teamCode) takenBy.set(g.teamCode, g.id);
  }
  const myMeta = viewer.teamCode ? TEAMS_BY_CODE[viewer.teamCode] : undefined;

  return (
    <GdPage code={viewer.teamCode || null} className="gd-stage gd-tabbed setup-gd">
      <SetupMasthead
        code={viewer.teamCode || null}
        title="League Setup"
        headline={gameTitle(myMeta?.name)}
        announce={myMeta ? `You are the ${myMeta.name}. ${gameTitle(myMeta.name)}.` : ""}
        sub={
          <>
            {myMeta
              ? `${myMeta.city} ${myMeta.name} · ${humansOnly ? "humans-only league" : `${myMeta.conference} ${myMeta.division}`}`
              : "Choose a team below"}
            {" — "}
            {locked
              ? `${STAGE_LABEL[stage]} · team and rules are locked while the league is running`
              : // an online league has a name; "New Dynasty" is the solo game's
                `${online ? (onlineSession()?.leagueName ?? "Online league") : "New Dynasty"} · ${config.humanGmCount} ${online ? "Human GMs" : "GMs"}`}
            {!locked && myMeta ? " · you can still switch teams until the league starts" : ""}
          </>
        }
        actions={viewer.teamCode ? <RankChip team={viewer.teamCode} /> : undefined}
      />

      <Ticker
        stats={[
          // solo, the other seats are AI rivals rather than people, so
          // counting "human GMs" there reported 1 of 3 for a full league
          {
            label: online ? "Human GMs" : "GMs",
            value: `${lobby.filter((g) => g.teamCode).length} / ${config.humanGmCount}`,
          },
          { label: "Your team", value: myMeta ? myMeta.name : "Not selected", className: myMeta ? "accent sm" : "sm" },
          { label: "NFL roster draft", value: config.fantasyDraft ? "On" : "Off", className: "sm" },
          { label: "Draft type", value: config.fantasyDraft ? cap(config.draftType) : "N/A", className: "sm" },
          { label: "Difficulty", value: cap(config.difficulty), className: "sm" },
        ]}
      />

      <div className="gd-hub">
        <Tabs
          tabs={[
            { id: "lobby", label: locked ? "League" : "Lobby" },
            { id: "settings", label: "League Settings" },
          ]}
          active={active}
          onChange={setActive}
        />
      </div>

      <Panel id="lobby" open={active === "lobby"}>
        {/* The single most common way to land here confused: this screen and
            the online one both say "GM" and both have a headcount, and only
            one of them lets another person actually sit down. Say so before
            anyone spends ten minutes configuring slots nobody can join. */}
        {!locked && !online && (
          <div className="notice">
            <strong>This is a solo dynasty.</strong> Every GM below runs on
            this device — the slot count is flavor for scoring, not an
            invitation. For real people to join over an invite code, start a
            league from <Link to="/online">Online Leagues</Link> instead.
          </div>
        )}
        {!locked && online && (
          <div className="notice">
            <strong>This is an online league.</strong> The GMs below are real
            people.{" "}
            {lobby.filter((g) => g.teamCode).length < config.humanGmCount
              ? "The league starts when every seat is taken and everyone has checked in — the readiness panel at the bottom says who is still missing."
              : "Every seat is taken; the league starts once everyone checks in at the bottom."}
            {/* the screen a commissioner waits on while people join: the code
                they need to send was only on the lobby */}
            {/* only while someone can still use it, as on the lobby */}
            {commissioner && onlineSession()?.inviteCode && lobby.filter((g) => g.teamCode).length < config.humanGmCount && (
              <>
                {" "}Invite code:{" "}
                <span className="setup-code">
                  {onlineSession()!.inviteCode}
                </span>{" "}
                <CopyButton text={onlineSession()!.inviteCode!} /> ·{" "}
                <CopyButton text={inviteLink(onlineSession()!.inviteCode!)} label="Copy invite link" />
              </>
            )}
          </div>
        )}
        {online && <SideGamesPanel />}
        <ScoutingBrief profile={profile} kind="league"/>
        {viewer && (
          <GmIdentityPicker
            value={viewer.strategy ?? "balanced"}
            disabled={locked || seedBusy}
            onChange={(k) => void actions.setStrategy(k)}
          />
        )}

        <h2 className="stage-h setup-h">GM lobby</h2>
        <ul className="setup-lobby">
          {lobby.map((g) => {
            const meta = g.teamCode ? TEAMS_BY_CODE[g.teamCode] : undefined;
            const you = g.id === viewerGmId;
            return (
              <li key={g.id} className={you ? "you" : undefined}>
                <b className="setup-lobby-code">{meta ? meta.abbr : (you ? "You" : g.name).charAt(0)}</b>
                <span>
                  <span className="setup-lobby-name">{you ? "You" : g.name}</span>
                  <span className="setup-lobby-team">{meta ? teamFullName(meta.code) : "Selecting…"}</span>
                </span>
              </li>
            );
          })}
        </ul>

        {!locked && (
          <>
            <h2 className="stage-h setup-h">Select your team</h2>
            <div className="conf-grid setup-board">
              {(["AFC", "NFC"] as const).map((conf) => (
                <div key={conf} className="setup-conf">
                  <h3 className="setup-conf-h">{conf}</h3>
                  {DIVISIONS.filter((d) => d.conference === conf).map((d) => (
                    <div key={d.division} className="setup-div">
                      <p className="setup-div-h">
                        {conf} {d.division}
                      </p>
                      <div className="split-2 setup-tiles">
                        {d.teams.map((t) => {
                          const owner = takenBy.get(t.code);
                          const mine = owner === viewerGmId;
                          const otherTaken = !!owner && owner !== viewerGmId;
                          return (
                            <button
                              key={t.code}
                              type="button"
                              className={`team-tile${mine ? " mine" : ""}`}
                              disabled={otherTaken || seedBusy}
                              aria-pressed={mine}
                              // the badge, name and status ran together as "BALBaltimore RavensAvailable"
                              aria-label={`${t.city} ${t.name} — ${mine ? "your team" : otherTaken ? `taken by ${gmName(gms, owner)}` : "available"}`}
                              style={tileStyle(t.code)}
                              onClick={() => pickTeam(viewerGmId, t.code)}
                            >
                              <b className="tile-code" aria-hidden="true">{t.abbr}</b>
                              <span className="tile-text">
                                <span className="tile-name">
                                  {t.city} <span>{t.name}</span>
                                </span>
                                <span className="tile-status">
                                  {mine ? "Your team" : otherTaken ? `Taken · ${gmName(gms, owner)}` : "Available"}
                                </span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </>
        )}
      </Panel>

      <Panel id="settings" open={active === "settings"}>
        {online && !commissioner && <p className="notice">Only the commissioner can change these league settings. Your team and check-in remain yours.</p>}
        <UniversePicker seed={seed} config={config} canRestart={!locked && !online && lastLeagueId()===null}/>
        {online && !locked && !commissioner && (
          <div className="notice" role="status">
            Only the commissioner can change these. They&rsquo;re shown so everyone knows the rules.
          </div>
        )}
        {configError && (
          <div className="notice bad" role="status">
            {configError}
          </div>
        )}
        {locked && (
          <p className="stage-text">
            Rules are shown for reference — they can&rsquo;t change once the league is underway.{" "}
            {online
              ? "For different rules, start another league from Online Leagues."
              : "Start a new league from the sidebar to play with different settings."}
          </p>
        )}
        <SettingRow
          label="League format"
          hint={
            humansOnly
              ? `Just the GMs' teams — ${leagueSize} teams (${config.humanGmCount} GM${config.humanGmCount === 1 ? "" : "s"} + ${leagueSize - config.humanGmCount} CPU), a round robin of ${seasonGames} games alternating home and away, and a playoff for the top ${playoffFieldSize(leagueSize)}. The other NFL franchises don't exist in this league.`
              : "All 32 NFL franchises, real divisions, a 17-game schedule and the 14-team playoff."
          }
        >
          <select
            value={config.leagueFormat ?? "nfl"}
            disabled={settingsLocked}
            onChange={(e) => {
              const leagueFormat = e.target.value as "nfl" | "humansOnly";
              // the NFL format's GM range is narrower; pull the count back into it
              const humanGmCount =
                leagueFormat === "nfl" ? Math.min(6, Math.max(2, config.humanGmCount)) : config.humanGmCount;
              setConfig({ leagueFormat, humanGmCount, ...(leagueFormat === "humansOnly" ? { fantasyDraft: true } : {}) });
            }}
          >
            <option value="nfl">Full NFL (32 teams)</option>
            <option value="humansOnly">Human GMs only (round robin)</option>
          </select>
        </SettingRow>
        <SettingRow
          label="Human GM slots"
          hint={
            online ? (
              // the solo explanation ("simulated opponents on this device")
              // was shown in online leagues, whose GMs are real people
              "The seats real people hold in this league — fixed when it was created."
            ) : (
              <>
                Simulated opponents on this device, not real people — this
                count doesn't create seats anyone else can join. For that,
                start a league from <Link to="/online">Online Leagues</Link>{" "}
                instead.
              </>
            )
          }
        >
          <select
            value={config.humanGmCount}
            // online the seats were fixed when the league was created
            disabled={settingsLocked || online}
            onChange={(e) => setConfig({ humanGmCount: Number(e.target.value) })}
          >
            {(humansOnly ? [1, 2, 3, 4, 5, 6, 7, 8] : [2, 3, 4, 5, 6]).map((n) => (
              <option key={n} value={n}>
                {n} {n === 1 ? "GM" : "GMs"}
              </option>
            ))}
          </select>
        </SettingRow>
        <SettingRow
          label="Fantasy draft"
          hint={
            humansOnly
              ? "Always on in a humans-only league — there are no NFL rosters to inherit, so every team is drafted from the full player pool."
              : profile ? "When off, every team keeps its generated starting roster instead of drafting the full player pool. The league profile describes this seed’s player pool." : "When off, every team keeps its starting roster instead of drafting the full player pool. This fills the NFL rosters; it is not fantasy football."
          }
        >
          <select
            value={config.fantasyDraft ? "on" : "off"}
            disabled={settingsLocked || humansOnly}
            onChange={(e) => setConfig({ fantasyDraft: e.target.value === "on" })}
          >
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
        </SettingRow>
        <SettingRow
          label="Draft order"
          hint="Randomized shuffles the pick order. In Order gives GM 1 the first pick, GM 2 the second, and so on."
        >
          <select
            value={config.draftOrder}
            disabled={settingsLocked || !config.fantasyDraft}
            onChange={(e) => setConfig({ draftOrder: e.target.value as "randomized" | "inOrder" })}
          >
            <option value="randomized">Randomized</option>
            <option value="inOrder">In Order</option>
          </select>
        </SettingRow>
        <SettingRow
          label="Draft type"
          hint="Linear keeps the same pick order every round. Snake reverses it each round."
        >
          <select
            value={config.draftType}
            disabled={settingsLocked || !config.fantasyDraft}
            onChange={(e) => setConfig({ draftType: e.target.value as "snake" | "linear" })}
          >
            <option value="linear">Linear</option>
            <option value="snake">Snake</option>
          </select>
        </SettingRow>
        <SettingRow
          label="Manual picks each"
          hint="How many picks every GM makes by hand, from 1 to 53. Once the last GM reaches it, the draft carries on by itself until every team has a full 53-man roster."
        >
          <ManualPicksInput
            value={config.draftSimulateAfterPicks ?? 5}
            disabled={settingsLocked || !config.fantasyDraft}
            onChange={(n) => setConfig({ draftSimulateAfterPicks: n })}
          />
        </SettingRow>
        <SettingRow label="Rookie draft rounds by hand" hint="How many rounds of each year's rookie draft the human GMs pick by hand. After them the staff picks for everyone, so nobody waits on seven rounds of special-teamers.">
          <select
            value={config.draftHumanRounds === undefined ? "1" : config.draftHumanRounds === null ? "all" : String(config.draftHumanRounds)}
            disabled={settingsLocked}
            onChange={(e) => setConfig({ draftHumanRounds: e.target.value === "all" ? null : Number(e.target.value) })}
          >
            {["1", "2", "3", "all"].map((v) => (
              <option key={v} value={v}>
                {v === "all" ? "All 7" : v}
              </option>
            ))}
          </select>
        </SettingRow>
        <SettingRow label="Free agency rounds by hand" hint="How many of free agency's five rounds a human GM takes their own turn in. After them their staff takes the turn. You can change both at the start of each offseason.">
          <select
            value={config.faHumanRounds == null ? "all" : String(config.faHumanRounds)}
            disabled={settingsLocked}
            onChange={(e) => setConfig({ faHumanRounds: e.target.value === "all" ? null : Number(e.target.value) })}
          >
            {["1", "2", "3", "4", "all"].map((v) => (
              <option key={v} value={v}>
                {v === "all" ? "All 5" : v}
              </option>
            ))}
          </select>
        </SettingRow>
        <SettingRow label="Contract rounds by hand" hint="How many rounds of each off-season's contract window (up to 10 moves a team) a human GM takes their own turn in. After them their staff does.">
          <select
            value={config.contractHumanRounds == null ? "all" : String(config.contractHumanRounds)}
            disabled={settingsLocked}
            onChange={(e) => setConfig({ contractHumanRounds: e.target.value === "all" ? null : Number(e.target.value) })}
          >
            {CONTRACT_ROUND_CHOICES.map((v) => (
              <option key={v} value={v}>
                {v === "all" ? "All 10" : v}
              </option>
            ))}
          </select>
        </SettingRow>
        <SettingRow label="Re-signing rounds by hand" hint="How many of re-signing's rounds (one expiring player each, up to 32) a human GM takes their own turn in. After them their staff does.">
          <select
            value={config.resignHumanRounds == null ? "all" : String(config.resignHumanRounds)}
            disabled={settingsLocked}
            onChange={(e) => setConfig({ resignHumanRounds: e.target.value === "all" ? null : Number(e.target.value) })}
          >
            {RESIGN_ROUND_CHOICES.map((v) => (
              <option key={v} value={v}>
                {v === "all" ? "All 32" : v}
              </option>
            ))}
          </select>
        </SettingRow>
        {!online && (
          <SettingRow
            label="Rookie scouting"
            hint="Off: the draft is exactly as it was. On: every GM can buy basic scouting reports on rookie prospects before the draft (you and each CPU GM get 5). A report gives a best guess, a range and a 60 to 90% confidence that the range is right; the rest of the time it is wrong. (Online leagues choose this when they are created.)"
          >
            <select
              value={config.scouting ? "on" : "off"}
              disabled={settingsLocked}
              onChange={(e) => setConfig({ scouting: e.target.value === "on" })}
            >
              <option value="off">Off</option>
              <option value="on">On</option>
            </select>
          </SettingRow>
        )}
        {!online && (
          <SettingRow
            label="Simulator"
            hint="Chosen when the league is created and fixed for its whole life. New solo leagues are played on the full game engine, which runs in your browser and downloads its files the first time. A league begun on the simplified simulator stays on it."
          >
            <SimulatorStatus />
          </SettingRow>
        )}
        <SettingRow
          label="Scheme fit"
          hint="Off (the default): only the coaches themselves count. On: starters who suit a coordinator's scheme play a little better and others a little worse, and CPU teams weigh it."
        >
          <select
            value={config.useSchemeFit ? "on" : "off"}
            disabled={settingsLocked}
            onChange={(e) => setConfig({ useSchemeFit: e.target.value === "on" })}
          >
            <option value="off">Off</option>
            <option value="on">On</option>
          </select>
        </SettingRow>
        <SettingRow
          label="Talent impact"
          hint={TALENT_IMPACT_HINT[config.talentImpact ?? "realistic"]}
        >
          <select
            value={config.talentImpact ?? "realistic"}
            disabled={settingsLocked}
            onChange={(e) => setConfig({ talentImpact: e.target.value as TalentImpact })}
          >
            {(["realistic", "amplified", "extreme"] as const).map((v) => (
              <option key={v} value={v}>
                {TALENT_IMPACT_LABEL[v]}
              </option>
            ))}
          </select>
        </SettingRow>
        <SettingRow
          label="Random events"
          hint={
            eventsNotice
              ? `${EVENT_FREQUENCY_HINT[config.eventFrequency ?? "off"]} ${eventsNotice}`
              : EVENT_FREQUENCY_HINT[config.eventFrequency ?? "off"]
          }
        >
          <select
            value={config.eventFrequency ?? "off"}
            disabled={settingsLocked}
            onChange={(e) => setConfig({ eventFrequency: e.target.value as EventFrequency })}
          >
            {EVENT_FREQUENCIES.map((v) => (
              <option key={v} value={v}>
                {EVENT_FREQUENCY_LABEL[v]}
              </option>
            ))}
          </select>
        </SettingRow>
        <SettingRow
          label="AI Difficulty"
          hint="How competently CPU GMs make decisions — never a rules, rating, or cap change."
        >
          <select
            value={config.difficulty}
            disabled={settingsLocked}
            onChange={(e) => setConfig({ difficulty: e.target.value as Difficulty })}
          >
            {(["casual", "standard", "competitive", "expert", "master"] as const).map((d) => (
              <option key={d} value={d}>
                {cap(d)}
              </option>
            ))}
          </select>
        </SettingRow>

        {/* it described the old timed "live event"; the market runs in rounds now */}
        <SettingRow
          label="Free agency"
          hint="Five rounds, one offer or pass per team each round — the weakest roster acts last and sees every bid first. Offers are binding; nothing signs until a round closes."
        >
          <span className="pill">5 rounds</span>
        </SettingRow>
        <SettingRow
          label="League trade vote"
          hint={
            online
              ? "A trade between two GMs that involves a 90+ overall player is blocked if the league's value chart reads it as a fleecing either way."
              : "Trades involving a 90+ overall player and a human GM require a majority vote. Ties are blocked."
          }
        >
          <span className="pill">Always on</span>
        </SettingRow>
      </Panel>

      {locked ? (
        <Footer>
          <button type="button" className="btnlink btn-primary" onClick={() => nav("/")}>
            Back to {currentScreen(stage, step).label}
          </button>
        </Footer>
      ) : (
        <>
          <Footer>
            <span className="stage-foot-note">
              {config.fantasyDraft
                ? "The fantasy draft that fills the NFL rosters begins once every GM is ready."
                : "Teams keep their starting roster. The coaching draft begins once every GM is ready."}
            </span>
          </Footer>
          <ReadinessGate
            title={config.fantasyDraft ? "Fantasy draft readiness" : "Coaching draft readiness"}
            disabled={!viewer.teamCode || seedBusy}
            disabledHint={seedBusy?"Creating the league — please wait":"Select a team to continue"}
            onAdvance={() => nav("/")}
          />
        </>
      )}
    </GdPage>
  );
}

/** a team's tile is its own colour, in the contrast-safe shade the masthead uses */
function tileStyle(code: string): React.CSSProperties {
  const p = mastheadPalette(code);
  return { "--tile": p.bg, "--tile-ink": p.ink } as React.CSSProperties;
}

function gmName(gms: { id: string; name: string }[], id: string): string {
  return gms.find((g) => g.id === id)?.name ?? id;
}

function SettingRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint: React.ReactNode;
  children: React.ReactNode;
}) {
  // the title beside each select was plain text: an unnamed dropdown
  const id = useId();
  return (
    <div role="group" className="setup-settings-row" aria-labelledby={`${id}-l`}>
      <div className="setup-row-text">
        <p id={`${id}-l`} className="setup-row-label">{label}</p>
        <p id={`${id}-h`} className="setup-row-hint">
          {hint}
        </p>
      </div>
      {isValidElement(children) && (children.type === "select" || children.type === "input")
        ? cloneElement(children as ReactElement<React.HTMLAttributes<HTMLElement>>, {"aria-labelledby": `${id}-l`, "aria-describedby": `${id}-h`})
        : children}
    </div>
  );
}
