import { useMemo } from "react";

import type { GameResult } from "@/domain";
import { whatItChanged } from "@/state/race";
import { useStore } from "@/state/store";

/**
 * "What it changed": the record, the place, the race and the injuries a regular-season week left behind. The caller
 * passes only games this GM has seen, and renders it only once their own result is out.
 */
export function WhatItChanged({ code, seen, week }: { code: string; seen: readonly GameResult[]; week: number }) {
  const teams = useStore((s) => s.teams);
  const schedule = useStore((s) => s.schedule);
  const config = useStore((s) => s.config);
  const changes = useMemo(
    () => whatItChanged({ teams, schedule, config, games: [] }, code, seen, week),
    [teams, schedule, config, code, seen, week],
  );
  if (changes.length === 0) return null;
  return (
    <section className="gdy-section gdy-changed" aria-labelledby="what-it-changed">
      <h2 id="what-it-changed">What it changed</h2>
      <ul>
        {changes.map((c) => (
          <li key={c.key}>{c.text}</li>
        ))}
      </ul>
    </section>
  );
}
