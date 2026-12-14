-- Tab Vault (phase two) and the vault hooks of tab-book and tab-bond.

-- The vault that financed a tab's financed range (from the vault's
-- tab_vault_advanced in the same transaction as tab_financed).
ALTER TABLE indexer.tab ADD COLUMN financed_by text;

-- What a vault paid a service in the message that financed its deliveries.
ALTER TABLE indexer.payment DROP CONSTRAINT payment_kind_check;
ALTER TABLE indexer.payment ADD CONSTRAINT payment_kind_check
  CHECK (kind IN ('settlement', 'prepayment', 'dispute_release', 'round_payout', 'financing'));

-- Money tab-book holds for a vault after a failed hook, until delivered.
CREATE TABLE indexer.vault_hook (
  contract   text NOT NULL,
  hook_id    bigint NOT NULL,
  did        text NOT NULL,
  service_id text NOT NULL,
  denom      text NOT NULL,
  source     text NOT NULL CHECK (source IN ('settlement', 'dispute_release')),
  seq        bigint NOT NULL,
  amount     numeric(39, 0) NOT NULL,
  vault      text NOT NULL,
  status     text NOT NULL CHECK (status IN ('held', 'delivered')),
  height     bigint NOT NULL,
  PRIMARY KEY (contract, hook_id)
);

-- A vault a contract replaced; tab-bond keeps holding services to its
-- requirement until it is released.
CREATE TABLE indexer.replaced_vault (
  contract        text NOT NULL,
  vault           text NOT NULL,
  replaced_height bigint NOT NULL,
  released_height bigint,
  PRIMARY KEY (contract, vault)
);

-- Each vault's pool as its events report it: assets and shares at the last
-- deposit, queue and idle cash at the last fill, realised income and losses.
CREATE TABLE indexer.vault_pool (
  contract      text PRIMARY KEY,
  total_assets  numeric(39, 0) NOT NULL DEFAULT 0,
  total_shares  numeric(39, 0) NOT NULL DEFAULT 0,
  queued_shares numeric(39, 0) NOT NULL DEFAULT 0,
  idle          numeric(39, 0) NOT NULL DEFAULT 0,
  income        numeric(39, 0) NOT NULL DEFAULT 0,
  losses        numeric(39, 0) NOT NULL DEFAULT 0,
  height        bigint NOT NULL
);

-- Each vault's parameters in force, and a proposal waiting to apply.
CREATE TABLE indexer.vault_params (
  contract     text PRIMARY KEY,
  params       jsonb,
  pending      jsonb,
  accept_after bigint,
  height       bigint NOT NULL
);

-- Every vault event, with its attributes: deposits, redemptions, fills,
-- withdrawals, advances, collections, losses, recoveries, service payments.
CREATE TABLE indexer.vault_activity (
  height      bigint NOT NULL,
  tx_index    integer NOT NULL,
  event_index integer NOT NULL,
  contract    text NOT NULL,
  kind        text NOT NULL,
  did         text,
  service_id  text,
  lender      text,
  amount      numeric(39, 0),
  data        jsonb NOT NULL,
  tx_hash     text NOT NULL,
  at          bigint NOT NULL,
  PRIMARY KEY (height, tx_index, event_index)
);
CREATE INDEX vault_activity_contract ON indexer.vault_activity (contract, height);
