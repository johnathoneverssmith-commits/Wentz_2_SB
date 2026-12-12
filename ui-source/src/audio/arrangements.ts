/**
 * The four non-default arrangements.
 *
 * `gym` is the original score and still lives in `score.ts`, untouched. The
 * rest are written here against the same seven moods, but they are different
 * *arrangements*, not re-skins: a different key quality, tempo band, rhythm
 * grid, set of instruments and dynamic shape.
 *
 *   major    plucked arpeggios + horn over light drums, major keys, ~110 bpm
 *   chant    pipe organ, drone and a slow plainchant line, modal, no drums, ~70 bpm
 *   grunge   quiet verse / loud chorus, fuzz and fat bass, loose ~105 bpm
 *   country  boom-chick shuffle, twang strum, walking bass, fiddle, ~115 bpm
 *
 * Like the original, every note is composed from a mood's key and progression
 * by oscillators and noise. There are no recordings and no samples.
 */
import type { MoodName } from "./score.ts";
import type { MusicStyle } from "./styleIds.ts";
import { bass, crash, fiddle, fuzz, horn, hz, kick, lead, noise, organ, pad, pluck, snare, twang } from "./voices.ts";

export interface Arrangement {
  bpm: number;
  /** Seconds-per-bar is derived from this and 4 beats. */
  schedule(bar: number, at: number, dest: AudioNode): void;
}

type Scale = readonly number[];
const MAJOR: Scale = [0, 2, 4, 5, 7, 9, 11];
const LYDIAN: Scale = [0, 2, 4, 6, 7, 9, 11];
const DORIAN: Scale = [0, 2, 3, 5, 7, 9, 10];
const PHRYGIAN: Scale = [0, 1, 3, 5, 7, 8, 10];
const MIXOLYDIAN: Scale = [0, 2, 4, 5, 7, 9, 10];
const MINOR: Scale = [0, 2, 3, 5, 7, 8, 10];

/** How busy each mood is, 0–1 — the same ordering the original score uses. */
const ENERGY: Record<MoodName, number> = {
  frontOffice: 0.25,
  lobby: 0.45,
  draft: 0.6,
  freeAgency: 0.7,
  playoffs: 0.85,
  gameday: 0.95,
  champion: 1,
};
const MOOD_INDEX: Record<MoodName, number> = {
  lobby: 0, frontOffice: 1, draft: 2, freeAgency: 3, gameday: 4, playoffs: 5, champion: 6,
};

function rngFor(bar: number, salt: number): () => number {
  let x = (bar * 2_654_435_761 + salt * 40_503 + 12_345) >>> 0;
  return () => {
    x ^= x << 13; x >>>= 0;
    x ^= x >> 17;
    x ^= x << 5; x >>>= 0;
    return x / 4_294_967_296;
  };
}

function note(root: number, scale: Scale, degree: number, octave = 0): number {
  const n = scale.length;
  const w = ((degree % n) + n) % n;
  return root + (scale[w] ?? 0) + 12 * (Math.floor(degree / n) + octave);
}

const rotate = <T>(xs: readonly T[], by: number): T[] => xs.map((_, i) => xs[(i + by) % xs.length] as T);

// ---------------------------------------------------------------- major --

function major(m: MoodName): Arrangement {
  const e = ENERGY[m];
  const scale = m === "champion" ? LYDIAN : MAJOR;
  const root = 48 + [0, 5, 2, 7, 0, 9, 7][MOOD_INDEX[m]]!;
  const prog = rotate([0, 4, 5, 3], MOOD_INDEX[m] % 2 === 0 ? 0 : 2);
  const bpm = Math.round(98 + 22 * e);
  const beat = 60 / bpm;
  const step = beat / 4;
  return {
    bpm,
    schedule(bar, at, dest) {
      const d = prog[bar % 4]!;
      const rand = rngFor(bar, root);
      const w = 0.9;
      // light drums: kick on 1 and 3 (and an extra when busy), snare on 2 and 4
      for (const s of e > 0.6 ? [0, 8, 10] : [0, 8]) kick(dest, { when: at + step * s, gain: 0.34 * w });
      for (const s of [4, 12]) snare(dest, { when: at + step * s, gain: 0.2 * w });
      for (let s = 0; s < 16; s += 2) noise(dest, { when: at + step * s, dur: 0.035, gain: (s % 4 ? 0.016 : 0.026) * w, center: 8800, q: 1.8 });
      if (bar % 4 === 0) crash(dest, { when: at, gain: 0.08 });
      // bass: root on the beat, fifth on the and-of-two
      for (const s of [0, 6, 8, 14]) {
        bass(dest, { when: at + step * s, freq: hz(note(root, scale, s === 6 || s === 14 ? d + 4 : d, -2)), dur: step * 3, gain: 0.34 * w });
      }
      // a soft triad pad
      for (const t of [0, 2, 4]) pad(dest, { when: at, freq: hz(note(root, scale, d + t, 0)), dur: beat * 4, gain: 0.1, cutoff: 1400 });
      // plucked arpeggio, up and back
      const arp = [0, 2, 4, 7, 4, 2, 4, 2];
      arp.forEach((a, i) => pluck(dest, { when: at + step * 2 * i, freq: hz(note(root, scale, d + a, 1)), dur: step * 3, gain: 0.15 + 0.03 * e }));
      // the tune: a bright horn on alternate bars, stepwise from the chord
      if (bar % 2 === 1) {
        let deg = d + 4;
        for (let i = 0; i < 4; i++) {
          if (rand() < 0.2) continue;
          deg += [-1, 0, 1, 2, -2][Math.floor(rand() * 5)]!;
          horn(dest, { when: at + beat * i, freq: hz(note(root, scale, deg, 1)), dur: beat * (rand() < 0.4 ? 1.6 : 0.85), gain: 0.14 });
        }
      }
    },
  };
}

// ---------------------------------------------------------------- chant --

function chantStyle(m: MoodName): Arrangement {
  const scale = m === "champion" ? MIXOLYDIAN : m === "playoffs" || m === "gameday" ? PHRYGIAN : DORIAN;
  const root = 38 + [0, 2, 0, 5, 7, 3, 5][MOOD_INDEX[m]]!; // D-ish, a mode per mood
  const bpm = Math.round(60 + 14 * ENERGY[m]);
  const beat = 60 / bpm;
  return {
    bpm,
    schedule(bar, at, dest) {
      const rand = rngFor(bar, root);
      const len = beat * 4;
      // a drone on the final and its fifth, held the whole bar and joined end to end
      organ(dest, { when: Math.max(0, at - 0.04), freq: hz(root - 12), dur: len + 0.1, gain: 0.34 });
      organ(dest, { when: Math.max(0, at - 0.04), freq: hz(root), dur: len + 0.1, gain: 0.2 });
      if (bar % 2 === 0) organ(dest, { when: at, freq: hz(root + 7), dur: len * 1.02, gain: 0.12 });
      // the line: a reciting tone (the fifth) that rises to a neighbour and settles —
      // a few long notes, each doubled a fourth below (organum)
      const shape = bar % 4 === 3 ? [4, 3, 1, 0] : bar % 4 === 1 ? [4, 5, 4, 2] : [4, 4, 5, 4];
      let t = 0;
      for (const deg of shape) {
        const dur = beat * (rand() < 0.5 ? 1 : 1.5);
        const left = len - beat * t;
        const d = Math.min(dur, left);
        if (d < beat * 0.5) break;
        const f = hz(note(root, scale, deg, 1));
        organ(dest, { when: at + beat * t, freq: f, dur: d + 0.05, gain: 0.26 });
        organ(dest, { when: at + beat * t, freq: f * 0.75, dur: d + 0.05, gain: 0.12 });
        t += d / beat;
      }
      // a low bell-like pedal stroke at the head of every fourth bar
      if (bar % 4 === 0) pluck(dest, { when: at, freq: hz(root + 12), dur: beat * 3, gain: 0.12 });
    },
  };
}

// --------------------------------------------------------------- grunge --

function grunge(m: MoodName): Arrangement {
  const e = ENERGY[m];
  const root = 38 + [0, -2, 0, 2, 0, -5, 3][MOOD_INDEX[m]]!; // drop-D territory
  const scale: Scale = MINOR;
  const bpm = Math.round(92 + 18 * e);
  const beat = 60 / bpm;
  const step = beat / 4;
  const prog = [0, 0, 5, 3, 0, 5, 6, 3];
  return {
    bpm,
    schedule(bar, at, dest) {
      const loud = bar % 8 >= 4; // four bars quiet, four bars loud
      const d = prog[bar % 8]!;
      const f = hz(note(root, scale, d, -1));
      const rand = rngFor(bar, root);
      if (!loud) {
        // verse: murmured single-note fuzz, thin drums, bass doing the work
        for (const s of [0, 3, 6, 8, 11, 14]) fuzz(dest, { when: at + step * s, freq: f * (s === 6 ? 1.1892 : 1), dur: step * 2.2, gain: 0.1 });
        for (const s of [0, 10]) kick(dest, { when: at + step * s, gain: 0.34 });
        snare(dest, { when: at + step * 12, gain: 0.2 });
        for (let s = 0; s < 16; s += 4) noise(dest, { when: at + step * s, dur: 0.04, gain: 0.02, center: 7600, q: 1.5 });
      } else {
        // chorus: open power chords, big loose drums, crash on the one
        for (const s of [0, 6, 8, 12]) fuzz(dest, { when: at + step * s, freq: f, dur: step * (s === 0 ? 5.5 : 3.5), gain: 0.24, power: true });
        for (const s of [0, 3, 6, 8, 11]) kick(dest, { when: at + step * s + (rand() - 0.5) * 0.012, gain: 0.5 });
        for (const s of [4, 12]) snare(dest, { when: at + step * s + (rand() - 0.5) * 0.012, gain: 0.46 });
        for (let s = 0; s < 16; s += 2) noise(dest, { when: at + step * s, dur: 0.07, gain: 0.04, center: 7400, q: 0.9 });
        if (bar % 8 === 4) crash(dest, { when: at, gain: 0.2 });
        if (rand() < 0.5 * e + 0.15) lead(dest, { when: at + beat * 3, freq: hz(note(root, scale, d + 4, 2)), dur: beat * 1.5, gain: 0.1 });
      }
      for (let s = 0; s < 16; s += 2) bass(dest, { when: at + step * s, freq: hz(note(root, scale, d, -2)), dur: step * 1.8, gain: loud ? 0.34 : 0.3 });
    },
  };
}

// -------------------------------------------------------------- country --

function country(m: MoodName): Arrangement {
  const e = ENERGY[m];
  const root = 43 + [0, 2, -2, 5, 0, 2, 7][MOOD_INDEX[m]]! - 12 * 0; // G-ish
  const bpm = Math.round(104 + 14 * e);
  const beat = 60 / bpm;
  const step = beat / 4;
  const prog = rotate([0, 3, 4, 0], 0);
  const swing = (s: number): number => (s % 4 === 2 ? step * 0.34 : 0); // shuffle the off-eighths
  const PENT = [0, 2, 4, 7, 9];
  return {
    bpm,
    schedule(bar, at, dest) {
      const d = prog[bar % 4]!;
      const rand = rngFor(bar, root);
      // train beat: kick on 1 and 3, snare + brush chatter on a shuffle
      for (const s of [0, 8]) kick(dest, { when: at + step * s, gain: 0.3 });
      for (const s of [4, 12]) snare(dest, { when: at + step * s, gain: 0.14 });
      for (let s = 0; s < 16; s += 2) noise(dest, { when: at + step * s + swing(s), dur: 0.09, gain: s % 4 ? 0.02 : 0.03, center: 5200, q: 0.5 });
      // walking bass in quarters: root, third, fifth, sixth-ish approach
      const walk = [0, 2, 4, bar % 4 === 3 ? 6 : 2];
      walk.forEach((w, i) => bass(dest, { when: at + beat * i, freq: hz(note(root, MAJOR, d + w, -2)), dur: beat * 0.9, gain: 0.36 }));
      // boom-chick guitar: bass note low on 1/3, strummed chord up top on 2/4
      for (const i of [1, 3]) {
        [0, 2, 4].forEach((t, k) =>
          twang(dest, { when: at + beat * i + k * 0.012, freq: hz(note(root, MAJOR, d + t, 1)), dur: beat * 0.7, gain: 0.15 }),
        );
      }
      for (const i of [0, 2]) twang(dest, { when: at + beat * i, freq: hz(note(root, MAJOR, d + (i === 0 ? 0 : 4), 0)), dur: beat * 0.8, gain: 0.18 });
      // fiddle fills the second half of every other bar, pentatonic
      if (bar % 2 === 1) {
        for (let i = 0; i < 4; i++) {
          if (rand() < 0.15) continue;
          const p = PENT[Math.floor(rand() * 5)]!;
          fiddle(dest, { when: at + beat * (2 + i * 0.5) + swing(i * 4 + 2) * (i % 2), freq: hz(root + p + 12 + (d === 3 ? 5 : d === 4 ? 7 : 0) + 12), dur: beat * 0.55, gain: 0.14 });
        }
      }
    },
  };
}

const BUILDERS: Record<Exclude<MusicStyle, "gym">, (m: MoodName) => Arrangement> = {
  major,
  chant: chantStyle,
  grunge,
  country,
};

const cache = new Map<string, Arrangement>();

/** The arrangement for a style and mood, or null for the original (`gym`). */
export function arrangementFor(style: MusicStyle, mood: MoodName): Arrangement | null {
  if (style === "gym") return null;
  const key = `${style}:${mood}`;
  let a = cache.get(key);
  if (!a) {
    const build = BUILDERS[style];
    if (!build) return null; // an unknown style falls back to the original
    a = build(mood);
    cache.set(key, a);
  }
  return a;
}
