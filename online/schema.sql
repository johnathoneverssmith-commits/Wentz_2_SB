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
-- the block a weekly reward belongs to (learned at its disclosure): a block's weeks are paid as ONE posting
ALTER TABLE reward_entitlements ADD COLUMN IF NOT EXISTS block_first INTEGER;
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

-- The first season a reward consumer may pay in a league: written the first time it reads the league with rewards on, never moved, so
-- turning rewards on never pays the seasons already played (fantasyRewards.ts).
CREATE TABLE IF NOT EXISTS reward_floors (
  league_id   TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  consumer    TEXT NOT NULL,
  from_season INTEGER NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, consumer)
);

-- What an ended season really was, kept ONLY when a bet of it was still open at rollover (finalizing it failed): the games and
-- bracket are cleared by the rollover, so without this a later checkpoint could not settle it and the stake would stay reserved.
CREATE TABLE IF NOT EXISTS betting_season_records (
  league_id TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  season    INTEGER NOT NULL,
  record    JSONB NOT NULL,
  at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, season)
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

-- Fantasy football prototype (online/src/fantasy/*, docs/fantasy_football.md).
-- Entirely additive and separate from `league_state`: a fantasy write never bumps a league version, so it cannot
-- invalidate a prepared block or wake every open tab. Per-league serialisation is `fantasy_leagues FOR UPDATE`
-- (taken after a `league_state FOR SHARE`, which is what orders a lineup against NFL advancement).
CREATE TABLE IF NOT EXISTS fantasy_leagues (
  league_id        TEXT PRIMARY KEY REFERENCES leagues(id) ON DELETE CASCADE,
  season           INTEGER NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('enrollment','drafting','active','closed')),
  draft_seed       BIGINT,                         -- private: never sent to a client
  draft_completion TEXT,                           -- 'draft' (finished by the teams) | 'rule' (finished by the regular-season rule)
  pick_no          INTEGER NOT NULL DEFAULT 0,     -- the draft's turn token: the next overall pick, 0-based
  pick_deadline    TIMESTAMPTZ,
  plan             JSONB,                          -- {"ends":[4,9,13,18],"weeks":18}: the lineup blocks
  note             TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fantasy_teams (
  league_id    TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  team_id      TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('human','ai')),
  user_id      TEXT REFERENCES users(id) ON DELETE SET NULL,   -- ownership follows the ACCOUNT, never an NFL seat
  manager_key  TEXT,
  name         TEXT NOT NULL,
  slot         INTEGER CHECK (slot BETWEEN 0 AND 9),           -- draft position and schedule slot, set when the draft starts
  autopilot    BOOLEAN NOT NULL DEFAULT FALSE,
  autopilot_note TEXT,
  enrolled_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, team_id),
  UNIQUE (league_id, user_id),
  UNIQUE (league_id, slot)
);

CREATE TABLE IF NOT EXISTS fantasy_players (
  league_id   TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  player_id   TEXT NOT NULL,
  name        TEXT NOT NULL,
  position    TEXT NOT NULL,
  age         INTEGER NOT NULL,
  team        TEXT NOT NULL,
  overall     INTEGER NOT NULL,
  career_ppg  DOUBLE PRECISION,
  PRIMARY KEY (league_id, player_id)
);

CREATE TABLE IF NOT EXISTS fantasy_picks (
  league_id  TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  pick_no    INTEGER NOT NULL,
  team_id    TEXT NOT NULL,
  player_id  TEXT NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('human','ai','autopick','rule')),
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, pick_no),
  UNIQUE (league_id, player_id),                    -- one NFL player, one fantasy roster
  FOREIGN KEY (league_id, team_id) REFERENCES fantasy_teams(league_id, team_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS fantasy_blocks (
  league_id   TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  first_week  INTEGER NOT NULL,
  last_week   INTEGER NOT NULL,
  snapshot    JSONB NOT NULL,                       -- LockSnapshot: teams, byes, officially-out at the lock point
  stats_ok    BOOLEAN NOT NULL,
  locked_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, first_week)
);
-- the NFL checkpoint that LEFT this block (the advance that starts the next one, or leaves the regular season): its disclosure point
-- how many fantasy teams this league's competition has: 10, or fewer where the league's NFL teams hold too few eligible players for ten
ALTER TABLE fantasy_leagues ADD COLUMN IF NOT EXISTS team_count INTEGER NOT NULL DEFAULT 10;
ALTER TABLE fantasy_blocks ADD COLUMN IF NOT EXISTS exit_version TEXT;
ALTER TABLE fantasy_blocks ADD COLUMN IF NOT EXISTS exited_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS fantasy_week_stats (
  league_id  TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  week       INTEGER NOT NULL,
  player_id  TEXT NOT NULL,
  stats      JSONB NOT NULL,                        -- supported categories only (scoring.ts)
  PRIMARY KEY (league_id, week, player_id)
);

CREATE TABLE IF NOT EXISTS fantasy_lineups (
  league_id   TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  team_id     TEXT NOT NULL,
  block_first INTEGER NOT NULL,
  starters    JSONB NOT NULL,
  bench       JSONB NOT NULL,
  rev         INTEGER NOT NULL DEFAULT 1,           -- the lineup's own token: a submit names the rev it saw
  source      TEXT NOT NULL CHECK (source IN ('human','ai','autopilot','carry')),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, team_id, block_first),
  FOREIGN KEY (league_id, team_id) REFERENCES fantasy_teams(league_id, team_id) ON DELETE CASCADE
);

-- Fantasy: recovery, finality, corrections and provenance (additive; every statement is idempotent).
--  hook_version   the NFL league version the fantasy commit hook last finished for. When it differs from league_state.version
--                 the hook failed (its SAVEPOINT was rolled back) or has not run, and the next fantasy call catches up from the
--                 NFL document's own checkpoint journal.
--  revision       bumped by an audited correction; part of any reward idempotency key.
ALTER TABLE fantasy_leagues ADD COLUMN IF NOT EXISTS hook_version TEXT;
ALTER TABLE fantasy_leagues ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
ALTER TABLE fantasy_blocks  ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE fantasy_blocks  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'journal';   -- 'journal' | 'ledger' (legacy, last block only)
ALTER TABLE fantasy_blocks  ADD COLUMN IF NOT EXISTS nfl_version TEXT;                         -- the NFL commit that locked it
ALTER TABLE fantasy_lineups ADD COLUMN IF NOT EXISTS set_by TEXT;                              -- user id, or 'system'
ALTER TABLE fantasy_lineups ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;
ALTER TABLE fantasy_lineups ADD COLUMN IF NOT EXISTS lock_version TEXT;

CREATE TABLE IF NOT EXISTS fantasy_corrections (
  id          BIGSERIAL PRIMARY KEY,
  league_id   TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  block_first INTEGER NOT NULL,
  week        INTEGER NOT NULL,
  player_id   TEXT NOT NULL,
  old_stats   JSONB,
  new_stats   JSONB,
  revision    INTEGER NOT NULL,                     -- the block revision this correction produced
  reason      TEXT NOT NULL,
  actor       TEXT NOT NULL,                        -- user id of the commissioner
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fantasy_corrections_league ON fantasy_corrections (league_id, block_first);

-- Fantasy: integration facts for a reward consumer (this is a READ interface; nothing here is a wallet, balance or amount).
-- Facts are immutable once written (UPDATE is refused by trigger); a correction writes revision n+1 that supersedes n.
-- The outbox is append-only, with a gapless per-league `seq` assigned under the fantasy row lock, so a consumer keeps one
-- cursor per league and can never skip an event that committed late.
ALTER TABLE fantasy_teams   ADD COLUMN IF NOT EXISTS autopilot_by TEXT;
ALTER TABLE fantasy_teams   ADD COLUMN IF NOT EXISTS autopilot_at TIMESTAMPTZ;
ALTER TABLE fantasy_leagues ADD COLUMN IF NOT EXISTS season_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE fantasy_lineups ADD COLUMN IF NOT EXISTS provenance TEXT;     -- human_submitted | human_delegated | automatic_fallback
ALTER TABLE fantasy_lineups ADD COLUMN IF NOT EXISTS actor TEXT;          -- the user id, or 'system'
ALTER TABLE fantasy_lineups ADD COLUMN IF NOT EXISTS provenance_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS fantasy_week_facts (
  league_id     TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  season        INTEGER NOT NULL,
  week          INTEGER NOT NULL,
  team_id       TEXT NOT NULL,
  revision      INTEGER NOT NULL,
  supersedes    INTEGER,
  batch_id      TEXT NOT NULL,
  owner_kind    TEXT NOT NULL CHECK (owner_kind IN ('user','ai','none')),
  owner_user_id TEXT,
  hundredths    INTEGER NOT NULL,
  opponent_team_id TEXT NOT NULL,
  result        TEXT NOT NULL CHECK (result IN ('W','L','T')),
  high_score    BOOLEAN NOT NULL,
  lineup_provenance TEXT NOT NULL,
  lineup_actor  TEXT NOT NULL,
  lineup_at     TIMESTAMPTZ,
  finalised_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, season, week, team_id, revision),
  CHECK ((owner_kind = 'user') = (owner_user_id IS NOT NULL))     -- an AI team can never carry a user id
);

CREATE TABLE IF NOT EXISTS fantasy_season_facts (
  league_id     TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  season        INTEGER NOT NULL,
  team_id       TEXT NOT NULL,
  revision      INTEGER NOT NULL,
  supersedes    INTEGER,
  batch_id      TEXT NOT NULL,
  owner_kind    TEXT NOT NULL CHECK (owner_kind IN ('user','ai','none')),
  owner_user_id TEXT,
  rank          INTEGER NOT NULL,
  wins          INTEGER NOT NULL,
  losses        INTEGER NOT NULL,
  ties          INTEGER NOT NULL,
  points_hundredths INTEGER NOT NULL,
  finalised_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, season, team_id, revision),
  CHECK ((owner_kind = 'user') = (owner_user_id IS NOT NULL))
);
-- season facts carry the competition they were played in (frozen with the facts: a revision restates the same values)
ALTER TABLE fantasy_season_facts ADD COLUMN IF NOT EXISTS competition_size INTEGER;
ALTER TABLE fantasy_season_facts ADD COLUMN IF NOT EXISTS human_teams INTEGER;
ALTER TABLE fantasy_season_facts ADD COLUMN IF NOT EXISTS ai_teams INTEGER;
ALTER TABLE fantasy_season_facts ADD COLUMN IF NOT EXISTS format_version TEXT;

CREATE TABLE IF NOT EXISTS fantasy_events (
  league_id  TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL,                          -- gapless per league, assigned under the fantasy row lock
  event_id   TEXT NOT NULL UNIQUE,
  kind       TEXT NOT NULL CHECK (kind IN ('week.finalized','week.revised','season.completed','season.revised','block.disclosable')),
  batch_id   TEXT NOT NULL UNIQUE,
  dedupe_key TEXT NOT NULL,
  season     INTEGER NOT NULL,
  week       INTEGER,
  payload    JSONB NOT NULL,                            -- complete facts for every affected team; never an amount
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, seq),
  UNIQUE (league_id, dedupe_key)
);

-- the kind list grew (block.disclosable): widen the constraint on a database created before it, once
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'fantasy_events'::regclass AND contype = 'c' AND conname = 'fantasy_events_kind_check' AND pg_get_constraintdef(oid) NOT LIKE '%block.disclosable%') THEN
    ALTER TABLE fantasy_events DROP CONSTRAINT fantasy_events_kind_check;
    ALTER TABLE fantasy_events ADD CONSTRAINT fantasy_events_kind_check CHECK (kind IN ('week.finalized','week.revised','season.completed','season.revised','block.disclosable'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS fantasy_event_cursors (
  consumer   TEXT NOT NULL,
  league_id  TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  last_seq   INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, league_id)
);

-- a repair request is idempotent: the same (league, request id) returns the first answer and writes nothing
CREATE TABLE IF NOT EXISTS fantasy_repairs (
  league_id  TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  repair_id  TEXT NOT NULL,
  result     JSONB NOT NULL,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, request_id)
);
ALTER TABLE fantasy_corrections ADD COLUMN IF NOT EXISTS repair_id TEXT;

-- immutability: a fact, an event and a locked lineup are never edited (a league's deletion still cascades)
CREATE OR REPLACE FUNCTION fantasy_refuse_update() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'fantasy: % rows are append-only', TG_TABLE_NAME; END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS fantasy_week_facts_immutable ON fantasy_week_facts;
CREATE TRIGGER fantasy_week_facts_immutable BEFORE UPDATE ON fantasy_week_facts FOR EACH ROW EXECUTE FUNCTION fantasy_refuse_update();
DROP TRIGGER IF EXISTS fantasy_season_facts_immutable ON fantasy_season_facts;
CREATE TRIGGER fantasy_season_facts_immutable BEFORE UPDATE ON fantasy_season_facts FOR EACH ROW EXECUTE FUNCTION fantasy_refuse_update();
DROP TRIGGER IF EXISTS fantasy_events_immutable ON fantasy_events;
CREATE TRIGGER fantasy_events_immutable BEFORE UPDATE ON fantasy_events FOR EACH ROW EXECUTE FUNCTION fantasy_refuse_update();
CREATE OR REPLACE FUNCTION fantasy_refuse_locked_lineup_update() RETURNS trigger AS $$
BEGIN IF OLD.locked_at IS NOT NULL THEN RAISE EXCEPTION 'fantasy: a locked lineup is immutable'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS fantasy_lineups_locked ON fantasy_lineups;
CREATE TRIGGER fantasy_lineups_locked BEFORE UPDATE ON fantasy_lineups FOR EACH ROW EXECUTE FUNCTION fantasy_refuse_locked_lineup_update();

-- Fantasy's per-block checkpoint journal (what a regular-season block produced and who was where at its start). Fantasy-owned:
-- it lives here, not in the NFL league document, so nothing fantasy does can change a simulation input or unprepare a block.
-- Written by the same transaction that commits the block's games (online/src/db.ts), read by the commit hook and by recovery.
CREATE TABLE IF NOT EXISTS fantasy_journal (
  league_id   TEXT NOT NULL REFERENCES fantasy_leagues(league_id) ON DELETE CASCADE,
  season      INTEGER NOT NULL,
  block_first INTEGER NOT NULL,
  entry       JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, season, block_first)
);

-- facts: how many share the week's top score; what decided each rank; membership frozen at the season-completing checkpoint
ALTER TABLE fantasy_week_facts   ADD COLUMN IF NOT EXISTS high_score_holders INTEGER NOT NULL DEFAULT 1;
ALTER TABLE fantasy_season_facts ADD COLUMN IF NOT EXISTS decided_by TEXT NOT NULL DEFAULT 'none';
ALTER TABLE fantasy_season_facts ADD COLUMN IF NOT EXISTS member_at_completion BOOLEAN;
ALTER TABLE fantasy_season_facts ADD COLUMN IF NOT EXISTS completion_checkpoint TEXT NOT NULL DEFAULT '';

-- The two side games' per-league switches (online/src/sideGames.ts). Every league made from now on gets a row (both on unless its creator
-- opted out). NOTHING is back-filled: a league without a row was made before this table, and its betting stays off.
CREATE TABLE IF NOT EXISTS league_side_games (
  league_id  TEXT PRIMARY KEY REFERENCES leagues(id) ON DELETE CASCADE,
  fantasy    BOOLEAN NOT NULL,
  betting    BOOLEAN NOT NULL,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A block of games being played week by week, ahead of the transaction that commits it (online/src/stepRunner.ts). One row per
-- league, removed by that commit. `data` is the league after `done` weeks, compressed: results nobody has seen, so no route
-- reads it. `sealed_until` closes the league to changes that would alter the games while a press waits for them; `press` is
-- that press, for the next server to finish if this one stops.
CREATE TABLE IF NOT EXISTS block_runs (
  league_id    TEXT PRIMARY KEY REFERENCES leagues(id) ON DELETE CASCADE,
  fingerprint  TEXT NOT NULL,
  done         INTEGER NOT NULL DEFAULT 0,
  total        INTEGER NOT NULL,
  data         BYTEA,
  owner        TEXT,
  sealed_until TIMESTAMPTZ,
  press        JSONB,
  press_at     TIMESTAMPTZ,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The simulating book (online/src/betting/book.ts): its own replays of a betting window's first week, kept so a restart carries on
-- where it was. `secret` is the book's own dice, unrelated to the league's. Nothing here is ever sent to a client.
CREATE TABLE IF NOT EXISTS betting_books (
  league_id   TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  window_key  TEXT NOT NULL,
  week        INTEGER NOT NULL,
  secret      BYTEA NOT NULL,
  replays     INTEGER NOT NULL DEFAULT 0,
  -- team -> digest of the public roster the replays were played with
  rosters     JSONB NOT NULL,
  scores      JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (league_id, window_key)
);

-- The fortune shop (online/src/fortune): the league's switch (off unless its commissioner turns it on) and what was bought.
-- A purchase is outside the league document, so buying shows nobody anything.
ALTER TABLE league_side_games ADD COLUMN IF NOT EXISTS fortune BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS fortune_purchases (
  id          TEXT PRIMARY KEY,
  league_id   TEXT NOT NULL REFERENCES leagues(id) ON DELETE CASCADE,
  season      INTEGER NOT NULL,
  win         TEXT NOT NULL CHECK (win IN ('preseason','deadline')),
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  buyer_team  TEXT NOT NULL,
  target_team TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('boost','jinx','protect','raise')),
  price       INTEGER NOT NULL CHECK (price > 0),
  client_key  TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','applied','superseded','refunded')),
  seq         BIGSERIAL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (league_id, user_id, client_key)
);
CREATE INDEX IF NOT EXISTS fortune_purchases_open ON fortune_purchases (league_id, season, status);
