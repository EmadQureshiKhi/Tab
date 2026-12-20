-- tab-book 0.6.0: the cover pool and split disputes.

-- An escalated dispute curation never rules on ends `split`: half the escrow
-- back to the payer, half released to the service.
ALTER TABLE indexer.delivery DROP CONSTRAINT delivery_state_check;
ALTER TABLE indexer.delivery ADD CONSTRAINT delivery_state_check
  CHECK (state IN ('open', 'disputed', 'contested', 'escalated', 'refunded', 'upheld', 'split'));
ALTER TABLE indexer.dispute DROP CONSTRAINT dispute_status_check;
ALTER TABLE indexer.dispute ADD CONSTRAINT dispute_status_check
  CHECK (status IN ('open', 'contested', 'escalated', 'refunded', 'upheld', 'split'));

-- What the cover pool has paid on a tab and not had back (`tab_cover_paid`,
-- `tab_cover_refilled`).
ALTER TABLE indexer.tab ADD COLUMN covered numeric(39, 0) NOT NULL DEFAULT 0;

-- Each denom's cover pool as its last event left it. The pool's share of
-- each fee has no event, so between events this lags the book's
-- `cover_pool` query; every `tab_cover_*` event carries the pool afterwards.
CREATE TABLE indexer.cover_pool (
  denom  text PRIMARY KEY,
  amount numeric(39, 0) NOT NULL,
  height bigint NOT NULL
);
