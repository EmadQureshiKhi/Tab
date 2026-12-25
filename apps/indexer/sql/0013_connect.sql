-- Requests to connect: a website or an agent asks a person to let a key charge
-- them, and the person's page and the website's server meet here for the
-- fifteen minutes a request is good for.
--
-- Not a projection and not on the chain. A row is deleted an hour after its
-- request ran out, and nothing here can approve or charge anything: the request
-- is signed by whoever asks, the consent by the key it is about.
CREATE TABLE indexer.connect_request (
  code          text PRIMARY KEY,
  -- SHA-256 of the signed text, so one signed request has one code.
  digest        text NOT NULL UNIQUE,
  payload       text NOT NULL,
  public_key    text NOT NULL,
  signature     text NOT NULL,
  -- SHA-256 of the key with which whoever asked reads who opened it.
  read_key_hash text NOT NULL,
  opened        boolean NOT NULL DEFAULT false,
  declined      boolean NOT NULL DEFAULT false,
  created_at    bigint NOT NULL,
  expires_at    bigint NOT NULL
);
CREATE INDEX connect_request_expiry ON indexer.connect_request (expires_at);

-- The ME IDs that want to approve it, each with the key's consent once it is given.
CREATE TABLE indexer.connect_person (
  code      text NOT NULL REFERENCES indexer.connect_request (code) ON DELETE CASCADE,
  did       text NOT NULL,
  signature text,
  asked_at  bigint NOT NULL,
  PRIMARY KEY (code, did)
);
