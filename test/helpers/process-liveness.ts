/**
 * Whether a process a cleanup test expects to be gone really is. Shared by the three cleanup tests
 * (online/test/local-launcher, test/verify-safety, e2e/specs/cleanup) so the rule is written once and tested once
 * (test/process-liveness.test.ts). Test support only: nothing here kills anything.
 *
 * kill(pid, 0) succeeds for a zombie (state Z): a killed process whose parent has not reaped it. Survivors of a group
 * kill are reparented to PID 1, which in a container may never reap, so a dead process can stay listed as defunct. A
 * zombie has exited, so it is not a survivor. Nothing else is counted as gone without proof:
 *   - gone:    kill(pid, 0) says ESRCH (or, on Linux, the pid vanished between the signal check and the /proc read);
 *   - exited:  /proc/<pid>/stat was read and parsed and the state is Z (zombie) or X/x (dead);
 *   - running: stat was read and parsed and the state is anything else;
 *   - unknown: the process still exists but its state cannot be established (permission or I/O error, malformed
 *              content, an unexpected signal error). That is treated as a survivor, with the reason as the diagnostic.
 * Off Linux there is no /proc, so the signal check is all there is (a live signal means running), as before.
 */
import { readFileSync } from "node:fs";

export type ProcessStatus =
  | { kind: "gone" }
  | { kind: "exited"; state: string }
  | { kind: "running"; state: string }
  | { kind: "unknown"; reason: string };

export type SignalProbe = "alive" | "gone" | { error: string };
export type StatRead = { ok: true; text: string } | { ok: false; code: string };
export interface Probes {
  platform: string;
  /** kill(pid, 0): "alive" (also for EPERM: it exists), "gone" (ESRCH), or an unexpected error code. */
  signal(pid: number): SignalProbe;
  readStat(pid: number): StatRead;
}

const STATES = new Set("RSDZTtXxKWPI".split(""));

/** The state letter of a /proc/<pid>/stat line, or null if it is malformed. The command name sits between the first "(" and the LAST ")", and may itself hold spaces and parentheses. */
export function parseStatState(text: string, pid: number): string | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  if (text.slice(0, open).trim() !== String(pid)) return null; // a different process, or garbage
  const m = /^ ([A-Za-z]) (-?\d+) /.exec(text.slice(close + 1));
  if (!m || !STATES.has(m[1]!)) return null;
  return m[1]!;
}

export const realProbes: Probes = {
  platform: process.platform,
  signal(pid) {
    try {
      process.kill(pid, 0);
      return "alive";
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "unknown";
      if (code === "ESRCH") return "gone";
      if (code === "EPERM") return "alive"; // it exists; we may not signal it
      return { error: code };
    }
  },
  readStat(pid) {
    try {
      return { ok: true, text: readFileSync(`/proc/${pid}/stat`, "utf8") };
    } catch (e) {
      return { ok: false, code: (e as NodeJS.ErrnoException).code ?? "unknown" };
    }
  },
};

export function processStatus(pid: number, probes: Probes = realProbes): ProcessStatus {
  const first = probes.signal(pid);
  if (first === "gone") return { kind: "gone" };
  if (typeof first === "object") return { kind: "unknown", reason: `kill(${pid}, 0) failed with ${first.error}` };
  if (probes.platform !== "linux") return { kind: "running", state: "?" };

  const read = probes.readStat(pid);
  if (read.ok) {
    const state = parseStatState(read.text, pid);
    if (state === null) return { kind: "unknown", reason: `malformed /proc/${pid}/stat` };
    return state === "Z" || state === "X" || state === "x" ? { kind: "exited", state } : { kind: "running", state };
  }
  // A missing entry is the disappearance race only if the process is now gone by the signal check as well.
  if (read.code === "ENOENT" || read.code === "ESRCH") {
    const again = probes.signal(pid);
    if (again === "gone") return { kind: "gone" };
    return { kind: "unknown", reason: `/proc/${pid}/stat is ${read.code} but the process still answers kill(${pid}, 0)` };
  }
  return { kind: "unknown", reason: `cannot read /proc/${pid}/stat (${read.code}) and the process still exists` };
}

/** True unless the process is proven gone or exited. Unknown counts as a survivor. */
export function isSurvivor(status: ProcessStatus): boolean {
  return status.kind === "running" || status.kind === "unknown";
}
export const alive = (pid: number, probes?: Probes): boolean => isSurvivor(processStatus(pid, probes));

export function describeStatus(pid: number, s: ProcessStatus = processStatus(pid)): string {
  return s.kind === "unknown" ? `pid ${pid}: state unknown (${s.reason})` : s.kind === "gone" ? `pid ${pid}: gone` : `pid ${pid}: ${s.kind} (state ${s.state})`;
}
