-- tab-rounds 0.3.0: Merkle-mode rounds and the published trees.

-- How a round holds its split: 'lines' (appended lines, `pay`) or 'merkle'
-- (a sealed root, `claim`). Rounds created before 0.3.0 emit no
-- tab_round_mode and stay 'lines'. No CHECK: a value a later contract adds
-- must never stop the fold.
ALTER TABLE indexer.round ADD COLUMN mode text NOT NULL DEFAULT 'lines';
-- The sealed Merkle root of the current split version (Merkle rounds only); a
-- new split version clears it.
ALTER TABLE indexer.round ADD COLUMN root text;
-- Whether every line or leaf is processed, as the last tab_round_paid or
-- tab_round_claimed said.
ALTER TABLE indexer.round ADD COLUMN done boolean NOT NULL DEFAULT false;

-- Published tree documents. Not a projection: nothing in the raw log carries
-- the leaves, so a refold keeps these rows. A tree is stored only after it was
-- rebuilt and found equal to the round's sealed root, line count, total and
-- split version, and it is served only while the round's projected split
-- version and root still name it.
CREATE TABLE indexer.round_tree (
  round_id      bigint NOT NULL,
  split_version integer NOT NULL,
  root          text NOT NULL,
  line_count    integer NOT NULL,
  total         numeric(39, 0) NOT NULL,
  -- The canonical TreeDocument JSON (the rebuilt tree, never the posted bytes).
  document      text NOT NULL,
  -- Every node hash, level by level from the leaves up, 32 bytes each: proofs
  -- are read from here without rebuilding the tree.
  nodes         bytea NOT NULL,
  stored_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (round_id, split_version, root)
);
-- Proofs read 32-byte slices; uncompressed storage lets Postgres read a slice
-- without loading the whole value.
ALTER TABLE indexer.round_tree ALTER COLUMN nodes SET STORAGE EXTERNAL;

-- Each stored tree's leaves, for the claim of one address.
CREATE TABLE indexer.round_tree_leaf (
  round_id      bigint NOT NULL,
  split_version integer NOT NULL,
  root          text NOT NULL,
  leaf_index    integer NOT NULL,
  address       text NOT NULL,
  did           text NOT NULL,
  amount        numeric(39, 0) NOT NULL,
  note_hash     text NOT NULL,
  PRIMARY KEY (round_id, split_version, root, leaf_index),
  FOREIGN KEY (round_id, split_version, root) REFERENCES indexer.round_tree ON DELETE CASCADE
);
CREATE UNIQUE INDEX round_tree_leaf_address ON indexer.round_tree_leaf (round_id, split_version, root, address);
