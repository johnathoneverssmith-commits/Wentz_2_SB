"""Smaller fantasy competitions: three placement mappings. Analysis only.

The owner approved only that small humans-only leagues MAY use fewer fantasy teams. No sizing rule and no smaller reward
table is approved; T, Q and E are proposals. The code supports only ten teams, so every F < 10 figure is fantasy FORCED ON.
Run: python3 analysis/economy/sizing.py  ->  artifacts/economy/sizing.json
"""
import json
import math
import random
import statistics as st
from fractions import Fraction
from multiprocessing import Pool

import balance as b

SEED, REPS, SEASONS = 20261222, 1000, 10
TABLE = b.BASE["place"]
TOTAL_AT_TEN = sum(TABLE)                  # 540, i.e. 54 per team


def map_truncate(f):
    return TABLE[:f]


def map_quantile(f):
    return [TABLE[10 * r // f] for r in range(f)]


def map_equal_area(f):
    """Average of the ten-place table over each 10/f slice; whole Credits by largest remainder; total exactly 54*f."""
    width = Fraction(10, f)
    exact = [sum(TABLE[i] * max(0, min(i + 1, (r + 1) * width) - max(i, r * width)) for i in range(10)) / width
             for r in range(f)]
    out = [math.floor(x) for x in exact]
    for r in sorted(range(f), key=lambda r: (-(exact[r] - out[r]), r))[: TOTAL_AT_TEN * f // 10 - sum(out)]:
        out[r] += 1
    return out


MAPPINGS = {"T": map_truncate, "Q": map_quantile, "E": map_equal_area}
# the designer's tables, so a transcription slip cannot pass silently
assert map_equal_area(4) == [142, 58, 14, 2] and map_equal_area(6) == [168, 80, 52, 16, 8, 0]
assert map_equal_area(8) == [184, 100, 70, 46, 18, 10, 4, 0]
assert map_quantile(4) == [200, 70, 20, 10] and map_quantile(6) == [200, 120, 70, 20, 10, 0]
assert map_quantile(8) == [200, 120, 70, 70, 20, 10, 10, 0]
assert all(m(10) == TABLE for m in MAPPINGS.values())

# (NFL teams, fantasy teams, weeks per betting window, deadline block)
LAYOUTS = {
    "T4": (4, 4, [4, 5, 4, 5], 1), "T6": (6, 6, [7, 8], 0), "T8": (8, 8, [7, 7], 0),
    "T10": (10, 10, [4, 5, 4, 5], 1), "T12": (12, 10, [11, 11], 0),
}
HUMANS = {4: [1, 2, 4], 6: [1, 3, 6], 8: [1, 4, 8], 10: [1, 2, 10]}
# HYPOTHETICAL behaviour of the h humans in a "realistic mix"
MIXES = {1: ["engaged"], 2: ["engaged", "weak"], 3: ["engaged", "skilled", "weak"],
         4: ["engaged", "skilled", "weak", "inactive"], 6: ["casual", "engaged", "skilled", "weak", "hoarder", "inactive"],
         8: b.MIX8, 10: b.MIX10}


def humans_for(layout):
    return [12] if layout == "T12" else HUMANS[LAYOUTS[layout][1]]


def job(spec):
    layout, mapping, h, betting = spec
    teams, f, weeks, dl = LAYOUTS[layout]
    kinds = MIXES[10] + ["no_fantasy"] * 2 if h == 12 else MIXES[h]
    p = dict(b.BASE, blocks=weeks, deadline_block=dl, fantasy_size=f, place=MAPPINGS[mapping](f), betting=betting)
    in_fantasy = [k for k in set(kinds) if k != "no_fantasy"]
    keys = ("weekly", "place", "gross", "issued_place", "end", "tickets", "over_1000")
    per = {m: [] for m in keys}
    eng = {m: [] for m in ("end", "tickets")}
    for r in range(REPS):
        rng = random.Random(f"{SEED}|{r}")
        users = [b.User(p, k, rng) for k in kinds]
        stats = {}
        for s in range(SEASONS):
            b.season(p, users, rng, s, stats)
        n = sum(kinds.count(k) for k in in_fantasy)

        def mean(key):
            return sum(st.mean(stats[(k, key)]) * kinds.count(k) for k in in_fantasy) / n

        per["weekly"].append(mean("inc_weekly"))
        per["place"].append(mean("inc_place"))
        per["gross"].append(mean("x_gross"))
        per["issued_place"].append(sum(sum(stats[(k, "inc_place")]) for k in in_fantasy) / SEASONS)
        gross = [g for k in in_fantasy for g in stats[(k, "x_gross")]]
        per["over_1000"].append(sum(g > 1000 for g in gross) / len(gross))
        ne = kinds.count("engaged")
        eng["end"] += stats[("engaged", "x_end_spendable")][-ne:]
        eng["tickets"].append(st.mean(stats[("engaged", "tickets")][ne:]))      # from season 2
    out = {}
    for m in ("weekly", "place", "gross", "issued_place", "over_1000"):
        out[m] = {"mean": round(st.mean(per[m]), 3), "se": round(st.stdev(per[m]) / math.sqrt(REPS), 3)}
    out["unissued_place"] = round(sum(p["place"]) - out["issued_place"]["mean"], 2)
    ends = sorted(eng["end"])
    out["engaged_end_p10_p50_p90"] = [ends[int(q * (len(ends) - 1))] for q in (.1, .5, .9)]
    out["engaged_tickets"] = {"mean": round(st.mean(eng["tickets"]), 3),
                              "se": round(st.stdev(eng["tickets"]) / math.sqrt(REPS), 4)}
    return f"{layout}|{mapping}|{h}h|{'betting' if betting else 'nobetting'}", out


def projections():
    """PROJECTION: equal-skill teams, ties ignored. Arithmetic from the rules, no simulation."""
    out = {}
    for layout, (teams, f, weeks, dl) in LAYOUTS.items():
        w = sum(weeks)
        for name, m in MAPPINGS.items():
            table = m(f)
            for h in ([10] if layout == "T12" else HUMANS[f]):
                weekly = w * ((b.BASE["win"] + b.BASE["loss"]) / 2 + b.BASE["high_score"] / f)
                place = sum(table) / f
                out[f"{layout}|{name}|{h}h"] = {
                    "table_total": sum(table), "issued_place": round(h * place, 1),
                    "unissued_place": round(sum(table) - h * place, 1), "place_per_human": round(place, 1),
                    "weekly_per_human": round(weekly, 1), "allowance": b.BASE["allowance_total"],
                    "total_per_human": round(weekly + place + b.BASE["allowance_total"], 1)}
    return out


if __name__ == "__main__":
    jobs = [(lay, m, h, bet) for lay in LAYOUTS for m in (MAPPINGS if LAYOUTS[lay][1] < 10 else ["T"])
            for h in humans_for(lay) for bet in (False, True)]
    with Pool() as pool:
        res = dict(pool.map(job, jobs, chunksize=1))
    doc = {"spec_sha": b.SPEC_SHA, "reference_sha": "885983914760e759eed81b4240fd79ec499517e3", "seed": SEED,
           "leagues": REPS, "seasons": SEASONS, "approved": "scope only", "futures_modelled": False,
           "tables": {f"{n}|F{f}": m(f) for n, m in MAPPINGS.items() for f in range(4, 11)}, "mixes": MIXES,
           "PROJECTION": projections(), "ACTUAL": res}
    (b.ROOT / "artifacts" / "economy" / "sizing.json").write_text(json.dumps(doc, indent=1) + "\n")
    print(len(res), "simulated scenarios")
