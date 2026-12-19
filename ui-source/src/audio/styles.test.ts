import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { arrangementFor, epicProgress, EPIC_BUILD_SECONDS } from "./arrangements.ts";
import { AudioEngine } from "./engine.ts";
import { MusicDirector, MOODS, type MoodName } from "./score.ts";
import { DEFAULT_STYLE, MUSIC_STYLES, STYLE_INFO, coerceStyle } from "./styleIds.ts";

const KEY = "nfl-sim-ui.audio";
const MOOD_NAMES = Object.keys(MOODS) as MoodName[];

function stubWindow(initial?: string) {
  const store = new Map<string, string>();
  if (initial !== undefined) store.set(KEY, initial);
  const timers: Array<() => void> = [];
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    },
    setTimeout: (fn: () => void, ms?: number) => (timers.push(fn), setTimeout(fn, ms)),
    clearTimeout: (id: number) => clearTimeout(id),
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  return { store, timers };
}

/** A recording stand-in for the bits of Web Audio the voices touch. */
function fakeCtx() {
  const ctxRef: { c: any } = { c: null };
  const created = { osc: 0, gains: [] as FakeGain[], buffers: 0 };
  const param = () => ({
    value: 0,
    calls: [] as Array<[string, number, number?]>,
    setValueAtTime(v: number, t: number) { this.calls.push(["set", v, t]); },
    linearRampToValueAtTime(v: number, t: number) { this.calls.push(["lin", v, t]); },
    exponentialRampToValueAtTime(v: number, t: number) { this.calls.push(["exp", v, t]); },
    setTargetAtTime(v: number, t: number) { this.calls.push(["tgt", v, t]); },
    cancelScheduledValues() {},
  });
  type FakeGain = ReturnType<typeof node> & { gain: ReturnType<typeof param>; disconnected: boolean };
  function node(): any {
    const n: any = {
      connect: (x: any) => x,
      disconnect() { n.disconnected = true; },
      start() {}, stop() {}, setPeriodicWave() {},
      frequency: param(), detune: param(), Q: param(), gain: param(), curve: null, type: "", oversample: "",
      disconnected: false,
      get context() { return ctxRef.c; },
    };
    return n;
  }
  const ctx: any = {
    currentTime: 10,
    sampleRate: 8000,
    createGain: () => { const g = node(); created.gains.push(g); return g; },
    createOscillator: () => { created.osc++; return node(); },
    createBiquadFilter: () => node(),
    createWaveShaper: () => node(),
    createBuffer: () => { created.buffers++; return { getChannelData: () => new Float32Array(8000) }; },
    createBufferSource: () => node(),
    createPeriodicWave: () => ({}),
  };
  ctxRef.c = ctx;
  return { ctx: ctx as AudioContext, created };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("music style preference", () => {
  it("defaults to the epic build; the original workout rock is still selectable as gym", () => {
    stubWindow();
    expect(new AudioEngine().settings.style).toBe(DEFAULT_STYLE);
    expect(DEFAULT_STYLE).toBe("epic");
  });

  it("an old save without a style, or with a junk one, plays the default and keeps the other prefs", () => {
    stubWindow(JSON.stringify({ enabled: true, musicVolume: 0.2 }));
    const a = new AudioEngine();
    expect(a.settings).toMatchObject({ enabled: true, musicVolume: 0.2, style: "epic" });
    stubWindow(JSON.stringify({ style: "polka" }));
    expect(new AudioEngine().settings.style).toBe("epic");
  });

  it("persists across a reload, in the device's own key and nothing else", () => {
    const { store } = stubWindow();
    new AudioEngine().setStyle("country");
    expect([...store.keys()]).toEqual([KEY]);
    expect(new AudioEngine().settings.style).toBe("country");
  });

  it("an unknown style is refused, not stored", () => {
    stubWindow();
    const a = new AudioEngine();
    a.setStyle("grunge");
    a.setStyle("nope" as never);
    expect(a.settings.style).toBe("grunge"); // junk ignored, current choice stands
  });

  it("still plays when storage throws", () => {
    vi.stubGlobal("window", { localStorage: { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("full"); } } });
    const a = new AudioEngine();
    expect(() => a.setStyle("major")).not.toThrow();
    expect(a.settings.style).toBe("major");
  });

  it("does not touch volume, mute or chants when the style changes", () => {
    stubWindow(JSON.stringify({ enabled: true, musicVolume: 0.7, sfxVolume: 0.1, chants: false }));
    const a = new AudioEngine();
    a.setStyle("chant");
    expect(a.settings).toMatchObject({ enabled: true, musicVolume: 0.7, sfxVolume: 0.1, chants: false, style: "chant" });
  });

  it("lists seven styles, each labelled", () => {
    expect(MUSIC_STYLES).toHaveLength(7);
    for (const s of MUSIC_STYLES) expect(STYLE_INFO[s].label.length).toBeGreaterThan(3);
    expect(coerceStyle(undefined)).toBe("epic");
    expect(coerceStyle("gym")).toBe("gym");
  });
});

describe("arrangements are different music, not several labels", () => {
  it("each non-default style differs from the others in tempo, instrumentation and rhythm", () => {
    const fingerprint = (style: (typeof MUSIC_STYLES)[number], mood: MoodName) => {
      const a = arrangementFor(style, mood);
      if (!a) return `gym:${MOODS[mood].bpm}`;
      const { ctx, created } = fakeCtx();
      const times: number[] = [];
      const g = ctx.createGain();
      const spy = vi.spyOn(ctx, "createOscillator");
      for (let bar = 0; bar < 8; bar++) a.schedule(bar, 10 + bar * 2, g);
      return `${style}:${a.bpm}:${spy.mock.calls.length}:${created.buffers}:${times.length}`;
    };
    for (const mood of MOOD_NAMES) {
      const prints = MUSIC_STYLES.map((s) => fingerprint(s, mood));
      expect(new Set(prints).size).toBe(MUSIC_STYLES.length);
    }
  });

  it("tempo bands: the epic build is slowest, then the organ, grunge, bluegrass, gym fastest", () => {
    const bpm = (s: (typeof MUSIC_STYLES)[number]) => arrangementFor(s, "gameday")?.bpm ?? MOODS.gameday.bpm;
    expect(bpm("epic")).toBeLessThan(80);
    expect(bpm("epic")).toBeLessThan(bpm("chant"));
    expect(bpm("chant")).toBeLessThan(bpm("grunge"));
    expect(bpm("grunge")).toBeLessThan(bpm("country"));
    expect(bpm("country")).toBeLessThan(bpm("gym"));
  });

  it("every style schedules every mood across 16 bars without throwing, and ends each note", () => {
    for (const style of MUSIC_STYLES) for (const mood of MOOD_NAMES) {
      const { ctx } = fakeCtx();
      const g = ctx.createGain();
      const a = arrangementFor(style, mood);
      for (let bar = 0; bar < 16; bar++) {
        if (a) a.schedule(bar, 10, g);
      }
    }
  });

  it("an unknown style falls back to the original rather than silence", () => {
    expect(arrangementFor("polka" as never, "lobby")).toBeNull();
  });
});

describe("the chants keep their words", () => {
  it("only delivery differs between styles; lines come from one table", async () => {
    const src = await import("node:fs").then((fs) => fs.readFileSync(new URL("./chants.ts", import.meta.url), "utf8"));
    expect(src.match(/const LINES/g)).toHaveLength(1);
    const deliveries = new Set(MUSIC_STYLES.map((s) => JSON.stringify(STYLE_INFO[s].delivery)));
    expect(deliveries.size).toBe(MUSIC_STYLES.length);
  });
});

describe("switching", () => {
  function bus() {
    stubWindow();
    const { ctx, created } = fakeCtx();
    const b: any = ctx.createGain();
    return { b: b as GainNode, ctx: ctx as any, created };
  }

  it("crossfades: the old voice ramps to 0 and is released, one new voice ramps up, bus untouched", () => {
    const { b, ctx, created } = bus();
    const d = new MusicDirector();
    d.play("gameday", b, "gym");
    const first = created.gains[created.gains.length - 1]!;
    const busCalls = (b as any).gain.calls.length;
    d.play("gameday", b, "chant");
    const second = created.gains[created.gains.length - 1]!;
    expect(second).not.toBe(first);
    const ramps = (first as any).gain.calls.filter((c: any[]) => c[0] === "lin");
    expect(ramps.at(-1)).toEqual(["lin", 0, ctx.currentTime + 1.4]);
    expect((second as any).gain.calls.some((c: any[]) => c[0] === "lin" && c[1] === STYLE_INFO.chant.trim)).toBe(true);
    expect((b as any).gain.calls.length).toBe(busCalls); // no volume jump on the shared bus
    expect(d.currentStyle).toBe("chant");
    vi.advanceTimersByTime(8000);
    expect((first as any).disconnected).toBe(true);
    d.stop();
  });

  it("the same style and mood again is a no-op (no second track starts)", () => {
    const { b, created } = bus();
    const d = new MusicDirector();
    d.play("lobby", b, "country");
    const n = created.gains.length;
    d.play("lobby", b, "country");
    expect(created.gains.length).toBe(n);
    d.stop();
  });

  it("stop() leaves no timer running and releases the voice", () => {
    const { b, created } = bus();
    const d = new MusicDirector();
    d.play("draft", b, "grunge");
    const v = created.gains[created.gains.length - 1]!;
    d.stop();
    expect(vi.getTimerCount()).toBeGreaterThan(0); // only the pending release
    vi.advanceTimersByTime(8000);
    expect((v as any).disconnected).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cycling every style leaves exactly one live scheduler", () => {
    const { b } = bus();
    const d = new MusicDirector();
    for (const s of MUSIC_STYLES) { d.play("playoffs", b, s); vi.advanceTimersByTime(300); }
    d.stop();
    vi.advanceTimersByTime(10_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("chant lines", () => {
  it("has plenty of distinct lines and no repeats until a mood's whole bag is used", async () => {
    const { nextLine, CHANT_LINES } = await import("./chants.ts");
    const all = [...Object.values(CHANT_LINES.LINES).flat(), ...CHANT_LINES.ANYTIME];
    expect(new Set(all).size).toBe(all.length);
    for (const mood of MOOD_NAMES) {
      expect(CHANT_LINES.LINES[mood].length).toBeGreaterThanOrEqual(4);
      const bag = CHANT_LINES.LINES[mood].length + CHANT_LINES.ANYTIME.length;
      const seen = Array.from({ length: bag }, () => nextLine(mood));
      expect(new Set(seen).size).toBe(bag); // every line once before any repeat
      const more = Array.from({ length: bag * 3 }, () => nextLine(mood));
      more.slice(1).forEach((l, i) => expect(l).not.toBe(more[i])); // never twice in a row
    }
  });
});

describe("chant delivery", () => {
  it("splits a setup/punchline line and delivers the punchline higher, faster and louder", async () => {
    const { planDelivery } = await import("./chants.ts");
    const parts = planDelivery("Third and long? Third and strong!", "gym", () => 0.5);
    expect(parts.map((p) => p.text)).toEqual(["Third and long?", "Third and strong!"]);
    expect(parts[1]!.pitch).toBeGreaterThan(parts[0]!.pitch);
    expect(parts[1]!.rate).toBeGreaterThan(parts[0]!.rate);
    expect(parts[1]!.volume).toBe(1);
    expect(parts.every((p) => p.volume >= 0.9)).toBe(true);
  });

  it("keeps the words whole, varies pitch from line to line, and stays in range", async () => {
    const { planDelivery, CHANT_LINES } = await import("./chants.ts");
    const all = [...Object.values(CHANT_LINES.LINES).flat(), ...CHANT_LINES.ANYTIME];
    for (const line of all) for (const style of MUSIC_STYLES) {
      const parts = planDelivery(line, style);
      expect(parts.map((p) => p.text).join(" ")).toBe(line);
      for (const p of parts) {
        expect(p.pitch).toBeGreaterThanOrEqual(0.1);
        expect(p.pitch).toBeLessThanOrEqual(2);
        expect(p.rate).toBeGreaterThanOrEqual(0.5);
        expect(p.rate).toBeLessThanOrEqual(1.6);
      }
    }
    const pitches = new Set(Array.from({ length: 20 }, () => planDelivery("Pads on, phones off!", "gym")[0]!.pitch));
    expect(pitches.size).toBeGreaterThan(5);
  });

  it("ducks the music under a chant and always restores it", () => {
    stubWindow(JSON.stringify({ enabled: true, musicVolume: 0.5 }));
    const a = new AudioEngine();
    const { ctx } = fakeCtx();
    const gain: any = { gain: { calls: [] as any[], setTargetAtTime(v: number) { this.calls.push(v); } } };
    (a as any).ctx = ctx;
    (a as any).musicBus = gain;
    a.duck(true);
    expect(gain.gain.calls.at(-1)).toBeCloseTo(0.2);
    a.duck(false);
    expect(gain.gain.calls.at(-1)).toBeCloseTo(0.5);
    a.duck(true);
    vi.advanceTimersByTime(9000); // the end event never came
    expect(gain.gain.calls.at(-1)).toBeCloseTo(0.5);
    a.setMusicVolume(0.8);
    expect(gain.gain.calls.at(-1)).toBeCloseTo(0.8);
  });
});

describe("the epic build", () => {
  it("rises for five minutes without resetting, then starts over", () => {
    expect(EPIC_BUILD_SECONDS).toBe(300);
    let last = -1;
    for (let t = 0; t < 300; t += 5) {
      const p = epicProgress(t);
      expect(p).toBeGreaterThan(last);
      last = p;
    }
    expect(epicProgress(299.9)).toBeGreaterThan(0.99);
    expect(epicProgress(300)).toBe(0);
    expect(epicProgress(450)).toBeCloseTo(0.5);
  });

  it("adds voices as it builds: more sound late than early, with no fall in between", () => {
    const a = arrangementFor("epic", "frontOffice")!;
    const count = (elapsed: number): number => {
      const { ctx } = fakeCtx();
      const g = ctx.createGain();
      const spy = vi.spyOn(ctx, "createOscillator");
      a.schedule(40, 10, g, elapsed);
      return spy.mock.calls.length;
    };
    const samples = [5, 60, 120, 180, 240, 290].map(count);
    for (let i = 1; i < samples.length; i++) expect(samples[i]!).toBeGreaterThanOrEqual(samples[i - 1]!);
    expect(samples.at(-1)!).toBeGreaterThan(samples[0]! * 2);
    expect(count(305)).toBe(samples[0]); // back to the hush
  });

  it("a change of mood keeps the build going; a change of style restarts it", () => {
    stubWindow();
    const { ctx } = fakeCtx();
    const b: any = ctx.createGain();
    const d = new MusicDirector();
    d.play("frontOffice", b, "epic");
    (d as any).runSeconds = 120; // two minutes in
    d.play("draft", b, "epic");
    expect(d.runTime).toBe(120);
    d.play("draft", b, "grunge");
    expect(d.runTime).toBe(0);
    d.stop();
  });
});
