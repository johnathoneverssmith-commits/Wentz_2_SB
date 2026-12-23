"""Replacement income for humans-only leagues too small for fantasy (4, 6, 8 teams). Analysis only.

Every option here is a PROPOSAL: none is approved and nothing is implemented. Futures are not modelled.
Run: python3 analysis/economy/replacement.py  ->  artifacts/economy/replacement.json
"""
import json
import math
import random
import statistics as st
from multiprocessing import Pool

import balance as b

SEED, REPS, SEASONS = 20261222, 600, 10
# teams: (weeks per betting window, index of the block ending at the trade deadline)
SIZES = {4: ([4, 5, 4, 5], 1), 6: ([7, 8], 0), 8: ([7, 7], 0)}
MIXES = {
    4: ["engaged", "skilled", "weak", "inactive"],
    6: ["casual", "engaged", "skilled", "weak", "hoarder", "inactive"],
    8: b.MIX8,
}
OPTIONS = {
    "none": {},
    "allowance_390": {"allowance_total": 390},
    "allowance_540": {"allowance_total": 540},     # about what a ten-team fantasy season adds (243 weekly + 54 placement)
    "results": {"own_results": True},
    "results_placement": {"own_results": True, "own_place": True},
}
EXTRA = {                                          # sensitivity, on the results-based option only
    "results|strength_sd0": {"own_results": True, "nfl_sd": 0.0, "nfl_edge": 0.0},
    "results|strength_sd7": {"own_results": True, "nfl_sd": 7.0},
    "results|event_boost": {"own_results": True, "event_boost": 1.9},    # measured +3 QB effect: an upper bound
    "results|betting": {"own_results": True, "betting": True},
    "allowance_540|betting": {"allowance_total": 540, "betting": True},
}


def league(p, kinds, r):
    rng = random.Random(f"{SEED}|{r}")
    users = [b.User(p, k, rng) for k in kinds]
    for u in users:     # HYPOTHETICAL franchise strength in points of margin, fixed for the league's life
        u.nfl = p.get("nfl_edge", 0.5) * u.a["edge"] + rng.gauss(0, p.get("nfl_sd", 4.0))
    stats = {}
    for s in range(SEASONS):
        b.season(p, users, rng, s, stats)
    return users, stats


def job(spec):
    name, over, kinds, weeks, dl = spec
    p = dict(b.BASE, blocks=weeks, deadline_block=dl, fantasy_off=True, **over)
    if name.startswith("benchmark"):
        p["fantasy_off"] = False
    per, ginis = {}, []
    for r in range(REPS):
        users, stats = league(p, kinds, r)
        ginis.append(b.gini([u.bal for u in users]))
        for k in set(kinds) | {"everyone"}:
            ks = sorted(set(kinds)) if k == "everyone" else [k]
            d = per.setdefault(k, {m: [] for m in ("tickets", "weekly", "place", "gross", "bet_net", "end")})
            for x in ks:
                n = kinds.count(x)
                d["end"] += stats[(x, "x_end_spendable")][-n:]
                # tickets after season 1, so the starting balance does not flatter the figure
                d["tickets"].append(st.mean(stats[(x, "tickets")][n:]))
                for m, key in (("weekly", "inc_weekly"), ("place", "inc_place"), ("gross", "x_gross"), ("bet_net", "bet_net")):
                    d[m].append(st.mean(stats[(x, key)]))
    out = {}
    for k, d in per.items():
        ends = sorted(d.pop("end"))
        out[k] = {m: round(st.mean(v), 2) for m, v in d.items()}
        out[k]["end_p10_p50_p90"] = [ends[int(f * (len(ends) - 1))] for f in (.1, .5, .9)]
        out[k]["tickets_se"] = round(st.stdev(d["tickets"]) / math.sqrt(len(d["tickets"])), 3)
    return name, {"gini_season10": round(st.mean(ginis), 3), "users": out}


def jobs():
    J = [("benchmark|10|all_engaged", {}, ["engaged"] * 10, [4, 5, 4, 5], 1),
         ("benchmark|10|mixed", {}, b.MIX10, [4, 5, 4, 5], 1)]
    for t, (weeks, dl) in SIZES.items():
        for mix, kinds in (("all_engaged", ["engaged"] * t), ("mixed", MIXES[t])):
            for name, over in {**OPTIONS, **EXTRA}.items():
                J.append((f"{name}|{t}|{mix}", over, kinds, weeks, dl))
    return J


if __name__ == "__main__":
    with Pool() as pool:
        res = dict(pool.map(job, jobs(), chunksize=1))
    doc = {"spec_sha": b.SPEC_SHA, "seed": SEED, "leagues": REPS, "seasons": SEASONS, "approved": False,
           "futures_modelled": False, "options": {**OPTIONS, **EXTRA}, "mixes": {str(k): v for k, v in MIXES.items()},
           "results": res}
    (b.ROOT / "artifacts" / "economy" / "replacement.json").write_text(json.dumps(doc, indent=1) + "\n")
    print(len(res), "scenarios")
