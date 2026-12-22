"""Provisional points-economy Monte Carlo (design aid only; not repo code)."""
import random, statistics as st

P = dict(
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

ARCH = {
    #            lineup%  fantasy win p   events/season  bet stakes/block  bet edge  hoards?
    'casual':     dict(lu=0.6, wp=0.45, ev=1, bets=0,  edge=0.00, place_p=0.0),
    'engaged':    dict(lu=1.0, wp=0.50, ev=3, bets=6,  edge=0.00, place_p=0.0),
    'successful': dict(lu=1.0, wp=0.70, ev=3, bets=6,  edge=0.02, place_p=0.4),
    'unlucky':    dict(lu=1.0, wp=0.30, ev=3, bets=6,  edge=0.00, place_p=0.0),
    'hoarder':    dict(lu=1.0, wp=0.60, ev=0, bets=0,  edge=0.00, place_p=0.25),
}

COMP = {}

def installment(total, n, i):
    """floor(S*i/n) - floor(S*(i-1)/n): deterministic, sums exactly to S over i = 1..n."""
    return total * i // n - total * (i - 1) // n

def season(bal, a, rng, spent_ev):
    COMP.clear(); COMP.update(allow=0, relief=0, fantasy=0, place=0, events=0, bets=0)
    income = events_cost = 0
    relief = 0
    wl = 0
    for b in range(P['blocks']):
        inst = installment(P['allowance_total'], P['blocks'], b + 1)   # cumulative-floor installments: sum exactly to the total
        bal += inst; income += inst; COMP['allow'] += inst
        if bal < P['relief_floor'] and relief < P['relief_max']:
            g = P['relief_floor'] - bal; bal += g; income += g; relief += 1; COMP['relief'] += g
        # events: spread over blocks, cap by count and by balance
        want = a['ev'] / P['blocks']
        n = int(want) + (1 if rng.random() < want % 1 else 0)
        for _ in range(n):
            if spent_ev[0] < P['event_max'] and bal >= P['event_price']:
                bal -= P['event_price']; events_cost += P['event_price']; spent_ev[0] += 1; COMP['events'] -= P['event_price']
        # bets: single moneylines at ~p=.55 avg price; stake limited by caps
        block_net = 0; staked = 0
        for _ in range(a['bets']):
            stake = min(P['stake_abs'], int(P['stake_cap_frac'] * bal), P['block_stake'] - staked, 25 if bal < 400 else 40)
            if stake < 10: break
            staked += stake
            p = 0.55
            odds = 1 / (p * (1 + P['vig']))
            win = rng.random() < p + a['edge']
            payout = min(int(stake * odds), P['max_payout'])
            net = payout - stake if win else -stake
            if net > 0:
                net = max(0, min(net, P['block_profit_cap'] - max(block_net, 0)))
            bal += net; block_net += net; wl += net; COMP['bets'] += net
    # fantasy: weekly result reward, plus the high-score bonus judged across ten teams (modelling assumption: a team of
    # strength wp holds the top score with probability 0.10 * (wp/0.5)**2, i.e. 10% for an average team)
    for w in range(P['weeks']):
        plays = (rng.random() < a['lu']) or not P['weekly_needs_lineup']
        r = rng.random(); hs = rng.random() < 0.10 * (a['wp'] / 0.5) ** 2
        if plays:
            inc = P['win'] if r < a['wp'] else (P['tie'] if r < a['wp'] + P['tie_p'] else P['loss'])
            if hs: inc += P['high_score']
            bal += inc; income += inc; COMP['fantasy'] += inc
    # season placement among ten teams: rank = 1 + number of the other nine finishing ahead (each with prob 1 - wp), so an
    # average team (wp 0.5) has expected award 54. Every member is placed (absence alone does not disqualify).
    ahead = sum(1 for _ in range(9) if rng.random() < 1 - a['wp'])
    aw = P['place'][ahead]; bal += aw; income += aw; COMP['place'] += aw
    capped = max(0, bal - P['cap'])
    COMP['capped'] = capped
    bal = min(bal, P['cap'])
    return bal, income, events_cost, wl

def run(name, seasons=5, n=4000, seed=7):
    a = ARCH[name]; out = [[] for _ in range(seasons)]; inc = []; wls = []
    for i in range(n):
        rng = random.Random(seed * 100003 + i)
        bal = P['start']
        for s in range(seasons):
            spent = [0]
            bal, income, ec, wl = season(bal, a, rng, spent)
            out[s].append(bal)
            if s == 0: inc.append(income); wls.append(wl)
            # rollover
            keep = min(bal, P['carry_free']) + P['carry_rate'] * max(0, bal - P['carry_free'])
            bal = min(keep, P['carry_max'])
    return out, inc, wls

def worked(name, user=0, seasons=3, seed=7):
    """One concrete user (the same RNG stream as user #`user` in run()), season by season."""
    a = ARCH[name]; rng = random.Random(seed * 100003 + user); bal = P['start']
    print(f"{name} (user {user}): start {bal}")
    for s_ in range(seasons):
        spent = [0]
        before = bal
        bal, income, ec, wl = season(bal, a, rng, spent)
        c = dict(COMP)
        keep = min(bal, P['carry_free']) + P['carry_rate'] * max(0, bal - P['carry_free'])
        keep = min(keep, P['carry_max'])
        print(f"  S{s_+1}: open {before:.0f} +allow {c['allow']} +relief {c['relief']} +fantasy {c['fantasy']} +placement {c['place']} "
              f"events {c['events']} bets {c['bets']:+d} -> end {bal:.0f}; rollover carry {keep:.0f}")
        bal = keep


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
    import sys
    if len(sys.argv) > 1 and sys.argv[1] == 'placement':
        placement_replay(); sys.exit(0)
    if len(sys.argv) > 1 and sys.argv[1] == 'recovery':
        recovery_replay(); sys.exit(0)
    if len(sys.argv) > 1 and sys.argv[1] == 'worked':
        for k in ARCH: worked(k)
        sys.exit(0)
    for needs in (False, True):
        P['weekly_needs_lineup'] = needs
        print(f"-- weekly results pay {'only for weeks with a human-set lineup (scenario B, NOT approved)' if needs else 'for every human-owned team week (scenario A, NOT approved either way)'}")
        print('archetype | s1 income | end-of-season balance median (p10-p90) by season 1..5')
        for k in ARCH:
            out, inc, wls = run(k)
            row = []
            for s_ in range(5):
                xs = sorted(out[s_]); row.append(f"{int(st.median(xs))} ({int(xs[len(xs)//10])}-{int(xs[len(xs)*9//10])})")
            print(f"{k:10s}| {int(st.mean(inc)):4d} | " + ' | '.join(row) + f" | s1 bet net mean {st.mean(wls):+.0f}")
    P['weekly_needs_lineup'] = False
    out, inc, wls = run('engaged')
    print('engaged mean season-1 income', round(st.mean(inc)))
