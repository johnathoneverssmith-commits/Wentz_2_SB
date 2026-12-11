/**
 * The words for random events (design: docs/random_events_design.md). Pure text: nothing here rolls or
 * applies anything, so showing an event any number of times changes nothing.
 *
 * Every category x sign has ten grounded lines (Minor, Moderate) and ten absurd ones (Major), picked by
 * the event's stored `variant`. {P} is the player, {T} the team. Men's football: "he", "his".
 */
import { TEAMS_BY_CODE } from "@/data/teams";
import type { EventCategory, RandomEvent } from "@/domain/randomEvents";
import { SETBACK_WEEKS } from "./randomEvents";

type Key = `${EventCategory}:${"+" | "-"}`;
type Lines = { grounded: string[]; major: string[] };

const L: Record<Key, Lines> = {
  "ratings:+": {
    grounded: [
      "{P} has been the first one in the building all month, and it shows.",
      "{P} spent the offseason with a new trainer and it is paying off.",
      "Film study is finally clicking for {P}.",
      "{P} dropped a few pounds and gained a step.",
      "A position coach's tweak to {P}'s technique is working.",
      "{P} is playing with confidence the staff has not seen before.",
      "{P} won every rep in a heated practice and has not looked back.",
      "A veteran took {P} under his wing, and it is paying off.",
      "{P} finally got comfortable with the playbook.",
      "{P} is healthy, rested and playing loose.",
    ],
    major: [
      "{P} emerges as a breakout star after a late-night training montage nobody authorized.",
      "{P} was struck by a vision at a gas station and has not missed a rep since.",
      "{P} befriended a retired legend who lives in the stadium rafters. Nobody can confirm this.",
      "{P} gave up sugar, sleep and sarcasm. Mostly sarcasm.",
      "{P} trained in a barn with a mentor named Dale. The results speak for themselves.",
      "{P} read the playbook backwards and somehow it works better.",
      "{P} ran up a mountain, then back down, then up again. The staff is concerned and delighted.",
      "{P} was bitten by something at training camp. The team doctor says he is fine, and better.",
      "{P} fell asleep in the film room and woke up fluent in defenses.",
      "{P} swapped his cleats for a lucky pair found in a lost-and-found box. It has been a revelation.",
    ],
  },
  "ratings:-": {
    grounded: [
      "{P} has looked a step slow in practice.",
      "{P} is pressing and it is costing him.",
      "A nagging tweak has {P} playing below his best.",
      "{P} is distracted by contract talk.",
      "{P} has lost his rhythm and cannot find it.",
      "{P} came back from a break out of shape.",
      "A scheme change has not suited {P}.",
      "{P} is dragging through a rough stretch.",
      "{P} is second-guessing every read.",
      "{P} is gripping the ball too tightly, figuratively and literally.",
    ],
    major: [
      "{P} got too invested in the bachelor and forgot to show up to practice for a month. His girlfriend's happy, his teammates aren't.",
      "{P} started a podcast and now has opinions about everything but his assignments.",
      "{P} took up competitive cheese carving and his hands have never felt worse.",
      "{P} binge-watched an entire reality series during the bye week and has not recovered.",
      "{P} is training for a marathon nobody asked him to run.",
      "{P} traded his playbook for a sourdough starter. It needs feeding every two hours.",
      "{P} got into day trading and checks the market between plays.",
      "{P} is convinced the stadium is haunted and will not use the left tunnel.",
      "{P} changed his diet to nothing but gas station sushi.",
      "{P} became a licensed yoga instructor and has gone completely inflexible about the playbook.",
    ],
  },
  "availability:-": {
    grounded: [
      "{P} tweaked something in practice.",
      "{P} will be sidelined with a sore muscle.",
      "{P} rolled an ankle on the way off the field.",
      "{P} is dealing with a nagging injury.",
      "{P} was shaken up in a walkthrough.",
      "{P} is held out for precaution.",
      "{P} needs time after a minor procedure.",
      "{P} came up gimpy in drills.",
      "{P} is battling an illness that is going around the building.",
      "{P} pulled up lame during conditioning.",
    ],
    major: [
      "{P} was injured trying to open a pickle jar for the whole defense. He will be out a while.",
      "{P} fell off a hoverboard he was not supposed to own.",
      "{P} was attacked by a goose at a team event and lost.",
      "{P} sprained something doing a viral dance challenge.",
      "{P} tried to catch a falling cake and lost.",
      "{P} got stuck in a cornhole tournament injury that cannot be explained.",
      "{P} wrestled a bear at a charity event. The bear is fine.",
      "{P} slipped on a banana peel, which the team insists is a figure of speech.",
      "{P} tried a backflip into the cold tub.",
      "{P} was pulled from a chair at a restaurant he asked to be pulled from.",
    ],
  },
  "availability:+": {
    grounded: [
      "{P} is ahead of schedule in rehab.",
      "{P} responded well to treatment.",
      "{P} passed his tests early.",
      "{P} felt great in his workout and is cleared sooner.",
      "A new treatment is working for {P}.",
      "{P} has been cleared to return ahead of the timeline.",
      "{P} healed faster than anyone expected.",
      "Trainers are encouraged and {P} is back early.",
      "{P} pushed through rehab and the doctors signed off.",
      "{P} is running without a limp, to everyone's surprise.",
    ],
    major: [
      "{P} bathed in a hot spring the trainers swear is not magic. He is back early.",
      "{P} was healed by a rookie's grandmother's soup.",
      "{P} sat in the team's new recovery chamber and came out younger.",
      "{P} stepped on a plant and his injury cleared up.",
      "{P} slept on a mattress sent by an anonymous fan. He is up and running.",
      "{P} was touched by a hooded figure, who of course is a very good physician.",
      "{P} did one weird stretch and he is cured.",
      "{P} simply willed it, the trainers say, against all science.",
      "{P} traded his crutches for a fire pit and a dance. It worked.",
      "{P} read a book about healing and it healed him.",
    ],
  },
  "cap:+": {
    grounded: [
      "A restructured deal frees up cap room for {T}.",
      "{T} get a better-than-expected rate on an insurance rebate.",
      "A bonus clause comes in lower than projected.",
      "{T} settle a grievance in their favor.",
      "Accounting finds a favorable adjustment.",
      "A vendor credit arrives for {T}.",
      "{T} clear space after a contract is voided.",
      "A league revenue-sharing check lands.",
      "A renegotiation saves {T} money.",
      "{T}'s front office finds savings in the fine print.",
    ],
    major: [
      "{T}'s owner finds a bag of cash in the stadium couch. The league has chosen not to ask.",
      "A mysterious benefactor pays down {T}'s bills and leaves only a thumbs-up emoji.",
      "{T} sell the naming rights to a sandwich. The sandwich pays well.",
      "An eccentric fan leaves {T} a vintage cap in their will.",
      "{T}'s mascot wins a lottery and donates it to the front office.",
      "{T}'s accountant pays off a crippling debt with a lucky scratch-off.",
      "A billionaire loses a bet and pays {T}.",
      "{T} discover a forgotten bank account from 1987.",
      "A viral video of {T}'s equipment manager lands a sponsorship deal.",
      "A goat wins a county fair and {T}'s owner is the beneficiary.",
    ],
  },
  "cap:-": {
    grounded: [
      "A bonus clause costs {T} more than planned.",
      "{T} lose a grievance and owe money.",
      "An accounting error costs {T} cap space.",
      "{T} take a surprise dead-money hit.",
      "A contract dispute ends in a settlement for {T}.",
      "A facility repair bill hits {T}'s books.",
      "{T} pay out a delayed incentive.",
      "A fine lands on {T}.",
      "{T} owe a penalty on a missed filing.",
      "An old deal turns out to be more expensive than expected.",
    ],
    major: [
      "{T}'s owner buys a very expensive yacht and bills it to the club. It sinks.",
      "{T}'s mascot signs a contract the team cannot read, and the cap hit is real.",
      "{T} accidentally pay a retired player twice, then pay him a third time to be nice.",
      "A gold-plated helmet order goes sideways for {T}.",
      "{T}'s owner buys a racehorse. The horse is on payroll.",
      "{T}'s front office wires money to a prince. The prince is unavailable.",
      "{T} pay for a fireworks display that burned the scoreboard.",
      "{T}'s equipment manager orders 40,000 sweatbands.",
      "{T}'s owner hires a celebrity chef whose contract runs through next year.",
      "{T} sign an unnecessary commemorative statue.",
    ],
  },
  "appeal:+": {
    grounded: [
      "{T} are turning heads around the league as a place to play.",
      "Free agents are talking about {T}'s facilities.",
      "{T}'s culture is getting good press.",
      "Agents like what they hear from {T}.",
      "A rising reputation helps {T} in recruiting.",
      "{T} win a players'-poll award for treatment of veterans.",
      "{T}'s community work earns praise from players.",
      "{T} get a glowing player testimonial.",
      "{T}'s training staff earns a strong rating from players.",
      "Word is out that {T} pay on time.",
    ],
    major: [
      "{T} put a hot tub in the locker room and free agents will not shut up about it.",
      "{T} open a team petting zoo and it is the talk of the league.",
      "{T}'s catered chili wins a national award.",
      "{T}'s team plane now has a bowling alley.",
      "{T} hire a legendary DJ for practice.",
      "{T}'s mascot wins a Grammy and players want to be near it.",
      "{T}'s owner gifts every player a puppy.",
      "{T} announce the best cafeteria in sports.",
      "{T}'s coach gives a speech so moving agents are citing it.",
      "{T}'s stadium gets a swimming pool in the end zone.",
    ],
  },
  "appeal:-": {
    grounded: [
      "Players are grumbling about {T}'s facilities.",
      "{T}'s culture is getting bad press.",
      "A former player criticizes {T} publicly.",
      "Agents steer clients away from {T}.",
      "{T} are late on a reimbursement and word spreads.",
      "A poll ranks {T} low among players.",
      "{T}'s travel arrangements draw complaints.",
      "{T}'s practice schedule is a sore spot.",
      "{T}'s staff turnover is raising concerns.",
      "{T} are quiet in free agency and players notice.",
    ],
    major: [
      "{T}'s cafeteria serves a mystery meat that goes viral for all the wrong reasons.",
      "{T}'s locker room smells like regret and wet dog.",
      "{T}'s mascot gets into a public feud with a rival player.",
      "{T}'s owner posts a bizarre manifesto.",
      "{T}'s team bus breaks down on live television for six hours.",
      "{T}'s practice facility floods because of an unplugged fountain.",
      "{T}'s hotel booking accidentally lands the team in a haunted inn.",
      "{T}'s front office replies-all to the whole league.",
      "{T}'s coach goes viral for a speech about the offseason being a myth.",
      "{T}'s stadium debuts a new scoreboard that only shows ads.",
    ],
  },
  "owner:+": {
    grounded: [
      "The owner is pleased with how {T} are being run.",
      "The owner praises the front office in a private note.",
      "A good quarter has the owner smiling.",
      "The owner tells reporters {T} are on the right track.",
      "The owner is thrilled with the team's culture.",
      "The owner likes the direction of the roster.",
      "The owner is happy with the budget discipline.",
      "The owner congratulates the GM.",
      "The owner sees a bright future for {T}.",
      "The owner is impressed with {T}'s preparation.",
    ],
    major: [
      "The owner has a dream about the team lifting the trophy and decides it is the GM's doing.",
      "The owner's horoscope says to trust the GM. He does.",
      "The owner names a sandwich after the GM.",
      "The owner tells everyone at a gala the GM is a genius.",
      "The owner gives the GM a ridiculous golden clipboard.",
      "The owner declares a holiday in the GM's honor.",
      "The owner tattoos the GM's face on his forearm.",
      "The owner names his boat after the GM.",
      "The owner hires a skywriter to say thanks.",
      "The owner changes the stadium's name for a day to the GM's.",
    ],
  },
  "owner:-": {
    grounded: [
      "The owner is frustrated by the team's direction.",
      "The owner questions a recent decision in private.",
      "The owner is unhappy with the budget.",
      "The owner wants answers about the roster.",
      "The owner is losing patience with the front office.",
      "The owner is cool on the GM after a bad week.",
      "The owner is worried about the team's image.",
      "The owner expects better from {T}.",
      "The owner is disappointed by a late-night leak.",
      "The owner is not happy about the results.",
    ],
    major: [
      "The owner read an anonymous letter that said the GM is a robot. He has not been the same since.",
      "The owner's psychic tells him to doubt the GM.",
      "The owner holds an angry press conference in a bathrobe.",
      "The owner fires the cafeteria staff to make a point about the GM.",
      "The owner posts a long, unhinged midnight message about the front office.",
      "The owner demands the GM be moved to the parking lot.",
      "The owner wears a black armband to practice.",
      "The owner sends the GM a monthly bill for disappointment.",
      "The owner stops answering the GM's calls and takes up painting.",
      "The owner rents a billboard to ask a question about the GM.",
    ],
  },
  "fans:+": {
    grounded: [
      "Fans are fired up about {T}.",
      "The fan base is buzzing about the roster.",
      "Season-ticket renewals are up.",
      "The community turns out in force for {T}.",
      "Fans approve of the moves {T} have made.",
      "A heartwarming moment wins {T} fans.",
      "Fans love the team's new energy.",
      "A good community event wins {T} support.",
      "Fans praise {T}'s accessibility.",
      "Fans are loud and proud for {T}.",
    ],
    major: [
      "Fans carry the GM through the parking lot on their shoulders for reasons nobody can explain.",
      "A fan names his newborn after the GM and the team's logo.",
      "A fan club builds a statue of the GM out of nachos.",
      "A fan sells a kidney to buy tickets and the team's PR goes wild.",
      "Fans stage a parade for the GM that nobody asked for.",
      "Fans paint a mural of the GM across a whole building.",
      "Fans send the GM thousands of baked goods.",
      "Fans bring a live llama to the stadium in tribute.",
      "Fans chant the GM's name in a Walmart.",
      "Fans start a petition to rename a street after the GM.",
    ],
  },
  "fans:-": {
    grounded: [
      "Fans are grumbling about {T}.",
      "Social media is unhappy with the roster.",
      "Ticket sales are down.",
      "Fans are frustrated by the team's silence.",
      "A fan forum turns on the front office.",
      "Fans are unhappy about ticket prices.",
      "Fans criticize {T}'s decisions.",
      "A local columnist blasts {T}.",
      "Fans are confused by the latest move.",
      "Fans feel ignored by {T}.",
    ],
    major: [
      "Fans burn a GM effigy and then, out of guilt, make a better one.",
      "Fans mail the GM a thousand rubber ducks with angry notes.",
      "A fan flies a banner over the stadium reading a very rude thing.",
      "Fans boo during the national anthem. At the wrong game.",
      "Fans boycott the nachos, which is the worst they could do.",
      "Fans start a podcast about how bad the GM is.",
      "Fans stage a sit-in in the parking lot.",
      "Fans chant something unprintable at a charity event.",
      "Fans build a mannequin of the GM and boo it for a week.",
      "Fans stop clapping at the end of the national anthem.",
    ],
  },
};

const NO_PLAYER = "a key player";

function nameOf(state: { players: Record<string, { name: string }> }, id?: string): string {
  return (id && state.players[id]?.name) || NO_PLAYER;
}

/** The narrative line for an event, with names filled in. */
export function eventLine(state: { players: Record<string, { name: string }> }, e: RandomEvent): string {
  const key = `${e.category}:${e.sign > 0 ? "+" : "-"}` as Key;
  const lines = L[key];
  const pool = e.tier === "major" ? lines.major : lines.grounded;
  const text = pool[e.variant % pool.length] ?? pool[0];
  const team = TEAMS_BY_CODE[e.teamCode]?.name ?? e.teamCode;
  return text.replaceAll("{P}", nameOf(state, e.playerId)).replaceAll("{T}", team).replace(/s's\b/g, "s'");
}

const weeks = (n: number): string => `${n} week${n === 1 ? "" : "s"}`;

/** The concrete effect, with its duration, in plain words. */
export function eventEffect(e: RandomEvent): string {
  const mag = Math.abs(e.amount);
  const sg = e.sign > 0 ? "+" : "−";
  switch (e.category) {
    case "ratings":
      return `Ratings ${sg}${mag} for the rest of the season`;
    case "availability":
      if (e.sign < 0) return e.weeks != null && e.weeks >= SETBACK_WEEKS.major[0] ? `Out ${weeks(e.weeks)}` : `Out ${weeks(e.weeks ?? 1)}`;
      return e.weeks && e.weeks < 90 ? `Back ${weeks(e.weeks)} sooner` : "Back on the field right away";
    case "cap":
      return e.sign > 0 ? (e.checkpoint === "season" ? `Cap room +$${mag}M next season` : `Cap room +$${mag}M this year`) : `Dead cap $${mag}M next season`;
    case "appeal":
      return `Free-agent appeal ${sg}${Math.round(mag * 100)}% for this year`;
    case "owner":
      return `Owner confidence ${sg}${mag}`;
    case "fans":
      return `Fan support ${sg}${mag}`;
  }
}

export const NARRATIVE_LINE_COUNT = Object.values(L).reduce((n, l) => n + l.grounded.length + l.major.length, 0);

/**
 * What a viewer may read. Events on a human GM's team are visible to everyone; on a CPU team they are
 * visible too, except the owner and fan meters, which stay private to that team. Reads only.
 */
export function visibleEvents(
  state: { gms: { isHuman?: boolean; teamCode?: string | null }[]; randomEvents?: import("@/domain/randomEvents").RandomEventsState },
  season: number,
  checkpoint: import("@/domain/randomEvents").EventCheckpoint,
  viewerTeam: string,
): RandomEvent[] {
  const roll = state.randomEvents?.rolls[`${season}|${checkpoint}`];
  if (!roll) return [];
  const human = new Set(state.gms.filter((g) => g.isHuman && g.teamCode).map((g) => g.teamCode as string));
  return Object.keys(roll)
    .sort()
    .flatMap((t) => roll[t].events)
    .filter((e) => human.has(e.teamCode) || e.teamCode === viewerTeam || (e.category !== "owner" && e.category !== "fans"));
}
