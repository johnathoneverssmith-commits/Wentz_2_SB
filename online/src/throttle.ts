/**
 * A brake on password guessing.
 *
 * The league server is a public URL with accounts on it, and `/auth/login`
 * was answerable as fast as the network allowed — scrypt makes each guess
 * cost the *server* something, but nothing stopped an attacker making
 * thousands of them against a name they had seen in a league.
 *
 * In memory on purpose. A shared counter in Postgres would be exact across
 * restarts and replicas, at the price of a write on every sign-in attempt,
 * and this runs as one process for a group of friends. A restart forgiving
 * the counter is an acceptable loss; the attack this stops is a sustained
 * one, and sustained attacks do not get a free restart.
 */
const WINDOW_MS = 15 * 60_000;
const MAX_ATTEMPTS = 10;

interface Bucket {
  count: number;
  /** When the window opened; the whole bucket resets after it passes. */
  since: number;
}

const buckets = new Map<string, Bucket>();

/** Stop unbounded growth from scattered single attempts. */
function sweepStale(now: number): void {
  if (buckets.size < 1000) return;
  for (const [key, b] of buckets) {
    if (now - b.since > WINDOW_MS) buckets.delete(key);
  }
}

/**
 * Records one attempt and says whether this key has run out of them.
 *
 * Keyed on whatever the caller considers the actor — here the client address
 * and the name being tried, together, so one person fumbling their own
 * password cannot lock out someone else's account by name alone.
 */
export function tooManyAttempts(key: string, now = Date.now(), max = MAX_ATTEMPTS): boolean {
  sweepStale(now);
  const b = buckets.get(key);
  if (!b || now - b.since > WINDOW_MS) {
    buckets.set(key, { count: 1, since: now });
    return false;
  }
  b.count += 1;
  return b.count > max;
}

/** A successful sign-in clears the slate for that key. */
export function clearAttempts(key: string): void {
  buckets.delete(key);
}

/** Seconds until this key may try again, for the Retry-After header. */
export function retryAfterSeconds(key: string, now = Date.now()): number {
  const b = buckets.get(key);
  if (!b) return 0;
  return Math.max(1, Math.ceil((b.since + WINDOW_MS - now) / 1000));
}

/** Test seam: forget everything. */
export function resetThrottle(): void {
  buckets.clear();
  nameBudgets.clear();
}

/**
 * The per-NAME guess budget.
 *
 * A ceiling that blocks everyone after N attempts under a name would let
 * anybody lock a GM out of their own account just by failing under it. So
 * nothing here ever blocks a person who can prove they are the account's
 * owner's device, and the budget SLOWS rather than stops everyone else:
 *
 *  - an attempt from a *known device* (a signed device cookie set by an
 *    earlier successful sign-in) is not counted against the budget and is not
 *    gated by it;
 *  - any other attempt spends one unit of the name's budget (NAME_FREE per
 *    window, across all addresses). Once spent, further unknown-device
 *    attempts are admitted one per NAME_SLOT_MS for that name, however many
 *    addresses they come from. So address rotation buys an attacker at most
 *    NAME_FREE + window/NAME_SLOT_MS guesses per window per name, while a
 *    right password from a new device still gets through at the next slot;
 *  - a successful sign-in refunds the unit it spent, so a legitimate GM's own
 *    sign-ins do not eat the budget the attacker is draining.
 *
 * Limitation, stated plainly: an attacker who sends a request at every slot
 * opening can occupy the slots, so a GM on a brand-new device may need several
 * tries while an attack is under way. Known devices and the commissioner's
 * reset code (which this budget does not gate) are the way around it.
 */
const NAME_FREE = 30;
const NAME_SLOT_MS = 30_000;

interface NameBudget {
  count: number;
  since: number;
  /** Earliest time the next over-budget attempt is admitted. */
  nextSlot: number;
}
const nameBudgets = new Map<string, NameBudget>();

/**
 * Admit (or refuse) one unknown-device attempt under a name. Returns 0 when
 * admitted, else the seconds until the next slot. Counts the attempt.
 */
export function admitNameAttempt(name: string, now = Date.now()): number {
  const key = name.trim().toLowerCase();
  if (nameBudgets.size > 5000) {
    for (const [k, b] of nameBudgets) if (now - b.since > WINDOW_MS && now >= b.nextSlot) nameBudgets.delete(k);
  }
  let b = nameBudgets.get(key);
  if (!b || (now - b.since > WINDOW_MS && now >= b.nextSlot)) {
    b = { count: 0, since: now, nextSlot: 0 };
    nameBudgets.set(key, b);
  }
  if (b.count < NAME_FREE) {
    b.count += 1;
    return 0;
  }
  if (now < b.nextSlot) return Math.max(1, Math.ceil((b.nextSlot - now) / 1000));
  b.nextSlot = now + NAME_SLOT_MS;
  b.count += 1;
  return 0;
}

/** A correct password: give back the unit it spent. */
export function refundNameAttempt(name: string): void {
  const b = nameBudgets.get(name.trim().toLowerCase());
  if (b && b.count > 0) b.count -= 1;
}

/**
 * The address a sign-in attempt is counted against.
 *
 * `X-Forwarded-For` is a list the CLIENT starts and every proxy appends to, so
 * only the LAST entry — the address our own proxy saw — is evidence, and only
 * when a proxy we operate really sits in front (Render sets `RENDER`; anything
 * else says so with `TRUST_PROXY=1`). A server reached directly has no such
 * proxy: the whole header is the caller's, so it is ignored and the socket's
 * own address is used.
 */
export function clientAddressOf(
  forwardedFor: string | string[] | undefined,
  socketAddress: string | undefined,
  trustProxy = process.env.TRUST_PROXY === "1" || Boolean(process.env.RENDER),
): string {
  if (trustProxy) {
    const raw = Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor;
    const last = raw?.split(",").pop()?.trim();
    if (last) return last;
  }
  return socketAddress || "unknown";
}
