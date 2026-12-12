/**
 * The four non-default arrangements.
 *
 * `gym` is the original score and still lives in `score.ts`, untouched. The
 * rest are written here against the same seven moods, but they are different
 * *arrangements*, not re-skins: a different key quality, tempo band, rhythm
 * grid, set of instruments and dynamic shape.
 *
 *   major    plucked arpeggios + horn over light drums, major keys, ~110 bpm
 *   chant    pipe organ in a hall: the Canon progression under a stepwise melody,
 *            overlapping four-part chords that swell across the verse, no drums
 *   grunge   quiet verse / loud chorus, fuzz and fat bass, loose ~105 bpm
 *   country  bluegrass: rolling banjo, mandolin chop, boom-chuck guitar,
 *            upright bass, fiddle breaks, no drums, ~130-150 bpm
 *
 *   epic     ethereal cinematic: choir, glassy shimmer, bells, deep timpani and
 *            brass at the peak of an eight-bar build, ~72-94 bpm
 *   emo      slow melancholy trap: sliding 808, hat rolls, sad plucked guitar
 *
 * Like the original, every note is composed from a mood's key and progression
 * by oscillators and noise. There are no recordings and no samples.
 */
import type { MoodName } from "./score.ts";
import type { MusicStyle } from "./styleIds.ts";
import { banjo, bass, choir, shimmer, sub808, crash, fiddle, fuzz, hall, horn, hz, kick, lead, noise, organ, pad, pluck, riser, snare, timpani, twang } from "./voices.ts";

export interface Arrangement {
  bpm: number;
  /** Seconds-per-bar is derived from this and 4 beats. */
  schedule(bar: number, at: number, dest: AudioNode): void;
}

type Scale = readonly number[];
const MAJOR: Scale = [0, 2, 4, 5, 7, 9, 11];
const LYDIAN: Scale = [0, 2, 4, 6, 7, 9, 11];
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

/** The Canon progression, a chord every two beats: I V vi iii IV I IV V. */
const CANON = [0, 4, 5, 2, 3, 0, 3, 4];
/** A stepwise, falling-then-rising line, two quarter notes a chord, in scale degrees. */
const CANON_LINE = [2, 1, 0, -1, -2, -3, -2, -1, 0, -1, -2, -3, -4, -3, -2, -1];

function chantStyle(m: MoodName): Arrangement {
  const scale = MAJOR;
  const root = 43 + [0, -2, 2, 5, -5, -2, 0][MOOD_INDEX[m]]!;
  const bpm = Math.round(66 + 12 * ENERGY[m]);
  const beat = 60 / bpm;
  return {
    bpm,
    schedule(bar, at, dest) {
      const pipes = hall(dest);
      const len = beat * 4;
      // the whole 8-bar verse swells: quieter at the start, full at the end, then it falls back
      const phase = bar % 8;
      const swell = 0.62 + 0.38 * Math.sin((phase / 7) * Math.PI * 0.5);
      for (let half = 0; half < 2; half++) {
        const idx = (bar % 4) * 2 + half;
        const d = CANON[idx]!;
        const t0 = at + half * beat * 2;
        // every chord starts a little early and rings past its end, so the next
        // one fades in under it instead of replacing it
        const start = Math.max(0, t0 - 0.12);
        const dur = beat * 2 + 1.1;
        const tones = [d, d + 2, d + 4];
        const free = [...tones];
        const place = (target: number): number => {
          let best = free[0]!;
          let bestPitch = 0;
          let bestDist = Infinity;
          for (const t of free) {
            for (const oct of [-1, 0, 1, 2]) {
              const pitch = note(root, scale, t, oct);
              const dist = Math.abs(pitch - (root + target));
              if (dist < bestDist) { bestDist = dist; best = t; bestPitch = pitch; }
            }
          }
          free.splice(free.indexOf(best), 1);
          return bestPitch;
        };
        const soprano = place(12);
        const alto = place(7);
        const tenor = place(3);
        const att = 0.3 + 0.2 * (1 - swell);
        organ(pipes, { when: start, freq: hz(soprano), dur, gain: 0.15 * swell, attack: att, release: 1.2 });
        organ(pipes, { when: start, freq: hz(alto), dur, gain: 0.14 * swell, attack: att, release: 1.2 });
        organ(pipes, { when: start, freq: hz(tenor), dur, gain: 0.14 * swell, attack: att, release: 1.2 });
        organ(pipes, { when: start, freq: hz(note(root, scale, d, -2)), dur, gain: 0.3 * (0.7 + 0.3 * swell), attack: 0.38, release: 1.3 });
        // the melody: two stepwise quarter notes on top, an octave above in the loud half of the verse
        for (let k = 0; k < 2; k++) {
          const deg = CANON_LINE[idx * 2 + k]!;
          const f = hz(note(root, scale, deg, 1));
          const when = t0 + beat * k;
          organ(pipes, { when, freq: f, dur: beat * 1.25, gain: 0.22 * swell, attack: 0.07, release: 0.7 });
          if (phase >= 4) organ(pipes, { when, freq: f * 2, dur: beat * 1.1, gain: 0.08 * swell, attack: 0.08, release: 0.6 });
        }
      }
      // a soft held tonic under the whole bar glues the chords together
      organ(pipes, { when: Math.max(0, at - 0.2), freq: hz(root - 12), dur: len + 1, gain: 0.14, attack: 0.5, release: 1.4 });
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

/** Bluegrass: a drummerless string band playing a breakdown. */
function country(m: MoodName): Arrangement {
  const e = ENERGY[m];
  const root = 43 + [0, 2, -2, 5, 0, 2, 7][MOOD_INDEX[m]]!; // G-ish, up to D
  const bpm = Math.round(124 + 24 * e);
  const beat = 60 / bpm;
  const step = beat / 4;
  const prog = [0, 0, 3, 4, 0, 0, 4, 0, 0, 3, 0, 4]; // I I IV V ... per bar, 12-bar-ish cycle
  const PENT = [0, 2, 4, 7, 9];
  return {
    bpm,
    schedule(bar, at, dest) {
      const d = prog[bar % prog.length]!;
      const rand = rngFor(bar, root);
      const chord = [0, 2, 4].map((t) => d + t);
      // upright bass in two: root on 1, fifth on 3, a walk-up on the last bar of the phrase
      bass(dest, { when: at, freq: hz(note(root, MAJOR, d, -2)), dur: beat * 1.6, gain: 0.4 });
      bass(dest, { when: at + beat * 2, freq: hz(note(root, MAJOR, d + 4, -2)), dur: beat * 1.6, gain: 0.36 });
      if (bar % 4 === 3) bass(dest, { when: at + beat * 3.5, freq: hz(note(root, MAJOR, prog[(bar + 1) % prog.length]! , -2) ), dur: beat * 0.5, gain: 0.3 });
      // flatpicked guitar: bass note on 1 and 3, brushed chuck on 2 and 4
      for (const i of [0, 2]) twang(dest, { when: at + beat * i, freq: hz(note(root, MAJOR, d + (i === 0 ? 0 : 4), -1)), dur: beat * 0.9, gain: 0.16 });
      for (const i of [1, 3]) chord.forEach((t, k) => twang(dest, { when: at + beat * i + k * 0.01, freq: hz(note(root, MAJOR, t, 0)), dur: beat * 0.35, gain: 0.1 }));
      // mandolin chop on the backbeat: short and high, sharp
      for (const i of [1, 3]) chord.forEach((t) => twang(dest, { when: at + beat * i, freq: hz(note(root, MAJOR, t, 2)), dur: 0.07, gain: 0.07 }));
      // banjo: a forward roll, eighth notes in groups of 3-3-2, over a ringing fifth-string drone
      const roll = [2, 1, 0, 2, 1, 0, 2, 1];
      roll.forEach((r, i) => {
        banjo(dest, { when: at + step * 2 * i, freq: hz(note(root, MAJOR, chord[r]!, 1)), dur: 0.22, gain: 0.16 });
      });
      for (const i of [0, 2]) banjo(dest, { when: at + beat * i + step * 3, freq: hz(root + 19), dur: 0.2, gain: 0.07 });
      // fiddle takes the break over every other bar: quick pentatonic runs ending on the chord
      if (bar % 2 === 1) {
        let p = Math.floor(rand() * 5);
        for (let i = 0; i < 8; i++) {
          if (rand() < 0.1) continue;
          p = Math.max(0, Math.min(PENT.length * 2 - 1, p + [-2, -1, -1, 0, 1, 1, 2][Math.floor(rand() * 7)]!));
          const semis = PENT[p % 5]! + 12 * Math.floor(p / 5);
          fiddle(dest, { when: at + step * 2 * i, freq: hz(root + 12 + semis + (d === 3 ? 5 : d === 4 ? 7 : 0)), dur: step * (rand() < 0.3 ? 3.4 : 1.9), gain: 0.15 });
        }
      }
    },
  };
}

// ----------------------------------------------------------------- epic --

/** i VI III VII, then i VI iv v: the film-trailer climb. */
const EPIC = [0, 5, 2, 6, 0, 5, 3, 4];

function epic(m: MoodName): Arrangement {
  const e = ENERGY[m];
  const scale: Scale = m === "champion" ? MAJOR : MINOR;
  const root = 38 + [0, -2, 2, 3, 0, -3, 5][MOOD_INDEX[m]]!;
  const prog = m === "champion" ? [0, 4, 5, 3, 0, 4, 3, 0] : EPIC;
  const bpm = Math.round(72 + 22 * e);
  const beat = 60 / bpm;
  const step = beat / 4;
  return {
    bpm,
    schedule(bar, at, dest) {
      const hallIn = hall(dest);
      const d = prog[bar % 8]!;
      const big = bar % 8 >= 4;
      const len = beat * 4;
      const rand = rngFor(bar, root);
      const start = Math.max(0, at - 0.3);
      const dur = len + 1.6; // long overlaps: each bar breathes into the next
      // a deep drone and warm strings underneath
      pad(hallIn, { when: start, freq: hz(note(root, scale, d, -2)), dur, gain: big ? 0.24 : 0.18, cutoff: 600 });
      for (const t of [0, 2, 4]) pad(hallIn, { when: start, freq: hz(note(root, scale, d + t, -1)), dur, gain: big ? 0.13 : 0.08, cutoff: big ? 2400 : 1200 });
      // the voices: an open-fifth choir that swells in, and a glassy shimmer above it
      for (const [t, oct] of [[0, 0], [4, 0], [2, 1]] as const) {
        choir(hallIn, { when: start, freq: hz(note(root, scale, d + t, oct)), dur, gain: big ? 0.2 : 0.12 });
      }
      shimmer(hallIn, { when: start, freq: hz(note(root, scale, d + 4, 1)), dur, gain: big ? 0.12 : 0.08 });
      // sparse bells instead of a busy ostinato: three high notes a bar, left ringing
      [0, 5, 9].forEach((s, i) => {
        const deg = d + [4, 6, 9][i]!;
        pluck(hallIn, { when: at + step * s, freq: hz(note(root, scale, deg, 2)), dur: beat * 2.5, gain: big ? 0.13 : 0.09 });
      });
      // brass only at the peak: one long, rising call
      if (big) {
        horn(hallIn, { when: at, freq: hz(note(root, scale, d, -1)), dur: len, gain: 0.2 });
        horn(hallIn, { when: at + beat * 2, freq: hz(note(root, scale, d + (rand() < 0.5 ? 6 : 5), 0)), dur: beat * 1.9, gain: 0.2 });
      }
      // deep, rare timpani: one on the downbeat, a swelling roll into the peak
      timpani(dest, { when: at, freq: hz(note(root, scale, d, -3)), gain: big ? 0.8 : 0.4 });
      if (bar % 8 === 3) {
        for (let s = 4; s < 16; s++) timpani(dest, { when: at + step * s, freq: hz(note(root, scale, d, -3)), gain: 0.1 + 0.035 * (s - 4) });
        riser(dest, { when: at, dur: len, gain: 0.12 });
      }
      if (bar % 8 === 4) crash(dest, { when: at, dur: 3.2, gain: 0.18 });
    },
  };
}

// ------------------------------------------------------------------ emo --

/** Slow melancholy trap: half-time drums, a sliding 808, a sad guitar arpeggio, a hazy pad. */
function emo(m: MoodName): Arrangement {
  const e = ENERGY[m];
  const scale: Scale = MINOR;
  const root = 45 + [0, -2, 2, 3, 0, -2, 5][MOOD_INDEX[m]]!; // A-ish minor
  const bpm = Math.round(128 + 12 * e);
  const beat = 60 / bpm;
  const step = beat / 4;
  const prog = [0, 5, 2, 6]; // i VI III VII
  return {
    bpm,
    schedule(bar, at, dest) {
      const d = prog[bar % 4]!;
      const next = prog[(bar + 1) % 4]!;
      const rand = rngFor(bar, root);
      const hz0 = hz(note(root, scale, d, -3));
      const hazy = hall(dest);
      // 808 on the one, a bounce before the snare, and a slide into the next chord at the end of the bar
      sub808(dest, { when: at, freq: hz0, dur: step * 7, gain: 0.5 });
      sub808(dest, { when: at + step * 10, freq: hz0, dur: step * 3, gain: 0.4 });
      sub808(dest, { when: at + step * 12, freq: hz0, dur: step * 4, gain: 0.42, glideTo: hz(note(root, scale, next, -3)) });
      // clap and snare on three (half-time), kick tucked in
      snare(dest, { when: at + step * 8, gain: 0.32 });
      noise(dest, { when: at + step * 8, dur: 0.2, gain: 0.05, center: 1500, q: 0.8 });
      kick(dest, { when: at + step * 6, gain: 0.34 });
      // hats: steady eighths with a stuttering roll at the end of each second bar
      for (let s = 0; s < 16; s += 2) noise(dest, { when: at + step * s, dur: 0.03, gain: s % 4 ? 0.02 : 0.03, center: 9500, q: 2 });
      if (bar % 2 === 1) for (let k = 0; k < 8; k++) noise(dest, { when: at + step * 12 + (step / 2) * k, dur: 0.02, gain: 0.015 + 0.004 * k, center: 9800, q: 2 });
      // the sad guitar: a clean, plucked arpeggio across the chord, quiet and dry
      [0, 2, 4, 2, 7, 4, 2, 4].forEach((a, i) => {
        pluck(dest, { when: at + step * 2 * i, freq: hz(note(root, scale, d + a, 1)), dur: step * 3.2, gain: 0.15 });
      });
      // a hazy pad under it, and a lonely high note now and then
      for (const t of [0, 2, 4]) pad(hazy, { when: Math.max(0, at - 0.1), freq: hz(note(root, scale, d + t, 0)), dur: beat * 4 + 0.8, gain: 0.08, cutoff: 900 });
      if (rand() < 0.5) shimmer(hazy, { when: at + step * 4, freq: hz(note(root, scale, d + 4, 1)), dur: beat * 2.5, gain: 0.07 });
    },
  };
}

const BUILDERS: Record<Exclude<MusicStyle, "gym">, (m: MoodName) => Arrangement> = {
  major,
  chant: chantStyle,
  grunge,
  country,
  epic,
  emo,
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
