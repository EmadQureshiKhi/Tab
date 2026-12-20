-- tab-rounds 0.4.0: version 2 Merkle trees and pro rata returns.

-- The version of the current split's sealed tree: tab_tree_sealed sets 1 and
-- tab_tree_version (emitted right after it from 0.4.0 on) sets the real one,
-- so a seal before 0.4.0 stays version 1. The top hash is version 2's only.
ALTER TABLE indexer.round ADD COLUMN tree_version integer NOT NULL DEFAULT 1;
ALTER TABLE indexer.round ADD COLUMN top_hash text;
-- Who gets the unspent pool: 'refund_to' (every round created before 0.4.0)
-- or 'pro_rata' (a round whose creation emitted tab_round_contribution).
-- No CHECK: a value a later contract adds must never stop the fold.
ALTER TABLE indexer.round ADD COLUMN return_rule text NOT NULL DEFAULT 'refund_to';
ALTER TABLE indexer.round ADD COLUMN funders integer NOT NULL DEFAULT 0;

-- What each address added to a pro rata round, and what it got back.
CREATE TABLE indexer.round_contribution (
  round_id      bigint NOT NULL,
  funder        text NOT NULL,
  amount        numeric(39, 0) NOT NULL,
  -- Set by tab_contribution_returned at close or cancel.
  returned      numeric(39, 0),
  returned_to   text,
  height        bigint NOT NULL,
  PRIMARY KEY (round_id, funder)
);

-- The version of a stored tree; its `nodes` hold 32-byte hashes in version 1
-- and 48-byte values (hash, then sum) in version 2.
ALTER TABLE indexer.round_tree ADD COLUMN tree_version integer NOT NULL DEFAULT 1;
