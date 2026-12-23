-- Durable storage for an online league.
--
-- The shape follows what `ui-source/src/state/store.ts` already holds, because
-- this is a migration of a working data model into a database rather than a
-- redesign. That produces one deliberate asymmetry worth explaining up front:
--
--   * `league_state.state` is the whole `LeagueState` as JSONB.
--   * Everything else — users, franchises, invites, the event log — is a
--     normal relational table.
--
-- The rules that govern a league (`ui-source/src/state/rules.ts`) are pure
-- functions over an entire `LeagueState`. Shredding that object across thirty
-- tables would mean rewriting every one of them against rows, which is the
-- one thing this work is not allowed to do — those functions are the game,
-- and they're unit-tested. So the document stays whole and the columns
-- alongside it exist for the things a database actually has to do: find a
-- league, know who owns a team, serialise contending writes, and answer "what
-- is waiting on me" without deserialising megabytes.

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  name_folded   TEXT NOT NULL UNIQUE,      -- lower-cased, for case-insensitive login
  password_hash TEXT NOT NULL,             -- scrypt, see online/src/auth.ts
  password_salt TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS leagues (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  commissioner  TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  invite_code   TEXT NOT NULL UNIQUE,
  -- How long a phase waits on an absent GM before the AI plays it for them.
  -- Async play is the point: nobody can be allowed to stall a league forever.
  phase_timeout_hours INTEGER NOT NULL DEFAULT 48,
  -- The draft is the one place order matters enough to need its own clock.
  pick_timeout_hours  INTEGER NOT NULL DEFAULT 12,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at   TIMESTAMPTZ
);

-- The league document. One row per league; `version` is the optimistic
-- concurrency token every write checks and bumps.
CREATE TABLE IF NOT EXISTS league_state (
  league_id     TEXT PRIMARY KEY REFERENCES leagues(id) ON DELETE CASCADE,
  state         JSONB NOT NULL,
  version       BIGINT NOT NULL DEFAULT 1,
  -- Denormalised out of the document so the lobby can list leagues, and the
  -- phase sweeper can find expired ones, without reading every state blob.
  season        INTEGER NOT NULL,
  stage         TEXT NOT NULL,
  week          INTEGER NOT NULL,
  phase_ends_at TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS league_state_deadline_idx
  ON league_state (phase_ends_at) WHERE phase_ends_at IS NOT NULL;

-- One row per team in the league. `user_id` NULL means the AI runs it, which
-- is also what an unclaimed team looks like — there is no third state.
CREATE TABLE IF NOT EXISTS franchises (
  league_id     TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  team_code     TEXT NOT NULL,
  user_id       TEXT REFERENCES users(id) ON DELETE SET NULL,
  gm_id         TEXT NOT NULL,             -- matches LeagueState.gms[].id
  ready         BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen_at  TIMESTAMPTZ,
  PRIMARY KEY (league_id, team_code)
);

CREATE INDEX IF NOT EXISTS franchises_user_idx ON franchises (user_id);

-- How a person's last seat in a league ended. Someone who LEFT may rejoin with the invite code and an open seat; someone
-- the commissioner REMOVED needs the commissioner's explicit re-admission (readmitted_at) first, however well they know
-- the code. One row per (league, user), replaced by the latest exit and deleted when they take a seat again.
CREATE TABLE IF NOT EXISTS league_exits (
  league_id     TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  how           TEXT NOT NULL CHECK (how IN ('left', 'removed')),
  team_code     TEXT,
  ended_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
  readmitted_at TIMESTAMPTZ,
  readmitted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (league_id, user_id)
);

-- Append-only. Every accepted action lands here: it is the league's history,
-- the feed a returning GM reads to find out what happened while they were
-- away, and the audit trail when someone disputes a trade.
CREATE TABLE IF NOT EXISTS events (
  id            BIGSERIAL PRIMARY KEY,
  league_id     TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_user    TEXT REFERENCES users(id) ON DELETE SET NULL,
  team_code     TEXT,
  kind          TEXT NOT NULL,             -- 'trade.accepted', 'draft.pick', …
  summary       TEXT NOT NULL,             -- one line, already written for a human
  detail        JSONB
);

CREATE INDEX IF NOT EXISTS events_league_idx ON events (league_id, id DESC);

-- a commissioner who runs the league without holding a team has no franchise
-- row to record a visit on
ALTER TABLE leagues ADD COLUMN IF NOT EXISTS commissioner_seen_at TIMESTAMPTZ;

-- Sessions are signed cookies rather than rows, so there is no table here on
-- purpose; see online/src/auth.ts. Revoking one user everywhere means bumping
-- their password, which is the same thing most small sites do.

-- One-time data repairs that have already been applied.
--
-- A repair that scans every league document is fine once and wasteful every
-- boot after — the state blobs are ~1.4MB each, and loading them all at once
-- is exactly what the denormalised columns above exist to avoid.
CREATE TABLE IF NOT EXISTS schema_meta (
  key        TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- When each account's password last changed. Session cookies are signed,
-- not stored, so this is what signs out the devices a GM was logged in on
-- before the change: a cookie issued earlier is refused (auth.ts, userById).
-- A logged-out session, by its token id: refused by every process on every route and stream until the token would
-- have expired anyway (auth.ts, revokeSession). Old-format tokens have no id and are not listed here.
CREATE TABLE IF NOT EXISTS revoked_sessions (
  jti        TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS password_changes (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  changed_at TIMESTAMPTZ NOT NULL
);

-- One-time password reset codes. Accounts have no email, so a GM who forgets
-- their password asks their commissioner, who issues one of these.
CREATE TABLE IF NOT EXISTS password_resets (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT NOT NULL,
  code_salt  TEXT NOT NULL,
  issued_by  TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

-- Web Push (online/src/push.ts). The server's VAPID key pair, made on first
-- use; and every device a user has asked to be notified on.
CREATE TABLE IF NOT EXISTS push_keys (
  id          INTEGER PRIMARY KEY,
  public_key  TEXT NOT NULL,
  private_key TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint   TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions (user_id);

-- Online scouting: one random 32-byte salt per league that opted in, kept OUT of the league document (which is sent
-- to every member) so report noise cannot be recomputed by a client. Created with the league, or lazily, once, under
-- the league's row lock. Additive: a league without a row has never scouted, and nothing reads this table for it.
CREATE TABLE IF NOT EXISTS league_secrets (
  league_id  TEXT PRIMARY KEY REFERENCES leagues(id) ON DELETE CASCADE,
  scout_salt BYTEA NOT NULL CHECK (octet_length(scout_salt) = 32),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Points betting (online/src/betting/). Points only: no purchase, cash value, redemption or transfer exists anywhere.
--
-- OWNERSHIP: `points_accounts` and `points_ledger` are the shared points wallet. They are the economy design's
-- to own and extend; betting ships this minimal, provisional shape so that it never needs a second wallet, and
-- is the only writer with ref_kind = 'bet'. Every change to a balance is one ledger row with a unique
-- idempotency key, written in the same transaction as the balance it moves (src/economy/ledger.ts).
CREATE TABLE IF NOT EXISTS points_accounts (
  league_id   TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  available   BIGINT NOT NULL CHECK (available >= 0),
  reserved    BIGINT NOT NULL CHECK (reserved >= 0),
  -- net points won or lost on settled bets, kept apart from what can be spent
  settled_net BIGINT NOT NULL DEFAULT 0,
  -- a correction's clawback the wallet could not cover when it was made: kept (attributed in points_recovery_items), collected only from eligible grants
  recovery_due BIGINT NOT NULL DEFAULT 0 CHECK (recovery_due >= 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, user_id)
);
ALTER TABLE points_accounts ADD COLUMN IF NOT EXISTS recovery_due BIGINT NOT NULL DEFAULT 0 CHECK (recovery_due >= 0);

CREATE TABLE IF NOT EXISTS points_ledger (
  id              BIGSERIAL PRIMARY KEY,
  league_id       TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  kind            TEXT NOT NULL,   -- grant | reserve | release | payout | forfeit | spend | refund_spend | correction
  available_delta BIGINT NOT NULL, -- signed change to spendable points
  reserved_delta  BIGINT NOT NULL, -- signed change to reserved points
  available_after BIGINT NOT NULL,
  reserved_after  BIGINT NOT NULL,
  idempotency_key TEXT NOT NULL,
  ref_kind        TEXT,
  ref_id          TEXT,
  meta            JSONB,
  at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- when the entry may be shown and spent; a reveal-gated entry is posted with a later time
  visible_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (league_id, user_id, idempotency_key),
  FOREIGN KEY (league_id, user_id) REFERENCES points_accounts(league_id, user_id) ON DELETE CASCADE
);

-- An accepted bet. The terms (odds, lines, legs, the teams it depends on) are written once, at acceptance, and never changed.
CREATE TABLE IF NOT EXISTS bets (
  id            TEXT PRIMARY KEY,
  league_id     TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  season        INTEGER NOT NULL,
  bettor_team   TEXT,             -- the NFL team the bettor held when it was accepted
  bettor_gm     TEXT,
  type          TEXT NOT NULL CHECK (type IN ('single','parlay','future')),
  stake         BIGINT NOT NULL CHECK (stake > 0),
  odds_x100     INTEGER NOT NULL,
  total_return  BIGINT NOT NULL,  -- if it wins, stake included, after the payout cap
  capped        BOOLEAN NOT NULL,
  legs          JSONB NOT NULL,
  affects       TEXT[] NOT NULL,  -- every NFL team its settlement depends on
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','sealed','won','lost','push','void')),
  returned      BIGINT,
  leg_results   JSONB,
  -- 'sealed': the season ended before the owner had revealed what the bet depends on. The authoritative outcome is kept here,
  -- never sent to anyone and never posted to the wallet, until the owner reveals it (betting/service.ts revealSealed).
  sealed_status  TEXT CHECK (sealed_status IN ('won','lost','push','void')),
  sealed_return  BIGINT,
  sealed_legs    JSONB,
  sealed_at      TIMESTAMPTZ,
  placement_key TEXT NOT NULL,
  placed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at    TIMESTAMPTZ,
  UNIQUE (league_id, user_id, placement_key),
  FOREIGN KEY (league_id, user_id) REFERENCES points_accounts(league_id, user_id) ON DELETE CASCADE
);
ALTER TABLE bets ADD COLUMN IF NOT EXISTS sealed_status TEXT;
ALTER TABLE bets ADD COLUMN IF NOT EXISTS sealed_return BIGINT;
ALTER TABLE bets ADD COLUMN IF NOT EXISTS sealed_legs JSONB;
ALTER TABLE bets ADD COLUMN IF NOT EXISTS sealed_at TIMESTAMPTZ;
ALTER TABLE bets DROP CONSTRAINT IF EXISTS bets_status_check;
ALTER TABLE bets ADD CONSTRAINT bets_status_check CHECK (status IN ('open','sealed','won','lost','push','void'));
CREATE INDEX IF NOT EXISTS bets_open_idx ON bets (league_id, user_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS bets_sealed_idx ON bets (league_id, user_id) WHERE status = 'sealed';

-- Season-scoped record of who may not newly bet on which NFL team, because they bought an event for or against it.
-- Never deleted: a canceled wager, a departure or a team change leaves it standing.
CREATE TABLE IF NOT EXISTS betting_team_exclusions (
  league_id  TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  season     INTEGER NOT NULL,
  user_id    TEXT NOT NULL,
  team_code  TEXT NOT NULL,
  relation   TEXT NOT NULL CHECK (relation IN ('for','against')),
  source_ref TEXT NOT NULL,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, season, user_id, team_code, source_ref)
);

-- One row per market window. Placement takes it FOR SHARE NOWAIT (never waits through a simulation); the advancement that
-- simulates the window's block UPDATEs it to 'closed' inside its own transaction, which holds it until commit. A row that
-- does not exist yet is created 'open' by whoever needs it first. Nothing in a window row is read by pricing or by the sim.
CREATE TABLE IF NOT EXISTS betting_market_locks (
  league_id TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  lock_key  TEXT NOT NULL,
  status    TEXT NOT NULL DEFAULT 'closed',
  locked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, lock_key)
);
ALTER TABLE betting_market_locks ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'closed';

-- A game that will not be played (or was voided): every leg on it settles as void, odds 1.00.
CREATE TABLE IF NOT EXISTS betting_game_voids (
  league_id TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  season    INTEGER NOT NULL,
  game_key  TEXT NOT NULL,
  reason    TEXT NOT NULL,
  at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, season, game_key)
);

-- The betting DRAFT: one row per market window (the fixed board and the turn cursor). It is outside
-- the league document on purpose, so a selection never invalidates a prepared block and preparation never touches it.
-- Recovery owed by a wallet, attributed to what created it (a corrected reward's logical id). points_accounts.recovery_due is
-- always the sum of owed over these rows. Collection takes the OLDEST first; a positive correction of the same reward cancels
-- its own row at 100%. Rows are never deleted (owed drops to 0).
CREATE TABLE IF NOT EXISTS points_recovery_items (
  league_id  TEXT   NOT NULL,
  user_id    TEXT   NOT NULL,
  reward_key TEXT   NOT NULL,
  owed       BIGINT NOT NULL DEFAULT 0 CHECK (owed >= 0),
  seq        BIGSERIAL,
  PRIMARY KEY (league_id, user_id, reward_key),
  FOREIGN KEY (league_id, user_id) REFERENCES points_accounts (league_id, user_id) ON DELETE CASCADE
);

-- Fantasy reward entitlements (wallet side). The reader recognises a reward only after the fantasy block that holds it has been DISCLOSED
-- (a block.disclosable event); `pending_amount` is the entitlement of the highest revision seen, `recognised` is what the wallet has posted.
-- Nothing here is ever sent to a client. The reader is OFF unless rewards are approved and enabled (fantasyRewards.ts).
CREATE TABLE IF NOT EXISTS reward_entitlements (
  league_id      TEXT NOT NULL,
  logical_id     TEXT NOT NULL,
  user_id        TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('fantasy_weekly', 'fantasy_placement')),
  season         INTEGER NOT NULL,
  week           INTEGER,
  -- pinned when the reward is FIRST recognised; every later revision is computed under them
  rule_version   TEXT NOT NULL,
  formula_version TEXT,
  competition_size INTEGER,
  competition_format TEXT,
  last_revision  INTEGER NOT NULL,
  pending_amount BIGINT NOT NULL CHECK (pending_amount >= 0),
  recognised     BIGINT NOT NULL DEFAULT 0 CHECK (recognised >= 0),
  posted         BOOLEAN NOT NULL DEFAULT FALSE,
  disclosed      BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (league_id, logical_id)
);
-- One row per reward key `reward:<logical id>:r<revision>` ever applied or refused: the idempotency record (a stale revision is a zero entry).
CREATE TABLE IF NOT EXISTS reward_applications (
  league_id  TEXT NOT NULL,
  key        TEXT NOT NULL,
  logical_id TEXT NOT NULL,
  revision   INTEGER NOT NULL,
  outcome    TEXT NOT NULL CHECK (outcome IN ('posted', 'unchanged', 'stale_revision')),
  delta      BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (league_id, key)
);

CREATE TABLE IF NOT EXISTS betting_drafts (
  league_id       TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  window_key      TEXT NOT NULL,
  season          INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'complete')),
  cursor          JSONB NOT NULL,
  version         INTEGER NOT NULL DEFAULT 1,
  turn_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),  -- informational only: nothing acts on it, there is no turn clock
  completed_at    TIMESTAMPTZ,
  PRIMARY KEY (league_id, window_key)
);
-- the fixed board (participants x 3 offerings) and how the draft ended: complete | checkpoint | commissioner
ALTER TABLE betting_drafts ADD COLUMN IF NOT EXISTS offerings JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE betting_drafts ADD COLUMN IF NOT EXISTS completed_by TEXT;

-- One row per claimed offering. The primary key IS the exclusivity: exactly one selection can ever hold an offering.
CREATE TABLE IF NOT EXISTS betting_claims (
  league_id    TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  window_key   TEXT NOT NULL,
  offering_key TEXT NOT NULL,
  market_key   TEXT,
  user_id      TEXT NOT NULL,
  bet_id       TEXT NOT NULL,
  claimed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, window_key, offering_key)
);
CREATE INDEX IF NOT EXISTS betting_claims_user_idx ON betting_claims (league_id, window_key, user_id, market_key);
