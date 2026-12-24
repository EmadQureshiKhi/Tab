-- The events feed: the order events became known to this index, which only ever grows.
--
-- A position on the chain cannot be a resumable cursor: a rescan can find an
-- event below positions a reader has already passed. So each applied event of
-- `raw_event` gets the next number here once, in the transaction that stores
-- it, and keeps it. A rescan or a refold finds its entry already there and
-- adds nothing; an event found late is appended, and every reader sees it.
--
-- Not a projection: `PROJECTION_TABLES` must never list these tables, because
-- the numbering cannot be folded again from the log.
CREATE TABLE indexer.feed (
  seq         bigint PRIMARY KEY CHECK (seq > 0),
  -- `<transaction hash>-<index in the transaction's full event list>`: the
  -- event's place on the chain, so the same on every index that reads it.
  event_id    text NOT NULL UNIQUE,
  height      bigint NOT NULL,
  tx_index    integer NOT NULL,
  event_index integer NOT NULL,
  -- The public type and what the event is about (`events.ts`).
  type        text NOT NULL,
  service_id  text,
  did         text,
  round_id    bigint
);
-- A person's last limit, to tell a changed one from one computed again.
CREATE INDEX feed_limit ON indexer.feed (did, seq) WHERE type = 'credit.limit_set';

CREATE TABLE indexer.feed_state (
  -- One row.
  one          boolean PRIMARY KEY DEFAULT true CHECK (one),
  -- Names this numbering. A database built again numbers events afresh, so a
  -- cursor of another generation is refused rather than misread.
  generation   text NOT NULL,
  last_seq     bigint NOT NULL DEFAULT 0,
  -- Every applied event up to this height has its entry.
  synced_to    bigint NOT NULL DEFAULT 0
);
INSERT INTO indexer.feed_state (generation) VALUES (replace(gen_random_uuid()::text, '-', ''));
