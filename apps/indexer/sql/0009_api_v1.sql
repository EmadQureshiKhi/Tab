-- Indexes for the public /v1 lists: every filter it offers has one, in the order its pages are read.
CREATE INDEX service_tier ON indexer.service (tier, service_id);
CREATE INDEX service_owner ON indexer.service (owner);
CREATE INDEX service_operator ON indexer.service (operator);
CREATE INDEX agent_did_page ON indexer.agent (did, agent);
CREATE INDEX tab_service_page ON indexer.tab (service_id, did, denom);
CREATE INDEX tab_delinquent ON indexer.tab (service_id, did, denom) WHERE delinquent_seq IS NOT NULL;
CREATE INDEX delivery_did ON indexer.delivery (did, height DESC, tx_index DESC, event_index DESC);
CREATE INDEX delivery_service ON indexer.delivery (service_id, height DESC, tx_index DESC, event_index DESC);
CREATE INDEX delivery_state ON indexer.delivery (state, height DESC, tx_index DESC, event_index DESC);
CREATE INDEX settlement_payer ON indexer.settlement (payer, height DESC);
CREATE INDEX history_page ON indexer.history (did, denom, ordinal DESC);
CREATE INDEX dispute_page ON indexer.dispute (opened_at, did, service_id, denom, seq);
CREATE INDEX dispute_did ON indexer.dispute (did, opened_at);
CREATE INDEX dispute_service ON indexer.dispute (service_id, opened_at);
CREATE INDEX dispute_status ON indexer.dispute (status, opened_at);
CREATE INDEX round_creator ON indexer.round (creator, round_id);
CREATE INDEX round_status_page ON indexer.round (status, round_id);
CREATE INDEX round_approvers ON indexer.round USING gin (approvers);
-- Usually empty: the events stored but not understood, which /v1/status counts.
CREATE INDEX raw_event_problem ON indexer.raw_event (height) WHERE problem IS NOT NULL;
