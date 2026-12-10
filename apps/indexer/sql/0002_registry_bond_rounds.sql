-- Version 2: the registry's pause flag, dropped and expiring changes and its
-- config; tab-bond's two-step vault; tab-rounds' line-by-line outcomes.

ALTER TABLE indexer.service ADD COLUMN paused boolean NOT NULL DEFAULT false;

ALTER TABLE indexer.pending_change
  ADD COLUMN expires_at bigint,
  ADD COLUMN drop_reason text CHECK (drop_reason IS NULL OR drop_reason IN ('superseded', 'expired')),
  ADD COLUMN superseded_by bigint;
ALTER TABLE indexer.pending_change DROP CONSTRAINT pending_change_status_check;
ALTER TABLE indexer.pending_change ADD CONSTRAINT pending_change_status_check
  CHECK (status IN ('queued', 'applied', 'cancelled', 'dropped'));

-- The registry's config as applied changes set it: timelock_secs,
-- max_settlement_window_secs, curation, tab_contracts, and migrate:<contract>.
CREATE TABLE indexer.registry_config (
  key       text PRIMARY KEY,
  value     jsonb NOT NULL,
  change_id bigint NOT NULL,
  height    bigint NOT NULL
);

-- A vault proposed to tab-bond, until it is accepted or cancelled.
CREATE TABLE indexer.vault_proposal (
  contract     text PRIMARY KEY,
  vault        text NOT NULL,
  proposed_by  text NOT NULL,
  accept_after bigint NOT NULL,
  status       text NOT NULL CHECK (status IN ('proposed', 'cancelled', 'accepted')),
  cancelled_by text,
  height       bigint NOT NULL
);

-- Lines paid or skipped (the round is done when this equals line_count), and
-- what went back to refund_to at close or cancel (skipped lines included).
ALTER TABLE indexer.round
  ADD COLUMN processed integer NOT NULL DEFAULT 0,
  ADD COLUMN returned numeric(39, 0) NOT NULL DEFAULT 0;

-- How often a line was skipped (a retry that still fails skips it again).
ALTER TABLE indexer.round_line ADD COLUMN skip_count integer NOT NULL DEFAULT 0;

-- Why quorum dropped an approval: no_id, inactive, kyc or other_did.
ALTER TABLE indexer.approval ADD COLUMN dropped_reason text;
