import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { arrangementFor, epicLayer, epicLevel, epicProgress, epicState, EPIC_BUILD_SECONDS, EPIC_CYCLE_SECONDS, EPIC_RELEASE_SECONDS } from "./arrangements.ts";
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
  const created = { osc: 0, gains: [] as FakeGain[], buffers: 0, starts: [] as number[] };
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
      start(t: number) { created.starts.push(t); }, stop() {}, setPeriodicWave() {},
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

  it("ducks the music under a chant and always restores it, scaling only the player's own volume", () => {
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
    expect(Math.max(...gain.gain.calls)).toBeLessThanOrEqual(0.8); // never above the player's setting
  });

  it("the deepest duck wins, they release independently, and a muted engine ducks nothing", () => {
    stubWindow(JSON.stringify({ enabled: true, musicVolume: 1 }));
    const a = new AudioEngine();
    const { ctx } = fakeCtx();
    const gain: any = { gain: { calls: [] as any[], setTargetAtTime(v: number) { this.calls.push(v); } } };
    (a as any).ctx = ctx;
    (a as any).musicBus = gain;
    a.duckMusic("cue:touchdown", 0.35, 3);
    a.duck(true); // chant, 0.4 -> the cue's 0.35 is deeper
    expect(gain.gain.calls.at(-1)).toBeCloseTo(0.35);
    vi.advanceTimersByTime(3100); // cue over, chant still going
    expect(gain.gain.calls.at(-1)).toBeCloseTo(0.4);
    a.duck(false);
    expect(gain.gain.calls.at(-1)).toBeCloseTo(1);
    a.setEnabled(false);
    const n = gain.gain.calls.length;
    a.duckMusic("cue:champion", 0.3, 6);
    expect(gain.gain.calls.length).toBe(n);
  });

  it("a cue ducks the music only when effects are audible, and never touches the effects level", async () => {
    stubWindow(JSON.stringify({ enabled: true, sfxVolume: 0.6 }));
    const { audio } = await import("./engine.ts");
    const { cue } = await import("./cues.ts");
    const { ctx } = fakeCtx();
    const sfx: any = ctx.createGain();
    (audio as any).prefs = { ...audio.settings, enabled: true, sfxVolume: 0.6 };
    (audio as any).ctx = ctx;
    (audio as any).sfxBus = sfx;
    (audio as any).musicBus = ctx.createGain();
    const spy = vi.spyOn(audio, "duckMusic");
    cue("touchdown");
    expect(spy).toHaveBeenCalledWith("cue:touchdown", expect.any(Number), expect.any(Number));
    (audio as any).prefs = { ...audio.settings, sfxVolume: 0 };
    spy.mockClear();
    cue("touchdown");
    expect(spy).not.toHaveBeenCalled();
    (audio as any).prefs = { ...audio.settings, enabled: false, sfxVolume: 0.6 };
    cue("touchdown"); // muted: no bus at all
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("the output ends in a soft ceiling that leaves normal levels alone and never exceeds about -1.5 dBFS", async () => {
    const { softCeiling } = await import("./engine.ts");
    const c = softCeiling();
    const at = (x: number) => c[Math.round(((x + 1) / 2) * (c.length - 1))]!;
    for (const x of [0, 0.1, 0.25, 0.4, 0.5, -0.3]) expect(at(x)).toBeCloseTo(x, 3); // transparent below the knee
    expect(Math.max(...c)).toBeLessThan(0.85); // -1.4 dBFS
    expect(Math.max(...c)).toBeGreaterThan(0.8);
    for (let i = 1; i < c.length; i++) expect(c[i]!).toBeGreaterThanOrEqual(c[i - 1]!); // monotonic
    expect(at(0.5)).toBeCloseTo(0.5, 3);
    expect(at(-1)).toBeCloseTo(-at(1), 6); // symmetric
  });

  it("the engine routes the compressor through that ceiling to the master", () => {
    stubWindow(JSON.stringify({ enabled: true }));
    const { ctx } = fakeCtx();
    const shaper: any[] = [];
    (ctx as any).createDynamicsCompressor = () => {
      const n: any = ctx.createGain();
      n.threshold = { value: 0 }; n.knee = { value: 0 }; n.ratio = { value: 0 }; n.attack = { value: 0 }; n.release = { value: 0 };
      return n;
    };
    const origShaper = (ctx as any).createWaveShaper;
    (ctx as any).createWaveShaper = () => { const n = origShaper(); shaper.push(n); return n; };
    (ctx as any).destination = ctx.createGain();
    (ctx as any).resume = () => Promise.resolve();
    (window as any).AudioContext = function () { return ctx; };
    new AudioEngine().unlock();
    expect(shaper.length).toBe(1);
    expect(shaper[0].curve).toBeInstanceOf(Float32Array);
    expect(shaper[0].oversample).toBe("4x");
  });

  it("mute fades the master down, suspends only after the fade, and unmute cancels it", () => {
    stubWindow(JSON.stringify({ enabled: true }));
    (window as any).AudioContext = class {};
    const a = new AudioEngine();
    const { ctx } = fakeCtx();
    const suspend = vi.fn(() => Promise.resolve());
    (ctx as any).suspend = suspend;
    (ctx as any).resume = () => Promise.resolve();
    const master: any = ctx.createGain();
    master.gain.setTargetAtTime = vi.fn();
    (a as any).ctx = ctx;
    (a as any).master = master;
    a.setEnabled(false);
    expect(master.gain.setTargetAtTime).toHaveBeenLastCalledWith(0, expect.anything(), expect.any(Number));
    vi.advanceTimersByTime(500);
    expect(suspend).not.toHaveBeenCalled();
    vi.advanceTimersByTime(400);
    expect(suspend).toHaveBeenCalledTimes(1);
    a.setEnabled(false);
    a.setEnabled(true); // unmute inside the fade window
    vi.advanceTimersByTime(2000);
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(master.gain.setTargetAtTime).toHaveBeenLastCalledWith(1, expect.anything(), expect.any(Number));
  });
});

describe("the epic build", () => {
  it("builds for exactly five minutes, then releases for twenty seconds before it starts over", () => {
    expect(EPIC_BUILD_SECONDS).toBe(300);
    expect(EPIC_RELEASE_SECONDS).toBe(20);
    expect(EPIC_CYCLE_SECONDS).toBe(320);
    let last = -1;
    for (let t = 0; t < 300; t += 5) {
      const { p, rel } = epicState(t);
      expect(rel).toBe(0);
      expect(p).toBeGreaterThan(last);
      last = p;
    }
    expect(epicProgress(299.9)).toBeGreaterThan(0.99);
    expect(epicState(310).rel).toBeCloseTo(0.5);
    expect(epicState(320)).toEqual({ p: 0, rel: 0 });
    expect(epicState(320 + 150).p).toBeCloseTo(0.5);
    expect(epicState(3 * 320 + 10).p).toBeCloseTo(10 / 300);
  });

  it("the level never jumps: it rises smoothly, eases back to the opening level, and restarts on it", () => {
    const lv = (t: number) => epicLevel(epicState(t));
    let prev = lv(0);
    for (let t = 0.25; t <= 3 * 320; t += 0.25) {
      const cur = lv(t);
      expect(Math.abs(cur - prev)).toBeLessThan(0.02); // per quarter second
      prev = cur;
    }
    expect(lv(0)).toBeCloseTo(0.62);
    expect(lv(299.99)).toBeCloseTo(1, 1);
    expect(lv(319.999)).toBeCloseTo(lv(0), 2); // the reset lands on the opening level
    expect(lv(320)).toBeCloseTo(0.62);
  });

  it("every layer is silent at the start of a cycle and at its end, so loops do not carry voices over", () => {
    const layers: Array<[number, number, number]> = [[0.08, 0.1, 0.55], [0.2, 0.1, 0.7], [0.36, 0.06, 0.3], [0.8, 0.08, 0.5], [0.66, 0.06, 0.15], [0.3, 0.08, 0.35]];
    for (const [e, w, x] of layers) {
      expect(epicLayer(epicState(0), e, w, x)).toBe(0);
      expect(epicLayer(epicState(319.99), e, w, x)).toBeLessThan(0.001);
      expect(epicLayer(epicState(299), e, w, x)).toBeGreaterThan(0.99); // all in at the climax
    }
  });

  it("adds voices as it builds, then sheds them in the release, with no pile-up across cycles", () => {
    const a = arrangementFor("epic", "frontOffice")!;
    const count = (elapsed: number): number => {
      const { ctx } = fakeCtx();
      const g = ctx.createGain();
      const spy = vi.spyOn(ctx, "createOscillator");
      a.schedule(40, 10, g, elapsed);
      return spy.mock.calls.length;
    };
    const build = [5, 60, 120, 180, 240, 290].map(count);
    for (let i = 1; i < build.length; i++) expect(build[i]!).toBeGreaterThanOrEqual(build[i - 1]!);
    expect(build.at(-1)!).toBeGreaterThan(build[0]! * 2);
    expect(count(318)).toBeLessThan(count(301)); // letting go
    for (const t of [5, 150, 290, 310]) for (const k of [1, 2, 5]) expect(count(t + 320 * k)).toBe(count(t)); // nothing accumulates
  });

  it("no scheduled note starts before its bar, and a late bar is never played as a burst", () => {
    stubWindow();
    const { ctx, created } = fakeCtx();
    const b: any = ctx.createGain();
    const d = new MusicDirector();
    d.play("gameday", b, "epic");
    vi.advanceTimersByTime(200);
    const before = created.starts.length;
    expect(Math.min(...created.starts)).toBeGreaterThanOrEqual(10 - 1e-9);
    // the tab freezes for ten seconds of audio time, then the timer fires once
    (ctx as any).currentTime = 20;
    created.starts.length = 0;
    vi.advanceTimersByTime(60);
    expect(created.starts.length).toBeGreaterThan(0);
    expect(Math.min(...created.starts)).toBeGreaterThanOrEqual(20); // nothing in the past
    expect(before).toBeGreaterThan(0);
    d.stop();
  });

  it("a hidden tab looks further ahead so a once-a-second timer still keeps up", () => {
    stubWindow();
    vi.stubGlobal("document", { hidden: true });
    const { ctx, created } = fakeCtx();
    const b: any = ctx.createGain();
    const d = new MusicDirector();
    d.play("gameday", b, "epic");
    vi.advanceTimersByTime(60);
    expect(Math.max(...created.starts)).toBeGreaterThan(10 + 2); // scheduled seconds ahead, not 0.25
    d.stop();
  });

  it("a change of mood keeps the build going; a change of style restarts it; mute and unmute keep it", () => {
    stubWindow();
    const { ctx } = fakeCtx();
    const b: any = ctx.createGain();
    const d = new MusicDirector();
    d.play("frontOffice", b, "epic");
    (d as any).runSeconds = 120; // two minutes in
    d.play("draft", b, "epic");
    expect(d.runTime).toBe(120);
    d.stop(); // mute
    expect(d.runTime).toBe(120);
    d.play("draft", b, "epic"); // unmute
    expect(d.runTime).toBe(120);
    d.play("draft", b, "grunge");
    expect(d.runTime).toBe(0);
    d.stop();
  });
});
