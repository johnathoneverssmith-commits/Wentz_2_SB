/**
 * The instruments. Six of them, built from oscillators and noise.
 *
 * Each voice is a function that takes a destination, a start time on the
 * audio clock, and what to play — and schedules itself. Nothing here holds
 * state or needs cleaning up: a voice creates its nodes, gives them an
 * envelope that ends in silence, and lets them be collected. That is the
 * shape Web Audio wants, and it means a dropped frame can never leave a note
 * hanging.
 *
 * Everything is scheduled against `when` rather than played "now". The
 * scheduler in `score.ts` runs a quarter of a second ahead of the music, so
 * a busy render never turns into a late beat.
 */

export interface VoiceOpts {
  /** Seconds on the audio clock. */
  when: number;
  /** Hz. */
  freq: number;
  /** Seconds. */
  dur: number;
  /** 0–1, before the bus gain. */
  gain?: number;
  /** Cents of detune, for stacking two oscillators into one fatter note. */
  detune?: number;
}

/** Equal temperament from a MIDI note number. A4 = 69 = 440Hz. */
export const hz = (midi: number): number => 440 * Math.pow(2, (midi - 69) / 12);

/**
 * Attack, hold, release — with the release measured back from the end.
 *
 * The first version of this took `release` as the moment the decay *finished*
 * rather than how long it lasted, which meant every note died halfway through
 * its own duration. Pads that were supposed to sustain under a whole bar were
 * silent for the second half of it, and the music came out as a series of
 * unconnected blips with gaps between them. Measuring the RMS on the music
 * bus is what caught it: 16 of 30 sampled frames were silence.
 *
 * So: up over `attack`, hold, and down over `release` ending exactly on
 * `when + dur`. A percussive voice passes `release = dur - attack` and gets a
 * decay that starts immediately; a pad passes something shorter and sustains.
 */
function envelope(
  ctx: BaseAudioContext,
  when: number,
  dur: number,
  peak: number,
  attack: number,
  release: number,
): GainNode {
  const g = ctx.createGain();
  const top = Math.max(0.0002, peak);
  const atk = Math.max(0.002, Math.min(attack, dur * 0.5));
  const rel = Math.max(0.01, Math.min(release, dur - atk));
  g.gain.setValueAtTime(0.0001, when);
  g.gain.exponentialRampToValueAtTime(top, when + atk);
  g.gain.setValueAtTime(top, when + dur - rel);
  // exponential down, then a hard zero: ramping to exactly 0 exponentially is
  // undefined, and ramping there linearly clicks
  g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
  g.gain.setValueAtTime(0, when + dur + 0.001);
  return g;
}

/**
 * A soft, wide pad. Two saws a few cents apart through a low-passed filter.
 *
 * This is the bed under most of the moods — it wants to be felt rather than
 * listened to, so the filter sits low and the attack is slow enough that it
 * never announces itself.
 */
export function pad(dest: AudioNode, o: VoiceOpts & { cutoff?: number }): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, (o.gain ?? 0.2) * 0.5, o.dur * 0.28, o.dur * 0.42);
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(o.cutoff ?? 900, o.when);
  filter.Q.value = 0.6;
  g.connect(filter).connect(dest);
  for (const cents of [-7, 7]) {
    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.value = o.freq;
    osc.detune.value = cents + (o.detune ?? 0);
    osc.connect(g);
    osc.start(o.when);
    osc.stop(o.when + o.dur + 0.05);
  }
}

/** A short plucked note — the melodic voice. Triangle through a quick decay. */
export function pluck(dest: AudioNode, o: VoiceOpts): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, o.gain ?? 0.22, 0.006, o.dur - 0.006);
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(Math.min(6000, o.freq * 6), o.when);
  filter.frequency.exponentialRampToValueAtTime(Math.max(200, o.freq * 2), o.when + o.dur);
  g.connect(filter).connect(dest);
  const osc = ctx.createOscillator();
  osc.type = "triangle";
  osc.frequency.value = o.freq;
  osc.detune.value = o.detune ?? 0;
  osc.connect(g);
  osc.start(o.when);
  osc.stop(o.when + o.dur + 0.05);
}

/** Round, deep, short. Sine with a falling pitch, the way a kick behaves. */
export function bass(dest: AudioNode, o: VoiceOpts): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, o.gain ?? 0.3, 0.01, o.dur - 0.01);
  g.connect(dest);
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(o.freq * 1.02, o.when);
  osc.frequency.exponentialRampToValueAtTime(o.freq, o.when + 0.08);
  osc.connect(g);
  osc.start(o.when);
  osc.stop(o.when + o.dur + 0.05);
}

/**
 * Brass. A stack of odd harmonics with the filter opening as it sounds —
 * the cheapest convincing horn there is, and the right colour for a sport
 * whose music is fanfares.
 */
export function horn(dest: AudioNode, o: VoiceOpts): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, (o.gain ?? 0.24) * 0.6, 0.045, o.dur * 0.55);
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(o.freq * 1.5, o.when);
  filter.frequency.linearRampToValueAtTime(o.freq * 7, o.when + 0.12);
  filter.frequency.linearRampToValueAtTime(o.freq * 3, o.when + o.dur);
  filter.Q.value = 2.5;
  g.connect(filter).connect(dest);
  for (const [mult, level] of [
    [1, 1],
    [2, 0.5],
    [3, 0.32],
    [5, 0.12],
  ] as const) {
    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.value = o.freq * mult;
    osc.detune.value = (o.detune ?? 0) + (mult % 2 === 0 ? 4 : -4);
    const lvl = ctx.createGain();
    lvl.gain.value = level;
    osc.connect(lvl).connect(g);
    osc.start(o.when);
    osc.stop(o.when + o.dur + 0.05);
  }
}

/** White noise through a band-pass — hats, brushes, and the crowd. */
export function noise(
  dest: AudioNode,
  o: { when: number; dur: number; gain?: number; center?: number; q?: number },
): void {
  const ctx = dest.context;
  const frames = Math.max(1, Math.floor(ctx.sampleRate * o.dur));
  const buf = ctx.createBuffer(1, frames, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < frames; i++) data[i] = Math.random() * 2 - 1;
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = o.center ?? 4200;
  filter.Q.value = o.q ?? 1.1;
  const g = envelope(ctx, o.when, o.dur, o.gain ?? 0.12, 0.004, o.dur - 0.004);
  src.connect(filter).connect(g).connect(dest);
  src.start(o.when);
  src.stop(o.when + o.dur + 0.02);
}

/**
 * A crowd. Filtered noise that swells and falls, with the filter sweeping up
 * as it rises — which is what a stadium actually sounds like from the field.
 *
 * Longer and quieter than it looks: it is texture under a moment, not an
 * effect in front of one.
 */
export function crowd(
  dest: AudioNode,
  o: { when: number; dur: number; gain?: number; intensity?: number },
): void {
  const ctx = dest.context;
  const frames = Math.max(1, Math.floor(ctx.sampleRate * o.dur));
  const buf = ctx.createBuffer(1, frames, ctx.sampleRate);
  const data = buf.getChannelData(0);
  // brown-ish noise: a random walk, which has the low-frequency weight a
  // crowd has and white noise doesn't
  let last = 0;
  for (let i = 0; i < frames; i++) {
    last = (last + (Math.random() * 2 - 1) * 0.09) * 0.985;
    data[i] = last * 3.2;
  }
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  const peak = 700 + 900 * (o.intensity ?? 0.6);
  filter.frequency.setValueAtTime(peak * 0.5, o.when);
  filter.frequency.linearRampToValueAtTime(peak, o.when + o.dur * 0.3);
  filter.frequency.linearRampToValueAtTime(peak * 0.6, o.when + o.dur);
  filter.Q.value = 0.8;
  const g = ctx.createGain();
  const level = (o.gain ?? 0.18) * (0.5 + (o.intensity ?? 0.6) * 0.5);
  g.gain.setValueAtTime(0.0001, o.when);
  g.gain.exponentialRampToValueAtTime(level, o.when + o.dur * 0.25);
  g.gain.exponentialRampToValueAtTime(0.0001, o.when + o.dur);
  g.gain.setValueAtTime(0, o.when + o.dur + 0.01);
  src.connect(filter).connect(g).connect(dest);
  src.start(o.when);
  src.stop(o.when + o.dur + 0.02);
}

// ---- the heavy kit ----------------------------------------------------------
//
// Drums and a distorted guitar, for the workout-style score: still nothing but
// oscillators and noise, still no samples.

let driveCurve: Float32Array<ArrayBuffer> | null = null;
/** A hard-clipping curve: tanh with a lot of gain in front of it. */
function distortion(): Float32Array<ArrayBuffer> {
  if (driveCurve) return driveCurve;
  const n = 1024;
  const curve = new Float32Array(new ArrayBuffer(n * 4));
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(x * 7);
  }
  driveCurve = curve;
  return curve;
}

/** A kick: a sine that drops fast from a click to a thump. */
export function kick(dest: AudioNode, o: { when: number; gain?: number }): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, 0.22, o.gain ?? 0.9, 0.002, 0.2);
  g.connect(dest);
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(165, o.when);
  osc.frequency.exponentialRampToValueAtTime(46, o.when + 0.09);
  osc.connect(g);
  osc.start(o.when);
  osc.stop(o.when + 0.26);
  // the beater
  noise(dest, { when: o.when, dur: 0.012, gain: (o.gain ?? 0.9) * 0.18, center: 3200, q: 0.9 });
}

/** A snare: a tuned body and a bright rattle on top. */
export function snare(dest: AudioNode, o: { when: number; gain?: number }): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, 0.14, (o.gain ?? 0.6) * 0.55, 0.002, 0.13);
  g.connect(dest);
  const osc = ctx.createOscillator();
  osc.type = "triangle";
  osc.frequency.setValueAtTime(230, o.when);
  osc.frequency.exponentialRampToValueAtTime(150, o.when + 0.08);
  osc.connect(g);
  osc.start(o.when);
  osc.stop(o.when + 0.17);
  noise(dest, { when: o.when, dur: 0.17, gain: (o.gain ?? 0.6) * 0.75, center: 2600, q: 0.55 });
}

/** A cymbal: a long bright wash. */
export function crash(dest: AudioNode, o: { when: number; dur?: number; gain?: number }): void {
  noise(dest, { when: o.when, dur: o.dur ?? 1.1, gain: o.gain ?? 0.22, center: 6400, q: 0.35 });
}

/**
 * A distorted guitar: two saws a hair apart into a clipper, then a low-pass.
 * `mute` shortens it to a palm-muted chug.
 */
export function riff(dest: AudioNode, o: VoiceOpts & { power?: boolean; mute?: boolean }): void {
  const ctx = dest.context;
  const dur = o.mute ? Math.min(o.dur, 0.09) : o.dur;
  const g = envelope(ctx, o.when, dur, (o.gain ?? 0.22) * 0.5, 0.004, dur - 0.004);
  const clip = ctx.createWaveShaper();
  clip.curve = distortion();
  clip.oversample = "2x";
  const tone = ctx.createBiquadFilter();
  tone.type = "lowpass";
  tone.frequency.setValueAtTime(o.mute ? 1500 : 3400, o.when);
  tone.Q.value = 0.9;
  clip.connect(tone).connect(g).connect(dest);
  // a power chord is the root, the fifth and the octave
  const stack = o.power ? [1, 1.4983, 2] : [1];
  for (const mult of stack) {
    for (const cents of [-6, 6]) {
      const osc = ctx.createOscillator();
      osc.type = "sawtooth";
      osc.frequency.value = o.freq * mult;
      osc.detune.value = cents + (o.detune ?? 0);
      osc.connect(clip);
      osc.start(o.when);
      osc.stop(o.when + dur + 0.05);
    }
  }
}

/** A heavy sub: a saw an octave down through a low-pass, under the riff. */
export function growl(dest: AudioNode, o: VoiceOpts): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, (o.gain ?? 0.3) * 0.7, 0.01, o.dur - 0.01);
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.value = 240;
  g.connect(filter).connect(dest);
  const osc = ctx.createOscillator();
  osc.type = "sawtooth";
  osc.frequency.value = o.freq;
  osc.connect(g);
  osc.start(o.when);
  osc.stop(o.when + o.dur + 0.05);
}

/** A screaming lead: a clipped square with a little vibrato. */
export function lead(dest: AudioNode, o: VoiceOpts): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, (o.gain ?? 0.2) * 0.45, 0.01, o.dur * 0.5);
  const clip = ctx.createWaveShaper();
  clip.curve = distortion();
  const tone = ctx.createBiquadFilter();
  tone.type = "lowpass";
  tone.frequency.value = 4200;
  clip.connect(tone).connect(g).connect(dest);
  const osc = ctx.createOscillator();
  osc.type = "square";
  osc.frequency.value = o.freq;
  const vib = ctx.createOscillator();
  vib.frequency.value = 6;
  const depth = ctx.createGain();
  depth.gain.value = o.freq * 0.012;
  vib.connect(depth).connect(osc.frequency);
  osc.connect(clip);
  osc.start(o.when);
  vib.start(o.when);
  osc.stop(o.when + o.dur + 0.05);
  vib.stop(o.when + o.dur + 0.05);
}

/** A riser: noise whose filter climbs across `dur`, into the next downbeat. */
export function riser(dest: AudioNode, o: { when: number; dur: number; gain?: number }): void {
  const ctx = dest.context;
  const frames = Math.max(1, Math.floor(ctx.sampleRate * o.dur));
  const buf = ctx.createBuffer(1, frames, ctx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < frames; i++) data[i] = Math.random() * 2 - 1;
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.Q.value = 3;
  filter.frequency.setValueAtTime(300, o.when);
  filter.frequency.exponentialRampToValueAtTime(7000, o.when + o.dur);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, o.when);
  g.gain.exponentialRampToValueAtTime(o.gain ?? 0.18, o.when + o.dur * 0.97);
  g.gain.linearRampToValueAtTime(0, o.when + o.dur);
  src.connect(filter).connect(g).connect(dest);
  src.start(o.when);
  src.stop(o.when + o.dur + 0.02);
}

/**
 * A pipe organ note: additive sines at the octave and fifth partials (the
 * principal / mixture ranks), a slow-ish attack and a steady sustain. Used
 * by the organ-chant style; no filter movement, because an organ does not
 * have any.
 */
export function organ(dest: AudioNode, o: VoiceOpts & { attack?: number; release?: number }): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, (o.gain ?? 0.2) * 0.4, o.attack ?? 0.08, o.release ?? Math.min(o.dur * 0.35, 0.9));
  g.connect(dest);
  for (const [mult, level] of [
    [0.5, 0.6],
    [1, 1],
    [2, 0.55],
    [3, 0.3],
    [4, 0.22],
    [6, 0.1],
  ] as const) {
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = o.freq * mult;
    osc.detune.value = o.detune ?? 0;
    const lvl = ctx.createGain();
    lvl.gain.value = level;
    osc.connect(lvl).connect(g);
    osc.start(o.when);
    osc.stop(o.when + o.dur + 0.05);
  }
}

/** A grunge guitar: heavier fuzz than `riff`, darker tone, wider chord. */
export function fuzz(dest: AudioNode, o: VoiceOpts & { power?: boolean }): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, (o.gain ?? 0.22) * 0.5, 0.006, o.dur - 0.006);
  const clip = ctx.createWaveShaper();
  clip.curve = distortion();
  clip.oversample = "2x";
  const pre = ctx.createGain();
  pre.gain.value = 1.8;
  const tone = ctx.createBiquadFilter();
  tone.type = "lowpass";
  tone.frequency.value = 2100;
  pre.connect(clip).connect(tone).connect(g).connect(dest);
  for (const mult of o.power ? [1, 1.4983, 2] : [1]) {
    for (const cents of [-12, 0, 12]) {
      const osc = ctx.createOscillator();
      osc.type = "sawtooth";
      osc.frequency.value = o.freq * mult;
      osc.detune.value = cents + (o.detune ?? 0);
      osc.connect(pre);
      osc.start(o.when);
      osc.stop(o.when + o.dur + 0.05);
    }
  }
}

/** A twangy country guitar string: a bright saw plucked, filter closing fast. */
export function twang(dest: AudioNode, o: VoiceOpts): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, (o.gain ?? 0.2) * 0.55, 0.003, o.dur - 0.003);
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.Q.value = 1.2;
  filter.frequency.setValueAtTime(Math.min(7000, o.freq * 9), o.when);
  filter.frequency.exponentialRampToValueAtTime(Math.max(500, o.freq * 2.5), o.when + o.dur);
  g.connect(filter).connect(dest);
  for (const mult of [1, 2.003]) {
    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.value = o.freq * mult;
    osc.detune.value = o.detune ?? 0;
    const lvl = ctx.createGain();
    lvl.gain.value = mult === 1 ? 1 : 0.4;
    osc.connect(lvl).connect(g);
    osc.start(o.when);
    osc.stop(o.when + o.dur + 0.05);
  }
}

/** A fiddle: a bowed saw with vibrato that arrives after the note starts. */
export function fiddle(dest: AudioNode, o: VoiceOpts): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, (o.gain ?? 0.2) * 0.5, 0.05, o.dur * 0.4);
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.value = Math.min(5000, o.freq * 5);
  filter.Q.value = 1.5;
  g.connect(filter).connect(dest);
  const osc = ctx.createOscillator();
  osc.type = "sawtooth";
  osc.frequency.value = o.freq;
  const vib = ctx.createOscillator();
  vib.frequency.value = 5.5;
  const depth = ctx.createGain();
  depth.gain.setValueAtTime(0, o.when);
  depth.gain.linearRampToValueAtTime(o.freq * 0.01, o.when + Math.min(0.25, o.dur * 0.6));
  vib.connect(depth).connect(osc.frequency);
  osc.connect(g);
  osc.start(o.when);
  vib.start(o.when);
  osc.stop(o.when + o.dur + 0.05);
  vib.stop(o.when + o.dur + 0.05);
}

/**
 * A hall: one shared reverb per destination, so organ notes bloom into each
 * other the way they do in a stone church. Returns the node to play into; if
 * the context cannot convolve, it returns `dest` and the organ is simply dry.
 */
const halls = new WeakMap<AudioNode, AudioNode>();
export function hall(dest: AudioNode): AudioNode {
  const known = halls.get(dest);
  if (known) return known;
  const ctx = dest.context as BaseAudioContext;
  if (typeof ctx.createConvolver !== "function") return dest;
  const input = ctx.createGain();
  const dry = ctx.createGain();
  dry.gain.value = 0.7;
  input.connect(dry).connect(dest);
  const len = Math.floor(ctx.sampleRate * 3.4);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  let lp = 0;
  for (let i = 0; i < len; i++) {
    lp += (Math.random() * 2 - 1 - lp) * 0.28; // soften the top, like stone does
    d[i] = lp * Math.pow(1 - i / len, 2.8);
  }
  const conv = ctx.createConvolver();
  conv.buffer = buf;
  const wet = ctx.createGain();
  wet.gain.value = 0.9;
  input.connect(conv);
  conv.connect(wet).connect(dest);
  halls.set(dest, input);
  return input;
}

/** A banjo: bright, metallic, gone almost at once. */
export function banjo(dest: AudioNode, o: VoiceOpts): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, (o.gain ?? 0.2) * 0.6, 0.002, o.dur - 0.002);
  const hp = ctx.createBiquadFilter();
  hp.type = "highpass";
  hp.frequency.value = 450;
  const peak = ctx.createBiquadFilter();
  peak.type = "peaking";
  peak.frequency.value = Math.min(5200, o.freq * 5);
  peak.gain.value = 9;
  g.connect(hp).connect(peak).connect(dest);
  for (const [type, mult, level] of [["sawtooth", 1, 0.7], ["square", 2, 0.3], ["sine", 3, 0.3]] as const) {
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.value = o.freq * mult;
    const lvl = ctx.createGain();
    lvl.gain.value = level;
    osc.connect(lvl).connect(g);
    osc.start(o.when);
    osc.stop(o.when + o.dur + 0.05);
  }
}

/** A timpani: a tuned drum head, round and slow to die. */
export function timpani(dest: AudioNode, o: { when: number; freq: number; gain?: number }): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, 0.9, o.gain ?? 0.6, 0.004, 0.88);
  g.connect(dest);
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(o.freq * 1.35, o.when);
  osc.frequency.exponentialRampToValueAtTime(o.freq, o.when + 0.12);
  osc.connect(g);
  osc.start(o.when);
  osc.stop(o.when + 0.95);
  // a second, higher, faster-dying partial: the part of a drum a small speaker can actually play
  const g2 = envelope(ctx, o.when, 0.5, (o.gain ?? 0.6) * 0.45, 0.003, 0.48);
  g2.connect(dest);
  const o2 = ctx.createOscillator();
  o2.type = "sine";
  o2.frequency.setValueAtTime(o.freq * 2.9, o.when);
  o2.frequency.exponentialRampToValueAtTime(o.freq * 2.3, o.when + 0.15);
  o2.connect(g2);
  o2.start(o.when);
  o2.stop(o.when + 0.55);
  noise(dest, { when: o.when, dur: 0.03, gain: (o.gain ?? 0.6) * 0.15, center: 1800, q: 0.8 });
}

/** A choir "ah": a breathy saw through three vowel formants, slow to arrive and to leave. */
export function choir(dest: AudioNode, o: VoiceOpts): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, (o.gain ?? 0.2) * 0.5, o.dur * 0.4, o.dur * 0.45);
  g.connect(dest);
  const src = ctx.createGain();
  for (const [f, q, lvl] of [[800, 6, 1], [1150, 8, 0.5], [2900, 10, 0.2]] as const) {
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = f;
    bp.Q.value = q;
    const l = ctx.createGain();
    l.gain.value = lvl;
    src.connect(bp).connect(l).connect(g);
  }
  const vib = ctx.createOscillator();
  vib.frequency.value = 5;
  const depth = ctx.createGain();
  depth.gain.value = o.freq * 0.006;
  vib.connect(depth);
  for (const cents of [-9, 0, 9]) {
    const osc = ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.value = o.freq;
    osc.detune.value = cents + (o.detune ?? 0);
    depth.connect(osc.frequency);
    osc.connect(src);
    osc.start(o.when);
    osc.stop(o.when + o.dur + 0.05);
  }
  vib.start(o.when);
  vib.stop(o.when + o.dur + 0.05);
}

/** A glassy high shimmer: pure sines an octave and a fifth up, barely moving. */
export function shimmer(dest: AudioNode, o: VoiceOpts): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, (o.gain ?? 0.1) * 0.5, o.dur * 0.45, o.dur * 0.45);
  g.connect(dest);
  for (const [mult, cents] of [[1, -5], [2, 6], [3, 0], [4, 4]] as const) {
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = o.freq * mult;
    osc.detune.value = cents;
    const l = ctx.createGain();
    l.gain.value = 1 / (mult * 1.3);
    osc.connect(l).connect(g);
    osc.start(o.when);
    osc.stop(o.when + o.dur + 0.05);
  }
}

/** A trap 808: a sine sub that can slide to a new pitch and hums for a while. */
export function sub808(dest: AudioNode, o: VoiceOpts & { glideTo?: number }): void {
  const ctx = dest.context;
  const g = envelope(ctx, o.when, o.dur, o.gain ?? 0.5, 0.006, o.dur - 0.006);
  const sat = ctx.createWaveShaper();
  sat.curve = distortion();
  const pre = ctx.createGain();
  pre.gain.value = 0.6;
  pre.connect(sat).connect(g).connect(dest);
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(o.freq * 1.5, o.when);
  osc.frequency.exponentialRampToValueAtTime(o.freq, o.when + 0.04);
  if (o.glideTo) {
    osc.frequency.setValueAtTime(o.freq, o.when + o.dur * 0.55);
    osc.frequency.exponentialRampToValueAtTime(o.glideTo, o.when + o.dur * 0.95);
  }
  osc.connect(pre);
  osc.start(o.when);
  osc.stop(o.when + o.dur + 0.05);
}

/**
 * Pipe organ.
 *
 * What makes a pipe different from a synthesizer sine stack: each rank has a
 * fixed harmonic *spectrum* (a PeriodicWave per rank, so one oscillator does
 * the work of eight), a pipe speaks with a breath of noise (the chiff) and
 * a hair flat before it settles, every pipe is a few cents off its neighbour,
 * the sound is a flat plateau with no filter movement, and it stops almost
 * at once when the key is released. The long tail belongs to the room (see
 * `hall`), not to the note.
 */
type Rank = "principal" | "flute" | "bourdon";
const RANKS: Record<Rank, number[]> = {
  //            h1   h2   h3    h4    h5    h6    h7    h8
  principal: [1, 0.5, 0.36, 0.22, 0.13, 0.1, 0.045, 0.05],
  flute: [1, 0.05, 0.3, 0.02, 0.07, 0.01],
  bourdon: [1, 0.12, 0.26, 0.04, 0.08],
};
const waves = new WeakMap<BaseAudioContext, Partial<Record<Rank, PeriodicWave>>>();
function rankWave(ctx: BaseAudioContext, rank: Rank): PeriodicWave | null {
  if (typeof ctx.createPeriodicWave !== "function") return null;
  let cache = waves.get(ctx);
  if (!cache) waves.set(ctx, (cache = {}));
  let w = cache[rank];
  if (!w) {
    const amps = RANKS[rank];
    const real = new Float32Array(amps.length + 1);
    const imag = new Float32Array(amps.length + 1);
    amps.forEach((a, i) => (imag[i + 1] = a));
    w = ctx.createPeriodicWave(real, imag);
    cache[rank] = w;
  }
  return w;
}

export type OrganStop = "principal" | "full" | "flute" | "bourdon";

export function pipe(dest: AudioNode, o: VoiceOpts & { stop?: OrganStop }): void {
  const ctx = dest.context;
  const stop = o.stop ?? "principal";
  const peak = Math.max(0.0002, (o.gain ?? 0.2) * 0.5);
  const dur = Math.max(0.15, o.dur);
  const g = ctx.createGain();
  // the pipe speaks (a quick but not instant rise), holds, and is cut off fast
  g.gain.setValueAtTime(0, o.when);
  g.gain.linearRampToValueAtTime(peak * 1.12, o.when + 0.025); // a touch of speech overshoot
  g.gain.linearRampToValueAtTime(peak, o.when + 0.09);
  g.gain.setValueAtTime(peak, o.when + dur - 0.1);
  g.gain.linearRampToValueAtTime(0, o.when + dur);
  const tone = ctx.createBiquadFilter();
  tone.type = "lowpass";
  tone.frequency.value = Math.min(7000, o.freq * 12);
  tone.Q.value = 0.3;
  g.connect(tone).connect(dest);

  // which ranks sound at which pitch (a multiple of the written note) and how loud
  const layers: Array<[Rank, number, number]> =
    stop === "full"
      ? [["principal", 1, 1], ["principal", 2, 0.5], ["flute", 4, 0.16], ["principal", 3, 0.1]]
      : stop === "flute"
        ? [["flute", 1, 1], ["flute", 2, 0.25]]
        : stop === "bourdon"
          ? [["bourdon", 1, 1], ["principal", 2, 0.22]]
          : [["principal", 1, 1], ["flute", 2, 0.22]];
  for (const [rank, mult, level] of layers) {
    const osc = ctx.createOscillator();
    const wave = rankWave(ctx, rank);
    if (wave) osc.setPeriodicWave(wave);
    else osc.type = "sine";
    const f = o.freq * mult;
    // each pipe is its own: a few cents sharp or flat, and flat at the first breath
    osc.detune.value = (o.detune ?? 0) + (Math.random() - 0.5) * 8;
    osc.frequency.setValueAtTime(f * 0.994, o.when);
    osc.frequency.exponentialRampToValueAtTime(f, o.when + 0.06);
    const l = ctx.createGain();
    l.gain.value = level;
    osc.connect(l).connect(g);
    osc.start(o.when);
    osc.stop(o.when + dur + 0.05);
  }
  // the chiff: a short puff of band-limited breath at the speech of the pipe
  noise(dest, { when: o.when, dur: 0.07, gain: peak * 0.22, center: Math.min(6000, o.freq * 3), q: 1.4 });
}
