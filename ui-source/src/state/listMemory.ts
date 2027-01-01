/**
 * Remembering where a GM was in a list.
 *
 * A GM who has filtered free agents to "punters", sorted by value and opened a
 * profile should find that exactly as they left it when they close the
 * profile, press Back, or come back from another screen. This is deliberately
 * small: one session-scoped key per list, plain JSON, validated on the way in.
 *
 * Scope = league (online league id, or the local league's seed) + team + a
 * caller-supplied `generation` (the season and stage/draft the list belongs
 * to, so next year's draft or a different stage starts clean) + the list's
 * own id. It is `sessionStorage`, like the results screen's scroll memory:
 * it dies with the tab and never reaches a save file or the server.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { onlineSession } from "./online.ts";

const PREFIX = "list-memory:v1:";
const memory = new Map<string, string>(); // fallback when sessionStorage is blocked

export interface ScopeInput {
  seed?: number | undefined;
  team?: string | undefined;
  generation?: string | number | undefined;
  list: string;
}

/** The key a list's memory lives under. Pure, so tests can pin the scoping. */
export function listScope(i: ScopeInput): string {
  const league = onlineSession()?.leagueId ?? `local-${i.seed ?? 0}`;
  return `${league}|${i.team ?? "-"}|${i.generation ?? "-"}|${i.list}`;
}

export function recallList(scope: string): unknown {
  if (!scope) return undefined;
  let raw: string | null | undefined;
  try {
    raw = window.sessionStorage.getItem(PREFIX + scope);
  } catch {
    raw = undefined;
  }
  raw ??= memory.get(scope) ?? null;
  if (raw == null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function rememberList(scope: string, value: unknown): void {
  if (!scope) return;
  const raw = JSON.stringify(value);
  memory.set(scope, raw);
  try {
    window.sessionStorage.setItem(PREFIX + scope, raw);
  } catch {
    /* blocked or full: the in-memory copy still serves this tab */
  }
}

/** Forget a list (tests, and "Clear filters" keep working through the state itself). */
export function forgetList(scope: string): void {
  if (!scope) return;
  memory.delete(scope);
  try {
    window.sessionStorage.removeItem(PREFIX + scope);
  } catch {
    /* nothing to forget */
  }
}

/**
 * Merge what was remembered over the defaults, key by key, keeping only values
 * of the same type as the default and (for strings) that `allowed` accepts.
 * A shortened list or a renamed option therefore falls back instead of
 * leaving the screen on a filter that matches nothing it offers.
 */
export function restore<T extends Record<string, string | number | boolean>>(
  saved: unknown,
  defaults: T,
  allowed?: { [K in keyof T]?: (v: T[K]) => boolean },
): T {
  if (!saved || typeof saved !== "object") return defaults;
  const out = { ...defaults };
  for (const k of Object.keys(defaults) as (keyof T)[]) {
    const v = (saved as Record<string, unknown>)[k as string];
    if (typeof v !== typeof defaults[k]) continue;
    if (typeof v === "number" && !Number.isFinite(v)) continue;
    if (allowed?.[k] && !allowed[k]!(v as T[typeof k])) continue;
    out[k] = v as T[typeof k];
  }
  return out;
}

/**
 * Component state that survives leaving the screen and coming back. `scope`
 * changing (another league, team, or a new draft) loads that scope's memory
 * instead of carrying this one's over. An empty scope remembers nothing.
 */
export function useListMemory<T extends Record<string, string | number | boolean>>(
  scope: string,
  defaults: T,
  allowed?: { [K in keyof T]?: (v: T[K]) => boolean },
): [T, (patch: Partial<T>) => void, () => void] {
  const defaultsRef = useRef(defaults);
  defaultsRef.current = defaults;
  const allowedRef = useRef(allowed);
  allowedRef.current = allowed;
  const [state, setState] = useState<{ scope: string; value: T }>(() => ({
    scope,
    value: restore(recallList(scope), defaults, allowed),
  }));
  // Another scope: swap to its memory during render, never one render late.
  let current = state;
  if (state.scope !== scope) {
    current = { scope, value: restore(recallList(scope), defaults, allowed) };
    setState(current);
  }
  const update = useCallback(
    (patch: Partial<T>) => {
      setState((prev) => {
        const value = { ...prev.value, ...patch };
        rememberList(prev.scope, value);
        return { scope: prev.scope, value };
      });
    },
    [],
  );
  const reset = useCallback(() => {
    setState((prev) => {
      forgetList(prev.scope);
      return { scope: prev.scope, value: defaultsRef.current };
    });
  }, []);
  return [current.value, update, reset];
}

/** A scroll offset saved under a scope. */
const scrolls = new Map<string, number>();

/**
 * Put the page back where the GM left it. Saves on scroll and on unmount;
 * restores once `ready` (the list has rows to scroll to), clamped to what the
 * page can now reach, so a shortened list lands at its end instead of past it.
 */
export function useScrollMemory(scope: string, ready: boolean): void {
  const restoredFor = useRef<string | null>(null);
  useEffect(() => {
    const save = () => scrolls.set(scope, window.scrollY);
    window.addEventListener("scroll", save, { passive: true });
    return () => {
      window.removeEventListener("scroll", save);
    };
  }, [scope]);
  useLayoutEffect(() => {
    if (!ready || restoredFor.current === scope) return;
    restoredFor.current = scope;
    const y = scrolls.get(scope);
    if (!y) return;
    const max = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    window.scrollTo(0, Math.min(y, max));
  }, [scope, ready]);
}

/** Test hook: forget every scroll offset. */
export function clearScrollMemory(): void {
  scrolls.clear();
}

/** History entries (by router key) whose profile this page lifetime opened itself. */
const openedHere = new Set<string>();

/** The league a profile belongs to: an online league's id, else the local league's seed. */
export function profileLeague(seed: number | undefined): string {
  return onlineSession()?.leagueId ?? `local-${seed ?? 0}`;
}

/**
 * The open player profile, kept in the router's history entry so the browser's
 * Back button closes the profile (rather than leaving the screen) and Forward
 * reopens it. Opening pushes one entry; closing from the dialog's own button
 * goes back one so the stack does not grow — but only for an entry this page
 * pushed itself (after a reload there is no knowing what is behind it, so it
 * is cleared in place instead).
 *
 * The entry is stamped with the league it was opened in, and only reads back
 * in that league: an old entry can never open another league's player who
 * happens to share an id.
 */
export function useProfileRoute(league: string): { id: string | null; open: (id: string) => void; close: () => void } {
  const loc = useLocation();
  const nav = useNavigate();
  const st = (loc.state ?? {}) as { profile?: string; profileLeague?: string };
  const id = typeof st.profile === "string" && st.profileLeague === league ? st.profile : null;
  const open = useCallback(
    (next: string) => {
      // the key of the entry about to be pushed is not known yet: remember the intent,
      // and claim the entry once the router has made it
      pendingOpen = true;
      nav(loc, { state: { ...st, profile: next, profileLeague: league } });
    },
    [nav, loc, st, league],
  );
  useEffect(() => {
    if (pendingOpen && id) {
      openedHere.add(loc.key);
      pendingOpen = false;
    }
  }, [id, loc.key]);
  const close = useCallback(() => {
    if (openedHere.has(loc.key)) {
      nav(-1);
    } else {
      const { profile: _p, profileLeague: _l, ...rest } = st;
      nav(loc, { replace: true, state: rest });
    }
  }, [nav, loc, st]);
  return { id, open, close };
}
let pendingOpen = false;
