-- The indexer's schema, version 1.
--
-- Applied once by the migration runner (`src/db.ts`), inside a transaction and
-- under an advisory lock, and recorded in indexer.migration.
--
-- Two kinds of table:
--
-- * The raw log (`raw_event`): every Tab event of a trusted contract, keyed by
--   where the chain put it, (height, tx_index, event_index), where event_index
--   is the event's place in its transaction's full event list. It is the
--   record; everything else is derived from it.
-- * Projections: services, bonds, owners, agents, tabs, deliveries and the rest,
--   each a fold of the raw log in position order. `rebuild` truncates them and
--   folds the log again, and the tests hold the incremental fold to it.
--
-- Amounts are numeric (base units, up to 128 bits); heights, sequence numbers
-- and times are bigint (times are unix seconds of block time).

CREATE TABLE indexer.cursor (
  stream      text PRIMARY KEY,
  last_height bigint NOT NULL CHECK (last_height >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Block times of every height that holds an indexed event.
CREATE TABLE indexer.block (
  height bigint PRIMARY KEY CHECK (height > 0),
  time   bigint NOT NULL
);

CREATE TABLE indexer.raw_event (
  height      bigint  NOT NULL CHECK (height > 0),
  tx_index    integer NOT NULL CHECK (tx_index >= 0),
  event_index integer NOT NULL CHECK (event_index >= 0),
  tx_hash     text    NOT NULL CHECK (tx_hash ~ '^[0-9A-F]{64}$'),
  block_time  bigint  NOT NULL,
  contract    text    NOT NULL,
  -- The event name without the `tab_` prefix.
  name        text    NOT NULL,
  -- Attributes as emitted, `none` read as null.
  attributes  jsonb   NOT NULL,
  -- Contract state read at the event's height where the event alone does not
  -- carry what a projection needs (prices, a queued change, a round's lines).
  enrichment  jsonb,
  -- Why the event is not applied, or null when it is.
  problem     text,
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE INDEX raw_event_tx ON indexer.raw_event (tx_hash);
CREATE INDEX raw_event_name ON indexer.raw_event (name, height DESC, tx_index DESC, event_index DESC);

-- ------------------------------------------------------------------ registry

CREATE TABLE indexer.service (
  service_id             text PRIMARY KEY,
  owner                  text NOT NULL,
  owner_did              text NOT NULL,
  operator               text NOT NULL,
  denoms                 text[] NOT NULL,
  -- [{denom, address}]; empty when the registration could not be read back.
  collections            jsonb NOT NULL,
  settlement_window_secs bigint NOT NULL,
  dispute_window_secs    bigint NOT NULL,
  tier                   text NOT NULL CHECK (tier IN ('permissionless', 'curated')),
  registered_at          bigint NOT NULL,
  registered_height      bigint NOT NULL,
  tx_hash                text NOT NULL,
  updated_height         bigint NOT NULL
);

CREATE TABLE indexer.price (
  service_id text NOT NULL,
  tool       text NOT NULL,
  denom      text NOT NULL,
  unit_price numeric(39, 0) NOT NULL CHECK (unit_price > 0),
  set_height bigint NOT NULL,
  PRIMARY KEY (service_id, tool, denom)
);

CREATE TABLE indexer.pending_change (
  change_id      bigint PRIMARY KEY,
  target         text NOT NULL,
  kind           text NOT NULL,
  proposer       text NOT NULL,
  eta            bigint NOT NULL,
  -- The queued change as the registry held it, or null when it could not be read.
  body           jsonb,
  status         text NOT NULL CHECK (status IN ('queued', 'applied', 'cancelled')),
  queued_at      bigint NOT NULL,
  queued_height  bigint NOT NULL,
  closed_height  bigint,
  cancelled_by   text
);
CREATE INDEX pending_change_target ON indexer.pending_change (target, status);

-- ---------------------------------------------------------------------- bond

CREATE TABLE indexer.bond (
  service_id     text NOT NULL,
  denom          text NOT NULL,
  staked         numeric(39, 0) NOT NULL DEFAULT 0,
  withdrawn      numeric(39, 0) NOT NULL DEFAULT 0,
  taken          numeric(39, 0) NOT NULL DEFAULT 0,
  pending        numeric(39, 0) NOT NULL DEFAULT 0,
  notice_ends    bigint,
  free           numeric(39, 0) NOT NULL DEFAULT 0,
  updated_height bigint NOT NULL,
  PRIMARY KEY (service_id, denom)
);

-- The vault address each contract was told (`tab_vault_set`).
CREATE TABLE indexer.vault_link (
  contract text PRIMARY KEY,
  vault    text NOT NULL,
  height   bigint NOT NULL
);

-- ---------------------------------------------------------------------- book

CREATE TABLE indexer.owner (
  did               text PRIMARY KEY,
  main              text NOT NULL,
  guardian          text,
  frozen            boolean NOT NULL DEFAULT false,
  frozen_by         text,
  registered_at     bigint NOT NULL,
  registered_height bigint NOT NULL,
  delinquent_tabs   integer NOT NULL DEFAULT 0 CHECK (delinquent_tabs >= 0)
);
CREATE UNIQUE INDEX owner_main ON indexer.owner (main);

CREATE TABLE indexer.agent (
  agent          text PRIMARY KEY,
  did            text NOT NULL,
  label          text,
  expiry         bigint NOT NULL,
  -- [{denom, maxSpend}]
  caps           jsonb NOT NULL,
  revoked        boolean NOT NULL DEFAULT false,
  added_at       bigint NOT NULL,
  updated_height bigint NOT NULL
);
CREATE INDEX agent_did ON indexer.agent (did);

-- What deliveries charged each agent, per denom (against its caps).
CREATE TABLE indexer.agent_spent (
  agent text NOT NULL,
  denom text NOT NULL,
  spent numeric(39, 0) NOT NULL,
  PRIMARY KEY (agent, denom)
);

CREATE TABLE indexer.authorisation (
  agent          text NOT NULL,
  service_id     text NOT NULL,
  denom          text NOT NULL,
  did            text NOT NULL,
  max            numeric(39, 0) NOT NULL,
  spent          numeric(39, 0) NOT NULL DEFAULT 0,
  expiry         bigint NOT NULL,
  active         boolean NOT NULL,
  updated_height bigint NOT NULL,
  PRIMARY KEY (agent, service_id, denom)
);

CREATE TABLE indexer.delegate (
  agent          text NOT NULL,
  delegate       text NOT NULL,
  did            text NOT NULL,
  expiry         bigint NOT NULL,
  active         boolean NOT NULL,
  updated_height bigint NOT NULL,
  PRIMARY KEY (agent, delegate)
);

-- The services a person authorised or settled with, per denom, in the order
-- the book adds them (at most 32): the input to the bond cap.
CREATE TABLE indexer.counterparty (
  did        text NOT NULL,
  denom      text NOT NULL,
  service_id text NOT NULL,
  ordinal    integer NOT NULL,
  PRIMARY KEY (did, denom, service_id)
);

CREATE TABLE indexer.tab (
  did               text NOT NULL,
  service_id        text NOT NULL,
  denom             text NOT NULL,
  last_seq          bigint NOT NULL DEFAULT 0,
  settled_seq       bigint NOT NULL DEFAULT 0,
  -- Unsettled `open` deliveries, less what prepaid credit paid at delivery.
  open              numeric(39, 0) NOT NULL DEFAULT 0,
  prepaid           numeric(39, 0) NOT NULL DEFAULT 0,
  cum_total         numeric(39, 0) NOT NULL DEFAULT 0,
  cum_prepaid       numeric(39, 0) NOT NULL DEFAULT 0,
  first_delivery_at bigint,
  delinquent_seq    bigint,
  financed_seq      bigint NOT NULL DEFAULT 0,
  updated_height    bigint NOT NULL,
  PRIMARY KEY (did, service_id, denom)
);
CREATE INDEX tab_service ON indexer.tab (service_id);

CREATE TABLE indexer.delivery (
  did          text NOT NULL,
  service_id   text NOT NULL,
  denom        text NOT NULL,
  seq          bigint NOT NULL,
  agent        text NOT NULL,
  tool         text NOT NULL,
  units        bigint NOT NULL,
  unit_price   numeric(39, 0) NOT NULL,
  amount       numeric(39, 0) NOT NULL,
  from_prepaid numeric(39, 0) NOT NULL,
  nonce        bigint NOT NULL,
  claim_hash   text NOT NULL,
  at           bigint NOT NULL,
  -- From the service's windows in force when the delivery was recorded; null
  -- when the service was not indexed.
  settle_by    bigint,
  dispute_by   bigint,
  cum_total    numeric(39, 0) NOT NULL,
  cum_prepaid  numeric(39, 0) NOT NULL,
  state        text NOT NULL CHECK (state IN ('open', 'disputed', 'contested', 'escalated', 'refunded', 'upheld')),
  settled      boolean NOT NULL DEFAULT false,
  height       bigint NOT NULL,
  tx_index     integer NOT NULL,
  event_index  integer NOT NULL,
  tx_hash      text NOT NULL,
  PRIMARY KEY (did, service_id, denom, seq)
);
CREATE INDEX delivery_position ON indexer.delivery (height DESC, tx_index DESC, event_index DESC);
CREATE INDEX delivery_agent ON indexer.delivery (agent, height DESC);
CREATE INDEX delivery_overdue ON indexer.delivery (settle_by) WHERE state = 'open' AND NOT settled;

CREATE TABLE indexer.rejection (
  height      bigint NOT NULL,
  tx_index    integer NOT NULL,
  event_index integer NOT NULL,
  tx_hash     text NOT NULL,
  item_index  bigint NOT NULL,
  code        integer NOT NULL,
  reason      text NOT NULL,
  agent       text,
  service_id  text,
  at          bigint NOT NULL,
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE INDEX rejection_service ON indexer.rejection (service_id, height DESC);

CREATE TABLE indexer.settlement (
  height      bigint NOT NULL,
  tx_index    integer NOT NULL,
  event_index integer NOT NULL,
  tx_hash     text NOT NULL,
  did         text NOT NULL,
  service_id  text NOT NULL,
  denom       text NOT NULL,
  from_seq    bigint NOT NULL,
  through_seq bigint NOT NULL,
  due         numeric(39, 0) NOT NULL,
  to_service  numeric(39, 0) NOT NULL,
  fee         numeric(39, 0) NOT NULL,
  to_vault    numeric(39, 0) NOT NULL,
  to_prepaid  numeric(39, 0) NOT NULL,
  on_time     boolean NOT NULL,
  payer       text NOT NULL,
  settled_at  bigint NOT NULL,
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE INDEX settlement_did ON indexer.settlement (did, height DESC);
CREATE INDEX settlement_service ON indexer.settlement (service_id, height DESC);

-- The settlement records the book keeps per person and denom: a ring of 512,
-- the oldest overwritten, as the contract stores them.
CREATE TABLE indexer.history (
  did               text NOT NULL,
  denom             text NOT NULL,
  ring_index        integer NOT NULL CHECK (ring_index >= 0 AND ring_index < 512),
  ordinal           bigint NOT NULL,
  service_id        text NOT NULL,
  amount            numeric(39, 0) NOT NULL,
  settled_at        bigint NOT NULL,
  first_delivery_at bigint NOT NULL,
  curated           boolean NOT NULL,
  bonded            boolean NOT NULL,
  on_time           boolean NOT NULL,
  height            bigint NOT NULL,
  tx_hash           text NOT NULL,
  PRIMARY KEY (did, denom, ring_index)
);

CREATE TABLE indexer.prepayment (
  height      bigint NOT NULL,
  tx_index    integer NOT NULL,
  event_index integer NOT NULL,
  tx_hash     text NOT NULL,
  ref         text NOT NULL,
  payer       text NOT NULL,
  service_id  text NOT NULL,
  denom       text NOT NULL,
  amount      numeric(39, 0) NOT NULL,
  fee         numeric(39, 0) NOT NULL,
  at          bigint NOT NULL,
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE INDEX prepayment_ref ON indexer.prepayment (ref);

CREATE TABLE indexer.delinquency (
  height      bigint NOT NULL,
  tx_index    integer NOT NULL,
  event_index integer NOT NULL,
  tx_hash     text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('marked', 'cleared')),
  did         text NOT NULL,
  service_id  text NOT NULL,
  denom       text NOT NULL,
  seq         bigint NOT NULL,
  marked_by   text,
  at          bigint NOT NULL,
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE INDEX delinquency_did ON indexer.delinquency (did, height DESC);

CREATE TABLE indexer.limit_cache (
  did         text NOT NULL,
  denom       text NOT NULL,
  tier        text NOT NULL,
  value       numeric(39, 0) NOT NULL,
  computed_at bigint NOT NULL,
  height      bigint NOT NULL,
  PRIMARY KEY (did, denom)
);

CREATE TABLE indexer.dispute (
  did          text NOT NULL,
  service_id   text NOT NULL,
  denom        text NOT NULL,
  seq          bigint NOT NULL,
  amount       numeric(39, 0) NOT NULL,
  reason_hash  text NOT NULL,
  contest_hash text,
  status       text NOT NULL CHECK (status IN ('open', 'contested', 'escalated', 'refunded', 'upheld')),
  deadline     bigint NOT NULL,
  opened_at    bigint NOT NULL,
  resolved_by  text CHECK (resolved_by IS NULL OR resolved_by IN ('service', 'curation', 'deadline')),
  resolved_at  bigint,
  paid_to      text,
  tx_hash      text NOT NULL,
  updated_height bigint NOT NULL,
  PRIMARY KEY (did, service_id, denom, seq)
);
CREATE INDEX dispute_live ON indexer.dispute (deadline) WHERE status IN ('open', 'contested', 'escalated');

-- Who paid whom, for "has this payer paid this address before": settlements and
-- prepayments to a collection address, dispute releases, round payouts.
CREATE TABLE indexer.payment (
  height       bigint NOT NULL,
  tx_index     integer NOT NULL,
  event_index  integer NOT NULL,
  line         integer NOT NULL DEFAULT 0,
  tx_hash      text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('settlement', 'prepayment', 'dispute_release', 'round_payout')),
  from_address text NOT NULL,
  to_address   text NOT NULL,
  denom        text NOT NULL,
  amount       numeric(39, 0) NOT NULL,
  at           bigint NOT NULL,
  PRIMARY KEY (height, tx_index, event_index, line)
);
CREATE INDEX payment_pair ON indexer.payment (from_address, to_address, height);

-- -------------------------------------------------------------------- rounds

CREATE TABLE indexer.round (
  round_id      bigint PRIMARY KEY,
  creator       text NOT NULL,
  creator_did   text NOT NULL,
  region        text NOT NULL,
  min_kyc       integer NOT NULL,
  denom         text NOT NULL,
  pool          numeric(39, 0) NOT NULL,
  approvers     text[] NOT NULL,
  quorum        integer NOT NULL,
  approve_by    bigint NOT NULL,
  pay_by        bigint NOT NULL,
  refund_to     text,
  title         text,
  purpose_hash  text,
  split_version integer NOT NULL DEFAULT 0,
  records_hash  text,
  draft_hash    text,
  split_hash    text,
  line_count    integer NOT NULL DEFAULT 0,
  total         numeric(39, 0) NOT NULL DEFAULT 0,
  cursor        integer NOT NULL DEFAULT 0,
  paid          numeric(39, 0) NOT NULL DEFAULT 0,
  skipped       numeric(39, 0) NOT NULL DEFAULT 0,
  refunded      numeric(39, 0) NOT NULL DEFAULT 0,
  approvals     integer NOT NULL DEFAULT 0,
  status        text NOT NULL CHECK (status IN ('open', 'drafting', 'sealed', 'approved', 'closed', 'cancelled')),
  created_at    bigint NOT NULL,
  created_height bigint NOT NULL,
  updated_height bigint NOT NULL
);
CREATE INDEX round_status ON indexer.round (status);

CREATE TABLE indexer.round_line (
  round_id      bigint NOT NULL,
  split_version integer NOT NULL,
  line_index    integer NOT NULL,
  address       text NOT NULL,
  did           text,
  amount        numeric(39, 0) NOT NULL,
  note_hash     text NOT NULL,
  state         text NOT NULL CHECK (state IN ('pending', 'paid', 'skipped')),
  skip_reason   text,
  settled_height bigint,
  tx_hash       text,
  PRIMARY KEY (round_id, split_version, line_index)
);

CREATE TABLE indexer.approval (
  round_id      bigint NOT NULL,
  split_version integer NOT NULL,
  approver      text NOT NULL,
  did           text NOT NULL,
  approved_at   bigint NOT NULL,
  revoked       boolean NOT NULL DEFAULT false,
  height        bigint NOT NULL,
  PRIMARY KEY (round_id, split_version, approver)
);

CREATE TABLE indexer.payout (
  round_id      bigint NOT NULL,
  split_version integer NOT NULL,
  line_index    integer NOT NULL,
  address       text NOT NULL,
  amount        numeric(39, 0) NOT NULL,
  height        bigint NOT NULL,
  tx_hash       text NOT NULL,
  at            bigint NOT NULL,
  PRIMARY KEY (round_id, split_version, line_index)
);
CREATE INDEX payout_address ON indexer.payout (address);
