"""Multi-season economy balance model (analysis only; touches no wallet or event code).

Source of truth: docs/points_economy_design.md and docs/points_economy_model.py at SPEC_SHA. The numbers are read from the
committed model's parameter block with `ast` (nothing from that file is executed). Behaviour, skill, calibration error and
correction rates are this model's own HYPOTHETICAL scenario inputs, not owner values.

    python3 analysis/economy/balance.py            # full run -> artifacts/economy/results.json (about 10 min on 4 cores)
    python3 analysis/economy/balance.py --quick    # smoke run, not for reporting
"""
import ast
import json
import math
import random
import statistics as st
import subprocess
import sys
from multiprocessing import Pool
from pathlib import Path

SPEC_SHA = "a4518e3097718b69b7fd4504808587dd75a8031c"
ROOT = Path(__file__).resolve().parents[2]


def spec_params():
    src = subprocess.check_output(["git", "-C", str(ROOT), "show", f"{SPEC_SHA}:docs/points_economy_model.py"], text=True)
    for node in ast.parse(src).body:
        if isinstance(node, ast.Assign) and getattr(node.targets[0], "id", "") == "P":
            return {k.arg: ast.literal_eval(k.value) for k in node.value.keywords}
    raise SystemExit("spec model has no parameter block")


APPROVED = {"allowance_total", "win", "tie", "loss", "high_score", "place"}   # approved for modelling/playtesting only

BASE = spec_params()
BASE.update(
    nfl_weeks=[4, 5, 4, 5],   # weeks per block, windows.ts
    ho_weeks=[7, 7],          # 8-team humans-only: 14 weeks, deadline 7 (seasonShapeFor). 4 and 10 teams use the NFL 18/9 shape
    w3_sees_b2=0.5,           # HYPOTHETICAL share of W3 turns taken after the deadline-stage checkpoint
    score_sd=22.0,            # HYPOTHETICAL weekly fantasy team score noise (points)
    autopilot_gap=0.0,        # HYPOTHETICAL skill of autopilot/AI lineups; active humans are measured against it
    sigma_cal=0.0,            # HYPOTHETICAL sd of (true - quoted) probability per offering
    betting=False,            # release 1 ships without betting
    lineup_required=False,    # NOT approved either way
    allowance_to_inactive=True,  # NOT approved either way
    corr_rate=0.0,            # HYPOTHETICAL chance a weekly result is corrected (flipped)
    format="nfl",
)

# Behaviour profiles. HYPOTHETICAL. edge = persistent fantasy points per week over autopilot; info = how well the user can see
# an offering's true-minus-quoted probability (0 = not at all).
ARCH = {
    "casual":    dict(active=True,  lineup=0.6, edge=1.0, events="one",     bet="flat",      stake=25,  info=0.0),
    "engaged":   dict(active=True,  lineup=1.0, edge=3.0, events="eager",   bet="flat",      stake=40,  info=0.0),
    "skilled":   dict(active=True,  lineup=1.0, edge=8.0, events="eager",   bet="selective", stake=100, info=1.0),
    "weak":      dict(active=True,  lineup=1.0, edge=-5.0, events="eager",  bet="max",       stake=100, info=0.0),
    "hoarder":   dict(active=True,  lineup=1.0, edge=3.0, events="never",   bet="pass",      stake=0,   info=0.0),
    "inactive":  dict(active=False, lineup=0.0, edge=0.0, events="never",   bet="pass",      stake=0,   info=0.0),
}
ARCH["late"] = dict(ARCH["engaged"])      # an engaged user who joins in a later season
ARCH["no_fantasy"] = dict(ARCH["engaged"])  # an engaged GM beyond fantasy's 10 places
MIX10 = ["casual", "casual", "casual", "engaged", "engaged", "engaged", "skilled", "weak", "hoarder", "inactive"]

PRICE_BANDS = (0.75, 0.5, 0.25)


def installment(total, n, i):
    return total * i // n - total * (i - 1) // n


def odds_for(p, vig):
    return min(8.0, max(1.2, math.floor(100 / (p * (1 + vig))) / 100))


class User:
    def __init__(s, p, kind, rng, policy=None, join=0):
        s.kind, s.a = kind, dict(ARCH[kind], **(policy or {}))
        s.join = join
        s.bal = p["start"]
        s.owed = 0                       # recovery due (D13)
        s.skill = (rng.gauss(s.a["edge"], 3.0) if s.a["active"] else p["autopilot_gap"])
        s.peak_owed = 0
        s.season_reset()

    def season_reset(s):
        s.inc = dict(allow=0, weekly=0, place=0, relief=0)
        s.spent = s.bet_net = s.capped = s.recovered = 0
        s.tickets = s.relief = 0
        s.stakes = s.peak_reserved = 0
        s.block_net = 0

    def earn(s, p, amt, source):
        """A faucet: D13 offset on eligible income (not relief), then the balance cap. No issuance clamp (approved)."""
        amt = max(0, amt)
        s.inc[source] += amt
        if source != "relief" and s.owed:
            off = min(amt // 2, s.owed)
            s.owed -= off
            s.recovered += off
            amt -= off
        s.credit(p, amt)

    def credit(s, p, amt):
        s.bal += amt
        if s.bal > p["cap"]:
            s.capped += s.bal - p["cap"]
            s.bal = p["cap"]

    def debit_correction(s, amt):
        take = min(amt, s.bal)
        s.bal -= take
        s.owed += amt - take
        s.peak_owed = max(s.peak_owed, s.owed)


def place_bets(p, users, rng, wi):
    """Exclusive snake draft over a fixed 3N board (N per band), three turns each, a pass leaves the window."""
    bettors = [u for u in users if u.a["bet"] != "pass"]
    n = len(users)
    board = [(band, rng.gauss(0, p["sigma_cal"]) if p["sigma_cal"] else 0.0) for band in PRICE_BANDS for _ in range(n)]
    order = bettors[:]
    rng.shuffle(order)          # the approved worst-record order after window 1 is not modelled
    out, staked, pending = set(), {}, []
    for rnd in range(p.get("picks", 3)):
        for u in (order if rnd % 2 == 0 else order[::-1]):
            if id(u) in out or not board:
                continue
            a = u.a
            room = p["window_exposure"] - staked.get(id(u), 0)
            stake = min(a["stake"], p["stake_abs"], int(p["stake_cap_frac"] * u.bal), room)
            if stake < 10:
                out.add(id(u))
                continue

            def ev(k):
                band, err = board[k]
                return (band + err * a["info"]) * odds_for(band, p["vig"]) - 1

            if a["bet"] == "selective":
                k = max(range(len(board)), key=ev)
                if ev(k) <= 0:
                    out.add(id(u))
                    continue
            elif a["bet"] in ("fav", "even", "long"):
                want = {"fav": 0.75, "even": 0.5, "long": 0.25}[a["bet"]]
                ks = [k for k, o in enumerate(board) if o[0] == want]
                if not ks:
                    out.add(id(u))
                    continue
                k = rng.choice(ks)
            else:
                k = rng.randrange(len(board))
            band, err = board.pop(k)
            staked[id(u)] = staked.get(id(u), 0) + stake
            u.bal -= stake
            payout = 0
            if rng.random() < min(0.99, max(0.01, band + err)):
                payout = min(int(stake * odds_for(band, p["vig"])), p["max_payout"])
                profit = min(payout - stake, max(0, p["window_profit_cap"] - max(u.block_net, 0)))
                payout = stake + profit
            u.block_net += payout - stake
            u.bet_net += payout - stake
            u.stakes += stake
            pending.append((u, payout, stake))
    return pending


def schedule(weeks, n=10):
    """Circle-method rounds for an even number of teams."""
    ids = list(range(n))
    out = []
    for w in range(weeks):
        r = w % (n - 1)
        rot = [ids[0]] + ids[1:][-r:] + ids[1:][:-r] if r else ids
        out.append([(rot[i], rot[n - 1 - i]) for i in range(n // 2)])
    return out


def fantasy_week(p, teams, pairs, rng, table):
    scores = []
    for u in teams:
        skill, ran = p["autopilot_gap"], True
        if u is not None:
            own = u.a["active"] and rng.random() < u.a["lineup"]
            skill = u.skill if own else p["autopilot_gap"]
            ran = own
        scores.append((round((95 + skill + rng.gauss(0, p["score_sd"])) * 50) / 50, ran))   # scoring granularity 0.02
    top = max(s for s, _ in scores)
    pay = {}
    for x, y in pairs:
        for i, j in ((x, y), (y, x)):
            si, sj = scores[i][0], scores[j][0]
            table[i][0] += 1 if si > sj else 0.5 if si == sj else 0
            table[i][1] += si
            u = teams[i]
            if u is None or (p["lineup_required"] and not scores[i][1]):
                continue
            amt = p["win"] if si > sj else p["tie"] if si == sj else p["loss"]
            pay[i] = amt + (p["high_score"] if si == top else 0)
    return pay


def own_week(p, teams, pairs, rng, table):
    """Replacement income from the league's own football games (a PROPOSAL, not approved): the fantasy amounts paid on the
    GM's franchise result. Scores are a stand-in: mean 20.4, sd 9.6 each, shifted by the two teams' strength gap."""
    strength = [u.nfl + p.get("event_boost", 0.0) * u.tickets for u in teams]
    scores = [0] * len(teams)
    for x, y in pairs:
        d = strength[x] - strength[y]
        a = max(0, round(20.4 + d / 2 + rng.gauss(0, 9.6)))
        c = max(0, round(20.4 - d / 2 + rng.gauss(0, 9.6)))
        if a == c:                      # overtime stand-in
            a, c = (a + 3, c) if rng.random() < 0.5 else (a, c + 3)
        scores[x], scores[y] = a, c
    top, pay = max(scores), {}
    for x, y in pairs:
        for i, j in ((x, y), (y, x)):
            won = scores[i] > scores[j]
            table[i][0] += 1 if won else 0
            table[i][1] += scores[i]
            pay[i] = (p["win"] if won else p["loss"]) + (p["high_score"] if scores[i] == top else 0)
    return pay


def season(p, users, rng, season_no, stats, streams=None):
    """One league season. Funds settled at the checkpoint leaving a block follow the approved D15 timeline."""
    S = streams or (lambda *key: rng)    # formats.py passes separate streams to get common random numbers
    nfl = p["format"] == "nfl"
    blocks = p.get("blocks") or (p["nfl_weeks"] if nfl else p["ho_weeks"])
    dl = p.get("deadline_block", 1 if nfl else 0)      # index of the block that ends at the trade deadline
    n = len(blocks)
    for u in users:
        u.season_reset()
    live = [u for u in users if u.join <= season_no]
    size = p.get("fantasy_size", 10)     # teams in the fantasy competition; below ten is a PROPOSAL (sizing.py)
    fantasy_humans = [] if p.get("fantasy_off") else live[:size]    # humans beyond the size cannot enrol
    teams = fantasy_humans + [None] * (size - len(fantasy_humans))
    S("teams").shuffle(teams)
    own = p.get("own_results")
    if own:
        teams = list(live)
    table = [[0, 0.0] for _ in teams]
    rounds = schedule(sum(blocks), len(teams))
    queue = []                           # [settles_after_window, user, amount, kind]
    week = 0

    def settle(upto):
        for item in [q for q in queue if q[0] <= upto]:
            queue.remove(item)
            _, u, amt, kind = item[:4]
            if kind == "bet":
                u.credit(p, amt)
            elif kind == "corr" and amt < 0:
                u.debit_correction(-amt)
                u.inc["weekly"] += amt          # issuance is the net change to the reward already counted
            else:
                u.earn(p, amt, "weekly")

    for w in range(n):
        # what has settled by the time turns are taken in window w (0-based). A block is disclosed at the checkpoint leaving
        # it; only the block ending at the deadline is disclosed early enough for some late turns of the next window.
        settle(w - 2)
        if w >= 1 and w - 1 == dl and S("late", w).random() < p["w3_sees_b2"]:
            settle(w - 1)
        for u in live:
            if u.a["active"] or p["allowance_to_inactive"]:
                u.earn(p, installment(p["allowance_total"], n, w + 1), "allow")
        for u in live:
            wants_relief = u.a["active"] and u.block_net >= 0
            if wants_relief and u.bal < p["relief_floor"] and u.relief < p["relief_max"]:
                g = p["relief_floor"] - u.bal
                u.relief += 1
                u.earn(p, g, "relief")
            u.block_net = 0
        for u in live:
            stats.setdefault((u.kind, "can_afford_250"), []).append(1 if u.bal >= 250 else 0)
            stats.setdefault((u.kind, "can_afford_ticket"), []).append(1 if u.bal >= p["event_price"] else 0)
            mode = u.a["events"]
            limit = {"never": 0, "one": 1, "eager": p["event_max"]}[mode]
            target = math.ceil((w + 1) * limit / n)     # spread the season's tickets across its windows
            if p.get("buy_all_first"):
                target = limit
            while u.tickets < target and u.bal >= p["event_price"]:
                u.bal -= p["event_price"]
                u.spent += p["event_price"]
                u.tickets += 1
        if p["betting"]:
            for u, payout, stake in place_bets(p, live, S("bet", w), w):
                queue.append([w, u, payout, "bet", stake])
            for u in live:
                u.peak_reserved = max(u.peak_reserved, sum(q[4] for q in queue if q[1] is u and q[3] == "bet"))
        sums, fixes = {}, []
        for _ in range(blocks[w]):
            pay = (own_week if own else fantasy_week)(p, teams, rounds[week], S("fantasy", week), table)
            week += 1
            for i, amt in pay.items():
                u = teams[i]
                sums[i] = sums.get(i, 0) + amt
                if p["corr_rate"] and S("corr", week).random() < p["corr_rate"]:
                    d = p["win"] - p["loss"]
                    fixes.append([w, u, -d if amt >= p["win"] else d, "corr"])
        for i, amt in sums.items():
            queue.append([w, teams[i], amt, "weekly"])
        queue.extend(fixes)                 # a correction arrives after the payment it revises
    settle(n)
    games = sum(blocks)
    rank = sorted(range(len(teams)), key=lambda i: (-table[i][0] / games, -table[i][1], i))
    for place, i in enumerate(rank):
        u = teams[i]
        if u is not None:
            if not own or p.get("own_place"):
                u.earn(p, p["place"][place], "place")
            stats.setdefault((u.kind, "rank"), []).append(place + 1)
    for u in live:
        stats.setdefault((u.kind, "end"), {}).setdefault(season_no, []).append(u.bal - u.owed)
        for k, v in u.inc.items():
            stats.setdefault((u.kind, "inc_" + k), []).append(v)
        for k in ("spent", "tickets", "bet_net", "capped", "relief"):
            stats.setdefault((u.kind, k), []).append(getattr(u, k))
        stats.setdefault((u.kind, "owed_end"), []).append(u.owed)
        issued = sum(u.inc.values())
        for k, v in (("gross", issued), ("recovered", u.recovered), ("stakes", u.stakes), ("peak_reserved", u.peak_reserved),
                     ("weekly_per_week", u.inc["weekly"] / games), ("end_spendable", u.bal)):
            stats.setdefault((u.kind, "x_" + k), []).append(v)
        stats.setdefault(("all", "net_issue"), {}).setdefault(season_no, []).append(issued - u.spent + u.bet_net - u.capped)
    # rollover decay: first carry_free in full, a share of the rest, up to carry_max
    for u in live:
        keep = min(u.bal, p["carry_free"]) + p["carry_rate"] * max(0, u.bal - p["carry_free"])
        stats.setdefault((u.kind, "x_decay"), []).append(u.bal - int(min(keep, p["carry_max"])))
        u.bal = int(min(keep, p["carry_max"]))


def gini(xs):
    xs = sorted(max(0, x) for x in xs)
    total = sum(xs)
    if not total or len(xs) < 2:
        return 0.0
    return sum((2 * i - len(xs) + 1) * x for i, x in enumerate(xs)) / (len(xs) * total)


def run(job):
    name, over, kinds, seasons, reps, seed, policies, joins = job
    p = dict(BASE, **over)
    stats, ginis = {}, []
    means = {}                                  # per-league means, for clustered standard errors
    for r in range(reps):
        rng = random.Random(seed * 1_000_003 + r)
        users = [User(p, k, rng, (policies or {}).get(i), (joins or {}).get(i, 0)) for i, k in enumerate(kinds)]
        local = {}
        for s in range(seasons):
            season(p, users, rng, s, local)
        for key, val in local.items():
            if isinstance(val, dict):
                for s, xs in val.items():
                    stats.setdefault(key, {}).setdefault(s, []).extend(xs)
            else:
                stats.setdefault(key, []).extend(val)
        for k in set(kinds):
            ends = local.get((k, "end"), {}).get(seasons - 1)
            if ends:
                means.setdefault(k, []).append(st.mean(ends))
        live = [u.bal - u.owed for u in users if u.join < seasons]
        ginis.append(gini(live))

    def q(xs, f):
        xs = sorted(xs)
        return xs[min(len(xs) - 1, int(f * len(xs)))]

    out = {"reps": reps, "seed": seed, "seasons": seasons, "overrides": over, "gini_last": round(st.mean(ginis), 3), "users": {}}
    for k in sorted(set(kinds)):
        u = {"end": {}}
        for s, xs in sorted(stats.get((k, "end"), {}).items()):
            u["end"][s + 1] = [q(xs, 0.1), q(xs, 0.5), q(xs, 0.9)]
        if k in means:
            m = means[k]
            u["mean_last"] = round(st.mean(m), 1)
            u["se_last"] = round(st.stdev(m) / math.sqrt(len(m)), 1) if len(m) > 1 else 0
        for f in ("inc_allow", "inc_weekly", "inc_place", "inc_relief", "spent", "tickets", "bet_net", "capped", "relief", "owed_end", "rank", "can_afford_250", "can_afford_ticket"):
            if (k, f) in stats:
                u[f] = round(st.mean(stats[(k, f)]), 2)
        out["users"][k] = u
    ni = stats.get(("all", "net_issue"), {})
    out["net_issue_per_user"] = {s + 1: round(st.mean(x), 1) for s, x in sorted(ni.items())}
    return name, out


MIX8 = ["casual"] * 2 + ["engaged"] * 2 + ["skilled", "weak", "hoarder", "inactive"]


def jobs(reps, seasons):
    J = []

    def add(name, over=None, kinds=MIX10, policies=None, joins=None, n=None, r=None):
        J.append((name, over or {}, kinds, n or seasons, r or reps, 20261222, policies, joins))

    add("release1")                                   # fantasy + positive self events, no betting
    add("release1_lineup_required", {"lineup_required": True})
    add("release1_inactive_no_allowance", {"allowance_to_inactive": False})
    add("release1_both_gates", {"lineup_required": True, "allowance_to_inactive": False})
    add("release1_humans_only_8", {"format": "ho"}, kinds=MIX8)
    add("betting", {"betting": True})
    for s in (0.03, 0.07):
        add(f"betting_cal{int(s*100)}", {"betting": True, "sigma_cal": s})
    add("betting_margin_4_5", {"betting": True, "vig": 0.045})
    for h in (1, 2, 10):
        add(f"humans{h}_engaged", kinds=["engaged"] * h)
    add("humans16_engaged", kinds=["engaged"] * 10 + ["no_fantasy"] * 6)
    add("corrections_1pct", {"corr_rate": 0.01})
    add("corrections_10pct_stress", {"corr_rate": 0.10})
    add("late_join_s4", kinds=MIX10[:9] + ["late"], joins={9: 3}, n=6)
    # one-at-a-time sensitivity on release 1
    for key, vals in {
        "start": [300, 900], "allowance_total": [160, 320], "event_price": [100, 250], "event_max": [2, 4],
        "carry_rate": [0.0, 1.0], "cap": [1200, 4000], "score_sd": [15.0, 30.0], "autopilot_gap": [-5.0, 3.0],
        "win": [10, 30],
    }.items():
        for v in vals:
            add(f"sens_{key}_{v}", {key: v}, r=max(20, reps // 2))
    add("sens_place_half", {"place": [x // 2 for x in BASE["place"]]}, r=max(20, reps // 2))
    add("sens_place_double", {"place": [x * 2 for x in BASE["place"]]}, r=max(20, reps // 2))
    # strategy search: seat 0 ("skilled" profile) plays each policy against the same mixed league
    for info_name, sig, info in (("noedge", 0.0, 0.0), ("edge3", 0.03, 1.0), ("edge7", 0.07, 1.0), ("edge10", 0.10, 1.0)):
        for bet, stake in (("pass", 0), ("selective", 40), ("selective", 100), ("flat", 40), ("max", 100), ("fav", 100), ("long", 100)):
            for ev in ("never", "eager"):
                kinds = ["skilled"] + ["engaged"] * 9
                add(f"strat_{info_name}_{bet}{stake}_{ev}", {"betting": True, "sigma_cal": sig}, kinds=kinds,
                    policies={0: dict(bet=bet, stake=stake, events=ev, info=info, edge=3.0)}, n=5, r=max(20, reps // 2))
    return J


def recovery_table(p):
    """Deterministic: checkpoints needed to clear a debt at 50% of eligible income, from stated per-checkpoint income."""
    n = 4
    profiles = {
        "allowance only (autopilot not paid)": lambda w: [installment(p["allowance_total"], n, w + 1)],
        "allowance + average weekly, no placement": lambda w: [installment(p["allowance_total"], n, w + 1), p["nfl_weeks"][w] * (p["win"] + p["loss"]) // 2],
        "no eligible income (inactive, if not paid)": lambda w: [],
    }
    out = []
    for debt in (15, 70, 130, 200):
        for name, grants in profiles.items():
            owed, checkpoints = debt, None
            for c in range(40):
                for g in grants(c % n):
                    owed -= min(g // 2, owed)
                if owed == 0:
                    checkpoints = c + 1
                    break
            out.append({"debt": debt, "income": name, "checkpoints": checkpoints, "seasons": None if checkpoints is None else round(checkpoints / n, 2)})
    return out


def loss_table(p):
    """Deterministic: windows of ordinary income needed to earn back a loss (no recovery offset)."""
    per_window = p["allowance_total"] // 4 + 4.5 * (p["win"] + p["loss"]) / 2
    return [{"loss": x, "income_per_window": per_window, "windows": math.ceil(x / per_window)} for x in (40, 100, 250, 480)]


def self_check():
    assert [installment(240, 4, i) for i in range(1, 5)] == [60] * 4
    p = dict(BASE, betting=True, sigma_cal=0.07)
    u = User(p, "hoarder", random.Random(1))
    u.debit_correction(u.bal + 70)
    u.earn(p, 60, "allow")
    assert (u.bal, u.owed) == (30, 40)
    rng = random.Random(5)
    users = [User(p, k, rng) for k in MIX10]
    for s in range(20):
        season(p, users, rng, s, {})
        assert all(0 <= x.bal <= p["cap"] and x.owed >= 0 and x.tickets <= p["event_max"] for x in users)
    assert all(sorted(i for pair in rnd for i in pair) == list(range(10)) for rnd in schedule(18))


if __name__ == "__main__":
    self_check()
    quick = "--quick" in sys.argv
    J = jobs(20 if quick else 600, 4 if quick else 10)
    with Pool() as pool:
        results = dict(pool.map(run, J, chunksize=1))
    doc = {
        "spec_sha": SPEC_SHA,
        "approved_for_modelling": {k: BASE[k] for k in sorted(APPROVED)},
        "provisional": {k: v for k, v in BASE.items() if k not in APPROVED},
        "profiles": ARCH,
        "recovery": recovery_table(BASE),
        "loss_recovery": loss_table(BASE),
        "scenarios": results,
    }
    out = ROOT / "artifacts" / "economy" / ("results_quick.json" if quick else "results.json")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(doc, indent=1, sort_keys=True) + "\n")
    print(out, len(results), "scenarios")
