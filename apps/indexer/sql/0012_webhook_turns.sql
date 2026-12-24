-- Whose turn it is to be sent something. Turns are counted, not timed, so the
-- order is exact however short a turn was: the address whose last turn is the
-- oldest goes next, and it has one turn whether it holds one subscription or
-- five. A subscription whose endpoint was slow in its last turn, or is failing,
-- waits behind every one that is neither.
CREATE SEQUENCE indexer.webhook_turn;

ALTER TABLE indexer.webhook
  ADD COLUMN last_turn bigint NOT NULL DEFAULT 0,
  ADD COLUMN slow boolean NOT NULL DEFAULT false;
