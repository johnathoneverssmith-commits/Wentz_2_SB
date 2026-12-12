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
    "Sign the papers! Sharpen the pencils!",
    "I was born in a weight room!",
    "Nobody told the cones they were safe!",
    "Lace them up! Lace them up! Lace them up!",
    "Today's agenda: win everything!",
    "My clipboard has a clipboard!",
    "Stretch the hamstrings, stretch the dream!",
    "Fresh grass! Fresh chances! Fresh whistle!",
    "I came here to stand near a trophy!",
    "Hydrate! Motivate! Hydrate!",
    "Welcome to the building where legends nap!",
    "Somebody hand me a very large sandwich!",
  ],
  frontOffice: [
    "Spreadsheets of fury!",
    "Trade trade trade trade trade!",
    "My cap space is a state of mind!",
    "Balance the books! Break the bones!",
    "Fax the other fax machine!",
    "I negotiate in my sleep and I win!",
    "Never trust a man with a tidy desk!",
    "Cap hit! Cap hit! Cap hit?",
    "The pen is mightier, but also expensive!",
    "Call the agent! The agent is calling the agent!",
    "Roster math is just sports with feelings!",
    "One more trade and then I rest! Lies!",
  ],
  draft: [
    "Pick a giant! Pick a giant!",
    "The clock is a wolf!",
    "Write his name in iron!",
    "I draft with my fists!",
    "Bring me a man the size of a door!",
    "Round one! Round two! Round who knows!",
    "Scouts in the bushes! Scouts in the trees!",
    "He ran a forty and then he ran another!",
    "Trust the tape! Fear the combine!",
    "Nine hundred inches of potential!",
    "Mr. Irrelevant, you are my favorite!",
    "Take the kid with the neck!",
  ],
  freeAgency: [
    "Money goes in! Muscles come out!",
    "Sign the beast! Sign the beast!",
    "Outbid the thunder!",
    "Every contract has teeth!",
    "Open the vault! Wake the vault!",
    "Hands up if you are available!",
    "I'll pay in gold and strongly worded letters!",
    "Fifty million guaranteed! Plus snacks!",
    "Cash, sweat and one dramatic handshake!",
    "The market is open and so is my wallet!",
    "Bidding war! Bidding war! Bidding bidding war!",
    "Sign him before he reads the contract!",
  ],
  gameday: [
    "Tackle the wind!",
    "I have one neck and it is plenty!",
    "My helmet is a house!",
    "Bench press the moon!",
    "Hike hike hike hike! Gravel for breakfast!",
    "Run through the wall, then run back for the wall!",
    "Block the sun, block the sun!",
    "First down! First down! First down in my heart!",
    "Cleats in the dirt! Heart in the sky!",
    "Hit somebody and apologize with a trophy!",
    "Mud is a love language!",
    "Fourth and one! Fourth and fun!",
    "Throw it long! Throw it wrong! Throw it strong!",
    "Everybody to the ball! Everybody to the ball!",
  ],
  playoffs: [
    "January has teeth!",
    "The trophy is hungry!",
    "Nobody leaves until somebody limps!",
    "Cold air! Hot blood!",
    "Win or go home and eat soup!",
    "Frozen fingers, flaming hearts!",
    "One more game and then a whole parade!",
    "The snow is on our side!",
    "Every snap is a small war!",
    "Breathe fire into the frozen field!",
    "Sudden death? I prefer sudden glory!",
    "Wrap the fans in blankets and the foes in doubt!",
  ],
  champion: [
    "I am the king of the lawn!",
    "Bow to the big shiny trophy!",
    "Carry me on a couch!",
    "Victory tastes like Gatorade!",
    "Confetti in the beard!",
    "I'm going to Disney World and so is my neck!",
    "Parade! Parade! Somebody bring a bigger parade!",
    "Let the trophy sleep in my bed!",
    "Champions of the whole entire grass!",
    "Pour the cooler on the coach!",
    "Nobody taught us how to stop winning!",
    "Hoist the thing! Hoist the shiny thing!",
  ],
};

/** Lines any mood may draw on, so a long session has plenty to say. */
const ANYTIME: string[] = [
  "Protein is a feeling!",
  "I train in the dark with a very large bell!",
  "Give me the ball and a snack!",
  "Respect the squat rack!",
  "My mom believes in me and so does my knee!",
  "Run, run, run! Walk a little! Run!",
  "Wear the jersey, own the weather!",
  "Be the tallest thing in the stadium!",
  "Gravity is a rumor!",
  "Somebody yell something motivational at me!",
  "Football is just running with extra steps!",
  "Pads on! Worries off!",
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
