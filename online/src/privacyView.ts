import type { LeagueState } from "@/domain";

/**
 * Fields of a player that stay on the server.
 *
 * `potential` is a hidden ceiling: no screen shows it and no game rule discloses it, but the league
 * document used to carry it for every player to every member. It is removed, whole, from what a client
 * receives. No rounded or noisy stand-in is sent either (a coarse ceiling still tells a GM who the
 * high-upside players are). The saved league keeps the true value: development, camp, contract and
 * trade decisions all run on the server, from the stored state.
 *
 * Without it the client prices a player on the league development curve for his age (`contractValue.ts`
 * treats a missing ceiling that way), which is all the information the client legitimately has.
 */
export function stripPrivatePlayerFields(state: LeagueState): void {
  for (const p of Object.values(state.players)) delete p.potential;
}

/**
 * A prospect's true rating is the draft's one hidden fact: it shows only once the pick is signed or released. It went
 * out with every pull for all 320 prospects, so any GM with the developer tools open could read the busts off the
 * board before drafting. Masked here for every viewer, whoever they are.
 */
export function maskUnsettledProspects(state: LeagueState): void {
  state.draftClass = (state.draftClass ?? []).map((pr) =>
    state.rookieOutcomes?.[pr.id] ? pr : { ...pr, trueOverall: 0 },
  );
}

/**
 * Every result keeps the plans it was played with, for the replay (`GameResult.plans`), and an archived
 * game (`gameArchive`, past seasons) is a copy of one. A pull carried them: another GM's plan, week by
 * week, to anyone with the developer tools open. No screen reads the field and the server replays from
 * its own copy, so a client receives none, from any viewer's point of view. It is not decided by who
 * controls a team *now*: a person who has left (a CPU GM took the team over) or a team that has changed
 * hands still has plans from when a person played it. Mutates the per-request copy only.
 */
export function stripOthersGamePlans(state: LeagueState): void {
  for (const g of state.games) delete g.plans;
  for (const g of state.gameArchive ?? []) delete g.plans;
}

/**
 * The inputs a game was simulated from (`replayBook`, `GameResult.replayInputs`) are the answer key to every result
 * not yet watched: full rosters, ratings and depth charts of every team, with the references that say which game used
 * what. They live in the stored league for the server's replays and never leave it. Mutates the per-request copy only.
 */
export function stripReplayInputs(state: LeagueState): void {
  delete state.replayBook;
  for (const g of state.games) delete g.replayInputs;
  for (const g of state.gameArchive ?? []) delete g.replayInputs;
}
