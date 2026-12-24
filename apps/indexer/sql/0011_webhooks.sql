-- Webhook subscriptions. A subscription is a filter and a position in the
-- events feed (0010): everything after the position that matches is still to be
-- sent. The feed's entries are written in the transaction that stores the
-- events, so the queue is complete the moment the events are, and an event has
-- one entry for good, so a rescan or a refold queues nothing again.
--
-- Not a projection, and not on the chain: these two tables are the only ones
-- that cannot be read again from it.
CREATE TABLE indexer.webhook (
  id              text PRIMARY KEY,
  address         text NOT NULL,
  url             text NOT NULL,
  -- The filter (`WebhookFilter`).
  types           text[] NOT NULL,
  service_id      text,
  did             text,
  round_id        bigint,
  -- The secret itself is never stored: it is derived from the id and this
  -- number with the key in INDEXER_WEBHOOK_KEY.
  secret_version  integer NOT NULL DEFAULT 1,
  rotated_at      bigint,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  paused_reason   text,
  created_at      bigint NOT NULL,
  -- Every feed entry up to here has been sent, or did not match.
  position        bigint NOT NULL,
  delivered_at    bigint,
  delivered_id    text,
  -- The run of failures the endpoint is in, all null while it answers.
  failures        integer NOT NULL DEFAULT 0,
  failing_since   bigint,
  failure_reason  text,
  failure_event   text,
  next_attempt_at bigint NOT NULL DEFAULT 0,
  -- Who is sending to it now, and until when nobody else may.
  lease           text,
  lease_until     bigint NOT NULL DEFAULT 0
);
CREATE INDEX webhook_address ON indexer.webhook (address);
CREATE INDEX webhook_due ON indexer.webhook (next_attempt_at) WHERE status = 'active';

-- Signed requests already taken, kept until their signature runs out.
CREATE TABLE indexer.webhook_request (
  digest     text PRIMARY KEY,
  expires_at bigint NOT NULL
);
CREATE INDEX webhook_request_expiry ON indexer.webhook_request (expires_at);
