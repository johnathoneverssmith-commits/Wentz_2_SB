import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { LeagueState } from "@/domain";
import { checkpointToken } from "@/state/seasonSegments.ts";

import { pool } from "../src/db.js";
import { claimTeam, createOnlineLeague, leaveLeague } from "../src/leagues.js";
import { readyUp } from "../src/phases.js";
import { enableFantasy, enroll, fantasyView, humanPick, onNflCommit, setAutopilot, settleDraft, startDraft, submitLineup, withdraw } from "../src/fantasy/store.js";
import { TOTAL_PICKS, countsOf, validateLineup } from "../src/fantasy/rules.js";
import { prepareDatabase, requireDatabaseInCi } from "./requireDatabase.js";

/**
 * Fantasy football against a real PostgreSQL (CI's is 16; locally, native 16 too — not PGlite).
 * Real evidence: the league is created through the server's own functions, and the regular season is entered
 * and advanced through the real `readyUp`, which simulates real games with the real engine inside the real
 * league transaction (and so through the fantasy hook).
 */
const url = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
let reachable = false;
const stamp = Date.now();
const TEAMS = ["KC", "BUF", "GB", "DAL", "SF", "NE", "MIA", "NYJ", "DEN", "SEA", "LAR", "PHI"];
const madeLeagues: string[] = [];
const madeUsers: string[] = [];

interface Fixture { leagueId: string; users: string[]; gms: string[] }

async function makeLeague(tag: string, humans: number): Promise<Fixture> {
  const users = Array.from({ length: humans }, (_, i) => `fb_${tag}_${i}_${stamp}`);
  for (const u of users) {
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1, $1, $1, 'x', 'y') ON CONFLICT DO NOTHING`, [u]);
    madeUsers.push(u);
  }
  const { leagueId } = await createOnlineLeague(users[0]!, { name: `Fantasy ${tag}`, humanSlots: 12, config: { fantasyDraft: false } as never });
  madeLeagues.push(leagueId);
  const gms: string[] = [];
  for (let i = 0; i < humans; i++) gms.push((await claimTeam(leagueId, users[i]!, TEAMS[i]!)).gmId);
  return { leagueId, users, gms };
}

async function setStage(leagueId: string, stage: string) {
  await pool.query(`UPDATE league_state SET state = jsonb_set(state, '{stage}', to_jsonb($2::text)), stage = $2 WHERE league_id = $1`, [leagueId, stage]);
}
const readState = async (leagueId: string) => (await pool.query<{ state: LeagueState }>(`SELECT state FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.state;
const versionOf = async (leagueId: string) => (await pool.query<{ version: string }>(`SELECT version FROM league_state WHERE league_id = $1`, [leagueId])).rows[0]!.version;

async function advance(fx: Fixture, expectStage: string) {
  const s = await readState(fx.leagueId);
  return readyUp(fx.leagueId, fx.gms[0]!, true, expectStage, { leagueId: fx.leagueId, userId: fx.users[0]!, teamCode: TEAMS[0]!, gmId: fx.gms[0]! }, checkpointToken(s) ?? undefined);
}
const revealThrough = async (fx: Fixture, i: number, week: number) => {
  // the reveal marker the real reveal action writes (`markRevealed`), set the way a GM watching weeks 1..week would
  const s = await readState(fx.leagueId);
  s.reveal ??= { preseasonWeek: {}, regularWeek: {}, playoffRounds: {}, step: {} };
  s.reveal.regularWeek[fx.gms[i]!] = week;
  await pool.query(`UPDATE league_state SET state = $2 WHERE league_id = $1`, [fx.leagueId, JSON.stringify(s)]);
};

type View = Record<string, any>;
const view = (fx: Fixture, i = 0, week?: number) => fantasyView(fx.leagueId, fx.users[i]!, week) as Promise<View>;

async function humanDraftTurn(fx: Fixture): Promise<boolean> {
  await settleDraft(fx.leagueId); // AI turns and an absent owner's turns are made first, as a real read would
  const v = await view(fx, 0);
  if (v.status !== "drafting") return false;
  // whoever is on the clock, if human, picks the best-looking legal player through the real pick path
  const idx = fx.users.findIndex((u) => `u-${u}` === v.draft.onClock?.teamId);
  if (idx < 0) return false;
  const mine = await view(fx, idx);
  const counts = countsOf(mine.draft.picks.filter((p: any) => p.teamId === mine.draft.onClock.teamId).map((p: any) => p.position));
  const { pickIsLegal } = await import("../src/fantasy/rules.js");
  const held = mine.draft.picks.filter((p: any) => p.teamId === mine.draft.onClock.teamId).length;
  const choice = [...mine.draft.available].sort((a: any, b: any) => b.projection - a.projection).find((p: any) => pickIsLegal(counts, held, p.position).ok)!;
  await humanPick(fx.leagueId, fx.users[idx]!, choice.id, v.draft.pickNo);
  return true;
}

beforeAll(async () => {
  if (!url) return requireDatabaseInCi("DATABASE_URL is not set");
  const attempt = await prepareDatabase(pool);
  reachable = attempt.reachable;
  if (!attempt.reachable) return requireDatabaseInCi(`The database could not be reached: ${attempt.failure}`);
}, 60_000);

afterAll(async () => {
  if (reachable) {
    for (const id of madeLeagues) await pool.query(`DELETE FROM leagues WHERE id = $1`, [id]).catch(() => {});
    for (const u of madeUsers) await pool.query(`DELETE FROM users WHERE id = $1`, [u]).catch(() => {});
  }
  await pool.end().catch(() => {});
});

const maybe = (name: string, fn: () => Promise<void>, timeout = 120_000) =>
  it(url ? name : `${name} — SKIPPED, no DATABASE_URL`, async () => {
    if (!reachable) return;
    await fn();
  }, timeout);

// ------------------------------------------------------------------------------------------------
describe("enrollment, the 10-human limit, ownership", () => {
  let fx: Fixture;
  maybe("is off by default and a league that never enabled it is untouched", async () => {
    fx = await makeLeague("enr", 12);
    const v = await view(fx, 0);
    expect(v.enabled).toBe(false);
    expect(v.isCommissioner).toBe(true);
    await expect(enroll(fx.leagueId, fx.users[1]!)).rejects.toThrow(/not switched on/);
    expect((await pool.query(`SELECT 1 FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rowCount).toBe(0);
  });

  maybe("only the commissioner enables it, and only before the regular season", async () => {
    await expect(enableFantasy(fx.leagueId, fx.users[1]!, true)).rejects.toThrow(/Only the commissioner/);
    await enableFantasy(fx.leagueId, fx.users[0]!, true);
    await enableFantasy(fx.leagueId, fx.users[0]!, true); // idempotent
    expect((await pool.query(`SELECT count(*) AS n FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0].n).toBe("1");
    const v = await view(fx, 0);
    expect(v).toMatchObject({ enabled: true, status: "enrollment" });
    expect(v.rules.limit).toMatch(/at most 10 human/);
  });

  maybe("enrolls one team per account, idempotently, from members only", async () => {
    const r1 = await enroll(fx.leagueId, fx.users[1]!);
    const r2 = await enroll(fx.leagueId, fx.users[1]!);
    expect(r2.teamId).toBe(r1.teamId);
    const outsider = `fb_out_${stamp}`;
    await pool.query(`INSERT INTO users (id, name, name_folded, password_hash, password_salt) VALUES ($1,$1,$1,'x','y')`, [outsider]);
    madeUsers.push(outsider);
    await expect(enroll(fx.leagueId, outsider)).rejects.toThrow(/not a member/);
    await expect(fantasyView(fx.leagueId, outsider)).rejects.toThrow(/not a member/);
  });

  maybe("explains the limit to the 11th person instead of silently leaving them out", async () => {
    for (let i = 0; i < 10; i++) if (i !== 1) await enroll(fx.leagueId, fx.users[i]!);
    const full = await view(fx, 10);
    expect(full).toMatchObject({ full: true, canEnroll: false, capacity: { humans: 10, max: 10 } });
    await expect(enroll(fx.leagueId, fx.users[10]!)).rejects.toThrow(/already has 10 human fantasy teams/);
    expect((await pool.query(`SELECT count(*) AS n FROM fantasy_teams WHERE league_id = $1`, [fx.leagueId])).rows[0].n).toBe("10");
    // a withdrawal frees a place, and the 11th person can then take it
    await withdraw(fx.leagueId, fx.users[9]!);
    await enroll(fx.leagueId, fx.users[10]!);
  });

  maybe("refuses to start the draft before NFL rosters are set, and only for the commissioner", async () => {
    await setStage(fx.leagueId, "freeAgency");
    await expect(startDraft(fx.leagueId, fx.users[0]!)).rejects.toThrow(/after NFL rosters are set/);
    await setStage(fx.leagueId, "preseason");
    await expect(startDraft(fx.leagueId, fx.users[1]!)).rejects.toThrow(/Only the commissioner/);
  });

  maybe("freezes participation and the seeded order when the draft starts, and never rerolls", async () => {
    const before = await versionOf(fx.leagueId);
    await startDraft(fx.leagueId, fx.users[0]!);
    const f1 = (await pool.query(`SELECT draft_seed, status FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0];
    const slots1 = (await pool.query(`SELECT team_id, slot FROM fantasy_teams WHERE league_id = $1 ORDER BY team_id`, [fx.leagueId])).rows;
    expect(f1.status).toBe("drafting");
    expect(slots1.map((r: any) => r.slot).sort((a: number, b: number) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect((await startDraft(fx.leagueId, fx.users[0]!)).started).toBe(false); // a retry
    const f2 = (await pool.query(`SELECT draft_seed FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0];
    const slots2 = (await pool.query(`SELECT team_id, slot FROM fantasy_teams WHERE league_id = $1 ORDER BY team_id`, [fx.leagueId])).rows;
    expect(f2.draft_seed).toBe(f1.draft_seed);
    expect(slots2).toEqual(slots1);
    // 10 humans: no AI filler needed; the 11th (withdrawn-in) was enrolled, so the withdrawn person is out
    expect((await pool.query(`SELECT count(*) AS n FROM fantasy_teams WHERE league_id = $1 AND kind = 'ai'`, [fx.leagueId])).rows[0].n).toBe("0");
    await expect(enroll(fx.leagueId, fx.users[9]!)).rejects.toThrow(/Enrollment closed/);
    await expect(withdraw(fx.leagueId, fx.users[2]!)).rejects.toThrow(/frozen/);
    // none of this touched the NFL league
    expect(await versionOf(fx.leagueId)).toBe(before);
    // the seed never reaches a client
    expect(JSON.stringify(await view(fx, 0))).not.toContain(String(f1.draft_seed));
  });

  maybe("an all-human league drafts through the real pick path to complete, usable, exclusive rosters", async () => {
    let guard = 0;
    while (await humanDraftTurn(fx)) if (++guard > 200) throw new Error("draft did not finish");
    const v = await view(fx, 0);
    expect(v.status).toBe("active");
    expect(v.draftCompletion).toBe("draft");
    await expectCompleteRosters(fx.leagueId, 10);
  }, 240_000);
});

async function expectCompleteRosters(leagueId: string, teams: number) {
  const picks = (await pool.query(`SELECT k.team_id, k.player_id, p.position FROM fantasy_picks k JOIN fantasy_players p USING (league_id, player_id) WHERE k.league_id = $1`, [leagueId])).rows;
  expect(picks).toHaveLength(TOTAL_PICKS);
  expect(new Set(picks.map((p: any) => p.player_id)).size).toBe(TOTAL_PICKS); // exclusive ownership
  const by = new Map<string, string[]>();
  for (const p of picks) (by.get(p.team_id) ?? by.set(p.team_id, []).get(p.team_id)!).push(p.position);
  expect(by.size).toBe(teams);
  for (const [, pos] of by) {
    expect(pos).toHaveLength(12);
    const c = countsOf(pos);
    expect(c.QB).toBeGreaterThanOrEqual(1);
    expect(c.RB).toBeGreaterThanOrEqual(2);
    expect(c.WR).toBeGreaterThanOrEqual(2);
    expect(c.TE).toBeGreaterThanOrEqual(1);
    expect(c.RB + c.WR + c.TE).toBeGreaterThanOrEqual(6); // 2+2+1 plus a FLEX
  }
}

// ------------------------------------------------------------------------------------------------
describe("a mixed league: draft turns, duplicates, then the regular-season completion rule and the first lock", () => {
  let fx: Fixture;
  maybe("fills the rest with distinct named AI managers and settles their turns", async () => {
    fx = await makeLeague("mix", 3);
    await enableFantasy(fx.leagueId, fx.users[0]!, true);
    for (const u of fx.users) await enroll(fx.leagueId, u);
    await setStage(fx.leagueId, "preseason");
    await startDraft(fx.leagueId, fx.users[0]!);
    const v = await view(fx, 0);
    expect(v.teams).toHaveLength(10);
    const ai = v.teams.filter((t: any) => t.kind === "ai");
    expect(ai).toHaveLength(7);
    expect(new Set(ai.map((t: any) => t.name)).size).toBe(7);
    expect(ai.every((t: any) => t.blurb)).toBe(true);
    // AI teams on the clock have already picked: it is a human's turn (or nobody's if all picks are AI)
    expect(v.draft.onClock.teamId.startsWith("ai-")).toBe(false);
  });

  maybe("rejects an out-of-turn pick, a stale turn token, a taken player and a pool outsider", async () => {
    const v = await view(fx, 0);
    const onClockIdx = fx.users.findIndex((u) => `u-${u}` === v.draft.onClock.teamId);
    const other = (onClockIdx + 1) % 3;
    const target = v.draft.available[0].id;
    await expect(humanPick(fx.leagueId, fx.users[other]!, target, v.draft.pickNo)).rejects.toThrow(/not that team's turn/);
    await expect(humanPick(fx.leagueId, fx.users[onClockIdx]!, target, v.draft.pickNo + 5)).rejects.toThrow(/moved on/);
    await expect(humanPick(fx.leagueId, fx.users[onClockIdx]!, "no-such-player", v.draft.pickNo)).rejects.toThrow(/not in this draft/);
    // two identical clicks at once: exactly one pick lands, the other is acknowledged as a duplicate, never a second pick
    const [a, b] = await Promise.allSettled([
      humanPick(fx.leagueId, fx.users[onClockIdx]!, target, v.draft.pickNo),
      humanPick(fx.leagueId, fx.users[onClockIdx]!, target, v.draft.pickNo),
    ]);
    expect(a.status).toBe("fulfilled");
    expect(b.status).toBe("fulfilled");
    const dup = [a, b].filter((r: any) => r.value.duplicate);
    expect(dup.length).toBe(1);
    expect((await pool.query(`SELECT count(*) AS n FROM fantasy_picks WHERE league_id = $1 AND player_id = $2`, [fx.leagueId, target])).rows[0].n).toBe("1");
    // a retry long after is still acknowledged, not repeated
    expect((await humanPick(fx.leagueId, fx.users[onClockIdx]!, target, v.draft.pickNo)).duplicate).toBe(true);
    // a player already taken cannot be picked by anyone else
    const v2 = await view(fx, 0);
    const next = fx.users.findIndex((u) => `u-${u}` === v2.draft.onClock.teamId);
    await expect(humanPick(fx.leagueId, fx.users[next]!, target, v2.draft.pickNo)).rejects.toThrow(/already been drafted/);
  });

  maybe("an expired human clock autopicks with the same validation and flags autopilot", async () => {
    const v = await view(fx, 0);
    const idx = fx.users.findIndex((u) => `u-${u}` === v.draft.onClock.teamId);
    await pool.query(`UPDATE fantasy_leagues SET pick_deadline = now() - interval '1 minute' WHERE league_id = $1`, [fx.leagueId]);
    expect(await settleDraft(fx.leagueId)).toBeGreaterThan(0);
    const t = (await pool.query(`SELECT autopilot, autopilot_note FROM fantasy_teams WHERE league_id = $1 AND user_id = $2`, [fx.leagueId, fx.users[idx]!])).rows[0];
    expect(t.autopilot).toBe(true);
    expect(t.autopilot_note).toMatch(/Missed the draft clock/);
    expect((await pool.query(`SELECT 1 FROM fantasy_picks WHERE league_id = $1 AND source = 'autopick'`, [fx.leagueId])).rowCount).toBeGreaterThan(0);
    // the owner can take control back
    await setAutopilot(fx.leagueId, fx.users[idx]!, false);
    expect((await view(fx, idx)).you.autopilot).toBe(false);
    // give everybody a long clock again so the draft stays unfinished into the regular season
    await pool.query(`UPDATE fantasy_leagues SET pick_deadline = now() + interval '12 hours' WHERE league_id = $1`, [fx.leagueId]);
  });

  let beforeVersion = "";
  maybe("an unfinished draft is completed by the rule when the regular season is entered, and block 1 locks in the same commit", async () => {
    const unfinished = (await pool.query(`SELECT pick_no, status FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0];
    expect(unfinished.status).toBe("drafting");
    expect(unfinished.pick_no).toBeLessThan(TOTAL_PICKS);
    // a lineup set during the draft is refused with an explanation
    await expect(submitLineup(fx.leagueId, fx.users[0]!, { blockFirst: 1, rev: 0, starters: {}, bench: [] })).rejects.toThrow(/open when the fantasy draft is complete/);
    beforeVersion = await versionOf(fx.leagueId);
    const out = await advance(fx, "preseason");
    expect(["regularSeason", "leagueDevelopments"]).toContain(out.stage);
    const f = (await pool.query(`SELECT status, draft_completion, pick_no FROM fantasy_leagues WHERE league_id = $1`, [fx.leagueId])).rows[0];
    expect(f).toMatchObject({ status: "active", draft_completion: "rule", pick_no: TOTAL_PICKS });
    await expectCompleteRosters(fx.leagueId, 10);
    expect((await pool.query(`SELECT 1 FROM fantasy_picks WHERE league_id = $1 AND source = 'rule'`, [fx.leagueId])).rowCount).toBeGreaterThan(0);
    // block 1 (weeks 1-4) locked with a snapshot, and every team has a lineup
    const blocks = (await pool.query(`SELECT first_week, last_week, stats_ok FROM fantasy_blocks WHERE league_id = $1`, [fx.leagueId])).rows;
    expect(blocks).toEqual([{ first_week: 1, last_week: 4, stats_ok: true }]);
    const lineups = (await pool.query(`SELECT team_id, source, starters, bench FROM fantasy_lineups WHERE league_id = $1 AND block_first = 1`, [fx.leagueId])).rows;
    expect(lineups).toHaveLength(10);
    expect(lineups.filter((l: any) => l.source === "ai")).toHaveLength(7);
    expect(lineups.filter((l: any) => l.source === "autopilot")).toHaveLength(3); // nobody submitted before the lock
    const roster = (await pool.query(`SELECT k.team_id, k.player_id, p.position FROM fantasy_picks k JOIN fantasy_players p USING (league_id, player_id) WHERE k.league_id = $1`, [fx.leagueId])).rows;
    for (const l of lineups) {
      const mine = new Map(roster.filter((r: any) => r.team_id === l.team_id).map((r: any) => [r.player_id, r.position]));
      expect(validateLineup({ starters: l.starters, bench: l.bench }, mine)).toEqual({ ok: true });
    }
  });

  maybe("stored statistics equal the committed ledger for the block, supported categories only", async () => {
    const state = await readState(fx.leagueId);
    const rows = (await pool.query(`SELECT week, player_id, stats FROM fantasy_week_stats WHERE league_id = $1`, [fx.leagueId])).rows;
    expect(rows.length).toBeGreaterThan(20);
    const allowed = new Set(["passYds", "passTd", "passInt", "rushYds", "rushTd", "rec", "recYds", "recTd"]);
    for (const r of rows) {
      for (const k of Object.keys(r.stats)) expect(allowed.has(k)).toBe(true);
      const led = state.statLedger?.[r.week]?.[r.player_id] as Record<string, number> | undefined;
      expect(led, `ledger row for ${r.player_id} wk ${r.week}`).toBeTruthy();
      for (const [k, v] of Object.entries(r.stats as Record<string, number>)) expect(led![k]).toBe(v);
    }
    // identity is the stable player id, which is also the id the engine's box score used
    for (const r of rows.slice(0, 40)) expect(state.players[r.player_id]).toBeTruthy();
  });

  maybe("publishes nothing for weeks the viewer has not revealed, then exactly those weeks", async () => {
    const hidden = await view(fx, 0);
    expect(hidden.revealedThrough).toBe(0);
    expect(hidden.matchups).toEqual([]);
    expect(hidden.standings.every((s: any) => s.wins + s.losses + s.ties === 0 && s.pointsFor === 0)).toBe(true);
    expect(JSON.stringify(hidden)).not.toMatch(/"hundredths":[1-9]/);
    await revealThrough(fx, 0, 2);
    const two = await view(fx, 0);
    expect(two.weeks).toEqual([1, 2]);
    expect(two.matchups).toHaveLength(5);
    // the second GM has revealed nothing: still sees nothing
    expect((await view(fx, 1)).matchups).toEqual([]);
    // standings agree with the matchups: 10 teams played 2 games each
    expect(two.standings.reduce((n: number, s: any) => n + s.wins + s.losses + s.ties, 0)).toBe(20);
    // scoring is idempotent across reads
    expect(await view(fx, 0)).toEqual(two);
    // a week 3 never revealed stays out
    expect((await view(fx, 0, 3)).week).toBe(2);
  });

  maybe("fantasy never moved the NFL league's version, and re-running the lock hook changes nothing", async () => {
    // (the advance itself moved it; what matters is that fantasy-only calls below do not)
    const v0 = await versionOf(fx.leagueId);
    await view(fx, 0); await settleDraft(fx.leagueId);
    const snapshot = async () => JSON.stringify({
      stats: (await pool.query(`SELECT week, player_id, stats FROM fantasy_week_stats WHERE league_id = $1 ORDER BY 1,2`, [fx.leagueId])).rows,
      blocks: (await pool.query(`SELECT * FROM fantasy_blocks WHERE league_id = $1`, [fx.leagueId])).rows,
      lineups: (await pool.query(`SELECT team_id, block_first, starters, bench, rev, source FROM fantasy_lineups WHERE league_id = $1 ORDER BY 1,2`, [fx.leagueId])).rows,
      picks: (await pool.query(`SELECT pick_no, team_id, player_id FROM fantasy_picks WHERE league_id = $1 ORDER BY 1`, [fx.leagueId])).rows,
    });
    const before = await snapshot();
    const st = await readState(fx.leagueId);
    const c = await pool.connect();
    try {
      for (let i = 0; i < 3; i++) { // a retry, a reconnect, a second server process: all the same call
        await c.query("BEGIN");
        await onNflCommit(c, { leagueId: fx.leagueId, state: st });
        await c.query("COMMIT");
      }
    } finally { c.release(); }
    expect(await snapshot()).toBe(before);
    expect(await versionOf(fx.leagueId)).toBe(v0);
    expect(beforeVersion).not.toBe(v0);
  });

  maybe("accepts a lineup for the next block, refuses one for the locked block, and loses a race to advancement cleanly", async () => {
    const v = await view(fx, 0);
    expect(v.nextLock).toMatchObject({ first: 5, last: 9 });
    expect(v.you.autopilotNow).toBe(true); // nothing was submitted before the first lock
    // the locked block is refused, clearly
    await expect(submitLineup(fx.leagueId, fx.users[0]!, { blockFirst: 1, rev: 0, starters: v.lineup.starters, bench: v.lineup.bench })).rejects.toThrow(/has locked/);
    // the next block is accepted before its lock, with stale/duplicate protection
    const ok = await submitLineup(fx.leagueId, fx.users[0]!, { blockFirst: 5, rev: 0, starters: v.lineup.starters, bench: v.lineup.bench });
    expect(ok.rev).toBe(1);
    expect((await submitLineup(fx.leagueId, fx.users[0]!, { blockFirst: 5, rev: 0, starters: v.lineup.starters, bench: v.lineup.bench })).unchanged).toBe(true); // a lost-reply retry
    // a swapped bench is a real change: the stale rev is refused, the fresh one accepted
    const swapped = [...v.lineup.bench].reverse();
    await expect(submitLineup(fx.leagueId, fx.users[0]!, { blockFirst: 5, rev: 0, starters: v.lineup.starters, bench: swapped })).rejects.toThrow(/changed elsewhere/);
    await submitLineup(fx.leagueId, fx.users[0]!, { blockFirst: 5, rev: 1, starters: v.lineup.starters, bench: swapped });
    // an illegal lineup never lands
    await expect(submitLineup(fx.leagueId, fx.users[0]!, { blockFirst: 5, rev: 2, starters: { ...v.lineup.starters, QB: v.lineup.starters.RB1 }, bench: swapped })).rejects.toThrow();
    // another account's player cannot be slotted
    const foreign = (await pool.query(`SELECT player_id FROM fantasy_picks WHERE league_id = $1 AND team_id <> $2 LIMIT 1`, [fx.leagueId, `u-${fx.users[0]}`])).rows[0].player_id;
    await expect(submitLineup(fx.leagueId, fx.users[0]!, { blockFirst: 5, rev: 2, starters: { ...v.lineup.starters, FLEX: foreign }, bench: swapped })).rejects.toThrow(/not on your fantasy roster/);

    // --- the race: a lineup and the advance that locks it, started together ---
    const mine = await view(fx, 1);
    const attempt = submitLineup(fx.leagueId, fx.users[1]!, { blockFirst: 5, rev: 0, starters: mine.lineup.starters, bench: [...mine.lineup.bench].reverse() });
    const adv = advance(fx, "regularSeason");
    const [s, a] = await Promise.allSettled([attempt, adv]);
    expect(a.status).toBe("fulfilled");
    const finalLineup = (await pool.query(`SELECT bench, source FROM fantasy_lineups WHERE league_id = $1 AND team_id = $2 AND block_first = 5`, [fx.leagueId, `u-${fx.users[1]}`])).rows[0];
    expect(finalLineup).toBeTruthy(); // locked either way
    if (s.status === "fulfilled") {
      // it won the race: it is the lineup the block locked with
      expect(finalLineup.source).toBe("human");
      expect(finalLineup.bench).toEqual([...mine.lineup.bench].reverse());
    } else {
      expect(String((s as PromiseRejectedResult).reason.message)).toMatch(/has locked|moved on/);
      expect(finalLineup.source).toBe("autopilot"); // refused, so the lock built its own
    }
    // block 2 is locked now whichever way it went; the next open block is 10
    expect((await view(fx, 0)).nextLock).toMatchObject({ first: 10 });
    expect((await pool.query(`SELECT count(*) AS n FROM fantasy_blocks WHERE league_id = $1`, [fx.leagueId])).rows[0].n).toBe("2");
  }, 240_000);
});

// ------------------------------------------------------------------------------------------------
describe("one human, nine AI managers", () => {
  maybe("is a valid ten-team competition", async () => {
    const fx = await makeLeague("solo", 1);
    await enableFantasy(fx.leagueId, fx.users[0]!, true);
    await enroll(fx.leagueId, fx.users[0]!);
    await setStage(fx.leagueId, "preseason");
    await startDraft(fx.leagueId, fx.users[0]!);
    const v = await view(fx, 0);
    expect(v.teams).toHaveLength(10);
    expect(v.teams.filter((t: any) => t.kind === "ai")).toHaveLength(9);
    expect(new Set(v.teams.filter((t: any) => t.kind === "ai").map((t: any) => t.name)).size).toBe(9);
    let guard = 0;
    while (await humanDraftTurn(fx)) if (++guard > 40) throw new Error("did not finish");
    expect((await view(fx, 0)).status).toBe("active");
    await expectCompleteRosters(fx.leagueId, 10);
  }, 180_000);

  maybe("nobody enrolled means no competition, not a broken one", async () => {
    const fx = await makeLeague("none", 1);
    await enableFantasy(fx.leagueId, fx.users[0]!, true);
    await setStage(fx.leagueId, "preseason");
    await startDraft(fx.leagueId, fx.users[0]!);
    const v = await view(fx, 0);
    expect(v.status).toBe("closed");
    expect(v.note).toMatch(/Nobody enrolled/);
  });
});

// ------------------------------------------------------------------------------------------------
describe("ownership, departure, removal, seat changes", () => {
  let fx: Fixture;
  maybe("ownership follows the account through an NFL seat change and a departure", async () => {
    fx = await makeLeague("own", 3);
    await enableFantasy(fx.leagueId, fx.users[0]!, true);
    for (const u of fx.users) await enroll(fx.leagueId, u);
    const teamBefore = (await view(fx, 1)).you.teamId;
    // GM fired / moved to another NFL team: the franchise row changes, the fantasy team does not
    await pool.query(`UPDATE franchises SET team_code = 'ATL' WHERE league_id = $1 AND user_id = $2`, [fx.leagueId, fx.users[1]!]);
    expect((await view(fx, 1)).you.teamId).toBe(teamBefore);
    await pool.query(`UPDATE franchises SET team_code = $3 WHERE league_id = $1 AND user_id = $2`, [fx.leagueId, fx.users[1]!, TEAMS[1]!]);

    await setStage(fx.leagueId, "preseason");
    await startDraft(fx.leagueId, fx.users[0]!);
    // user 2 leaves the league
    await leaveLeague(fx.leagueId, fx.users[2]!);
    await expect(fantasyView(fx.leagueId, fx.users[2]!)).rejects.toThrow(/not a member/);
    await expect(humanPick(fx.leagueId, fx.users[2]!, "x", 0)).rejects.toThrow(/not a member/);
    await expect(submitLineup(fx.leagueId, fx.users[2]!, { blockFirst: 1, rev: 0, starters: {}, bench: [] })).rejects.toThrow(/not a member/);
    await expect(setAutopilot(fx.leagueId, fx.users[2]!, false)).rejects.toThrow(/not a member/);
    // the team is still theirs on paper (ownership is retained), flagged as unmanaged to everyone else, and runs on autopilot
    const v = await view(fx, 0);
    const gone = v.teams.find((t: any) => t.teamId === `u-${fx.users[2]}`);
    expect(gone).toMatchObject({ autopilot: true, kind: "human" });
    expect((await pool.query(`SELECT user_id FROM fantasy_teams WHERE league_id = $1 AND team_id = $2`, [fx.leagueId, `u-${fx.users[2]}`])).rows[0].user_id).toBe(fx.users[2]);
    // the draft proceeds without waiting on them
    let guard = 0;
    while (await humanDraftTurn(fx)) if (++guard > 120) throw new Error("did not finish");
    await settleDraft(fx.leagueId);
    expect((await view(fx, 0)).status).toBe("active");
    await expectCompleteRosters(fx.leagueId, 10);
    // rejoining returns the same team, nobody else ever held it
    await claimTeam(fx.leagueId, fx.users[2]!, "ATL");
    const back = await view(fx, 2);
    expect(back.you.teamId).toBe(`u-${fx.users[2]}`);
    expect(back.roster).toHaveLength(12);
    expect(back.teams.find((t: any) => t.teamId === `u-${fx.users[2]}`).autopilot).toBe(false);
  }, 240_000);
});

// ------------------------------------------------------------------------------------------------
describe("fantasy cannot change what the NFL simulation produces", () => {
  maybe("two copies of one league, one with fantasy fully active, commit identical games and statistics", async () => {
    const a = await makeLeague("nflA", 2);
    const b = await makeLeague("nflB", 2);
    await setStage(a.leagueId, "preseason");
    // B becomes an exact copy of A's document (ids aside), then A grows a whole fantasy competition
    const sa = await readState(a.leagueId);
    await pool.query(`UPDATE league_state SET state = $2 WHERE league_id = $1`, [b.leagueId, JSON.stringify(sa)]);
    await enableFantasy(a.leagueId, a.users[0]!, true);
    // hidden draws come off each league's own secret (#152/#155): a faithful copy carries the secret too
    await pool.query(`INSERT INTO league_secrets (league_id, scout_salt) SELECT $2, scout_salt FROM league_secrets WHERE league_id = $1 ON CONFLICT (league_id) DO UPDATE SET scout_salt = EXCLUDED.scout_salt`, [a.leagueId, b.leagueId]);
    for (const u of a.users) await enroll(a.leagueId, u);
    await startDraft(a.leagueId, a.users[0]!);
    const vBefore = await versionOf(a.leagueId);
    await view(a, 0); await settleDraft(a.leagueId);
    expect(await versionOf(a.leagueId)).toBe(vBefore); // no fantasy action bumps the NFL version

    await advance(a, "preseason");
    // B's seats were claimed on other teams in this harness; advance it as its own commissioner
    await readyUp(b.leagueId, b.gms[0]!, true, "preseason", { leagueId: b.leagueId, userId: b.users[0]!, teamCode: TEAMS[0]!, gmId: b.gms[0]! }, checkpointToken(await readState(b.leagueId)) ?? undefined);
    const ga = (await readState(a.leagueId)).games.filter((g) => g.phase === "REG");
    const gb = (await readState(b.leagueId)).games.filter((g) => g.phase === "REG");
    expect(ga.length).toBeGreaterThan(30);
    const key = (g: (typeof ga)[number]) => `${g.id}:${g.homeScore}-${g.awayScore}`;
    expect(ga.map(key).sort()).toEqual(gb.map(key).sort());
    const la = (await readState(a.leagueId)).statLedger, lb = (await readState(b.leagueId)).statLedger;
    expect(JSON.stringify(la)).toBe(JSON.stringify(lb));
    // B never enabled fantasy: not one fantasy row exists for it
    expect((await pool.query(`SELECT 1 FROM fantasy_leagues WHERE league_id = $1`, [b.leagueId])).rowCount).toBe(0);
    expect((await pool.query(`SELECT 1 FROM fantasy_blocks WHERE league_id = $1`, [a.leagueId])).rowCount).toBe(1);
  }, 300_000);
});

// ------------------------------------------------------------------------------------------------
describe("identity across NFL trades, a restart, and two server processes", () => {
  maybe("stats and ownership follow the stable player id when he changes NFL teams", async () => {
    const fx = await makeLeague("trade", 2);
    await enableFantasy(fx.leagueId, fx.users[0]!, true);
    for (const u of fx.users) await enroll(fx.leagueId, u);
    await setStage(fx.leagueId, "preseason");
    await startDraft(fx.leagueId, fx.users[0]!);
    let guard = 0;
    while (await humanDraftTurn(fx)) if (++guard > 80) throw new Error("did not finish");
    expect((await view(fx, 0)).status).toBe("active");

    // a rostered receiver is traded to another NFL team before the block is played (the NFL trade window)
    const target = (await pool.query(`SELECT k.player_id, p.team FROM fantasy_picks k JOIN fantasy_players p USING (league_id, player_id) WHERE k.league_id = $1 AND k.team_id = $2 AND p.position = 'WR' ORDER BY k.pick_no LIMIT 1`, [fx.leagueId, `u-${fx.users[0]}`])).rows[0];
    const st = await readState(fx.leagueId);
    const newTeam = target.team === "NYG" ? "DAL" : "NYG";
    st.players[target.player_id]!.nfl_team = newTeam;
    await pool.query(`UPDATE league_state SET state = $2, version = version + 1 WHERE league_id = $1`, [fx.leagueId, JSON.stringify(st)]);

    await advance(fx, "preseason");
    const block = (await pool.query(`SELECT snapshot FROM fantasy_blocks WHERE league_id = $1 AND first_week = 1`, [fx.leagueId])).rows[0];
    expect(block.snapshot.teamOf[target.player_id]).toBe(newTeam); // availability is read for the team he is on now
    // still on the same fantasy roster, same id
    expect((await pool.query(`SELECT team_id FROM fantasy_picks WHERE league_id = $1 AND player_id = $2`, [fx.leagueId, target.player_id])).rows[0].team_id).toBe(`u-${fx.users[0]}`);
    const v = await view(fx, 0);
    expect(v.roster.find((r: any) => r.id === target.player_id).team).toBe(newTeam);
    // every stored statistic row is for a player id that exists in the league, whichever team he played for
    const after = await readState(fx.leagueId);
    const rows = (await pool.query(`SELECT DISTINCT player_id FROM fantasy_week_stats WHERE league_id = $1`, [fx.leagueId])).rows;
    expect(rows.length).toBeGreaterThan(10);
    for (const r of rows) expect(after.players[r.player_id]).toBeTruthy();
    // the traded player's lines (if he played) are the ones the ledger holds under his id
    for (const r of (await pool.query(`SELECT week, stats FROM fantasy_week_stats WHERE league_id = $1 AND player_id = $2`, [fx.leagueId, target.player_id])).rows) {
      for (const [k, val] of Object.entries(r.stats as Record<string, number>)) expect((after.statLedger![r.week]![target.player_id] as any)[k]).toBe(val);
    }

    // ---- a restart: brand-new module instances and a brand-new pool read the same truth back
    const before = JSON.stringify(await view(fx, 0));
    vi.resetModules();
    const fresh = await import("../src/fantasy/store.js");
    const freshDb = await import("../src/db.js");
    try {
      expect(JSON.stringify(await fresh.fantasyView(fx.leagueId, fx.users[0]!))).toBe(before);

      // ---- two server processes racing on the same lineup: one wins, the other is told to reload; nothing doubles
      const lineup = (await view(fx, 0)).lineup;
      const a = fresh.submitLineup(fx.leagueId, fx.users[0]!, { blockFirst: 5, rev: 0, starters: lineup.starters, bench: lineup.bench });
      const b = submitLineup(fx.leagueId, fx.users[0]!, { blockFirst: 5, rev: 0, starters: lineup.starters, bench: [...lineup.bench].reverse() });
      const [ra, rb] = await Promise.allSettled([a, b]);
      expect([ra.status, rb.status].sort()).toEqual(["fulfilled", "rejected"]);
      const lost = [ra, rb].find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(String(lost.reason.message)).toMatch(/changed elsewhere/);
      expect((await pool.query(`SELECT rev FROM fantasy_lineups WHERE league_id = $1 AND team_id = $2 AND block_first = 5`, [fx.leagueId, `u-${fx.users[0]}`])).rows[0].rev).toBe(1);

      // ---- two processes making the SAME draft-style duplicate write cannot create a second row (constraint backstop)
      await expect(pool.query(`INSERT INTO fantasy_picks (league_id, pick_no, team_id, player_id, source) VALUES ($1, 0, $2, 'dup', 'human')`, [fx.leagueId, `u-${fx.users[1]}`])).rejects.toThrow(/duplicate key|violates/);
    } finally {
      await freshDb.pool.end().catch(() => {});
    }
  }, 300_000);
});
