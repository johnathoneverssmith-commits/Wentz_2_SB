import { spawn } from "node:child_process";

import { describe, expect, it } from "vitest";

import { alive, describeStatus, parseStatState, processStatus, type Probes, type StatRead } from "../scripts/process-liveness.js";

// The cleanup tests use this to prove a killed tree is gone. It must never call a process "gone" it has not
// proven gone: zombies (Z) and dead (X/x) are exited; ESRCH is gone; everything else that still exists survives.

const PID = 4242;
const stat = (state: string, comm = "node") => `${PID} (${comm}) ${state} 1 ${PID} ${PID} 0 -1 4194304 100 0 0 0 0 0 0 0 20 0 1 0 12345 1000000 100 18446744073709551615`;

/** A scripted probe set: each call to signal/readStat takes the next scripted answer (the last one repeats). */
function probes(o: { platform?: string; signal: Array<"alive" | "gone" | { error: string }>; read?: StatRead[] }): Probes & { reads: number } {
  let s = 0;
  let r = 0;
  const p = {
    platform: o.platform ?? "linux",
    reads: 0,
    signal: () => o.signal[Math.min(s++, o.signal.length - 1)]!,
    readStat: () => {
      p.reads++;
      return (o.read ?? [{ ok: false, code: "ENOENT" } as StatRead])[Math.min(r++, (o.read ?? [1]).length - 1)]!;
    },
  };
  return p;
}

describe("process liveness (the cleanup tests' survivor check)", () => {
  it("a live process is a survivor", () => {
    expect(processStatus(PID, probes({ signal: ["alive"], read: [{ ok: true, text: stat("S") }] }))).toEqual({ kind: "running", state: "S" });
    expect(alive(PID, probes({ signal: ["alive"], read: [{ ok: true, text: stat("R") }] }))).toBe(true);
    expect(alive(PID, probes({ signal: ["alive"], read: [{ ok: true, text: stat("T") }] }))).toBe(true); // stopped is not gone
  });

  it("a real live process, then a real killed one", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(function(){},1000)"], { stdio: "ignore" });
    const pid = child.pid!;
    try {
      expect(alive(pid)).toBe(true);
      expect(processStatus(pid).kind).toBe("running");
    } finally {
      child.kill("SIGKILL");
    }
    await new Promise((res) => child.once("exit", res));
    await new Promise((res) => setTimeout(res, 50));
    expect(alive(pid)).toBe(false); // reaped by node: ESRCH
  });

  it("a zombie or dead state counts as exited, not as a survivor", () => {
    for (const state of ["Z", "X", "x"]) {
      const s = processStatus(PID, probes({ signal: ["alive"], read: [{ ok: true, text: stat(state) }] }));
      expect(s).toEqual({ kind: "exited", state });
      expect(alive(PID, probes({ signal: ["alive"], read: [{ ok: true, text: stat(state) }] }))).toBe(false);
    }
  });

  it("ESRCH from the existence check means gone", () => {
    const p = probes({ signal: ["gone"] });
    expect(processStatus(PID, p)).toEqual({ kind: "gone" });
    expect(p.reads).toBe(0);
  });

  it("disappearing between the signal check and the /proc read is gone, but only if the second signal check agrees", () => {
    expect(processStatus(PID, probes({ signal: ["alive", "gone"], read: [{ ok: false, code: "ENOENT" }] }))).toEqual({ kind: "gone" });
    expect(processStatus(PID, probes({ signal: ["alive", "gone"], read: [{ ok: false, code: "ESRCH" }] }))).toEqual({ kind: "gone" });
    // /proc says no such entry, yet the process still answers: not proven gone, so it survives
    const s = processStatus(PID, probes({ signal: ["alive", "alive"], read: [{ ok: false, code: "ENOENT" }] }));
    expect(s.kind).toBe("unknown");
    expect(alive(PID, probes({ signal: ["alive", "alive"], read: [{ ok: false, code: "ENOENT" }] }))).toBe(true);
  });

  it("a permission or I/O error while the process is still present is a survivor with a diagnostic", () => {
    for (const code of ["EACCES", "EPERM", "EIO", "EMFILE", "unknown"]) {
      const p = probes({ signal: ["alive", "alive"], read: [{ ok: false, code }] });
      const s = processStatus(PID, p);
      expect(s.kind, code).toBe("unknown");
      expect(describeStatus(PID, s)).toContain(code);
      expect(alive(PID, probes({ signal: ["alive", "alive"], read: [{ ok: false, code }] })), code).toBe(true);
    }
  });

  it("a signal error that is not ESRCH is a survivor with a diagnostic; EPERM means it exists", () => {
    expect(processStatus(PID, probes({ signal: [{ error: "EINVAL" }] })).kind).toBe("unknown");
    expect(alive(PID, probes({ signal: [{ error: "EINVAL" }] }))).toBe(true);
    expect(processStatus(PID, probes({ signal: ["alive"], read: [{ ok: true, text: stat("S") }] })).kind).toBe("running");
  });

  it("malformed /proc stat content is a survivor, never a clean exit", () => {
    const bad = ["", "garbage", `${PID} (node)`, `${PID} (node) `, `${PID} (node) Q 1 2`, `${PID} node S 1 2 3`, `999 (node) Z 1 2 3`, `${PID} (node) Z`, `(node) Z 1 2`];
    for (const text of bad) {
      expect(parseStatState(text, PID), JSON.stringify(text)).toBeNull();
      const p = probes({ signal: ["alive"], read: [{ ok: true, text }] });
      expect(processStatus(PID, p).kind, JSON.stringify(text)).toBe("unknown");
      expect(alive(PID, probes({ signal: ["alive"], read: [{ ok: true, text }] })), JSON.stringify(text)).toBe(true);
    }
  });

  it("parses the state when the command name has spaces or parentheses", () => {
    for (const comm of ["my prog", "a) Z 1 (b", "x (y) z", ") S ", "(", "))"]) {
      expect(parseStatState(stat("R", comm), PID), comm).toBe("R");
      expect(parseStatState(stat("Z", comm), PID), comm).toBe("Z");
    }
    // the old parse took the text after the last ")" from the first space: a command that looks like a state must not fool it
    expect(parseStatState(stat("S", "evil) Z 1 (x"), PID)).toBe("S");
  });

  it("off Linux the signal check is all there is, as before", () => {
    expect(processStatus(PID, probes({ platform: "darwin", signal: ["alive"] }))).toEqual({ kind: "running", state: "?" });
    expect(alive(PID, probes({ platform: "win32", signal: ["alive"] }))).toBe(true);
    expect(alive(PID, probes({ platform: "darwin", signal: ["gone"] }))).toBe(false);
    const p = probes({ platform: "darwin", signal: ["alive"] });
    processStatus(PID, p);
    expect(p.reads).toBe(0); // never reads /proc off Linux
  });
});
