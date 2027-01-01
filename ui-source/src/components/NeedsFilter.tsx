import { needFilter } from "@/components/ListFilter";
import { POSITION_GROUPS, POSITION_MINIMUMS, POSITION_TO_GROUP, type Player, type Position } from "@/domain";

import "./needs-filter.css";

/**
 * The draft board's position filter as a row of needs: "QB 0/2" is what the roster has and the fewest it can play
 * with, and pressing it shows only those players. The same counts the Team Needs tab gives, where the picking is done.
 */
export function NeedsFilter({ roster, positions, value, onChange }: {
  roster: readonly Player[];
  /** the positions on the board: a group nobody is left in cannot be filtered to */
  positions: readonly string[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="needsfilter" role="group" aria-label="Filter by need: the players you have, and the fewest a roster needs">
      <button type="button" aria-pressed={value === "ALL"} onClick={() => onChange("ALL")}>
        All
      </button>
      {POSITION_GROUPS.map((g) => {
        const have = roster.filter((p) => POSITION_TO_GROUP[p.position] === g).length;
        const min = POSITION_MINIMUMS[g] ?? 1;
        const members = (Object.keys(POSITION_TO_GROUP) as Position[]).filter((p) => POSITION_TO_GROUP[p] === g);
        const filter = needFilter(members, positions);
        return (
          <button
            key={g}
            type="button"
            className={have < min ? "short" : undefined}
            aria-label={`${g}: ${have} of ${min}${have < min ? ", short" : ""}`}
            aria-pressed={filter !== null && value === filter}
            disabled={filter === null}
            onClick={() => onChange(value === filter ? "ALL" : filter!)}
          >
            {g}{" "}
            <span>
              {have}/{min}
            </span>
          </button>
        );
      })}
    </div>
  );
}
