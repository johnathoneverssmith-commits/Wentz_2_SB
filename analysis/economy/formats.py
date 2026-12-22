"""Controlled comparison of league formats. Analysis only; uses balance.py and therefore the spec's numbers.

Every layout runs with the same seeds and separate random streams per purpose and week (common random numbers): a shorter
season sees exactly the first weeks of a longer one. Differences are paired by league; "se" is the standard error over leagues.
Futures are NOT modelled. Run: python3 analysis/economy/formats.py  ->  artifacts/economy/formats.json
"""
import json
import math
import random
import statistics as st
from multiprocessing import Pool

import balance as b

SEED, REPS, SEASONS = 20261222, 600, 10

# (weeks per betting window, index of the block ending at the trade deadline). seasonShapeFor() / segmentEndsFor().
REAL = {
    "18w4": ([4, 5, 4, 5], 1),     # NFL; humans-only 4 and 10 teams
    "15w2": ([7, 8], 0),           # humans-only 6 teams
    "14w2": ([7, 7], 0),           # humans-only 8
    "22w2": ([11, 11], 0),         # humans-only 12
}
CONTROL = {                        # counterfactual layouts: they exist in no league and isolate one factor
    "14w4": ([3, 4, 3, 4], 1),
    "18w2": ([9, 9], 0),
}
LAYOUTS = {**REAL, **CONTROL}
MIX = b.MIX10
METRICS = ["weekly", "weekly_per_week", "place", "allow", "relief", "gross", "after_recovery", "stakes", "bet_net",
           "peak_reserved", "spent", "tickets", "decay", "capped", "recovered", "end_spendable_s1", "end_spendable",
           "owed_end", "owed_end_s1", "recovered_s1"]
BEHAVIOUR = {                      # alternative behaviour assumptions, one at a time
    "as_is": ({}, MIX),
    "all_engaged": ({}, ["engaged"] * 10),
    "lineup_required": ({"lineup_required": True}, MIX),
    "no_skill_differences": ({"no_skill": True}, MIX),
    "eight_managers_mix": ({}, b.MIX8),
}


def one_league(p, kinds, r):
    """Per kind, per metric: the mean over this league's users and seasons."""
    def stream(*key):
        cache = stream.cache
        if key not in cache:
            cache[key] = random.Random(f"{SEED}|{r}|{stream.season}|{key}")
        return cache[key]
    setup = random.Random(f"{SEED}|{r}|users")
    users = [b.User(p, k, setup) for k in kinds]
    if p.get("no_skill"):
        for u in users:
            u.skill = 0.0
    for u in users:
        u.owed = p.get("inject_debt", 0)      # stress test only: a debt present when the first season starts
    stats = {}
    for s in range(SEASONS):
        stream.season, stream.cache = s, {}
        b.season(p, users, None, s, stats, stream)
    out = {}
    for k in sorted(set(kinds)) + ["everyone"]:
        ks = sorted(set(kinds)) if k == "everyone" else [k]
        n = {x: kinds.count(x) for x in ks}

        def avg(get):
            return sum(st.mean(get(x)) * n[x] for x in ks) / sum(n.values())

        v = {m: avg(lambda x, m=m: stats[(x, "inc_" + m)]) for m in ("weekly", "place", "allow", "relief")}
        for m in ("spent", "tickets", "bet_net", "capped", "owed_end"):
            v[m] = avg(lambda x, m=m: stats[(x, m)])
        for m in ("gross", "stakes", "peak_reserved", "weekly_per_week", "decay", "recovered"):
            v[m] = avg(lambda x, m=m: stats[(x, "x_" + m)])
        v["after_recovery"] = v["gross"] - v["recovered"]
        v["owed_end"] = avg(lambda x: stats[(x, "owed_end")][-n[x]:])
        v["end_spendable"] = avg(lambda x: stats[(x, "x_end_spendable")][-n[x]:])
        v["end_spendable_s1"] = avg(lambda x: stats[(x, "x_end_spendable")][:n[x]])
        v["owed_end_s1"] = avg(lambda x: stats[(x, "owed_end")][:n[x]])
        v["recovered_s1"] = avg(lambda x: stats[(x, "x_recovered")][:n[x]])
        v["_ends"] = [y for x in ks for y in stats[(x, "x_end_spendable")][-n[x]:]]     # individual users, last season
        out[k] = v
    return out


def job(spec):
    name, layout, over, kinds = spec
    weeks, dl = LAYOUTS[layout]
    p = dict(b.BASE, blocks=weeks, deadline_block=dl, **over)
    return name, [one_league(p, kinds, r) for r in range(REPS)]


def summary(rows, base=None):
    out = {}
    for k in rows[0]:
        out[k] = {}
        for m in METRICS:
            xs = [row[k][m] for row in rows]
            e = {"mean": round(st.mean(xs), 2), "p10": round(sorted(xs)[len(xs) // 10], 1), "p90": round(sorted(xs)[9 * len(xs) // 10], 1)}
            e["se"] = round(st.stdev(xs) / math.sqrt(len(xs)), 3)
            if base is not None:
                d = [x - y[k][m] for x, y in zip(xs, (row for row in base))]
                e["diff"], e["diff_se"] = round(st.mean(d), 2), round(st.stdev(d) / math.sqrt(len(d)), 3)
            out[k][m] = e
        users = sorted(y for row in rows for y in row[k]["_ends"])
        out[k]["user_end_spendable"] = {q: users[int(f * (len(users) - 1))] for q, f in (("p10", .1), ("p50", .5), ("p90", .9))}
    return out


def jobs():
    J = []
    settings = {"release1": {}, "betting": {"betting": True}, "betting_err7": {"betting": True, "sigma_cal": 0.07},
                "corrections": {"corr_rate": 0.10}, "betting_corrections": {"betting": True, "corr_rate": 0.10}}
    for s, over in settings.items():                      # A: same ten people, only the layout changes
        for lay in LAYOUTS:
            J.append((f"controlled|{s}|{lay}", lay, over, MIX))
    for lay in LAYOUTS:                                   # recovery: an injected 200 debt (stress test)
        J.append((f"controlled|debt200|{lay}", lay, {"inject_debt": 200}, MIX))
    for lay in ("18w4", "18w2"):                          # B: betting opportunities and settlement timing
        J.append((f"factor|picks6|{lay}", lay, {"betting": True, "picks": 3 if lay == "18w4" else 6}, MIX))
        for share in (0.0, 1.0):
            J.append((f"factor|late{int(share)}|{lay}", lay, {"betting": True, "w3_sees_b2": share}, MIX))
    for lay in ("18w4", "18w2", "14w4", "14w2"):          # C: ticket purchase opportunities
        J.append((f"factor|buy_first|{lay}", lay, {"buy_all_first": True}, MIX))
    for name, (over, kinds) in BEHAVIOUR.items():         # D: behaviour assumptions
        for lay in ("18w4", "14w2"):
            J.append((f"behaviour|{name}|{lay}", lay, over, kinds))
    for lay, humans in (("18w4", 1), ("18w4", 2), ("18w4", 4), ("18w4", 10), ("15w2", 6), ("14w2", 8), ("22w2", 12)):
        kinds = ["engaged"] * min(humans, 10) + ["no_fantasy"] * max(0, humans - 10)
        for s in ("release1", "betting"):                 # E: real formats with a human count they support
            J.append((f"real|{s}|{humans}h|{lay}", lay, settings[s], kinds))
    for lay, humans in (("18w4", 4), ("15w2", 6), ("14w2", 8)):     # F: no fantasy (leagues too small for a draft)
        for s in ("release1", "betting"):
            J.append((f"nofantasy|{s}|{humans}h|{lay}", lay, {**settings[s], "fantasy_off": True}, ["engaged"] * humans))
    return J


if __name__ == "__main__":
    J = jobs()
    with Pool() as pool:
        raw = dict(pool.map(job, J, chunksize=1))
    res = {}
    for name, lay, over, kinds in J:
        base = None
        group, setting, *rest = name.split("|")
        if group in ("controlled", "factor", "behaviour"):
            ref = f"{group}|{setting}|18w4"
            if ref in raw and ref != name and group != "factor":
                base = raw[ref]
            if group == "factor":
                ref = "controlled|" + ("release1" if setting == "buy_first" else "betting") + "|" + lay
                base = raw.get(ref)
        res[name] = summary(raw[name], base)
    doc = {"spec_sha": b.SPEC_SHA, "reference_sha": "885983914760e759eed81b4240fd79ec499517e3", "seed": SEED, "leagues": REPS,
           "seasons": SEASONS, "layouts": {k: {"weeks_per_window": v[0], "real": k in REAL} for k, v in LAYOUTS.items()},
           "mix": MIX, "futures_modelled": False, "results": res}
    (b.ROOT / "artifacts" / "economy" / "formats.json").write_text(json.dumps(doc, indent=1) + "\n")
    print(len(res), "scenarios")
