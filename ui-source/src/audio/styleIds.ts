/**
 * The music styles, as plain data.
 *
 * Kept free of imports so the engine (which stores the preference) and the
 * arrangement code (which needs the engine's chants) never form a cycle.
 *
 * The words never change between styles — `chants.ts` has one set of lines.
 * What a style changes is the arrangement (`arrangements.ts`) and the
 * *delivery* of those same lines: pitch, speed, how loud they sit.
 */
export const MUSIC_STYLES = ["gym", "major", "chant", "grunge", "country", "epic", "emo"] as const;
export type MusicStyle = (typeof MUSIC_STYLES)[number];

/**
 * The default is the epic orchestral build, by the owner's decision (it was
 * organ chant for a while, and the original workout rock before that). Every
 * other style is one click away; `gym` is still the original score, untouched.
 */
export const DEFAULT_STYLE: MusicStyle = "epic";

export interface StyleInfo {
  id: MusicStyle;
  label: string;
  blurb: string;
  /** Loudness match to the others, measured offline (see PR); gym is the reference. */
  trim: number;
  /** How the browser voice delivers the (unchanged) chant lines. */
  delivery: { pitch: number; rate: number; volume: number };
}

export const STYLE_INFO: Record<MusicStyle, StyleInfo> = {
  gym: {
    id: "gym",
    trim: 1,
    label: "Gym-vibe",
    blurb: "Fast workout rock: double-kick, chugging guitar, screaming lead.",
    delivery: { pitch: 0.35, rate: 1.15, volume: 0.35 },
  },
  major: {
    id: "major",
    trim: 1.9,
    label: "Major-key",
    blurb: "Bright major-key pop: plucked arpeggios, horn melody, light drums.",
    delivery: { pitch: 0.9, rate: 1.05, volume: 0.3 },
  },
  chant: {
    id: "chant",
    trim: 0.75,
    label: "Organ chant",
    blurb: "A pipe organ in a stone hall: an original major hymn tune over I-IV-V chords, with pedal. No drums.",
    delivery: { pitch: 0.3, rate: 0.82, volume: 0.4 },
  },
  grunge: {
    id: "grunge",
    trim: 1.7,
    label: "Pop-grunge",
    blurb: "Quiet verse, loud chorus: fuzz guitar, fat bass, loose mid-tempo drums.",
    delivery: { pitch: 0.55, rate: 0.95, volume: 0.35 },
  },
  country: {
    id: "country",
    trim: 2.5,
    label: "Bluegrass",
    blurb: "Drummerless string band: rolling banjo, mandolin chop, upright bass, fiddle breaks.",
    delivery: { pitch: 0.75, rate: 1.1, volume: 0.3 },
  },
  epic: {
    id: "epic",
    trim: 1.25,
    label: "Epic orchestral",
    blurb: "One continuous five-minute build: organ pedal and a rolling figure gather choir, timpani and brass.",
    delivery: { pitch: 0.3, rate: 0.9, volume: 0.4 },
  },
  emo: {
    id: "emo",
    trim: 1.5,
    label: "Emo rap",
    blurb: "Slow melancholy trap: sliding 808, hi-hat rolls, a sad guitar arpeggio, hazy pad.",
    delivery: { pitch: 0.45, rate: 0.85, volume: 0.3 },
  },
};

/** Anything stored or passed in that is not a known style becomes the default. */
export function coerceStyle(v: unknown): MusicStyle {
  return typeof v === "string" && (MUSIC_STYLES as readonly string[]).includes(v)
    ? (v as MusicStyle)
    : DEFAULT_STYLE;
}
