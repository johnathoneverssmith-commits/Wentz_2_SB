/**
 * The shouting.
 *
 * Old football-game soundtracks were workout rock with ridiculous lyrics, and
 * this is the ridiculous-lyrics half: a voice bellowing something absurd over
 * the riff. These are all original lines, spoken by the browser's own
 * speech synthesis — low, fast and loud — so there is no recording in the
 * bundle and no singing to get wrong. Where a browser has no speech voice,
 * or the player has the chants switched off, it does nothing at all.
 */
import { audio } from "./engine.ts";
import type { MoodName } from "./score.ts";
import { STYLE_INFO } from "./styleIds.ts";

const LINES: Record<MoodName, string[]> = {
  lobby: [
    "Lace up, show up!",
    "Day one? Game on!",
    "Warm up, wise up!",
    "Fresh turf, fresh start!",
    "Stretch now, strut later!",
    "Win the day, own the Sunday!",
  ],
  frontOffice: [
    "Trade up, don't back down!",
    "Cap space? Cap race!",
    "Sign now, ask later!",
    "Clear the cap, clear the way!",
    "Extend him now, extend the run!",
    "Balance the books, not the bench!",
  ],
  draft: [
    "Draft for need? Draft for speed!",
    "On the clock? Off the board!",
    "Scout the tape, not the hype!",
    "Sleeper pick, wide awake!",
    "Mock draft? Mock no more!",
  ],
  freeAgency: [
    "Sign early, sleep late!",
    "Show me the money? Show me the tape!",
    "Pay the man, play the man!",
    "Bid high, close the deal!",
  ],
  gameday: [
    "Fourth and one? Fourth and done!",
    "Hold the line, not the flag!",
    "Third and long? Third and strong!",
    "Stop the run, start the party!",
    "Second and ten? Second wind!",
    "Read the blitz, not the box score!",
    "Short yardage, long memory!",
  ],
  playoffs: [
    "Sudden death? I prefer sudden glory!",
    "Seed one? Bye-bye, week one!",
    "Survive and advance, then dance!",
    "Wild card? Wild night!",
    "January football, February glory!",
  ],
  champion: [
    "Back-to-back? Bring it back!",
    "Raise the trophy, raise the roof!",
    "Ring season? Sing season!",
    "Who's next? Nobody's next!",
  ],
};

/** Lines any mood may draw on, so a long session has plenty to say. */
const ANYTIME: string[] = [
  "Pads on, phones off!",
  "Win the rep, win the game!",
  "Eyes up, heads up!",
  "Read, react, run it back!",
  "Block, tackle, repeat!",
  "Do your job, then some!",
  // aggressive to the point of silliness
  "I'm breaking knees!!!",
  "I am PHENOMENALLLLL!",
  "Forget dimes, we stack four-fives!",
  "I breathe piss and sweat fire!",
];

// one shuffled "bag" per mood: every line is spoken once before any repeats,
// and the same line is never spoken twice in a row
const bags = new Map<MoodName, string[]>();
let lastLine = "";

function shuffle<T>(xs: T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** The next line for `mood`: mood-specific and anytime lines, no repeats until all are used. */
export function nextLine(mood: MoodName): string {
  let bag = bags.get(mood);
  if (!bag || bag.length === 0) {
    bag = shuffle([...LINES[mood], ...ANYTIME]);
    // do not open a new bag with the line that ended the last one
    if (bag[bag.length - 1] === lastLine) bag.unshift(bag.pop()!);
    bags.set(mood, bag);
  }
  const line = bag.pop()!;
  lastLine = line;
  return line;
}

export const CHANT_LINES = { LINES, ANYTIME };

let spoken = 0;
/** Bumped by `hush` so a line scheduled before it never speaks after it. */
let epoch = 0;

/** Shout a line for `mood` after `delayMs`, if chants are on and a voice exists. */
export function shout(mood: MoodName, bar: number, delayMs: number): void {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  if (!audio.settings.enabled || !audio.settings.chants) return;
  void bar;
  spoken += 1;
  const line = nextLine(mood);
  const mine = epoch;
  window.setTimeout(() => {
    // still wanted when the moment arrives
    if (mine !== epoch || !audio.settings.enabled || !audio.settings.chants) return;
    const synth = window.speechSynthesis;
    // one voice at a time: a chant on top of a chant is noise
    if (synth.speaking) return;
    const say = new SpeechSynthesisUtterance(line);
    // same words in every style; only the delivery changes
    const d = STYLE_INFO[audio.settings.style].delivery;
    say.pitch = d.pitch;
    say.rate = d.rate;
    say.volume = Math.min(1, d.volume + audio.settings.musicVolume);
    synth.speak(say);
  }, delayMs);
}

/** Stop a line mid-shout, e.g. when the player turns sound off. */
export function hush(): void {
  epoch += 1;
  if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
}
