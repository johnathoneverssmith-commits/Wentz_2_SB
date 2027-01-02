import { ADVICE_UPGRADE_MIN } from "./coachingAdvice.ts";
import { COACH_TUNING, NEUTRAL_COACH_OVERALL } from "./coachEffects.ts";
import { REPEAT_DECAY } from "./trainingCamp.ts";

const pctOf = (x: number): string => `${Math.round(x * 1000) / 10}%`;
import { DRAFT_ROUNDS } from "./draftPicks.ts";
import { FIRE_BELOW } from "./hotSeat.ts";
import { FORTUNE } from "./fortune.ts";
import { TILT_LIMITS } from "./randomEvents.ts";
import { CONTRACT_MOVE_LIMIT, FA_ROUNDS_MAX, RESIGN_ROUNDS } from "./rules.ts";
import { MAX_CONTRACT_M } from "@/sim/MockSimulationService";

/**
 * "How it works": the plain-language rules behind each system, one topic per
 * system, shown beside the screens that use them.
 *
 * THE RULE FOR THIS FILE: whenever a mechanic changes, its text changes in
 * the same commit. The numbers that exist as constants are read from them so
 * they cannot drift on their own; the rest is prose, and `howItWorks.test.ts`
 * pins the routes and the figures it can. If you change how something works
 * and this file still describes the old way, the change is not finished.
 */
export interface HowSection {
  heading: string;
  body: string[];
}
export interface HowTopic {
  id: string;
  title: string;
  summary: string;
  sections: HowSection[];
}

export const HOW_IT_WORKS: HowTopic[] = [
  {
    id: "drafts",
    title: "Drafts",
    summary: "The fantasy draft that builds a new league, and the rookie draft every year after.",
    sections: [
      {
        heading: "The rookie draft",
        body: [
          `${DRAFT_ROUNDS} rounds, the teams that missed the playoffs pick first, worst record first, then the playoff teams by the round they went out in, with the Super Bowl champion last, and picks can be traded. A team that lets a free agent walk and sees him sign for real money elsewhere can earn a compensatory pick (rounds three to seven, at most four a team), which comes after the regular picks of its round.`,
          "You pick by hand for the number of rounds your league sets (the league setting \"Rookie draft rounds by hand\", changed at the start of each offseason). After those rounds your staff makes your remaining picks, and the CPU teams were never by hand.",
          "The Star on a prospect marks him as a target. On the clock, the room suggests the best target still on the board; nobody else sees your stars online.",
          "CPU GMs read the board the way you can: from the projection the room shows, never the hidden overall. Each weighs a prospect against the lineup he would join, slot by slot, with the age and contract of the player he would replace, and each pick at a position makes the next one there less likely. They also price the position (a quarterback or edge rusher over a tight end or a kicker), count on free agency to fill holes a free agent could realistically fill and the team can afford (so a kicker rarely goes early), and lean on the best player on the board at the top of the draft and on need later. Each also reads where its team stands, from last season's record and how its lineup ranks: a contender looks a year ahead, fills the lineup now and leans to the more finished prospect, a rebuild looks three years ahead and leans to the younger one, and a roster that still has open spots makes another body worth more. A GM's difficulty sets how much of the board it reads, and its strategy still leans its picks. Without a target, the room's suggestion is the same read, at Expert.",
        ],
      },
      {
        heading: "The headline over the rookie board",
        body: [
          "Each rookie draft comes with a headline: quarterback-heavy, line-heavy, top-heavy, meat-and-potatoes and so on. It is the talk about the class, built from the public board (positions, projected rounds and college grades) with a mistake of its own, so it can be wrong. It never knows anyone's actual rating, everyone in the league sees the same one, and it does not change if you reload.",
        ],
      },
      {
        heading: "Scouting reports (optional league setting)",
        body: [
          "When a league turns on Rookie scouting (a solo league in its settings, an online league when it is created), every GM can buy basic scouting reports before the rookie draft. You have 5 reports a draft and so does each CPU GM, whatever the difficulty. A report covers one prospect: a best guess at his rookie rating, a range of 4 points either side of it, and a confidence from 60% to 90%. The confidence is the real chance that his rating is inside the range; the rest of the time the report is wrong, and the range misses him by up to 8 points. A prospect you did not scout keeps the public projection, and \"Scouted projections\" in the sort menu ranks the board by your reports where you have them and the public projection where you don't. Asking twice returns the same report.",
          "\"Scout my needs\" spends your reports on the positions where your roster is thinnest, among the prospects near where you pick. CPU GMs choose their reports the same way, from public information only, and read their own reports the way you read yours. A report is private to the GM who bought it; the reports are cleared when the draft ends.",
          "In an online league the commissioner turns scouting on when the league is created, it cannot be changed later, and your reports are yours alone: no other GM can see which prospects you scouted or what the reports said.",
        ],
      },
      {
        heading: "College grade is not a rookie rating",
        body: [
          "A prospect's college grade is where the board has him, on a college scale: the higher he is projected to go, the higher it reads, and it runs well above the overall he arrives with. The room shows his projected rookie OVR beside it, the usual range for a prospect at that draft slot. A late-round prospect's range is far wider than a top pick's, and two prospects projected to go in the same place show the same range.",
          "His true overall is hidden until you sign him: rookies can come in above or below the projection, and you can release one before the deal counts.",
        ],
      },
      {
        heading: "The fantasy draft",
        body: [
          "Every team starts empty and the whole league is drafted, snake or straight order, with the order randomized or in order. Each GM picks a set number by hand; once everyone has, the rest of the board completes itself until every team has a full roster.",
          "The suggested pick is the same evaluator the CPU uses: it values players in points of margin, position by position, with weak links counted harder than strong units.",
        ],
      },
      {
        heading: "How the draft is graded",
        body: [
          "Right after a fantasy draft, the grade and the rank on the draft summary are your projected strength: each unit's starters averaged and pulled toward the weakest, weighted by what the unit is worth on the field, exactly as Unit grades read it. A starting spot you have not filled counts as a replacement-level player, so a missing quarterback costs you what it would cost in a game. Depth behind the starters does not raise the grade; it shows in Full roster overall.",
          "After a rookie draft the class grade is a published-style ranking of the players you took, as the public board projects them (no scouting reports, nothing about your roster). Higher and extra picks make for a better haul.",
          "That is a different question from draft value, which asks only whether a pick beat the player the board would normally offer at that slot. A team can take the best player available at every pick and still grade low, because it never filled a position that matters.",
          "Strength is shown as a whole-number OVR but ranked on the exact figure, so two teams that show the same OVR are still ranked apart.",
        ],
      },
      {
        heading: "Where a league's players come from",
        body: [
          "A new league starts with real NFL players by default: the shipped pool is a snapshot of 2025-season rosters with ratings this game's authors set (it is not a live roster feed and has no 2026 draft class), and where a real roster is too short to field a full lineup the game fills in invented depth players, lower rated and behind the real ones. When you create a league you can instead choose Fictional players: original players made from the league's seed, so no two leagues share a player, each with its own mix of deep and thin positions, standout talents and player types (a pocket passer and a dual-threat quarterback of the same rating play differently), or a fictional league leaned toward a historical NFL era's emphasis (for example a passing boom). The choice is fixed when the league is created and a saved league keeps the players it started with. The era only tilts which position groups are deep or thin; nobody in it is a real player and no historical rating is reproduced, and later draft classes are generated on their own. The League Profile on the draft room compares the league to an NFL era as an analogy only; it is not a rule and it does not tell you how to draft.",
          "Every year's draft class is generated on its own. A league that started deep at quarterback does not get quarterback-rich classes because of it, and the class scouting report describes only that year's class. Leagues made before this existed keep the players they have.",
        ],
      },
    ],
  },
  {
    id: "freeAgency",
    title: "Free agency",
    summary: "Five rounds of offers, one turn per team per round.",
    sections: [
      {
        heading: "How a round works",
        body: [
          "Your staff's free agency recommendations come as up to three options with the reason for each. They never take you more than $5M over the cap limit, and any that would go over says so and by how much. The same limit applies to turns your staff takes for you.",
          `The market runs ${FA_ROUNDS_MAX} rounds. In each round every team gets one turn: make one offer (a salary and a length) or pass. The order is set from roster strength when the market opens, strongest roster first.`,
          "Nobody signs when the offer arrives. At the end of the round every player with an offer picks the best one for him at once, so waiting until late in a round costs nothing and bidding early doesn't lock a player up. Offers that didn't win stay live into the next round.",
          "Free agents are signed only in these rounds. There is no instant signing: the Free Agent Market screens are for browsing, and every offer goes through a round on your turn. The one exception is a computer-run team repairing its own roster.",
          `The most any one deal pays in a year is $${MAX_CONTRACT_M}M when a league begins (it rises with the salary cap), and a player's asking price follows his rating and his position.`,
          "CPU teams bid only what their cap room covers, counting offers they have out. How long a deal they offer follows what the player will be worth over it: his own decline age and the game's aging curve, the chance he retires, the cap's yearly rise and what the team already owes in those years. A year is only added if it pays for itself, so a young starter gets years, a veteran past his decline gets one or two, and a bidding war's price is not locked in for long. A team that is rebuilding weighs the later years more than a contender does, and a more careful GM follows this more closely. The same reading decides which of their own expiring players the CPU teams keep, and for how long. When a CPU team has to cut a player to fit under the cap, the release costs it dead money the same way it would cost you.",
        ],
      },
      {
        heading: "What a player picks",
        body: [
          "An offer only counts if it meets what the player expects to be paid. Among the offers that do, he scores each one: money against his asking price counts for three quarters (with diminishing returns: doubling it isn't twice as persuasive) and fit with the team, such as a chance to start, counts for a quarter. A tie goes to the bigger salary, then to whoever offered first.",
        ],
      },
      {
        heading: "How a contract is shaped",
        body: [
          "An offer of more than one year can be even, backloaded or frontloaded. All three pay the same total for the same yearly salary; they differ in when the cap is charged. A backloaded deal costs up to a quarter less than an even one in its first year and as much more in its last; a frontloaded deal the reverse. About 15% of a shaped deal is a signing bonus, paid up front and spread evenly over the years.",
          "Cutting a player costs the bonus still unspent, or the usual 22% of his average yearly hit for each year left, whichever is more. Backloading therefore lowers this year's bill but does not make a player cheaper to cut, and a deal has to fit under the cap in every season it runs, not just the first. CPU teams backload a young player's deal when this year is tight or the deal is a big one and later years are clear, frontload for a veteran (30 and up) or when next year is already crowded, and otherwise keep it even (a plain flat deal).",
          "Extensions carry the bonus left on the years they replace, and a guarantee still unpaid stays guaranteed: a new deal can add to it but not lower it, and one too small to hold it is refused. Deals signed before structures existed keep their flat schedule.",
        ],
      },
      {
        heading: "When a roster cannot field a lineup",
        body: [
          "At the preseason your staff fills your roster with minimum deals while there is cap room. It never releases anyone from a roster that is already within 53 players and the cap.",
          "Before the preseason, the regular season and the second half of the season, your staff checks every roster for a position below its minimum. If one is, the staff signs the best player it can afford from the unsigned pool, for one year at half his asking price (never under the minimum), and tells you afterwards. If the roster is full it releases the cheapest spare player to make room. You cannot choose the player, and it never runs while a free-agency window is open.",
        ],
      },
      {
        heading: "By hand or by staff",
        body: [
          "Your league sets how many of the rounds you take your own turn in (the setting \"Free agency rounds by hand\"). After them your staff takes your turns. Skip Free Agency passes every turn of this market only; it switches itself off when the next market opens.",
          "Cap space, roster size and positional minimums are allowed to break during the market and are enforced when you check in at the summary. In a multiplayer league the summary is played one GM at a time, weakest roster first: only the GM on the clock can release players or have the staff fix the roster, checking in ends the turn for good, and if the clock runs out the staff makes that roster legal and checks the GM in. A gap that opens by itself (a contract running out, a retirement, a trade) is filled by your staff on request; you cannot open one by releasing a player, and the staff never sign back someone you released this season.",
        ],
      },
    ],
  },
  {
    id: "contracts",
    title: "Contracts and re-signing",
    summary: "Two turn-based windows that open every off-season, before the rookie draft and free agency.",
    sections: [
      {
        heading: "The order of the off-season",
        body: [
          "After the retirements come contract adjustments, then re-signing, then the rookie draft, then free agency. A player whose deal ran out at the end of the season is out of contract, but nobody else can bid for him until the re-signing window is over. If you close that window while players your staff would keep, or any rated 80 or higher, are still unsigned, the game names them and asks first.",
        ],
      },
      {
        heading: "Contract adjustments",
        body: [
          `Each team may make up to ${CONTRACT_MOVE_LIMIT} moves: a restructure, an extension or a release each count as one. One move or pass per turn, worst record first. You can finish early, or hand the rest of the window to your staff. Your staff (and the CPU teams) only move what it takes to fit the expiring players worth keeping and to get under the cap: an overpriced backup is released first, then the biggest deals are restructured where later years can carry the money.`,
          "Your staff, the automatic roster fill and roster repairs never release one of your players rated 80 or higher: you are asked, or do it yourself. "+
          "An underpaid star may hold out, and only as the adjustments window opens. Pay him there (or later in the off-season) or he sits until he is traded or reports at the trade deadline. No contract can be extended or restructured during a season. Outside the window, releases (and in the off-season restructures) are open only when you have to get legal: at a free-agency summary, or whenever you are over the cap or the roster limit. The franchise tag, the fifth-year option and the practice squad are unchanged.",
        ],
      },
      {
        heading: "Re-signing",
        body: [
          `Up to ${RESIGN_ROUNDS} rounds, one of your own expiring players or a pass per turn, worst record first. He accepts a fair offer: at least 96% of the salary he asks for, for one to five years. It has to fit under this year's cap and the roster limit. Whoever you don't sign is a free agent once free agency opens.`,
          "CPU teams use this heavily: stars, starters and young depth they want are kept when the cap allows, with a back-loaded deal for a good young player who only fits that way. A CPU team also still extends its core as the season ends.",
        ],
      },
      {
        heading: "By hand or by staff",
        body: [
          "Your league sets how many rounds you take yourself in each window (\"Contract rounds by hand\" and \"Re-signing rounds by hand\"); after them your staff takes your turns. Online, a turn left too long is taken by your staff.",
        ],
      },
    ],
  },
  {
    id: "trades",
    title: "Trades",
    summary: "What the CPU will accept, and how packages are counted.",
    sections: [
      {
        heading: "How a deal is judged",
        body: [
          "At the trade deadline your staff puts forward up to three offers, each from a different staff member with their reason and cap effect, or says plainly that no trade is recommended.",
          "Every asset has a trade value (see Trade value). A package counts its best player in full and each one after him for 45% of the one before, so extra players barely move a deal and a pile of spares never buys a star. Draft picks add up.",
          "The CPU accepts when it gets at least what it gives on its own reading, with a little to spare, adjusted for how much it needs the position. The more a deal favors you, the less likely it says yes, and from fifty-fifty up the answer is yes: the same answer to the same offer on every screen, in single-player and online, for the deadline and for your staff.",
          "A team reads the chart through its window. A rebuilding team values picks and young players a little more and veterans past their decline a little less; a contender values this season's starters more and picks less; a team close to the cap wants more to take on salary. A bad contract can be worth less than nothing, so a team taking one on wants paying: it counts the whole gap between his pay and what his play is worth, or what it would cost to release him if that is less, so an overpaid veteran is not taken for nothing, though a sweetener of real value still gets it done. A team shedding one counts only half the relief. A hole in a team’s lineup makes a player who fills it worth more to it, but only a little more, a quarter of his price at most, so a kicker or a backup is never worth far more than the chart says.",
          "A franchise quarterback is never sold for anything but another one. The Master CPU also refuses any deal that loses value on its own measure.",
        ],
      },
      {
        heading: "The trade deadline",
        body: [
          "The deadline is the only time trades are proposed. Outside it, Trade History shows past deals and values, and the proposal controls are off; nothing can be offered or accepted on demand.",
          "The deadline runs in three rounds, one turn at a time: propose, or answer an offer made to you. CPU contenders buy from rebuilding teams outside their division, looking for an upgrade that is not a player whose pay will outlast his play, and a contender buys once. They pay with the cheapest mix of picks and spare players the seller will take, so a first-round pick is no longer the default. A GM who refuses an ask isn't asked for the same player again.",
          "Releasing a player never makes his guaranteed money disappear. A release costs the usual penalty this year, or his unamortized bonus if that is more; a guarantee beyond that stays on the books as dead money, spread over the years he had left in proportion to his cap hits, and each year's share lands once. Years already played pay a guarantee down, a guarantee that is bonus (or was made by a restructure) is charged once, and a team that trades for him takes the obligation with him. A drafted rookie is guaranteed through his first year. Dead money counts against the cap everywhere the cap is checked: a team whose contracts fit but whose contracts plus dead money do not is over the cap when the roster is reconciled, and what a release already owes in later years counts against extensions and re-signings in those years. The automatic trims that square a GM's roster (the offseason limit, the preseason fill, \"Let my staff fix the roster\") charge dead money the same way: nothing is cut for free. The staff's plan lists the dead money and the guaranteed money still owed in later years before you approve it.",
          "Cap, roster limit and positional minimums are allowed to break at the deadline and are enforced afterwards. Skip the Deadline passes your own turns for this deadline only; offers made to you still wait for an answer.",
        ],
      },
    ],
  },
  {
    id: "tradeValue",
    title: "Trade value",
    summary: "What a player or pick is worth on the market.",
    sections: [
      {
        heading: "A player",
        body: [
          "Value starts from his overall on a very steep curve: a 94 is worth well over twice an 80, and a 90 about two first-round picks. A pick is priced as the player it is likely to land, on a cheap rookie deal and with room to grow; a first is worth a little more with scouting on, which finds better players. It is then multiplied by his position's market value (quarterbacks highest once they are good enough to start, from about 82; then edge rushers, tackles, receivers and corners, with interior linemen only a little under; kickers and punters least).",
          "Age moves it: a young player is worth more, and the discount steepens after thirty (later for quarterbacks, earlier for running backs).",
          "His contract moves it by what it is worth over the years left: the market price of the rating he is projected to have each year, less what he is paid, counting his decline and the chance he retires. A cheap deal for a player in his prime adds value, a deal that pays a veteran for years he will not play at his level takes it away, and an injured player is worth less this season.",
        ],
      },
      {
        heading: "Quarterbacks and picks",
        body: [
          "A franchise quarterback (his team's starter, 84 or better, not at the end of his career) costs far more than his rating alone says. A pick is priced as the player it is likely to land, round one worth roughly two and a half times round two, scaled by where the pick is projected to land and discounted the further away its draft is. The projection is the draft order if the season ended today, from the games you have watched (three or more): the first pick of a round is worth about two and a half times the last. For a later draft the projection counts less, halfway to average for the next one and three quarters for the one after. The trade screens show the projected pick number under each pick and each team's record under its name.",
          "This price is the market's, not the engine's: free-agent salaries use a separate position scale, so the two can disagree about who is underpriced.",
        ],
      },
    ],
  },
  {
    id: "development",
    title: "Player development",
    summary: "How players grow in training camp.",
    sections: [
      {
        heading: "The order of things",
        body: [
          "Three things stack. The aging model decides whether a player improves, holds or declines. His position coach scales that. If his group was one of the two the coordinators focused on, the focus scales it again.",
          "Nothing after the first step can change its direction: a focus makes a developing player develop more and a declining one decline less, but it never keeps a 34-year-old improving.",
          `Picking the same focus camp after camp pays less each time: every consecutive repeat keeps ${Math.round(REPEAT_DECAY * 100)}% of the strength the last one had, and switching or skipping a year starts it over. The CPU picks the group where a camp adds the most strength, not simply the weakest one.`,
        ],
      },
      {
        heading: "Who grows",
        body: [
          "Players below their development age grow by an amount set by the room between their rating and their potential: high-ceiling prospects can be stars by 24 and low-ceiling ones plateau. The youngest grow fastest, and three or more years of growth left counts in full. Every player also has a career of his own: some bloom early, some late, some top out at a ceiling and some keep climbing, and a position decides when its players peak (backs and corners early, quarterbacks and linemen late). Once in a while a player has a breakout year or a bad one.",
          `Coaches are neutral at ${NEUTRAL_COACH_OVERALL}; within ${COACH_TUNING.INNER_POINTS} points each point above speeds growth by ${pctOf(COACH_TUNING.INNER_SWING_PER_OVR)}, each point below slows it by as much, and past that a point is worth ${pctOf(COACH_TUNING.OUTER_SWING_PER_OVR)}, so a staff of stars helps but cannot outgrow its roster. The head coach sets the program for every group: ${pctOf(COACH_TUNING.HEAD_COACH_SWING_PER_OVR)} a point on top of the position coach.`,
        ],
      },
      {
        heading: "Rookies",
        body: [
          "The Game Plan's rookies dial decides how willing the lineup is to start a rookie (never giving up more than four points at a position), and it is what ties playing time to growth. Turned toward rookies, one who starts ahead of a better veteran grows faster at camp and one who won the job anyway a little faster; turned toward veterans, a rookie who loses a job he had earned grows more slowly. On the standard setting playing time changes nothing: every rookie grows at his own rate.",
        ],
      },
    ],
  },
  {
    id: "regression",
    title: "Aging and decline",
    summary: "What happens to players past their prime, and when they retire.",
    sections: [
      {
        heading: "Decline",
        body: [
          "Between a player's development age and his decline age his rating barely moves. Past the decline age he loses points every year, more each year than the last, between one and seven a season. The ages are set per player, by position, and a position decides how steeply its players fall: a back's decline lands harder than a quarterback's or a lineman's, and a kicker's barely at all.",
          `The same coach scale applies: a position coach above ${NEUTRAL_COACH_OVERALL} makes the decline land lighter, one below it heavier, and the head coach's program counts too (never past ${Math.round((1 - COACH_TUNING.MIN_REGRESSION) * 100)}% lighter). Coaching changes the size of the move, never when a career turns.`,
        ],
      },
      {
        heading: "Retirement",
        body: [
          "Retirement depends on age against the position's typical retirement age and on prior injuries (a battered career is shorter). Retirements are decided once before the draft and shown on the Retirement Review, where you see which starters you are losing.",
        ],
      },
    ],
  },
  {
    id: "injuries",
    title: "Injuries",
    summary: "How players get hurt, and what the report means.",
    sections: [
      {
        heading: "How they happen",
        body: [
          "Injuries happen inside games: on any play the engine can roll an injury for a player on the field, and records who was hurt, how badly, and the projected weeks. A player hurt in a game is replaced by the next man up for the rest of it.",
          "Severity runs from minor (about a week) through moderate, significant and severe to season-ending. A player already hurt keeps whichever injury is worse.",
        ],
      },
      {
        heading: "What the report says",
        body: [
          "Questionable is out about a week or less, doubtful about two, out is three or more. A player listed as out doesn't play; the depth chart and the engine fill in behind him, and if everyone at a position is out the least hurt of them suits up. Questionable and doubtful players still play. The free-agency screens have an Injuries tab with your own injured players, how long each is out and who is healthy behind him.",
        ],
      },
    ],
  },
  {
    id: "recovery",
    title: "Injury recovery",
    summary: "How long it takes, and what changes that.",
    sections: [
      {
        heading: "The clock",
        body: [
          "Every game week that passes takes a week off everyone's projected time out, and a player is back when it reaches zero. Offseason injuries all heal: everyone starts a new season healthy.",
          `The medical staff changes how long, never whether: neutral at ${NEUTRAL_COACH_OVERALL}, each point above shortens a recovery by 1%, each below lengthens it by 1%. The change is applied when the injury is recorded, so the timeline you see is the one that holds.`,
        ],
      },
    ],
  },
  {
    id: "gameSim",
    title: "How games are simulated",
    summary: "The engine behind every score.",
    sections: [
      {
        heading: "Play by play",
        body: [
          "Every game is played one play at a time. The engine was fitted to real NFL play data: the call, the throw, the catch, the yards and the penalties each come from models of the situation (down, distance, field position, score, clock), then your players' ratings shift those odds.",
          "Rosters matter in proportion to the league's Talent Impact setting: Realistic is the fitted engine, Amplified (the new-league default) and Extreme make a better roster win more often with scoring unchanged.",
        ],
      },
      {
        heading: "The game engine in your browser, or the simplified simulator",
        body: [
          "A solo dynasty is played on one simulator for its whole life, chosen when it is created. A new dynasty is played on the full game engine, which runs on your own device, in your browser: no account or server is involved. The first time you play, the page downloads the engine (about 5 MB, about 1 MB when the host compresses it, with a progress bar) and keeps it in the browser's storage, so after that it starts at once and works offline. The simulator in use is shown in League Settings.",
          "This alpha is checked on Chrome and Edge. Firefox and Safari should run the engine but are unverified: the same seed has only been confirmed to give the same games on Chrome and Edge. A browser that cannot run the engine tells you what is missing instead of switching simulator.",
          "If the engine can't be downloaded or started, play stops with a notice and a Retry button instead of switching to the simplified simulator: nothing is simulated, nothing changes, and your save is kept as it was. Check your connection, press Retry, and the move you were making carries on.",
          "Your save remembers which build of the engine it was played on. When the game is updated to a newer build, the next time you play the game explains the update and asks you to confirm before anything is simulated. The older build isn't kept, so confirming is the only way to carry on; games already played keep their results and your schedule, though their play-by-play may no longer match what you watched.",
          "A dynasty begun on the simplified built-in simulator (no play-by-play, weather or full box scores) stays on it, and says so on the hub; it never switches to the full engine midway.",
        ],
      },
      {
        heading: "What moves the odds",
        body: [
          "Players act by the unit they play in. A great unit with one weak starter plays closer to that starter, two units that work together (a quarterback and his receivers, a line and its back) are worth more than their ratings add up to, and the pass rush against the protection decides sacks.",
          "Home field is worth about a 54% win rate to the home team (none at the Super Bowl), weather changes throws, kicks and fumbles, and coaching nudges a few decisions.",
          "The last two minutes of each half run on the clock, and in the last two minutes of the game the clock, not the game plan, decides what a team calls (the Game plan topic says which dials that switches off). Overtime follows the NFL rule, and playoff games always finish with a winner.",
        ],
      },
      {
        heading: "Recaps and key moments",
        body: [
          "Every finished game has a recap on its box score, written from what was recorded: the final score, how the lead moved, each player's stat line and, for games you watched, the plays. It says nothing the record does not support, and the same game always reads the same.",
          "A replay opens on key plays: every score, every turnover, the moments that moved the game most, and the last play. Every play is one press away, and the game remembers which you chose for the next one. An injury to one of your own players is always shown, even on a play the key plays pass over; the rest are in the replay's injury report as it goes. Skipping changes what you watch, never the result.",
          "The replay's key moments are ranked by how much each play moved the game, not by yardage: a late go-ahead score or a takeaway near the goal line outranks a long gain in a blowout. The list grows as you watch, so it never gives the result away.",
          "Game History lists every game your team has played, this season and the seasons before it, each with its box score and play-by-play. Play-by-play is the full recorded drive-by-drive transcript, browsable a quarter at a time. Preseason games are kept too, for the last two seasons, without play-by-play. Seasons older than the last one keep their scores, scoring plays and box scores but not the play-by-play, to keep saves small; a game with no recorded plays says so and shows only what was kept. Games you have not watched yet never appear, and in an online league a past game appears only if you had watched it before the year turned over.",
        ],
      },
      {
        heading: "Estimated figures on the matchup screen",
        body: [
          "Most matchup numbers are counted from the box scores. Two are not. Average separation is an estimate, tagged \"est.\": the game has no player movement, so for each pass it models how open the target was from the throw's depth and the receivers' route running and hands against the coverage, and averages that over targets. It never affects a play. Pressure % is sacks plus quarterback hits per dropback; sacks come from the pass rush against the protection, but hits are rolled at a depth-based rate that does not depend on the line, so it is a rough read of the offensive line, not a direct grade.",
        ],
      },
      {
        heading: "Games behind, and what a week changed",
        body: [
          "The hub says how far your team is from the top of its division, in games: half the difference in wins plus half the difference in losses, so a tie counts as half of each. In a league with no divisions it is the distance from the top of the one table. It comes with how many games you have left, and it is not a playoff scenario: nothing says what you or anyone else needs.",
          "Once you have reached your final, \"What it changed\" compares the standings before and after the week: your record, your place, the race with how the team you are chasing (or the one chasing you) got on, and new injuries. It uses only results you have seen. Preseason games change nothing in the standings.",
        ],
      },
      {
        heading: "Win probability",
        body: [
          "In the preseason the hub's win chance is the matchup lab's: the game engine plays your next game many times with your saved plan and the real rosters. Home field is included. At other times the hub and the matchup screen show a rougher estimate from the gap in team overall, for the standard game plan; it can differ a lot from how the game is really weighted.",
        ],
      },
    ],
  },
  {
    id: "strategyEffects",
    title: "Game plan and strategy",
    summary: "What each dial does, and what it can't.",
    sections: [
      {
        heading: "The dials",
        body: [
          "Pass rate, fourth-down aggressiveness (by field zone and distance), blitz, personnel mix, how many carries the second back gets, quarterback runs, two-point tries, kickoffs, returns and how readily rookies start.",
          "Every dial is a small change from the standard plan, which is the engine as validated. A plan never beats the standard plan by a wide margin: a style costs on a roster not built for it and pays on one that is.",
        ],
      },
      {
        heading: "Limits",
        body: [
          "Sanity guards stop nonsense (going for it on fourth and 20 from your own end, kicking field goals from beyond the range of any kicker), and the last two minutes of the game switch off the pass-rate, fourth-down, quarterback-run, kickoff and return dials and the extra clock a running plan burns, because the score and the clock decide those. A two-point dial you have moved follows the standard chart there. The blitz, the personnel on the field and the split between your backs still apply to every play, and the end of the first half plays the whole plan.",
          "Your plan is saved on your team and applies to every game simulated from then on. Online, each playoff round is a checkpoint: set the plan for the next opponent, check in, and the round is played with the plan saved then. CPU teams play the plan that matches their GM's strategy.",
        ],
      },
      {
        heading: "The preseason lab",
        body: [
          "The Franchise Command Center automatically compares unsaved pass and blitz preferences against your saved plan during preseason. Save explicitly to use the plan; changing the preview never saves it. Other playbook settings stay intact. The lab requires the engine adapter in solo mode or the league server online. The standalone offline model does not simulate game-plan effects.",
          "In the preseason, \"Test this plan\" plays your next game 160 times with the standard plan and 160 with yours, on the same random streams, and reports both win chances, the points per game it moves, and how sure that is. Against another person's team the lab assumes he plays the standard plan (his saved plan is private); against a CPU team it uses the plan that GM really plays. A difference inside the noise reads \"too close to call\". From Week 1 on there is no answer key.",
        ],
      },
    ],
  },
  {
    id: "awards",
    title: "Season awards",
    summary: "How MVP and the other awards are decided.",
    sections: [
      {
        heading: "Production, not volume",
        body: [
          "Players need at least eight games. Offensive players score on yards and touchdowns (a passing yard counts for less than a rushing or receiving yard, touchdowns count for a lot, interceptions count against). The MVP is the best offensive season, with a quarterback's season counting for more and each team win adding to it, so he nearly always comes from a winning team.",
          "Defensive players score on splash plays: a sack, an interception or a forced fumble is worth far more than a tackle, and passes defended count too.",
          "Offensive and Defensive Player of the Year use the same scores without the team-wins and quarterback terms, and the MVP cannot also be Offensive Player of the Year; the rookie awards use the same scores among first-year players. Coach of the Year goes to the biggest turnaround among winning teams. Every human GM sees the awards on the way into the season screen.",
        ],
      },
    ],
  },
  {
    id: "unitGrades",
    title: "Unit grades",
    summary: "The roster the way the engine reads it.",
    sections: [
      {
        heading: "What a grade is",
        body: [
          "Each unit (quarterback, receivers, running back, tight end, offensive line, pass rush, interior line, linebackers, corners, safeties) is graded on the starters who would play today, as the depth chart sets them: the average of its starters, pulled toward the weakest, ranked against every other team.",
          "A player listed as out, or holding out, is left out of every team's grades and his replacement graded in his place; the card shows him as injured with how long he is out. Your grades use the injury report as of the games you have watched. The offense and defense ranks on the hub read the same way; the draft grade and team ratings are of the healthy roster and ignore injuries.",
          "A weak starter drags a unit down more than his share, and complete units count for more than the average of their parts. Outside linebacker isn't a lineup slot in the engine and is left out. The top priorities are the units where an upgrade would add the most.",
          "You can open it from the draft, free agency, a trade and the deadline without leaving what you are doing.",
        ],
      },
    ],
  },
  {
    id: "playoffOdds",
    title: "Playoff odds",
    summary: "The percentage next to each team.",
    sections: [
      {
        heading: "A projection",
        body: [
          "Games played count at the record so far. Games left are projected from how strong the roster is against the league (a stronger roster is a better bet to win what's left) with the base being the share of the league that makes it: 14 of 32, or half in a league of just the GMs' teams.",
          "Odds are held between 2% and 98% until the field is set. Once the bracket exists, in it is 100% and out is 0%.",
        ],
      },
    ],
  },
  {
    id: "fortuneShop",
    title: "Fortune shop",
    summary: "Online leagues whose commissioner switched it on, on a server that has it. Spend points to tilt your league's random events: you buy odds, never a result.",
    sections: [
      {
        heading: "What a purchase does",
        body: [
          "It tilts the random events your league already draws at the end of the preseason and at the trade deadline: how likely a team's events are to be good or bad, and how big they are. It never adds an event, and a team nobody buys anything on keeps the ordinary odds. Events that move your standing with the owner or the fans are never tilted.",
          "While a roll's cards are on the Random events screen, the shop does not name an event there until you have clicked its card open (another team's cards are under Around the league).",
          `No purchase takes the chance of a good event below ${TILT_LIMITS.floor * 100}% or above ${TILT_LIMITS.cap * 100}%. There is no shop in a league with random events Off. On the Low setting a team can draw no event at all, and then everything bought on it is returned.`,
        ],
      },
      {
        heading: "What you can buy",
        body: [
          `A Boost makes your own team's events more likely to be good and a Jinx makes another team's more likely to be bad: ${FORTUNE.ladder.map((t) => `${t.price} points${t.jinx ? "" : " (Boost only)"} adds ${Math.round(t.add * 100)} points of chance${t.jinx && t.jinxAdd !== t.add ? ` (${Math.round(t.jinxAdd * 100)} for a Jinx)` : ""} to ${t.all ? "every event" : "one event"}${t.windows > 1 ? " at both rolls of a season (only sold before the first)" : ""}, sized ${t.sizes.minor}/${t.sizes.moderate}/${t.sizes.major} minor/moderate/severe`).join("; ")}. Sizes change only when the event lands on the side you bought.`,
          `Protect (your own team) adds ${FORTUNE.protect.map((p) => `${Math.round(p.add * 100)} points for ${p.price}`).join(" or ")} to the chance that each of your events is good.`,
          "One Boost and one Protect per team per roll. If two GMs jinx one team, only the dearer counts and the other is refunded when the roll is revealed. A team jinxed at one roll can't be jinxed at the next. There is no refund when a tilt simply fails to change the result. A purchase that could not have done anything (a jinx on a team the hooded figure has already hit, say), or whose roll never ran because the shop or random events were switched off, is refunded. Points never expire and carry over between seasons.",
        ],
      },
      {
        heading: "What others see",
        body: [
          "Nothing when you buy: your purchase stays sealed, and the die you watch never shows a result. The roll is drawn when the league moves on, and once you have watched up to it you see what happened and who tilted it.",
          "A Jinx buyer can't bet on anything that depends on that team for the rest of the season, and can't jinx a team while holding an open bet on it.",
          "A Boost or Protect buyer can't bet on his own team for the block the purchase lands in (weeks starting the season for the preseason roll, the block after the trade deadline for the deadline roll; a two-roll Boost, both), and can't buy one while an open bet on his team in that block, or a season-long one, is waiting.",
        ],
      },
    ],
  },
  {
    id: "betting",
    title: "Points betting",
    summary: "Online leagues only. Wager points on games and the season. Points have no cash value and cannot be bought, sold or moved between people.",
    sections: [
      {
        heading: "Whether your league plays it",
        body: [
          "Betting is on in a new online league unless whoever creates it switches it off. The commissioner can still switch it on or off, under Side games on the League Setup screen, until the season's first betting draft begins or the regular season starts, whichever is first, and again in the next preseason. A league made before this choice existed has it off.",
          "The server has its own switch, and opens each kind of bet only once its odds have been checked. Until it opens one, a league with betting on simply has no betting drafts: no points are issued and the league never waits. The same goes for a block whose games cannot fill a complete board.",
        ],
      },
      {
        heading: "What you can bet",
        body: [
          "Moneylines, point spreads and totals on the first week of the next block of games, parlays of two or three of those in different games, and two season futures: a division winner and the league champion. Futures are sold only until the season's first games are simulated.",
          "A league whose Talent Impact setting is Extreme is offered totals (over/under) only: no moneylines, spreads, parlays or season futures. The book's moneyline, spread and parlay odds were not accurate enough at that setting. Realistic and Amplified leagues are offered everything the server has opened.",
          "Everyone starts with the same points, and every season each GM also receives the same allowance (240 points), split exactly across that format's betting windows and credited as each window opens. Stakes, how much you can have at risk, and the most any bet can pay are limited, and the betting screen shows the current limits. A season future counts toward BOTH your at-risk limit and a separate seasonal budget for futures (what you have staked on futures this season, which does not fall when one settles). Those numbers are provisional. Each kind of market can be switched on separately by the server.",
        ],
      },
      {
        heading: "The betting draft",
        body: [
          "Betting is a draft, not a free-for-all. When a block of games opens for betting, the league puts up a fixed board of exactly three offerings for every GM in the league, split evenly across three levels of how likely they are to succeed: about three in four, about one in two, and about one in four, or as near to those as the block's games allow (a small league of closely matched teams may have nothing far from one in two). A parlay on the board is one offering: taking it counts as one selection, and its legs are not offerings of their own. Each offering shows its estimated chance and its odds.",
          "The GMs take turns. On your turn you take one offering and choose your stake, or you pass. An offering you take leaves the board for everyone else; if someone takes it first, yours is refused, nothing is taken from you, and the turn stays where it was. Taking one side of a game leaves the other side for someone else, and nobody may hold both sides of one game's market. You get three selections. Passing ends all your remaining turns for the block, and the others carry on without waiting for you.",
          "The order is random for the season's first block, and for every later block it starts with the GM whose betting record is worst, then runs back and forth each round (a snake). The record is the net points on bets whose results the league has disclosed (see How bets settle). There is no timer: the draft waits for each turn. It opens when a GM first looks at the betting screen for that block or, if nobody has, when someone tries to advance into the block. Until it is finished the league cannot advance into the block it covers (entering the trade deadline plays no games, so that is not held up). If a GM is away, the commissioner can close betting and advance: selections already made stand, remaining turns are forfeited, and nothing is bet for anyone.",
        ],
      },
      {
        heading: "When betting closes",
        body: [
          "The draft for a block ends when everyone has finished, or the moment the league advances past the checkpoint that simulates it, whichever comes first. A selection is either accepted before that, with its odds fixed, or refused with no points taken, and a refused selection leaves the offering available.",
          "While the games of a block are being played, nothing can be quoted, taken or passed. A season that started without points betting (the server or the league had it off when the first games were played) stays without it: betting begins at the next preseason.",
          "Prices for games come from the book's own replays of them: the game itself, played many times with public rosters, staffs, injuries and the schedule, and dice that have nothing to do with your league's. The book never reads anyone's game plan or depth chart; it plays every team with the default. The book starts working as soon as the previous games are played (the block after the trade deadline only once the midseason rosters are set), but shows nothing, not even how far it has got, until every GM has watched those games (and so seen who was hurt), so that a price never tells anyone about a game they have not watched. The replays can take an hour or more of the server's time, and the server works only while it is awake (while a book is unfinished it tries to keep itself awake, and if it sleeps anyway the work carries on when someone visits), and the betting draft opens only when they are done. In a league with betting on, the next block cannot be played until the odds are ready and the draft is over; every GM sees what is being waited for. The commissioner can skip betting for a block and advance, so one absent GM or a slow book never stalls the season: selections already made stand, and a block skipped before its draft opened has no draft and pays no betting allowance. A price you were quoted holds only while nothing it was built from has changed, a roster change before the draft opens has that team's game worked out again, and a game whose rosters change after the lines are set is taken off the board.",
        ],
      },
      {
        heading: "Your own team, and jinxes you buy",
        body: [
          "You can back your own team to win a game, its division or the title, never bet against it. Spreads and totals on its games, its opponent, a division rival, or another team to win the title are all refused.",
          "If you jinx a team in the fortune shop, you can't bet on anything that depends on that team for the rest of the season, and you can't jinx one while an open bet of yours depends on it. If you buy a Boost or Protect for your own team, you can't bet on it for the block that purchase lands in. Open bets are never canceled to make room.",
        ],
      },
      {
        heading: "How bets settle",
        body: [
          "Bets settle automatically at the league's own checkpoints, from the games the league has already saved, whether or not anyone has watched them. Nothing waits on you to open a broadcast, so points are never stuck set aside. A tie on the moneyline, or a result exactly on a spread or total, is returned. In a parlay a returned leg drops out; any lost leg loses the parlay. A canceled or never-played game returns the stake.",
          "The checkpoint that leaves a block settles that block's bets and shows the block's results to every GM, in the same step; watching a broadcast is optional. The payout is spendable from that checkpoint, even when the checkpoint plays nothing (entering the trade-deadline stage settles the block before it, and the window open then can use it); it is never available to a window that closes at that same checkpoint, so those proceeds wait for the next window. Division futures settle when the regular season is complete and stay pending until then; championship futures settle when the playoffs are complete and are not shown early. Before a checkpoint no balance, receipt or limit reveals a result.",
        ],
      },
    ],
  },
  {
    id: "gmFiring",
    title: "Job security",
    summary: "How a human GM loses a team, and how CPU GMs do.",
    sections: [
      {
        heading: "The score",
        body: [
          "A GM's score starts at 60 and is read off the last five seasons with the current team: +4 per win above .500 (−4 per win below), +10 for making the playoffs (−2 for missing them), +5 for each round the team gets past before the final and +15 for the title.",
          `Secure is 55 or more, warm 40 to 54, hot seat 20 to 39, and below ${FIRE_BELOW} is fired. A playoff drought costs more from the third winless January on, and nobody is fired before his third season with a team.`,
          "A fired GM takes over one of the league's worst teams. A team whose seat is open for a new person to claim is not on offer. CPU GMs are judged on the same kind of score, hired from a pool, and replaced with someone who plays a different style.",
          "Your Job, in the menu, shows where you stand during the season: your record and playoff result from the games you have been shown, added to your reviewed seasons. Nobody is fired until the season is over.",
        ],
      },
    ],
  },
  {
    id: "randomEvents",
    title: "Random events",
    summary: "Small and large surprises that land on every team at three points in the year.",
    sections: [
      {
        heading: "When and how many",
        body: [
          `At the end of the preseason, at the trade deadline and at the end of the regular season, every team rolls a die for how many events it gets. The event frequency, chosen when the league is set up (and changeable by the commissioner before kickoff online), sets the base (Off, Low, Medium, High): Low averages about 0 to 2 a checkpoint, Medium 1 to 3, High 2 to 4. Off rolls nothing, and so does a league on the practice (Mock) simulator, which cannot apply the effects. The rolls are made once and saved, so reloading never changes them, and they use their own random stream, separate from the games.`,
          "Each event is Minor, Moderate or Major (roughly 50, 35 and 15 percent) and is good or bad. Ratings changes are the rarest kind.",
        ],
      },
      {
        heading: "What an event does",
        body: [
          "Availability: a player misses games. Minor is 1 week, Moderate 2 to 3 weeks, Major 4 or more. A bad event never shortens an injury he already has, never takes the only healthy man at a position, and good news only shaves games off one. A week is a league week, so a bye inside the window is a week the player does not miss a game in. The week-exact sit-out is enforced in every game, and games already played replay exactly as they were, whatever has changed since: a game keeps the rosters, depth charts, ratings and settings it was played with.",
          "Ratings: a player's rating is up or down by 1 (Minor), 2 (Moderate) or 3 (Major) from the next game until the season ends. It is never permanent, never touches his saved rating, and a second event on the same player in a season counts half as much, rounded away from zero. Nothing applies to the preseason games themselves.",
          "Cap: good news adds cap room (this year, or next if it came at the end of the regular season); bad news becomes dead money on next season's cap.",
          "Free-agent appeal: a flat bonus or penalty to every offer the team makes in the free-agent market of that period.",
          "Owner and fans: moves two meters that fade a quarter each offseason and feed the job-security score (the owner half a point per meter point, the fans a quarter). They reset when the GM changes, and nobody is fired before a third season with a team.",
        ],
      },
      {
        heading: "Who sees what",
        body: [
          "At each of those three checkpoints a Random events screen opens once, the first time you are on that stage's screen with events you may see: your own team's first, the rest of the league folded below. Random events in the menu brings it back until the season turns over. Online, a checkpoint's events reach you only once you have watched the games before it. Events on a human GM's team are visible to everyone; a CPU team's owner and fan events are private to nobody in particular, because no one runs them. Opening the screen never rolls or applies anything again, and a replay of a game always plays with what the game was played with, this season or in a past one: online, the league keeps what each archived game was played with for as long as it keeps the game (the last five seasons of your games, two for preseason), and a past game replays only for a GM who had watched it. If the game engine has changed since a game was played, its replay is refused and the score and box score stand. The Hooded Figure keeps its own rules: a team it has hit this season gets no bad ordinary event, and players it sidelined are never picked.",
        ],
      },
    ],
  },
  {
    id: "coachingEffects",
    title: "Coaching",
    summary: "What the three coordinators and nine position coaches do.",
    sections: [
      {
        heading: "In a game",
        body: [
          "The head coach, offensive coordinator and defensive coordinator each nudge a few decisions: game management and aggression (fourth downs, the clock), discipline (penalties), the offensive coordinator's pass lean and play-calling, and the defense's blitz tendency. A league-average staff changes nothing.",
          "Scheme fit is a league setting chosen before the league starts, off by default (and off for leagues saved before it). While it is off no game counts it, CPU teams ignore it when hiring coaches and weighing offers, and the fit screens are hidden; everything else about coaching works the same. Turned on, a coordinator who runs a specific scheme (a West Coast or power-run offense, a Cover 2 or man-press defense) also gets a small bonus for starters who suit it and a small penalty for starters who don't, measured against how well the average team suits that scheme. Pro-style and multiple are the scheme-agnostic defaults and ask nothing of the roster. A player's suit comes from his scheme tags; a player with none (a rookie, a signed free agent, anyone in a fictional-player league) is read from his ratings instead, so a roster nobody tagged is not marked down for it. Leagues created before this change keep the older reading, where an untagged starter counts as suiting nothing, until the league is moved over.",
        ],
      },
      {
        heading: "Between seasons",
        body: [
          "The nine position coaches never touch a play. They scale how fast their group's players grow, how fast the older ones fall off, and (the medical staff) how long injuries last.",
          `${NEUTRAL_COACH_OVERALL} is neutral. Within ${COACH_TUNING.INNER_POINTS} points every point above or below moves growth and decline by ${pctOf(COACH_TUNING.INNER_SWING_PER_OVR)} (less beyond that), and recovery time by 1%, the same distance either way, so a bad hire costs what a good one gains. The head coach adds a smaller ${pctOf(COACH_TUNING.HEAD_COACH_SWING_PER_OVR)} a point to every position group. Small effects are rounded by a seeded draw, so they show up over a roster even when one player's move is a whole number. Nothing a coach does changes when a career turns.`,
        ],
      },
      {
        heading: "Every offseason",
        body: [
          "Staffs carry over from year to year, and turn over. Every coach is a year older: from 63 a coach may retire, and one who sits out two offseasons unsigned often does too. Computer-run teams also fire a head coach after four wins or fewer, or a coordinator whose unit ranked in the league's bottom eighth on a team that won six or fewer, and let expiring coaches on losing teams walk. Your own staff is never fired for you.",
          `After free agency the coaching market opens, run in rounds like the coaching draft. New coaches arrive first, and the pool is fixed before anyone hires. A few are great players who retired three to five seasons ago: not every one of them takes up coaching, and each starts as a position coach for the group he played in (a quarterback coaches quarterbacks, a kicker special teams), or now and then as a coordinator, never as head coach. Having been a star helps a little and guarantees nothing — a legend can be an ordinary coach and an ordinary player a very good one. Each player becomes a coach at most once. The order is the reverse of the rookie draft's first round — the best record first — and it snakes: round 2 runs it backwards. Every team, person or computer, gets a turn in each round, and only the team on the clock can act. A turn is one hire or a pass. Hiring over someone on your staff lets him go and uses the turn; the coach you released goes back in the pool for the teams still to act, and cannot return to you this offseason. Everyone acts before the next round begins. The market ends after a round in which nobody hires, after round six, or when no coach is left. Computer teams fill empty jobs first and only upgrade a filled one for a clearly better coach, and not after round two. If a GM's clock runs out, his staff takes the turn: it fills the most important open job, or passes. On your own turn, "Let my staff take this turn" shows up to three hires with a reason for each: open jobs first (head coach first, the same pick your staff would make for you), then any coach at least ${ADVICE_UPGRADE_MIN} points better than yours, coaches whose contract is up before the rest. If there is none it says no hire is recommended. Nothing is hired until you pick one. You can also choose "Let staff handle the market" on the market screen (after a confirmation): your staff then takes each of your remaining turns the same way, without a clock, only your own team's turns, and you can take them back any time before the market closes. When the market closes you get a summary of your hires, the jobs the final fill covered and your staff as it stands, at the start of Training Camp. Only when the market is over is any job still empty filled, head coach first, in round-1 order, with the best coach left. An expiring coach of yours that you did not replace is re-signed for two years.`,
        ],
      },
    ],
  },
  {
    id: "journey",
    title: "Your franchise journey",
    summary: "One franchise, many seasons. Review, decide, then continue with the screen’s own controls.",
    sections: [
      {heading:"Start a franchise",body:["The cross-season score sheet adds up each season's placement, playoff run, rivals knocked out and quality. In single player the CPU GMs are on it too, and one of you takes the placement point each season.","A solo dynasty is saved in this browser; its rivals run on this device. An online league has accounts, real GM seats and a shared server. Choose the mode before creating your league.","Setup leads into the fantasy player draft if enabled, then the coaching draft; in the coaching draft you can delegate your remaining picks to your staff, which fills only your open jobs, in order, the way computer-run teams do. Without a fantasy draft you keep the starting player rosters and begin with coaches. Fantasy rosters proceed from coaching to camp; other rosters go through free agency first."]},
      {heading:"Review, decide, commit",body:["The phase guide names your current personal step and the next decision. Browsing rosters, finances or history does not advance the league; use the return link to get back.","Draft picks and submitted bids commit when accepted by the game. A readiness check-in tells the league you are done with a stage. Online, you wait for the other GMs; you may take the check-in back while the stage is still open. The turn clock can let staff act during a draft, market or deadline; checkpoint readiness has no automatic turn clock."]},
      {heading:"Play and continue",body:["Set camp focuses and review their results before finalizing your depth chart. Follow preseason and regular-season results, with a trading and free-agency checkpoint at the league’s deadline. Completed games have results, recaps and play-by-play; opening them never plays a second game.","Online results are revealed at your own pace. Other GMs can be ahead without changing your view; wait for your own revealed scores before judging standings. Online, the 18-week regular season is played in four blocks (weeks 1\u20134, 5\u20139, 10\u201313 and 14\u201318); the trade deadline and every event checkpoint stay at the week-9 mark. Through the season (preseason, regular season, playoffs) only the commissioner has an advance button: the GMs tell him out loud they are ready, and his one press plays the next block or round at once, without waiting on anyone else\u2019s check-in. The game supports different league sizes, so use the dates and rounds shown for your league."]},
      {heading:"Another season",body:["After the playoffs, review awards, history, job security and retirements. Then make your contract moves and re-sign your expiring players, scout the new rookie class, draft and sign your selections, use annual free agency and training camp, then prepare the next preseason.","Keep using Continue and readiness inside this franchise. New solo dynasty creates a different league; it is not the way to begin the next season. Starting one keeps the dynasty you are leaving as a recovery copy in this browser (Restore previous dynasty brings it back; it covers one dynasty and clearing site data removes it), so download a backup for anything you want to keep for good. Reconnect to an online league instead of playing its disconnected copy."]},
    ],
  },
  {
    id: "fantasyFootball",
    title: "Fantasy football (prototype)",
    summary: "An optional ten-team side game scored from the NFL games your league plays. It never changes them.",
    sections: [
      {
        heading: "Who plays",
        body: [
          "Online leagues only. It is on in a new league unless whoever creates it switches it off; enrollment opens once setup is over (in a humans-only league, after its player draft), and joining is each GM's own choice. The commissioner can switch it off until its draft starts, and on again before the regular season. Later seasons, and leagues made before this choice existed, have it only when the commissioner switches it on in the preseason. If nobody has joined when the regular season starts, there is no competition that season. Up to ten fantasy teams: every enrolled account (one team each) plus named AI managers for the remaining slots. Every NFL team supplies 16 eligible players and a fantasy team needs 12, so a league with ten or more NFL teams plays with ten fantasy teams, and a humans-only league of 8, 6 or 4 teams plays with 8, 6 or 4 (never fewer than four): the roster, lineup and scoring rules are the same. A league cannot enroll more people than it has fantasy teams; the extra person is told the league is full rather than being left out silently. Enrollment closes, and the seeded draft order is fixed, the moment the commissioner starts the draft. Your fantasy team belongs to your account: it does not move if you change NFL teams or are fired, and if you leave the league it keeps playing on autopilot and is yours again if you return. This is separate from the league's own player draft that hands out NFL rosters.",
        ],
      },
      {
        heading: "Draft, roster and lineup",
        body: [
          "A 12-player snake draft (QB, 2 RB, 2 WR, TE and a RB/WR/TE flex start; 5 bench), run as its own activity after NFL rosters are set. Each NFL player is on one fantasy roster. If it is unfinished when the regular season is advanced into, the server finishes it by autopick. You set one lineup per simulation block (for example weeks 1\u20134); it applies to every week of that block and locks when the block's games are committed, the same moment as the NFL advance. For a bye, or a starter officially out at that lock, your first eligible bench player (your priority order) steps in; nobody is ever swapped because of how they played or because of an injury that happens during the block. With no eligible substitute the slot scores 0.",
        ],
      },
      {
        heading: "Scoring and standings",
        body: [
          "Half-PPR on regular-season games: 1 point per 25 passing yards, 4 per passing TD, \u22122 per interception, 1 per 10 rushing or receiving yards, 6 per rushing or receiving TD, 0.5 per catch, fractions kept. Fumbles lost and individual two-point conversions are not scored: the game does not store them per player, and nothing is estimated. Weekly head-to-head; ranked by win percentage, then points scored, then head-to-head when two teams are level, then draft slot. A week's scores appear only after you have revealed that NFL week, and a week is final once its block is committed. Two players of one NFL team who share a name cannot be told apart in a box score, so neither is draftable and, if it happens after the draft, neither scores that block and the owner's lineup treats him as unavailable at the lock: nothing is guessed. If a stored statistic is ever found to differ from what the committed block produced, only the commissioner can have it re-derived, and every such change is recorded with its reason and raises that block's revision. Credit rewards for fantasy are not enabled.",
        ],
      },
    ],
  },
];

/** Which topics each screen shows, by route. */
export const HOW_BY_ROUTE: Record<string, string[]> = {
  "/setup": ["journey", "drafts", "fantasyFootball", "betting"],
  "/online": ["journey"],
  "/schedule": ["journey", "gameSim"],
  "/history": ["journey", "awards"],
  "/results": ["journey", "gameSim"],
  "/box": ["gameSim"],
  "/watch": ["gameSim"],
  "/games": ["gameSim"],
  "/fantasy-draft-summary": ["journey", "drafts"],
  "/coaching-draft-summary": ["journey", "coachingEffects"],
  "/draft": ["drafts", "unitGrades"],
  "/coaching-draft": ["coachingEffects"],
  "/coaching": ["coachingEffects", "development"],
  "/free-agency": ["freeAgency", "unitGrades"],
  "/free-agency-board": ["freeAgency", "unitGrades"],
  "/free-agency-summary": ["freeAgency"],
  "/contract-window": ["contracts"],
  "/re-signing": ["contracts", "freeAgency"],
  "/trade": ["trades", "tradeValue", "unitGrades"],
  "/trade-deadline": ["trades", "tradeValue", "unitGrades"],
  "/trade-summary": ["trades", "tradeValue"],
  "/training-camp": ["development", "coachingEffects"],
  "/training-camp-results": ["development", "regression"],
  "/retirement": ["regression", "injuries"],
  "/rookie-draft-summary": ["drafts"],
  "/rookie-signings": ["drafts"],
  "/roster": ["unitGrades", "injuries", "recovery", "contracts"],
  "/hub": ["gameSim", "playoffOdds", "injuries", "recovery", "strategyEffects"],
  "/game-plan": ["strategyEffects", "gameSim"],
  "/game-day": ["gameSim"],
  "/bracket": ["playoffOdds", "strategyEffects", "gameSim"],
  "/betting": ["betting"],
  "/shop": ["fortuneShop"],
  "/hot-seat": ["gmFiring", "randomEvents"],
  "/events": ["randomEvents"],
  "/league-developments": ["randomEvents"],
  "/end-of-season": ["awards"],
  "/season-complete": ["awards", "gmFiring"],
  "/league-stats": ["gameSim", "playoffOdds"],
  "/player-stats": ["awards"],
  "/fantasy": ["fantasyFootball"],
};

export function topicsFor(route: string): HowTopic[] {
  const key = route.startsWith("/box/") ? "/box" : route.startsWith("/results/") ? "/results" : route.startsWith("/watch/") ? "/watch" : route;
  return (HOW_BY_ROUTE[key] ?? [])
    .map((id) => HOW_IT_WORKS.find((t) => t.id === id))
    .filter((t): t is HowTopic => !!t);
}
