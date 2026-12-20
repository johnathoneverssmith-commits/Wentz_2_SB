/**
 * The audio engine: one context, two buses, and a switch the player controls.
 *
 * Everything this app plays is **synthesised at runtime**. There is not a
 * single audio file in the bundle, which is three decisions at once and all
 * of them deliberate:
 *
 *  - **Licensing.** Nothing is sampled, borrowed or downloaded. The music is
 *    generated from oscillators and noise by code in `score.ts`, so there is
 *    no question about what may be shipped with it.
 *  - **The standalone build.** `dist/index.html` is one file meant to be
 *    opened from disk and played offline. A soundtrack as audio files would
 *    add megabytes of base64 to it; as code it adds a few kilobytes.
 *  - **It can follow the game.** A recording has one tempo and one key. A
 *    generated score can lean on the draft clock, lift when you win, and sit
 *    back when you're reading a cap table.
 *
 * ## Why it starts silent
 *
 * Browsers refuse to start an `AudioContext` without a gesture, and a
 * franchise sim that begins playing music at you unbidden would deserve to be
 * closed. So sound is off until the player asks for it, the choice is
 * remembered, and the control says so plainly. `unlock()` is called from the
 * click that enables it — the one moment a context is allowed to start.
 */

import { hush } from "./chants.ts";
import { coerceStyle, DEFAULT_STYLE, MUSIC_STYLES, type MusicStyle } from "./styleIds.ts";

const STORAGE_KEY = "nfl-sim-ui.audio";

export interface AudioPrefs {
  /** Master switch. Off until the player turns it on. */
  enabled: boolean;
  /** 0–1. The score sits well under the cues by default. */
  musicVolume: number;
  sfxVolume: number;
  /** A voice shouting over the music (the browser's own speech synthesis). */
  chants: boolean;
  /** Which arrangement of the score plays. Per device, like the rest. */
  style: MusicStyle;
}

const DEFAULTS: AudioPrefs = { enabled: false, musicVolume: 0.34, sfxVolume: 0.6, chants: true, style: DEFAULT_STYLE };

function loadPrefs(): AudioPrefs {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS };
    const saved = JSON.parse(raw) as Partial<AudioPrefs>;
    return {
      enabled: saved.enabled ?? DEFAULTS.enabled,
      musicVolume: clamp01(saved.musicVolume ?? DEFAULTS.musicVolume),
      sfxVolume: clamp01(saved.sfxVolume ?? DEFAULTS.sfxVolume),
      chants: saved.chants ?? DEFAULTS.chants,
      // an old save has none, a hand-edited one may have junk: both play the default
      style: coerceStyle(saved.style),
    };
  } catch {
    // a private window, a full quota, a browser that blocks storage — none of
    // which is a reason to be unable to play a sound
    return { ...DEFAULTS };
  }
}

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);

/** Identity below the knee, then a tanh shoulder to a ceiling of ~0.83 (-1.6 dBFS) at full scale. */
export function softCeiling() {
  const n = 4097;
  const knee = 0.5;
  const room = 0.39;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const a = Math.abs(x);
    const y = a <= knee ? a : knee + room * Math.tanh((a - knee) / room);
    curve[i] = Math.sign(x) * y;
  }
  return curve;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private musicBus: GainNode | null = null;
  private sfxBus: GainNode | null = null;
  private prefs: AudioPrefs = loadPrefs();
  private listeners = new Set<() => void>();
  /** Reasons the music is lowered right now (a chant, a cue) and how far each lowers it. */
  private ducks = new Map<string, { depth: number; timer: ReturnType<typeof setTimeout> }>();
  private suspendTimer: ReturnType<typeof setTimeout> | null = null;
  private resumeArmed = false;

  get settings(): Readonly<AudioPrefs> {
    return this.prefs;
  }

  /** True once there is a running context — i.e. a gesture has unlocked one. */
  get live(): boolean {
    return this.ctx !== null && this.ctx.state === "running";
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private announce(): void {
    for (const fn of this.listeners) fn();
  }

  private save(): void {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(this.prefs));
    } catch {
      // the preference not sticking is not worth breaking playback over
    }
  }

  /**
   * Start (or resume) the context. Must be called from a user gesture.
   *
   * Safari and Chrome both park a context created outside one in `suspended`,
   * and resuming it later from a timer does nothing. So every path that turns
   * sound on runs through here, synchronously inside the click.
   */
  unlock(): void {
    if (typeof window === "undefined") return;
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    if (!this.ctx) {
      this.ctx = new Ctor();
      this.master = this.ctx.createGain();
      this.master.gain.value = 1;
      this.master.connect(this.ctx.destination);

      // A gentle limiter on the whole mix. Several cues can land together —
      // a touchdown while the crowd is still up — and without this the sum
      // clips, which sounds like a fault rather than like loudness. The music
      // goes through it too now: a distorted guitar over double-kick drums is
      // a lot of signal.
      const squeeze = this.ctx.createDynamicsCompressor();
      squeeze.threshold.value = -14;
      squeeze.knee.value = 10;
      squeeze.ratio.value = 8;
      squeeze.attack.value = 0.004;
      squeeze.release.value = 0.18;
      // A soft ceiling after the glue compressor. The compressor above is
      // gentle (8:1 from -14 dB) and still passes a peak or two at the top of
      // both sliders. This is a waveshaper, not a second compressor, because
      // a Web Audio compressor adds automatic makeup gain and would make
      // everything louder instead of safer. It leaves anything under about
      // -6 dBFS exactly as it is and rounds what is above it off to a ceiling
      // of about -1.6 dBFS, however the sliders are set. It never touches the
      // system volume.
      const guard = this.ctx.createWaveShaper();
      guard.curve = softCeiling();
      guard.oversample = "4x";
      squeeze.connect(guard);
      guard.connect(this.master);

      this.musicBus = this.ctx.createGain();
      this.musicBus.gain.value = this.prefs.musicVolume;
      this.musicBus.connect(squeeze);

      this.sfxBus = this.ctx.createGain();
      this.sfxBus.gain.value = this.prefs.sfxVolume;
      this.sfxBus.connect(squeeze);
    }
    if (this.suspendTimer) {
      clearTimeout(this.suspendTimer);
      this.suspendTimer = null;
    }
    // a mute fades the master to zero before suspending; an unmute brings it back
    if (this.master) this.master.gain.setTargetAtTime(1, this.ctx.currentTime, 0.04);
    this.ctx.onstatechange = () => {
      // the browser (not the player) can suspend a context: a phone call, a
      // tab freeze. The next gesture should bring the music back, as on load.
      if (this.prefs.enabled && this.ctx && this.ctx.state !== "running") this.armResume();
    };
    void this.ctx.resume();
    this.announce();
  }

  /**
   * Come back on for someone who already said yes.
   *
   * The preference survives a reload but an `AudioContext` cannot: a browser
   * will only start one inside a user gesture, and loading a page is not one.
   * So a returning player used to see a control reading "Sound on" and hear
   * nothing at all until they toggled it off and on again.
   *
   * This waits for the first gesture of the session — any click, any key —
   * and resumes then. It is armed only when the player has already opted in,
   * so it can never start audio nobody asked for, and it unhooks itself the
   * moment it fires.
   */
  armResume(): void {
    if (typeof window === "undefined" || !this.prefs.enabled || this.live || this.resumeArmed) return;
    this.resumeArmed = true;
    const go = (): void => {
      window.removeEventListener("pointerdown", go);
      window.removeEventListener("keydown", go);
      this.resumeArmed = false;
      if (this.prefs.enabled) this.unlock();
    };
    window.addEventListener("pointerdown", go);
    window.addEventListener("keydown", go);
  }

  setEnabled(on: boolean): void {
    this.prefs = { ...this.prefs, enabled: on };
    this.save();
    if (on) this.unlock();
    else {
      hush();
      // The music fades out (the director starts a 0.6 s fade on this
      // announcement) and the master follows it down; only then is the context
      // suspended, so a mute never cuts a note off mid-wave with a click.
      if (this.ctx && this.master) this.master.gain.setTargetAtTime(0, this.ctx.currentTime, 0.12);
      if (this.suspendTimer) clearTimeout(this.suspendTimer);
      this.suspendTimer = setTimeout(() => {
        this.suspendTimer = null;
        if (!this.prefs.enabled) void this.ctx?.suspend();
      }, 800);
    }
    this.announce();
  }

  setChants(on: boolean): void {
    this.prefs = { ...this.prefs, chants: on };
    this.save();
    if (!on) hush();
    this.announce();
  }

  setStyle(style: MusicStyle): void {
    if (!MUSIC_STYLES.includes(style)) return; // junk is ignored, the current choice stands
    const next = style;
    if (next === this.prefs.style) return;
    this.prefs = { ...this.prefs, style: next };
    this.save();
    hush(); // a line half-spoken in the old delivery should not trail into the new style
    this.announce();
  }

  setMusicVolume(v: number): void {
    this.prefs = { ...this.prefs, musicVolume: clamp01(v) };
    this.save();
    this.applyMusicGain(0.05);
    this.announce();
  }

  /** The music bus's level: the player's volume, lowered by the deepest active duck. */
  private applyMusicGain(tc: number): void {
    if (!this.musicBus || !this.ctx) return;
    let depth = 1;
    for (const d of this.ducks.values()) depth = Math.min(depth, d.depth);
    this.musicBus.gain.setTargetAtTime(this.prefs.musicVolume * depth, this.ctx.currentTime, tc);
  }

  /**
   * Lower the music to `depth` (0-1) of the player's music volume for up to
   * `holdSeconds`, so a chant or an important cue can be heard over it. It
   * only ever scales the player's own setting (never the system volume, and
   * never above it), and it always lets go: the timer releases it even if the
   * thing that asked never reports finishing. Does nothing while muted.
   */
  duckMusic(reason: string, depth: number, holdSeconds: number): void {
    if (!this.prefs.enabled) return;
    this.releaseDuck(reason, false);
    const timer = setTimeout(() => this.releaseDuck(reason), holdSeconds * 1000);
    this.ducks.set(reason, { depth: Math.min(1, Math.max(0.05, depth)), timer });
    this.applyMusicGain(0.05);
  }

  releaseDuck(reason: string, apply = true): void {
    const d = this.ducks.get(reason);
    if (!d) return;
    clearTimeout(d.timer);
    this.ducks.delete(reason);
    if (apply) this.applyMusicGain(0.3);
  }

  /** The chant's duck, kept as the one call the voice makes. */
  duck(on: boolean): void {
    if (on) this.duckMusic("chant", 0.4, 8);
    else this.releaseDuck("chant");
  }

  setSfxVolume(v: number): void {
    this.prefs = { ...this.prefs, sfxVolume: clamp01(v) };
    this.save();
    if (this.sfxBus && this.ctx) {
      this.sfxBus.gain.setTargetAtTime(this.prefs.sfxVolume, this.ctx.currentTime, 0.05);
    }
    this.announce();
  }

  /** Null whenever sound is off or no gesture has unlocked a context yet. */
  get context(): AudioContext | null {
    return this.prefs.enabled ? this.ctx : null;
  }

  get music(): GainNode | null {
    return this.prefs.enabled ? this.musicBus : null;
  }

  get sfx(): GainNode | null {
    return this.prefs.enabled ? this.sfxBus : null;
  }

  /** Seconds on the audio clock, or 0 when there is no clock. */
  now(): number {
    return this.ctx?.currentTime ?? 0;
  }
}

/** One engine for the app. Audio hardware is not a thing to have two of. */
export const audio = new AudioEngine();

// Same convention as the store's `window.__store`, and it earns its place:
// inspecting audio state from the console through a fresh `import()` gets you
// a *different* module instance under Vite's dev server, which reports its own
// untouched defaults and makes the real one look broken.
if (import.meta.env.DEV && typeof window !== "undefined") {
  (window as unknown as { __audio: AudioEngine }).__audio = audio;
}
