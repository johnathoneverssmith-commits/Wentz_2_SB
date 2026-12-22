"""Points-economy design aid (conceptual; not repo runtime code). Requires numpy.

WHAT IS WHAT
  APPROVED RULE      structure the owner decided (3 picks per window, checkpoint funds timing, recovery, AI never paid, ...).
  APPROVED PLAYTEST  numbers approved for modelling and playtesting only (weekly 20/10/5/+10, ten-rank placement,
                     allowance 240). Not proven balanced; they enable nothing.
  PROVISIONAL        everything else (start 600, event price, margins, stake limits, carryover, relief, ...).
  ASSUMPTION         invented to run a simulation (team strength, scoring noise, engagement, event spending). Labelled A1..A9.
  ACCOUNTING CHECK   an arithmetic invariant that must hold exactly (asserted), as opposed to a statistical result.

Commands: (none) tables | check | timeline | allowance | placement | recovery | stat | ties | compare | worked | sensitivity
Seeds: SEED below; every random stream is derived from it, so two runs give identical output.
"""
import math
import random
import statistics as st
import sys
from itertools import combinations

import numpy as np

SEED = 7

# ---------------------------------------------------------------- parameters
P = dict(
    start=600,                       # PROVISIONAL (equal for every human is an APPROVED RULE; the amount is not)
    allowance_total=240,             # APPROVED PLAYTEST, per eligible human per season, same total in every format
    picks_per_window=3,              # APPROVED RULE (a predetermined parlay or a future is one pick)
    win=20, tie=10, loss=5, high_score=10,          # APPROVED PLAYTEST (each tied top scorer gets the full bonus; AI none)
    place=[200, 120, 70, 70, 40, 20, 10, 10, 0, 0],  # APPROVED PLAYTEST, overall rank among all ten; AI places unissued
    relief_floor=120, relief_max=2,  # PROVISIONAL
    event_price=160, event_max=3,    # PROVISIONAL (flat price; positive self tickets per season)
    vig=0.08, stake_cap_frac=0.25, stake_abs=100, window_exposure=250,   # PROVISIONAL
    max_payout=800, window_profit_cap=400,                               # PROVISIONAL
    cap=2000, carry_free=800, carry_rate=0.4, carry_max=1400,            # PROVISIONAL
    mint_audit=1000,                 # INFORMATIONAL model threshold only: blocks nothing, approves nothing (see mint_gross)
    fallback_penalty=0.90,           # A1 ASSUMPTION: a team whose human set no lineup scores x0.90 that week (auto fallback)
    league_strength_sd=0.06,         # A2 ASSUMPTION: sd of log team strength across the ten teams (sensitivity: 0.03 / 0.10)
)
AWARD = P['place']
# A3 ASSUMPTION: weekly production per fantasy slot (means scale with team strength; counts are Poisson, yards are rounded
# normals clipped at 0). Supported scoring (online/src/fantasy/scoring.ts, hundredths per unit): pass yd 4, pass TD 400,
# INT -200, rush/rec yd 10, rush/rec TD 600, reception 50. Every unit is an EVEN number of hundredths, so a team score is a
# multiple of 2 hundredths (0.02): the score GRANULARITY is 2 hundredths, not 1 (storage in hundredths does not set it).
PROD = dict(qb_yds=(235, 60), qb_td=1.5, qb_int=0.65,
            rb=dict(ry=(58, 32), rtd=0.42, rec=2.3, ypr=(7.0, 6.0), retd=0.13),
            wr=dict(rec=4.2, ypr=(11.2, 7.0), retd=0.32),
            te=dict(rec=3.2, ypr=(9.4, 6.0), retd=0.26))
SLOTS = ('qb', 'rb', 'rb', 'wr', 'wr', 'te', 'wr')       # QB, 2 RB, 2 WR, TE, FLEX (WR-like): the fantasy roster rule

# A4 ASSUMPTION archetypes. wp = target per-game win probability vs random opponents (the old model's inputs, so the
# comparison isolates the independence assumption); lu = share of weeks a human sets a lineup; ev = positive tickets wanted per
# season; picks = betting selections wanted per window (capped at 3); edge = true probability advantage on bets.
ARCH = {
    'casual':     dict(lu=0.6, wp=0.45, ev=1, picks=0, edge=0.00),
    'engaged':    dict(lu=1.0, wp=0.50, ev=3, picks=3, edge=0.00),
    'successful': dict(lu=1.0, wp=0.70, ev=3, picks=3, edge=0.02),
    'unlucky':    dict(lu=1.0, wp=0.30, ev=3, picks=3, edge=0.00),
    'hoarder':    dict(lu=1.0, wp=0.60, ev=0, picks=0, edge=0.00),
}
MIX = dict(casual=.25, engaged=.35, successful=.10, unlucky=.10, hoarder=.20)   # A5 ASSUMPTION population mix

# ---------------------------------------------------------------- league formats (mirrors the TypeScript; labelled, not imported)
def round_half_up(x):                 # JS Math.round for positive numbers
    return int(math.floor(x + 0.5))

def shape(kind, teams=32):
    """ui-source/src/state/leagueFormat.ts seasonShapeFor(): NFL 18 weeks, deadline 9; humans-only rounds nearest 17 games."""
    if kind == 'nfl':
        return dict(weeks=18, deadline=9)
    per = teams - 1
    weeks = max(1, round_half_up(17 / per)) * per
    return dict(weeks=weeks, deadline=max(1, weeks // 2))

def block_ends(sh):
    """ui-source/src/state/seasonSegments.ts segmentEndsFor(): four NFL blocks only for the 18-week / deadline-9 shape,
    otherwise the two-block season (block 1 ends at the deadline)."""
    return [4, 9, 13, 18] if sh['weeks'] == 18 and sh['deadline'] == 9 else [sh['deadline'], sh['weeks']]

FORMATS = {'nfl': ('nfl', 32), 'humans-4': ('humans', 4), 'humans-6': ('humans', 6), 'humans-8': ('humans', 8),
           'humans-10': ('humans', 10), 'humans-12': ('humans', 12)}

def fmt(key):
    kind, teams = FORMATS[key]
    sh = shape(kind, teams)
    return sh, block_ends(sh)

def installment(total, n, i):
    """floor(S*i/n) - floor(S*(i-1)/n): deterministic, sums exactly to S over i = 1..n (APPROVED RULE: equal total)."""
    return total * i // n - total * (i - 1) // n

def timeline(ends, deadline):
    """Stage sequence of one season as ordered events. Block k is simulated at the advance that leaves block k-1 (block 1 at
    preseason -> regular season). Window j is the market for block j: it opens when block j-1 starts and closes at the advance
    that simulates block j. A block's results are disclosed at the checkpoint LEAVING it: the same advance that simulates the
    next block, except a block ending at the trade deadline, which is disclosed on entering the deadline stage; the last block
    at the end of the regular season. Order inside one advance: late turn, close, disclose, open."""
    nb = len(ends)
    seq = [('open', 1), ('late', 1), ('close', 1)]
    if nb >= 2:
        seq.append(('open', 2))
    for k in range(1, nb):
        if ends[k - 1] == deadline:
            seq += [('disclose', k), ('late', k + 1), ('close', k + 1)]
        else:
            seq += [('late', k + 1), ('close', k + 1), ('disclose', k)]
        if k + 2 <= nb:
            seq.append(('open', k + 2))
    seq.append(('disclose', nb))
    return seq

def funds_table(key):
    """Blocks whose proceeds are spendable at the start of (open) and at the last turn before closing (late) each window."""
    sh, ends = fmt(key)
    seen, out = set(), {}
    for ev, j in timeline(ends, sh['deadline']):
        if ev == 'disclose':
            seen.add(j)
        elif ev in ('open', 'late'):
            out[(ev, j)] = sorted(seen)
    return out

# ---------------------------------------------------------------- one simulated ten-team fantasy league
def circle_schedule(weeks, n=10):
    """Circle-method round robin as in the fantasy design (two passes over 18 weeks); week w plays round (w-1) mod (n-1).
    The pairing is structurally equivalent, not guaranteed identical to the implementation's."""
    teams = list(range(n)); rounds = []
    for _ in range(n - 1):
        rounds.append([(teams[i], teams[n - 1 - i]) for i in range(n // 2)])
        teams = [teams[0], teams[-1]] + teams[1:-1]
    opp = np.zeros((weeks, n), dtype=np.int64)
    for w in range(weeks):
        for a, b in rounds[w % (n - 1)]:
            opp[w, a], opp[w, b] = b, a
    return opp

def team_scores(rng, mult):
    """Integer hundredths per team-week. mult has shape (L, W, T): multiplies every production mean (A3)."""
    shp = mult.shape
    pois = lambda lam: rng.poisson(lam * mult)
    rn = lambda mean, sd: np.clip(np.rint(rng.normal(mean * mult, sd, shp)), 0, None)
    score = np.zeros(shp, dtype=np.int64)
    for slot in SLOTS:
        if slot == 'qb':
            score += 4 * rn(*PROD['qb_yds']).astype(np.int64) + 400 * pois(PROD['qb_td']) - 200 * rng.poisson(PROD['qb_int'], shp)
            continue
        d = PROD[slot]
        rec = pois(d['rec'])
        recy = np.clip(np.rint(rng.normal(d['ypr'][0] * rec, d['ypr'][1] * np.sqrt(rec) + 1e-9)), 0, None).astype(np.int64)
        score += 50 * rec + 10 * recy + 600 * pois(d['retd'])
        if slot == 'rb':
            score += 10 * rn(*d['ry']).astype(np.int64) + 600 * pois(d['rtd'])
    return score

def sim_leagues(rng, L, weeks, focal_log=None, sd=None, lineup_p=1.0, humans=None):
    """L independent ten-team leagues. Team strength = exp(N(0, sd)); `focal_log` fixes the focal human's log strength.
    humans: None -> one focal human at a random slot; an int h -> h human teams at random slots (equal strengths if sd == 0).
    One simulated schedule yields, jointly: weekly scores (hundredths), matchup results, high-score holders (ALL ten teams,
    ties kept), and season ranks (win% -> points -> slot; head-to-head is not implemented: it applies only when win% AND
    points are exactly level, and `slot_resolved` counts how often that is reached)."""
    sd = P['league_strength_sd'] if sd is None else sd
    T = 10
    opp = circle_schedule(weeks)
    logs = rng.normal(0, sd, (L, T)) if sd > 0 else np.zeros((L, T))
    ar = np.arange(L)
    h = 1 if humans is None else humans
    hmask = np.zeros((L, T), dtype=bool)
    for l in range(L):                                    # humans at uniformly random slots
        hmask[l, rng.permutation(T)[:h]] = True
    focal = np.argmax(hmask, axis=1)
    if focal_log is not None:
        logs[ar, focal] = focal_log
    mult = np.exp(logs)[:, None, :].repeat(weeks, axis=1)
    lineup = rng.random((L, weeks)) < lineup_p
    unset = ~lineup
    mult[ar, :, focal] = np.where(unset, P['fallback_penalty'], 1.0) * mult[ar, :, focal]
    S = team_scores(rng, mult)                            # (L, W, T)
    So = np.take_along_axis(S, np.broadcast_to(opp[None], S.shape), axis=2)
    win, tie = S > So, S == So
    base = np.where(win, P['win'], np.where(tie, P['tie'], P['loss']))
    top = S.max(axis=2, keepdims=True)
    hi = S == top
    reward = base + P['high_score'] * hi                   # per team-week, human teams only are ever paid
    pts2 = 2 * win.sum(1) + tie.sum(1)                     # integer win% numerator (2 per win, 1 per tie)
    pts = S.sum(1)
    slot = np.broadcast_to(np.arange(T), (L, T))
    order = np.lexsort((slot, -pts, -pts2), axis=1)       # best first
    rank = np.empty_like(order); np.put_along_axis(rank, order, np.arange(1, T + 1)[None].repeat(L, 0), axis=1)
    so, po = np.take_along_axis(pts2, order, 1), np.take_along_axis(pts, order, 1)
    slot_resolved = int(((so[:, 1:] == so[:, :-1]) & (po[:, 1:] == po[:, :-1])).sum())
    place = np.asarray(AWARD)[rank - 1]
    return dict(S=S, win=win, tie=tie, hi=hi, reward=reward, rank=rank, place=place, hmask=hmask, focal=focal,
                unset=unset, slot_resolved=slot_resolved, pts2=pts2, pts=pts, opp=opp)

def focal_view(r, weekly_needs_lineup=False):
    """Weekly rewards and placement of the single focal human (scenario B: weeks with no human-set lineup pay no weekly reward)."""
    ar = np.arange(len(r['focal']))
    wk = r['reward'][ar, :, r['focal']]
    if weekly_needs_lineup:
        wk = np.where(r['unset'], 0, wk)
    return wk, r['place'][ar, r['focal']], r['rank'][ar, r['focal']]

_CAL = {}
def calibrate(arch, weeks=18):
    """Focal log-strength giving the archetype's target per-game win probability (ties excluded) against random opponents."""
    key = (arch, weeks)
    if key in _CAL:
        return _CAL[key]
    target = ARCH[arch]['wp']
    lo, hi_ = -0.6, 0.6
    for _ in range(14):
        mid = (lo + hi_) / 2
        r = sim_leagues(np.random.default_rng([SEED, 90, 0]), 3000, weeks, focal_log=mid)
        ar = np.arange(3000)
        p = r['win'][ar, :, r['focal']].mean()
        lo, hi_ = (mid, hi_) if p < target else (lo, mid)
    _CAL[key] = (lo + hi_) / 2
    return _CAL[key]

# ---------------------------------------------------------------- the economy on a format's actual stage sequence
def weeks_of_block(ends, k):
    return range(ends[k - 2] if k > 1 else 0, ends[k - 1])           # 0-based week indices of block k

def economy_season(bal, a, rng, fant, ends, deadline, turn):
    """One season for one user. fant = (weekly reward by week, placement). Returns end balance and component dict.
    Proceeds are credited ONLY at their disclosure event, in the timeline's order; a turn can stake only Credits available
    at that moment (APPROVED RULE: funds gap). `turn` is 'open' (acts as soon as the window opens) or 'late' (acts at the last
    turn before the window closes). Components are posted by category for the mint diagnostic."""
    wk, place = fant
    nb = len(ends)
    c = dict(allow=0, relief=0, weekly=0, place=0, events=0, bets=0, picks_max=0, staked=0)
    avail = bal
    tickets = 0
    relief = 0
    open_bets = {}                                       # window -> list of (stake, win)

    def act(j):
        nonlocal avail, tickets
        want = a['ev'] / nb
        for _ in range(int(want) + (1 if rng.random() < want % 1 else 0)):
            if tickets < P['event_max'] and avail >= P['event_price']:
                avail -= P['event_price']; tickets += 1; c['events'] -= P['event_price']
        staked, n = 0, 0
        for _ in range(min(a['picks'], P['picks_per_window'])):
            stake = min(P['stake_abs'], int(P['stake_cap_frac'] * avail), P['window_exposure'] - staked, 25 if avail < 400 else 40)
            if stake < 10:
                break
            avail -= stake; staked += stake; n += 1
            open_bets.setdefault(j, []).append((stake, rng.random() < 0.55 + a['edge']))
        c['picks_max'] = max(c['picks_max'], n); c['staked'] += staked
        assert n <= P['picks_per_window']                 # ACCOUNTING CHECK: at most three selections per window

    for ev, j in timeline(ends, deadline):
        if ev == 'open':
            inst = installment(P['allowance_total'], nb, j)
            avail += inst; c['allow'] += inst
            if avail < P['relief_floor'] and relief < P['relief_max']:
                g = P['relief_floor'] - avail; avail += g; relief += 1; c['relief'] += g
            if turn == 'open':
                act(j)
        elif ev == 'late':
            if turn == 'late':
                act(j)
        elif ev == 'disclose':
            k = j
            w = int(sum(wk[i] for i in weeks_of_block(ends, k)))
            avail += w; c['weekly'] += w
            net_block = 0
            odds = 1 / (0.55 * (1 + P['vig']))
            for stake, won in open_bets.get(k, []):
                if won:
                    payout = min(int(stake * odds), P['max_payout'])
                    net = max(0, min(payout - stake, P['window_profit_cap'] - max(net_block, 0)))
                    avail += stake + net; net_block += net; c['bets'] += net
                else:
                    c['bets'] -= stake
            if k == nb:                                    # fantasy season completes with the last regular-season block
                avail += int(place); c['place'] += int(place)
    c['mint_gross'] = mint_gross(c)
    capped = max(0, avail - P['cap'])
    return min(avail, P['cap']), c

def mint_gross(c):
    """INFORMATIONAL diagnostic (blocks nothing; not an approved issuance maximum). Counts, per account, league and season, the
    gross Credits newly created by faucets: allowance installments + weekly rewards + season-placement rewards + relief grants.
    Excludes: starting balance, wager payouts/profit/returned stakes, event refunds, recovered amounts, and any correction (a
    correction would count only as the net change to a reward already counted). Not an issuance cap."""
    return c['allow'] + c['weekly'] + c['place'] + c['relief']

def carry(bal):
    keep = min(bal, P['carry_free']) + P['carry_rate'] * max(0, bal - P['carry_free'])
    return min(keep, P['carry_max'])

def run_economy(arch, key='nfl', turn='open', n=4000, seasons=5, scenario='A'):
    sh, ends = fmt(key)
    a = ARCH[arch]
    ai = list(ARCH).index(arch)
    fl = calibrate(arch, sh['weeks'])
    fants = []
    for s in range(seasons):
        r = sim_leagues(np.random.default_rng([SEED, 1, ai, s]), n, sh['weeks'], focal_log=fl, lineup_p=a['lu'])
        wk, pl, rk = focal_view(r, weekly_needs_lineup=(scenario == 'B'))
        fants.append((wk, pl, rk))
    out = dict(end=[[] for _ in range(seasons)], comp=[[] for _ in range(seasons)])
    for u in range(n):
        rng = random.Random(SEED * 100003 + u * 7 + ai)
        bal = P['start']
        for s in range(seasons):
            wk, pl, rk = fants[s]
            bal, c = economy_season(bal, a, rng, (wk[u], pl[u]), ends, sh['deadline'], turn)
            out['end'][s].append(bal); out['comp'][s].append(c)
            bal = carry(bal)
    out['fant'] = fants
    return out

def q(xs, p):
    xs = sorted(xs); return xs[min(len(xs) - 1, int(len(xs) * p))]

def table(key='nfl', turn='open', scenario='A', n=4000):
    sh, ends = fmt(key)
    print(f"-- {key}: {len(ends)} windows, block ends {ends}, turns taken at window {turn}, weekly scenario {scenario}"
          f" (A: every human-owned team week pays; B: only weeks with a human-set lineup; neither is approved)")
    print('archetype  | s1 gross issuance (allow+weekly+place+relief) | median end-of-season balance (p10-p90), seasons 1..5 | s1 wager net')
    res = {}
    for k in ARCH:
        o = run_economy(k, key, turn, n=n, scenario=scenario)
        res[k] = o
        cells = [f"{int(st.median(o['end'][s]))} ({int(q(o['end'][s], .1))}-{int(q(o['end'][s], .9))})" for s in range(5)]
        g = [c['mint_gross'] for c in o['comp'][0]]; bn = [c['bets'] for c in o['comp'][0]]
        print(f"{k:10s} | {int(st.mean(g)):4d} | " + ' | '.join(cells) + f" | {st.mean(bn):+.0f}")
    return res


# ---------------------------------------------------------------- checks and studies
def gini(xs):
    xs = sorted(xs); n = len(xs); tot = sum(xs)
    return 0.0 if tot == 0 else sum((2 * (i + 1) - n - 1) * x for i, x in enumerate(xs)) / (n * tot)

def allowance_check():
    print('format      | weeks | deadline | block ends       | windows | installments (sum)')
    for key in FORMATS:
        sh, ends = fmt(key)
        ins = [installment(P['allowance_total'], len(ends), i) for i in range(1, len(ends) + 1)]
        assert sum(ins) == P['allowance_total'] == 240 and len(ins) == len(ends)       # exact seasonal total, one per window
        assert max(ins) - min(ins) <= 1                                                # deterministic, evenly spread
        print(f"{key:11s} | {sh['weeks']:5d} | {sh['deadline']:8d} | {str(ends):16s} | {len(ends):7d} | {ins} ({sum(ins)})")
    for teams in range(4, 33, 2):                                                      # every even humans-only size 4..32
        sh = shape('humans', teams); ends = block_ends(sh)
        assert sum(installment(240, len(ends), i) for i in range(1, len(ends) + 1)) == 240 and ends[-1] == sh['weeks']
        assert len(ends) == (4 if (sh['weeks'], sh['deadline']) == (18, 9) else 2)
    for S in range(0, 1001):
        for n in (2, 4): assert sum(installment(S, n, i) for i in range(1, n + 1)) == S
    four = [t for t in range(4, 33, 2) if len(block_ends(shape('humans', t))) == 4]
    print('humans-only team counts 4..32 that get FOUR windows (18 weeks, deadline 9):', four, '; all others get two')

APPROVED_FUNDS = {   # APPROVED RULE (owner 2026-12-22): which earlier blocks' proceeds are spendable, 'open' / 'late' turn
    'nfl': {('open', 1): [], ('late', 1): [], ('open', 2): [], ('late', 2): [], ('open', 3): [1], ('late', 3): [1, 2],
            ('open', 4): [1, 2], ('late', 4): [1, 2]},
    'humans-6': {('open', 1): [], ('late', 1): [], ('open', 2): [], ('late', 2): [1]},
}
def timeline_check():
    for key in FORMATS:
        sh, ends = fmt(key)
        ft = funds_table(key)
        print(f"{key}: windows {len(ends)}, block ends {ends}, deadline {sh['deadline']}")
        print('   events:', ' '.join(f'{e}{j}' for e, j in timeline(ends, sh['deadline'])))
        for j in range(1, len(ends) + 1):
            print(f"   W{j}: proceeds spendable at open {['B%d' % b for b in ft[('open', j)]]}; at the last turn before close {['B%d' % b for b in ft[('late', j)]]}")
    assert funds_table('nfl') == APPROVED_FUNDS['nfl']
    assert funds_table('humans-6') == APPROVED_FUNDS['humans-6'] == funds_table('humans-8') == funds_table('humans-12')
    assert funds_table('humans-4') == funds_table('humans-10') == funds_table('nfl')       # same 18/9 shape -> same four-window sequence
    for key in FORMATS:                                                                    # a window's own block is never spendable in it
        for (e, j), blocks in funds_table(key).items():
            assert j not in blocks and all(b < j for b in blocks)
    print('timeline matches the approved funds gap for every modelled format')

def invariants(L=3000):
    r = sim_leagues(np.random.default_rng([SEED, 5]), L, 18, sd=P['league_strength_sd'], humans=10)
    T = 10
    assert (np.sort(r['rank'], axis=1) == np.arange(1, T + 1)).all()                       # ranks unique, 1..10
    tot = r['reward'].sum(axis=(1, 2))                                                     # all ten teams human
    decisive, tied = r['win'].sum(axis=(1, 2)), r['tie'].sum(axis=(1, 2)) // 2
    expect = decisive * (P['win'] + P['loss']) + tied * 2 * P['tie'] + P['high_score'] * r['hi'].sum(axis=(1, 2))
    assert (tot == expect).all()                                                           # weekly issuance conserved exactly
    assert sum(AWARD) == 540 and (r['place'].sum(axis=1) == 540).all()                             # ten humans: placement pool exactly 540
    assert (r['S'] % 2 == 0).all()                                                         # scores are multiples of 2 hundredths
    r3 = sim_leagues(np.random.default_rng([SEED, 6]), L, 18, humans=3)                   # three humans + seven AI
    issued = np.where(r3['hmask'], r3['place'], 0).sum(1); unissued = np.where(~r3['hmask'], r3['place'], 0).sum(1)
    assert (issued + unissued == 540).all()                                                # AI awards are unissued, never redistributed
    print(f'accounting invariants hold over {L} leagues: unique ranks, exact weekly conservation, placement pool 540, scores even')

def placement_stat(N=30000, z_max=4.0):
    print('expected placement-award issuance, equally competitive human teams (sd 0), humans at random slots; N =', N)
    for h in (1, 2, 10):
        r = sim_leagues(np.random.default_rng([SEED, 7, h]), N, 18, sd=0.0, humans=h)
        iss = np.where(r['hmask'], r['place'], 0).sum(1)
        m, se = iss.mean(), iss.std(ddof=1) / math.sqrt(N)
        z = (m - 54 * h) / se if se > 0 else 0.0
        print(f"  {h:2d} human(s): mean issued {m:8.2f} +- {se:.2f} (1 SE); expected {54*h}; z = {z:+.2f}; range {iss.min()}..{iss.max()};"
              f" slot-resolved ranks {r['slot_resolved']} in {N * 9} adjacent pairs")
        assert abs(z) < z_max
        if h == 10:
            assert (iss == 540).all()                          # ACCOUNTING invariant, not a statistical expectation
    r = sim_leagues(np.random.default_rng([SEED, 8]), N, 18, sd=0.0, humans=1)
    f = r['focal']; ar = np.arange(N)
    by = [(s, r['place'][ar, f][f == s].mean(), r['place'][ar, f][f == s].std(ddof=1) / math.sqrt((f == s).sum())) for s in range(10)]
    print('  mean placement award by the focal team\'s SLOT (slot only decides exact win%+points ties):')
    print('   ' + '  '.join(f"s{s}:{m:.1f}+-{se:.1f}" for s, m, se in by))
    ms = [m for _, m, _ in by]; ses = [se for _, _, se in by]
    assert all(abs(m - 54) < z_max * se for m, se in zip(ms, ses))

def ties_study(N=40000, chunk=5000):
    ties = matches = holders2 = weeks_n = 0
    diffs_even = True
    sc = []
    for c in range(N // chunk):
        r = sim_leagues(np.random.default_rng([SEED, 11, c]), chunk, 18, sd=P['league_strength_sd'], humans=10)
        ties += int(r['tie'].sum() // 2); matches += chunk * 18 * 5
        holders2 += int(((r['hi'].sum(2)) > 1).sum()); weeks_n += chunk * 18
        diffs_even &= bool((r['S'] % 2 == 0).all())
        sc.append(r['S'][:200].ravel())
    sc = np.concatenate(sc)
    p = ties / matches
    se = math.sqrt(p * (1 - p) / matches)
    p2 = holders2 / weeks_n
    print(f'simulated score per team-week (hundredths): mean {sc.mean()/100:.1f} pts, sd {sc.std()/100:.1f}; all scores even: {diffs_even}')
    print(f'weekly head-to-head tie rate: {ties} ties in {matches} matches = {100*p:.4f}% (95% CI {100*(p-1.96*se):.4f}% to {100*(p+1.96*se):.4f}%)')
    print(f'weeks with two or more top-score holders: {holders2} of {weeks_n} = {100*p2:.4f}%')
    print('  (assumption-dependent: it is driven by score spread A2/A3 and the 0.02 granularity; no target rate was imposed)')

def legacy_collect(name, n=4000, seasons=5, seed=7):
    a = LARCH[name]; out = [[] for _ in range(seasons)]; fant = []
    for i in range(n):
        rng = random.Random(seed * 100003 + i); bal = LP['start']
        for s in range(seasons):
            bal, income, ec, wl = legacy_season(bal, a, rng, [0])
            out[s].append(bal)
            if s == 0: fant.append((LCOMP['fantasy'], LCOMP['place']))
            keep = min(bal, LP['carry_free']) + LP['carry_rate'] * max(0, bal - LP['carry_free']); bal = min(keep, LP['carry_max'])
    return out, fant

def compare(n=4000):
    print('WITHDRAWN legacy model (independent draws, 6 bets/block, fantasy paid after the last block, 3% ties) vs corrected model,')
    print(f'NFL, turns at window open, scenario A, {n} users per archetype, seed {SEED}. Fantasy income = weekly + placement, season 1.')
    print('archetype  | model     | mean  median  p10   p90   p99   sd   | corr(weekly, placement) | S1 end median (p10-p90) | S5 end median (p10-p90)')
    pooled = {'legacy': [], 'new': []}
    for k in ARCH:
        lo, lf = legacy_collect(k, n)
        no = run_economy(k, 'nfl', 'open', n=n)
        lf_tot = [w + p for w, p in lf]; lw = [w for w, _ in lf]; lp = [p for _, p in lf]
        nw = [c['weekly'] for c in no['comp'][0]]; npl = [c['place'] for c in no['comp'][0]]; nf = [a + b for a, b in zip(nw, npl)]
        for tag, f, w, p, out in (('legacy', lf_tot, lw, lp, lo), ('corrected', nf, nw, npl, no['end'])):
            print(f"{k:10s} | {tag:9s} | {st.mean(f):5.0f} {st.median(f):6.0f} {q(f,.1):5d} {q(f,.9):5d} {q(f,.99):5d} {st.pstdev(f):5.0f} |"
                  f" {np.corrcoef(w, p)[0,1]:+.3f}                  | {int(st.median(out[0]))} ({int(q(out[0],.1))}-{int(q(out[0],.9))}) |"
                  f" {int(st.median(out[4]))} ({int(q(out[4],.1))}-{int(q(out[4],.9))})")
        pooled['legacy'].append((k, lo)); pooled['new'].append((k, no['end']))
    print('\npopulation view (A5 mix', MIX, ') -- pooled balances, per season:')
    for tag in ('legacy', 'new'):
        for s in (0, 2, 4):
            xs = []
            for k, ends_ in pooled[tag]:
                xs += ends_[s][:int(MIX[k] * n)]
            top = sorted(xs)[-len(xs) // 10:]
            print(f"  {tag:7s} S{s+1}: mean {st.mean(xs):6.0f} median {st.median(xs):6.0f} p90 {q(xs,.9):5.0f} p99 {q(xs,.99):5.0f} "
                  f"top-10% share {sum(top)/sum(xs):.3f} gini {gini(xs):.3f} at-cap share {sum(x >= P['cap'] for x in xs)/len(xs):.3f}")
    print('\ngrowth check, median balance S5 / S3 by archetype (1.00 = flat):')
    for tag in ('legacy', 'new'):
        print('  ' + tag + ': ' + '  '.join(f"{k} {st.median(e[4]) / st.median(e[2]):.3f}" for k, e in pooled[tag]))
    print('\ninformational mint diagnostic (corrected model; gross faucet issuance per season, NOT an approved cap):')
    for k in ARCH:
        no = run_economy(k, 'nfl', 'open', n=n)
        g = [c['mint_gross'] for s in range(5) for c in no['comp'][s]]
        print(f"  {k:10s} mean {st.mean(g):6.0f} p99 {q(g,.99):5d} max {max(g):5d}; share of {len(g)} user-seasons above {P['mint_audit']}: {sum(x > P['mint_audit'] for x in g)/len(g):.4f}")

def sensitivity(n=4000):
    print('sensitivity of the fantasy income and its correlations to the league strength spread A2 (successful and engaged)')
    for k in ('engaged', 'successful'):
        for sd in (0.03, 0.06, 0.10):
            fl = calibrate(k)
            r = sim_leagues(np.random.default_rng([SEED, 21, int(sd * 100)]), n, 18, focal_log=fl, sd=sd)
            wk, pl, rk = focal_view(r)
            tot = wk.sum(1) + pl
            print(f"  {k:10s} sd {sd:.2f}: fantasy income mean {tot.mean():5.0f} sd {tot.std():4.0f} p99 {q(tot.tolist(), .99):4d};"
                  f" corr(weekly, placement) {np.corrcoef(wk.sum(1), pl)[0,1]:+.3f}; corr(wins, rank) {np.corrcoef(r['win'][np.arange(n), :, r['focal']].sum(1), rk)[0,1]:+.3f}")
    o = run_economy('casual', 'nfl', 'open', n=n, scenario='B')
    print(f"  casual scenario B (weekly rewards only for human-set lineup weeks): s1 end median {int(st.median(o['end'][0]))}, s5 {int(st.median(o['end'][4]))}")

def longrun(n=1500, seasons=12):
    print(f'long-run check: {n} users per archetype, {seasons} seasons, NFL, turns at window open (does growth stop, and where?)')
    print('archetype  | median end balance at S3 / S6 / S9 / S12 | p10-p90 at S12 | share at the 2,000 cap at S12 | median S12/S9')
    for k in ARCH:
        o = run_economy(k, 'nfl', 'open', n=n, seasons=seasons)
        m = lambda s_: st.median(o['end'][s_ - 1])
        top = o['end'][seasons - 1]
        print(f"{k:10s} | {m(3):6.0f} {m(6):6.0f} {m(9):6.0f} {m(12):6.0f} | {int(q(top, .1))}-{int(q(top, .9))} | "
              f"{sum(x >= P['cap'] for x in top) / n:.3f} | {m(12) / m(9):.3f}")

def worked(user=0, seasons=3):
    for k in ARCH:
        o = run_economy(k, 'nfl', 'open', n=max(user + 1, 50), seasons=seasons)
        print(f'{k} (user {user}, NFL, turns at window open): start {P["start"]}')
        bal = P['start']
        for s in range(seasons):
            c = o['comp'][s][user]; end = o['end'][s][user]
            print(f"  S{s+1}: open {bal:.0f} +allowance {c['allow']} +relief {c['relief']} +weekly {c['weekly']} +placement {c['place']} "
                  f"events {c['events']} wagers {c['bets']:+d} -> end {end:.0f}; rollover carry {carry(end):.0f}")
            bal = carry(end)

def check():
    recovery_replay(); placement_replay(); allowance_check(); timeline_check(); invariants(); placement_stat(N=20000)
    o = run_economy('engaged', 'nfl', 'late', n=300, seasons=2)             # exercises the three-picks assertion on both timings
    assert max(c['picks_max'] for s in range(2) for c in o['comp'][s]) <= 3
    for key in ('humans-6', 'humans-10'):
        o = run_economy('engaged', key, 'open', n=100, seasons=2)
        sh, ends = fmt(key)
        assert all(c['allow'] == 240 for s in range(2) for c in o['comp'][s])
    print('ALL CHECKS PASSED')

# ---------------------------------------------------------------- LEGACY (WITHDRAWN): the previous model, kept only so `compare` can regenerate the before/after.
# Its tables are withdrawn from the design document; do not use it for conclusions.
LP = dict(
    start=600, allowance_total=240, blocks=4,           # allowance 240: OWNER-APPROVED PROVISIONAL playtest value
    weeks=18, win=20, tie=10, loss=5, high_score=10,    # weekly rewards: OWNER-APPROVED PROVISIONAL playtest values; no participation reward
    tie_p=0.03,                                          # modelling assumption only
    place=[200, 120, 70, 70, 40, 20, 10, 10, 0, 0],      # ten ranks: OWNER-APPROVED PROVISIONAL playtest values
    weekly_needs_lineup=False,                           # NOT approved either way: scenario flag (see __main__)
    cap=2000, carry_free=800, carry_rate=0.4, carry_max=1400,
    relief_floor=120, relief_max=2,
    event_price=160, event_max=3,          # positive self events per season
    vig=0.08, stake_cap_frac=0.25, stake_abs=100, block_stake=250,
    max_payout=800, block_profit_cap=400,
)

LARCH = {
    #            lineup%  fantasy win p   events/season  bet stakes/block  bet edge  hoards?
    'casual':     dict(lu=0.6, wp=0.45, ev=1, bets=0,  edge=0.00, place_p=0.0),
    'engaged':    dict(lu=1.0, wp=0.50, ev=3, bets=6,  edge=0.00, place_p=0.0),
    'successful': dict(lu=1.0, wp=0.70, ev=3, bets=6,  edge=0.02, place_p=0.4),
    'unlucky':    dict(lu=1.0, wp=0.30, ev=3, bets=6,  edge=0.00, place_p=0.0),
    'hoarder':    dict(lu=1.0, wp=0.60, ev=0, bets=0,  edge=0.00, place_p=0.25),
}

LCOMP = {}

def legacy_installment(total, n, i):
    """floor(S*i/n) - floor(S*(i-1)/n): deterministic, sums exactly to S over i = 1..n."""
    return total * i // n - total * (i - 1) // n

def legacy_season(bal, a, rng, spent_ev):
    LCOMP.clear(); LCOMP.update(allow=0, relief=0, fantasy=0, place=0, events=0, bets=0)
    income = events_cost = 0
    relief = 0
    wl = 0
    for b in range(LP['blocks']):
        inst = legacy_installment(LP['allowance_total'], LP['blocks'], b + 1)   # cumulative-floor installments: sum exactly to the total
        bal += inst; income += inst; LCOMP['allow'] += inst
        if bal < LP['relief_floor'] and relief < LP['relief_max']:
            g = LP['relief_floor'] - bal; bal += g; income += g; relief += 1; LCOMP['relief'] += g
        # events: spread over blocks, cap by count and by balance
        want = a['ev'] / LP['blocks']
        n = int(want) + (1 if rng.random() < want % 1 else 0)
        for _ in range(n):
            if spent_ev[0] < LP['event_max'] and bal >= LP['event_price']:
                bal -= LP['event_price']; events_cost += LP['event_price']; spent_ev[0] += 1; LCOMP['events'] -= LP['event_price']
        # bets: single moneylines at ~p=.55 avg price; stake limited by caps
        block_net = 0; staked = 0
        for _ in range(a['bets']):
            stake = min(LP['stake_abs'], int(LP['stake_cap_frac'] * bal), LP['block_stake'] - staked, 25 if bal < 400 else 40)
            if stake < 10: break
            staked += stake
            p = 0.55
            odds = 1 / (p * (1 + LP['vig']))
            win = rng.random() < p + a['edge']
            payout = min(int(stake * odds), LP['max_payout'])
            net = payout - stake if win else -stake
            if net > 0:
                net = max(0, min(net, LP['block_profit_cap'] - max(block_net, 0)))
            bal += net; block_net += net; wl += net; LCOMP['bets'] += net
    # fantasy: weekly result reward, plus the high-score bonus judged across ten teams (modelling assumption: a team of
    # strength wp holds the top score with probability 0.10 * (wp/0.5)**2, i.e. 10% for an average team)
    for w in range(LP['weeks']):
        plays = (rng.random() < a['lu']) or not LP['weekly_needs_lineup']
        r = rng.random(); hs = rng.random() < 0.10 * (a['wp'] / 0.5) ** 2
        if plays:
            inc = LP['win'] if r < a['wp'] else (LP['tie'] if r < a['wp'] + LP['tie_p'] else LP['loss'])
            if hs: inc += LP['high_score']
            bal += inc; income += inc; LCOMP['fantasy'] += inc
    # season placement among ten teams: rank = 1 + number of the other nine finishing ahead (each with prob 1 - wp), so an
    # average team (wp 0.5) has expected award 54. Every member is placed (absence alone does not disqualify).
    ahead = sum(1 for _ in range(9) if rng.random() < 1 - a['wp'])
    aw = LP['place'][ahead]; bal += aw; income += aw; LCOMP['place'] += aw
    capped = max(0, bal - LP['cap'])
    LCOMP['capped'] = capped
    bal = min(bal, LP['cap'])
    return bal, income, events_cost, wl

def legacy_run(name, seasons=5, n=4000, seed=7):
    a = LARCH[name]; out = [[] for _ in range(seasons)]; inc = []; wls = []
    for i in range(n):
        rng = random.Random(seed * 100003 + i)
        bal = LP['start']
        for s in range(seasons):
            spent = [0]
            bal, income, ec, wl = legacy_season(bal, a, rng, spent)
            out[s].append(bal)
            if s == 0: inc.append(income); wls.append(wl)
            # rollover
            keep = min(bal, LP['carry_free']) + LP['carry_rate'] * max(0, bal - LP['carry_free'])
            bal = min(keep, LP['carry_max'])
    return out, inc, wls


# ---- Recovery / revision accounting replay (conceptual; checks the design's arithmetic) ----
class W:
    """available A, reserved R, recoveryDue D; per-reward entitlement rows; append-only ledger."""
    def __init__(s, A=0, R=0): s.A, s.R, s.D = A, R, 0; s.ent = {}; s.led = []; s.keys = set()
    def apply(s, lid, n, E):                      # one revision of one logical reward
        key = f"{lid}:r{n}"
        if key in s.keys: return 'noop-duplicate'
        e = s.ent.setdefault(lid, {'rec': 0, 'last': 0, 'd': 0})
        s.keys.add(key)
        if n <= e['last']: s.led.append((key, 0, 0, 0)); return 'stale'
        delta = E - e['rec']
        if delta < 0:
            take = min(-delta, s.A); short = -delta - take
            s.A -= take; s.D += short; e['d'] += short; av, rc = -take, short
        else:
            rep = min(delta, e['d']); e['d'] -= rep; s.D -= rep; s.A += delta - rep; av, rc = delta - rep, -rep
        e['rec'], e['last'] = E, n; s.led.append((key, delta, av, rc)); return f"{delta:+d}"
    def grant(s, amt, eligible=True, rate=50):    # D13 offset applies only to eligible earnings
        off = min(amt * rate // 100, s.D) if eligible else 0
        s.D -= off; s.A += amt - off; return off
    def check(s, lid):                            # invariants
        e = s.ent[lid]; led = sum(x[1] for x in s.led if x[0].startswith(lid + ':'))
        assert led == e['rec'] - e.get('orig', 0) and s.D >= 0 and s.A >= 0 and s.R >= 0
def recovery_replay():
    out = []
    def st(w): return f"A={w.A} R={w.R} D={w.D}"
    # E1 negative then positive (season placement, 1st=200 -> 3rd=70 -> 2nd=120 -> 1st=200)
    w = W(A=60, R=100); w.ent['u1:final'] = {'rec': 200, 'last': 1, 'd': 0, 'orig': 200}
    r = [w.apply('u1:final', 2, 70), st(w)]
    r += [w.apply('u1:final', 3, 120), st(w)]
    r += [w.apply('u1:final', 4, 200), st(w)]
    assert (w.A, w.R, w.D) == (60, 100, 0); w.check('u1:final'); out.append(('E1 neg then pos', r))
    # E1b allowance offset under D13 option A/B (50%), recovery 70
    w = W(A=0, R=100); w.D = 70; out.append(('E1b allowance 60 (eligible)', [w.grant(60), st(w)])); assert (w.A, w.D) == (30, 40)
    w2 = W(A=0, R=100); w2.D = 70; w2.grant(100, eligible=False); assert (w2.A, w2.D) == (100, 70)
    # E2 out of order r1,r3,r2 for weekly 20 (win) -> 30 (win + high score) -> 5 (loss)
    w = W(); w.ent['u2:w3'] = {'rec': 0, 'last': 0, 'd': 0}
    r = [w.apply('u2:w3', 1, 20), w.apply('u2:w3', 3, 30), w.apply('u2:w3', 2, 5), st(w)]
    assert (w.A, w.ent['u2:w3']['rec']) == (30, 30); out.append(('E2 out of order', r))
    w = W(); w.ent['u2:w3'] = {'rec': 0, 'last': 0, 'd': 0}
    for n, e in ((1, 20), (2, 5), (3, 30)): w.apply('u2:w3', n, e)
    assert w.A == 30                                # in-order arrival gives the same result
    # E3 corrected matchup: U1 (A) win 20 -> loss 5, U2 (B) loss 5 -> win + high score 30, U3 (C, old high score) 30 -> win 20
    ws = {'U1': W(A=10), 'U2': W(A=40), 'U3': W(A=500)}
    for u, (a, b) in {'U1': (20, 5), 'U2': (5, 30), 'U3': (30, 20)}.items():
        ws[u].ent['w5'] = {'rec': a, 'last': 1, 'd': 0}
    r = [ws[u].apply('w5', 2, e) for u, e in (('U1', 5), ('U2', 30), ('U3', 20))] + [st(ws[u]) for u in ws]
    assert [(ws[u].A, ws[u].D) for u in ws] == [(0, 5), (65, 0), (490, 0)]; out.append(('E3 matchup+high score', r))
    # E4 season ranking: placements 200/120/70/70/40/20; T1 200->120, T2 120->70, T3 70->200
    ws = {'T1': W(A=500), 'T2': W(A=20), 'T3': W(A=0)}
    for u, a in (('T1', 200), ('T2', 120), ('T3', 70)): ws[u].ent['final'] = {'rec': a, 'last': 1, 'd': 0}
    r = [ws[u].apply('final', 2, e) for u, e in (('T1', 120), ('T2', 70), ('T3', 200))] + [st(ws[u]) for u in ws]
    assert [(ws[u].A, ws[u].D) for u in ws] == [(420, 0), (0, 30), (130, 0)]; out.append(('E4 season ranking', r))
    # E5 reserved stake with recovery D=70, A=0, R=100
    def base():
        w = W(A=0, R=100); w.D = 70; return w
    nw = lambda w: w.A + w.R - w.D
    w = base(); n0 = nw(w); w.R -= 100; a = (st(w), nw(w) - n0)                 # lost
    w = base(); w.R -= 100; w.A += 100; b = (st(w), nw(w) - n0)                 # void refund
    w = base(); w.R -= 100; w.A += 200; c = (st(w), nw(w) - n0)                 # won at 2.00
    w = base(); w.ent['u1:final'] = {'rec': 70, 'last': 2, 'd': 70}; w.apply('u1:final', 3, 200); d = (st(w), nw(w) - n0)
    assert (a[1], b[1], c[1], d[1]) == (-100, 0, 100, 130)
    out.append(('E5 reserved stake lost / refunded / won / +130 correction', [a, b, c, d]))
    # E6 approved D13 policy: 50% of each ELIGIBLE grant, floor, capped at the remaining recovery; NO automatic expiry
    w = W(A=0, R=0); w.D = 70; steps = []
    for label, amt, elig in (('allowance 60', 60, True), ('fantasy weekly 20 (a win)', 20, True), ('fantasy weekly 5', 5, True),
                             ('stake refund 100', 100, False)):
        off = w.grant(amt, eligible=elig); steps.append((label, off, st(w)))
    steps.append(('season rollover (no expiry, no forgiveness)', 0, st(w))); assert w.D == 28
    off = w.grant(60); steps.append(('allowance 60 (cap = remaining 28)', off, st(w)))
    assert (w.A, w.D, off) == (175, 0, 28) and sum(x[1] for x in steps) == 70
    assert W(A=0).grant(1) == 0                               # floor(0.5 * 1) = 0 offsets nothing
    w = W(A=0); w.D = 5; assert w.grant(60) == 5 and w.A == 55 and w.D == 0   # capped at remaining recovery
    out.append(('E6 approved policy, no expiry', steps))
    for k, v in out: print(k, '=>', v)

# ---- Fantasy placement issuance (approved: overall rank among ten, AI unissued, no redistribution; amounts provisional) ----
AWARD = [200, 120, 70, 70, 40, 20, 10, 10, 0, 0]
def placement_replay():
    from itertools import combinations
    pool = sum(AWARD); print('pool if all ten places are human:', pool, 'mean per place', pool / 10)
    for h in (1, 2, 10):                     # equal-skill: human ranks are every h-subset of 1..10, equally likely
        subs = list(combinations(range(10), h)); tot = [sum(AWARD[i] for i in c) for c in subs]
        print(f'{h} human(s) + {10-h} AI: issued mean {sum(tot)/len(tot):g}, min {min(tot)}, max {max(tot)}; unissued (AI places) mean {pool - sum(tot)/len(tot):g}')
        assert abs(sum(tot) / len(tot) - 54 * h) < 1e-9
    # example: ranks fixed
    r1 = {'AI-A': 1, 'Ana': 2, 'Ben': 3, 'Cy': 4, 'AI-B': 5}; member = {'Ana': True, 'Ben': True, 'Cy': False}
    r2 = {'Ana': 1, 'AI-A': 2, 'Cy': 3, 'AI-B': 4, 'Ben': 5}
    ent = lambda r: {u: (AWARD[r[u] - 1] if member[u] else 0) for u in member}   # membership FROZEN at completion
    e1, e2 = ent(r1), ent(r2); d = {u: e2[u] - e1[u] for u in member}
    print('completion entitlements', e1, 'sum', sum(e1.values())); print('after correction', e2, 'sum', sum(e2.values()), 'differences', d)
    # a correction may reduce a frozen-eligible account's entitlement all the way to zero (rank 9 or 10 pays 0)
    r3 = dict(r2, Ben=9); e3 = ent(r3); print('Ben corrected to rank 9:', e3['Ben'], 'difference vs completion', e3['Ben'] - e1['Ben'])
    assert e3['Ben'] == 0 and e3['Ben'] - e1['Ben'] == -70
    # approved seasonal allowance 240: installments sum exactly in every supported format; identical seasonal total
    for S in range(0, 501):
        for n in (2, 4): assert sum(installment(S, n, i) for i in range(1, n + 1)) == S
    print('allowance 240:', [installment(240, 4, i) for i in range(1, 5)], [installment(240, 2, i) for i in range(1, 3)])
    assert [installment(240, 4, i) for i in range(1, 5)] == [60] * 4 and [installment(240, 2, i) for i in (1, 2)] == [120] * 2
    assert e1 == {'Ana': 120, 'Ben': 70, 'Cy': 0} and e2 == {'Ana': 200, 'Ben': 40, 'Cy': 0} and d == {'Ana': 80, 'Ben': -30, 'Cy': 0}


if __name__ == '__main__':
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'tables'
    if cmd == 'recovery': recovery_replay()
    elif cmd == 'placement': placement_replay(); placement_stat()
    elif cmd == 'allowance': allowance_check()
    elif cmd == 'timeline': timeline_check()
    elif cmd == 'stat': invariants(); placement_stat()
    elif cmd == 'ties': ties_study()
    elif cmd == 'compare': compare()
    elif cmd == 'sensitivity': sensitivity()
    elif cmd == 'longrun': longrun()
    elif cmd == 'worked': worked()
    elif cmd == 'check': check()
    else:
        for key, turn in (('nfl', 'open'), ('nfl', 'late'), ('humans-6', 'open'), ('humans-6', 'late')):
            table(key, turn); print()
