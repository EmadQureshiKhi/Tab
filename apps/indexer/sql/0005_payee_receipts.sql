-- Receipts by payee: every round line and every stored Merkle leaf that names
-- one address, read across all rounds by `GET /payees/:address/receipts`.
-- Both tables are keyed by round first, so an address alone needs its own index.

CREATE INDEX round_line_payee ON indexer.round_line (address);
CREATE INDEX round_tree_leaf_payee ON indexer.round_tree_leaf (address);
