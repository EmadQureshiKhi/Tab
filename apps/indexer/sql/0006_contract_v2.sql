-- tab-book 0.6.0: the services an owner lets an agent authorise
-- (`tab_agent_services`; null means any service, as for every agent before),
-- and the request hash a delivery's claim was bound to (`tab_delivery_request`;
-- null for a claim without one).

ALTER TABLE indexer.agent ADD COLUMN services text[];
ALTER TABLE indexer.delivery ADD COLUMN request_hash text;
