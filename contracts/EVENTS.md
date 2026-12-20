# Tab events

Generated from `contracts/packages/tab-types/src/events.rs` by `TAB_TYPES_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-types`; do not edit by hand.

Every state change emits one custom event `tab_<name>`, shown on chain as `wasm-tab_<name>`.
Attributes follow wasmd's `_contract_address`, always in the order below, and every one is always present.
Amounts and counts are plain decimal, times are seconds, booleans are `true` or `false`, hashes and keys are lowercase hex, and lists are comma-separated without spaces.
An absent or empty value is written `none`: wasmd 0.43 fails the whole transaction on an attribute value that is empty after trimming, and it stores values trimmed.
Contract tests check emitted events against this list with `tab_types::events::check`.

## `tab_service_registered`

Emitted by tab-registry.
A service was registered.

| Attribute | Meaning |
|---|---|
| `service_id` | The new service id. |
| `owner` | The registering main address. |
| `owner_did` | The owner's DID. |
| `operator` | The operator address. |
| `denoms` | Accepted denoms, comma-separated. |
| `prices` | Number of price entries. |
| `settlement_window_secs` | Settlement window. |
| `dispute_window_secs` | Dispute window. |

## `tab_change_queued`

Emitted by tab-registry.
A change was queued behind the timelock.

| Attribute | Meaning |
|---|---|
| `change_id` | The change id. |
| `target` | The service id, or `config`. |
| `kind` | The change kind, such as `set_prices` or `set_tier`. |
| `proposer` | Who queued it. |
| `eta` | Earliest time it can apply. |

## `tab_change_applied`

Emitted by tab-registry.
A queued change took effect; read the service or config again.

| Attribute | Meaning |
|---|---|
| `change_id` | The change id. |
| `target` | The service id, or `config`. |
| `kind` | The change kind. |

## `tab_change_cancelled`

Emitted by tab-registry.
A queued change was dropped.

| Attribute | Meaning |
|---|---|
| `change_id` | The change id. |
| `target` | The service id, or `config`. |
| `kind` | The change kind. |
| `by` | The proposer or curation. |

## `tab_service_tier`

Emitted by tab-registry.
A service's tier changed (emitted with `tab_change_applied`).

| Attribute | Meaning |
|---|---|
| `service_id` | The service. |
| `tier` | `permissionless` or `curated`. |

## `tab_service_paused`

Emitted by tab-registry.
Curation paused or resumed a service (emitted with `tab_change_applied`).

| Attribute | Meaning |
|---|---|
| `service_id` | The service. |
| `paused` | `true` or `false`. |

## `tab_upgrades_renounced`

Emitted by tab-registry.
Curation renounced upgrades for good (emitted with `tab_change_applied`): no Tab contract has a wasm admin and every `migrate` is refused.

| Attribute | Meaning |
|---|---|
| `cleared` | Contracts whose wasm admin (the registry) was cleared, comma-separated, or `none`. |

## `tab_change_dropped`

Emitted by tab-registry.
A queued change left the queue without applying: a later change of the same kind on the same target applied, or its apply window passed and someone pruned it.

| Attribute | Meaning |
|---|---|
| `change_id` | The dropped change. |
| `target` | The service id, or `config`. |
| `kind` | The change kind. |
| `reason` | `superseded` or `expired`. |
| `superseded_by` | The change that applied, or `none` when expired. |

## `tab_bond_deposited`

Emitted by tab-bond.
Funds were added to a service's Bond.

| Attribute | Meaning |
|---|---|
| `service_id` | The service. |
| `denom` | The denom. |
| `amount` | Amount added. |
| `from` | Who deposited. |
| `free` | Free Bond after. |

## `tab_bond_withdraw_requested`

Emitted by tab-bond.
The service owner asked to withdraw; the notice period started.

| Attribute | Meaning |
|---|---|
| `service_id` | The service. |
| `denom` | The denom. |
| `amount` | Amount added to pending. |
| `pending` | Pending total after. |
| `notice_ends` | When the pending amount can be withdrawn. |
| `free` | Free Bond after. |

## `tab_bond_withdraw_cancelled`

Emitted by tab-bond.
A pending withdrawal went back to the free Bond.

| Attribute | Meaning |
|---|---|
| `service_id` | The service. |
| `denom` | The denom. |
| `amount` | Amount returned to free. |
| `free` | Free Bond after. |

## `tab_bond_withdrawn`

Emitted by tab-bond.
A pending withdrawal was paid out.

| Attribute | Meaning |
|---|---|
| `service_id` | The service. |
| `denom` | The denom. |
| `amount` | Amount paid. |
| `to` | The service owner who received it. |
| `free` | Free Bond after. |

## `tab_bond_taken`

Emitted by tab-bond.
The vault took part of a Bond for a loss on a financed tab, from the free Bond first and then from the amount pending withdrawal.

| Attribute | Meaning |
|---|---|
| `service_id` | The service. |
| `denom` | The denom. |
| `amount` | Amount taken. |
| `to` | Where it went. |
| `free` | Free Bond after. |
| `pending` | Amount pending withdrawal after. |

## `tab_vault_set`

Emitted by tab-bond, tab-book.
The vault address was set, once per contract (in tab-bond by `accept_vault` after curation's proposal).

| Attribute | Meaning |
|---|---|
| `vault` | The vault address. |

## `tab_vault_proposed`

Emitted by tab-bond, tab-book.
The registry's curation proposed the vault address; anyone may accept it from `accept_after`: the proposal plus the longer of twice the bond's notice plus one second and the registry's migrate delay (tab-book: or the registry's timelock, if longer still).

| Attribute | Meaning |
|---|---|
| `vault` | The proposed vault. |
| `proposed_by` | The curation that proposed it. |
| `accept_after` | Earliest time it can be accepted. |

## `tab_vault_proposal_cancelled`

Emitted by tab-bond, tab-book.
Curation dropped the vault proposal before it was accepted.

| Attribute | Meaning |
|---|---|
| `vault` | The vault that was proposed. |
| `by` | The curation that dropped it. |

## `tab_owner_registered`

Emitted by tab-book.
A person registered as an owner.

| Attribute | Meaning |
|---|---|
| `did` | The person's DID. |
| `owner` | Their main address. |
| `guardian` | The guardian, or `none`. |

## `tab_guardian_set`

Emitted by tab-book.
An owner set or cleared their guardian.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `guardian` | The guardian, or `none`. |

## `tab_agent_added`

Emitted by tab-book.
An owner registered an agent key.

| Attribute | Meaning |
|---|---|
| `did` | The owner. |
| `agent` | The agent address. |
| `label` | The agent's label, or `none`. |
| `expiry` | When the agent stops working. |
| `caps` | Caps as `denom:max_spend`, comma-separated, or `none`. |

## `tab_agent_updated`

Emitted by tab-book.
An owner changed an agent's caps, expiry or label.

| Attribute | Meaning |
|---|---|
| `did` | The owner. |
| `agent` | The agent address. |
| `label` | The label after, or `none`. |
| `expiry` | The expiry after. |
| `caps` | Caps after, as `denom:max_spend`, comma-separated. |

## `tab_agent_services`

Emitted by tab-book.
An owner set which services an agent may authorise (0.6.0), right after `tab_agent_added` or `tab_agent_updated` when the message named them; an agent with no such event may authorise any service.

| Attribute | Meaning |
|---|---|
| `did` | The owner. |
| `agent` | The agent address. |
| `services` | The service ids it may authorise, comma-separated, or `*` for any. |

## `tab_agent_revoked`

Emitted by tab-book.
An owner revoked an agent for good.

| Attribute | Meaning |
|---|---|
| `did` | The owner. |
| `agent` | The agent address. |

## `tab_frozen`

Emitted by tab-book.
Every agent of a person was stopped.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `by` | The owner or the guardian. |

## `tab_unfrozen`

Emitted by tab-book.
The owner lifted a freeze.

| Attribute | Meaning |
|---|---|
| `did` | The person. |

## `tab_authorised`

Emitted by tab-book.
An agent authorised a service to bill it in a denom.

| Attribute | Meaning |
|---|---|
| `did` | The agent's owner. |
| `agent` | The agent. |
| `service_id` | The service. |
| `denom` | The denom. |
| `max` | Cumulative maximum. |
| `expiry` | When the authorisation ends. |

## `tab_authorisation_revoked`

Emitted by tab-book.
An agent ended an authorisation.

| Attribute | Meaning |
|---|---|
| `did` | The agent's owner. |
| `agent` | The agent. |
| `service_id` | The service. |
| `denom` | The denom. |

## `tab_delegate_set`

Emitted by tab-book.
An agent let another key sign metering claims for it.

| Attribute | Meaning |
|---|---|
| `did` | The agent's owner. |
| `agent` | The agent. |
| `delegate` | The delegate's public key, hex. |
| `expiry` | When the delegate stops. |

## `tab_counterparty_removed`

Emitted by tab-book.
An owner removed a service from their counterparties in a denom.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service removed. |
| `denom` | The denom. |

## `tab_delegate_revoked`

Emitted by tab-book.
An agent ended a delegate.

| Attribute | Meaning |
|---|---|
| `did` | The agent's owner. |
| `agent` | The agent. |
| `delegate` | The delegate's public key, hex. |

## `tab_delivery_recorded`

Emitted by tab-book.
One delivery was recorded on a tab.

| Attribute | Meaning |
|---|---|
| `index` | Position of the item in the message. |
| `did` | The person billed. |
| `agent` | The agent that signed. |
| `service_id` | The service. |
| `denom` | The denom. |
| `seq` | The delivery's sequence number on the tab. |
| `tool` | The tool. |
| `units` | Units delivered. |
| `unit_price` | Price per unit. |
| `amount` | Units times price. |
| `from_prepaid` | Always `0` since tab-book 0.6.0, which keeps no prepaid credit; before, the part paid at once from prepaid credit. |
| `nonce` | The claim nonce. |
| `claim_hash` | SHA-256 of the signed claim bytes, hex. |

## `tab_delivery_request`

Emitted by tab-book.
The claim of the delivery just recorded was bound to its request (0.6.0): it follows that `tab_delivery_recorded`, only for a claim that carried a request hash.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `seq` | The delivery's sequence number in the tab. |
| `request_hash` | SHA-256 of the request, lowercase hex (see `claim` in tab-types). |

## `tab_delivery_rejected`

Emitted by tab-book.
One item of `record_deliveries` was refused; the rest of the batch still applied.

| Attribute | Meaning |
|---|---|
| `index` | Position of the item in the message. |
| `code` | The reject code number. |
| `reason` | The reject code name. |
| `agent` | The agent named in the item, as given (unvalidated), or `none` if blank. |
| `service_id` | The service named in the item, as given (unvalidated), or `none` if blank. |

## `tab_settled`

Emitted by tab-book.
A tab was paid through a sequence number. On a covered tab the cover pool is paid back first (`tab_cover_refilled` follows), so `due` is `to_service + fee + to_vault` plus that part.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `from_seq` | First delivery paid. |
| `through_seq` | Last delivery paid. |
| `due` | Amount due for the range. |
| `to_service` | Paid to the service's collection address. |
| `fee` | The protocol fee: to the treasury, less the cover pool's share (`cover_share_bps` of it, rounded down, in a denom with credit terms). |
| `to_vault` | Paid to the vault for financed deliveries. |
| `to_prepaid` | Always `0` since tab-book 0.4.0; before, a surplus kept as prepaid credit on the tab. |
| `on_time` | Whether the oldest delivery paid was inside its settlement window. |
| `payer` | Who paid. |

## `tab_history_recorded`

Emitted by tab-book.
A settlement with something due was written to the person's 512-record history (since tab-book 0.5.0), right after its `tab_settled`.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `denom` | The denom. |
| `index` | Position in the person's history ring, 0 to 511. |
| `service_id` | The service paid. |
| `curated` | Whether the service held the Curated tier when it was paid. |
| `bonded` | Whether the service held at least the denom's minimum free Bond when it was paid. |

## `tab_prepaid`

Emitted by tab-book.
A call was paid outside credit.

| Attribute | Meaning |
|---|---|
| `ref` | The gateway's reference, single use. |
| `payer` | Who paid. |
| `service_id` | The service. |
| `denom` | The denom. |
| `amount` | Amount paid. |
| `fee` | Of which the protocol fee: to the treasury, less the cover pool's share. |

## `tab_delinquent_marked`

Emitted by tab-book.
A person was marked delinquent; every agent they run is blocked.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The tab's service. |
| `denom` | The tab's denom. |
| `seq` | The overdue delivery. |
| `by` | Who marked it. |

## `tab_delinquent_cleared`

Emitted by tab-book.
A settlement paid past the delivery a mark was set on.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The tab's service. |
| `denom` | The tab's denom. |
| `seq` | The delivery the mark was on. |

## `tab_limit_refreshed`

Emitted by tab-book.
A person's cached limit was recomputed.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `denom` | The denom. |
| `tier` | `refused`, `verified` or `credit`, from the live read. |
| `limit` | The new cached limit. |

## `tab_credit_returned`

Emitted by tab-book.
A service paid a tab's prepaid credit back to the person; the tab's credit is now zero. Not emitted since tab-book 0.6.0, which keeps no prepaid credit.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `amount` | Credit returned. |
| `to` | The person's main address, which received it. |
| `by` | The service's operator or owner who paid it. |

## `tab_financed`

Emitted by tab-book.
The vault financed a tab's deliveries and paid the service for them in the same message.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `through_seq` | Financed through this delivery. |
| `face` | Face value newly financed: open, undisputed, not prepaid. |
| `paid` | What the vault paid the service for it, through the book. |
| `to` | The service's collection address, or its owner. |

## `tab_vault_released`

Emitted by tab-bond.
A replaced vault reported nothing advanced any more, so the bond stopped asking it for a requirement and stopped letting it take.

| Attribute | Meaning |
|---|---|
| `vault` | The released vault. |

## `tab_vault_removal_proposed`

Emitted by tab-bond.
The registry's curation proposed to stop holding a retiring vault: from `remove_after`, one notice later when the witness showed it does not answer as a vault must (and only while it still does not), else the registry's migrate delay later.

| Attribute | Meaning |
|---|---|
| `vault` | The retiring vault. |
| `service_id` | The witness service. |
| `denom` | The denom of that answer. |
| `witnessed` | `true` when the witness showed it does not answer as a vault must (one notice), `false` otherwise (the registry's migrate delay). |
| `proposed_by` | The curation that proposed it. |
| `remove_after` | Earliest time it can be removed: one notice after the proposal. |

## `tab_vault_removed`

Emitted by tab-bond.
A retiring vault that did not answer as a vault must was removed: the bond no longer asks it for a requirement or lets it take.

| Attribute | Meaning |
|---|---|
| `vault` | The removed vault. |
| `by` | Who removed it. |

## `tab_vault_hook_held`

Emitted by tab-book.
A vault hook failed; the book holds its money for the vault and the settlement or release went ahead. `retry_vault_hook` delivers it.

| Attribute | Meaning |
|---|---|
| `id` | The held hook. |
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `source` | `settlement` or `dispute_release`. |
| `seq` | The settlement's `through_seq`, or the released delivery. |
| `amount` | Amount held. |
| `vault` | The vault it belongs to: the one that financed the deliveries. |

## `tab_vault_hook_delivered`

Emitted by tab-book.
Money held for the vault was delivered with its hook.

| Attribute | Meaning |
|---|---|
| `id` | The held hook. |
| `vault` | The vault it went to. |
| `amount` | Amount delivered. |

## `tab_cover_funded`

Emitted by tab-book.
Someone added to the cover pool of a denom with `fund_cover`. The pool's share of each protocol fee (`cover_share_bps` of it, rounded down, in a denom with credit terms) has no event of its own; the book's `cover_pool` query reads the pool.

| Attribute | Meaning |
|---|---|
| `denom` | The denom. |
| `amount` | Amount added. |
| `by` | Who sent it. |
| `pool` | The pool in this denom afterwards. |

## `tab_cover_paid`

Emitted by tab-book.
The cover pool paid a service for a delinquent tab (`claim_cover`); the person still owes it.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `amount` | Amount paid to the service. |
| `to` | The service's collection address, or its owner. |
| `covered` | What the pool has paid on this tab and not had back, afterwards. |
| `pool` | The pool in this denom afterwards. |
| `by` | The service's operator or owner who claimed it. |

## `tab_cover_refilled`

Emitted by tab-book.
A settlement of a covered tab paid the cover pool back first, right after its `tab_settled`.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `amount` | Amount back to the pool (the settlement's `to_cover`). |
| `covered` | What the pool is still owed on this tab. |
| `pool` | The pool in this denom afterwards. |

## `tab_dispute_opened`

Emitted by tab-book.
An owner flagged a delivery and escrowed its amount (from tab-book 0.4.0 to 0.5.0, the part not paid from prepaid credit).

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `seq` | The delivery. |
| `amount` | Amount escrowed. |
| `reason_hash` | SHA-256 of the owner's reason, hex. |
| `deadline` | End of the service's response window. |

## `tab_dispute_accepted`

Emitted by tab-book.
The service accepted a dispute; the escrow went back to the owner.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `seq` | The delivery. |
| `amount` | Amount refunded. |

## `tab_dispute_contested`

Emitted by tab-book.
The service contested a dispute.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `seq` | The delivery. |
| `reason_hash` | SHA-256 of the service's reason, hex. |
| `deadline` | End of the owner's escalation window. |

## `tab_dispute_escalated`

Emitted by tab-book.
The owner escalated a contested dispute to curation.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `seq` | The delivery. |
| `deadline` | End of curation's ruling window. |

## `tab_dispute_ruled`

Emitted by tab-book.
Curation ruled on an escalated dispute.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `seq` | The delivery. |
| `for_owner` | `true` refunds the owner, `false` releases to the service. |
| `amount` | Amount moved. |
| `to` | Who received it. |

## `tab_dispute_expired`

Emitted by tab-book.
A dispute deadline passed and its default outcome applied.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `seq` | The delivery. |
| `outcome` | `refunded` (a silent service), `upheld` (a silent owner after a contest) or `split` (a silent curation, since tab-book 0.6.0: half the escrow, with any odd base unit, goes back to the payer, as `tab_dispute_refunded` says, and the rest is released to `to`). |
| `amount` | The whole escrow. |
| `to` | Who received it: the owner for a refund, the service (or the vault) for a release or the released half of a split. |

## `tab_dispute_refunded`

Emitted by tab-book.
Since tab-book 0.6.0, right after `tab_dispute_accepted`, `tab_dispute_ruled` or `tab_dispute_expired` whenever part of the escrow went back to the payer: the spending of the agent that made the delivery fell by that part, never below zero, so the agent may spend it again (the authorisation's spent is unchanged). The events it follows keep their attributes from before 0.6.0.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `denom` | The denom. |
| `seq` | The delivery. |
| `agent` | The agent that made the delivery. |
| `amount` | Amount returned to the payer. |

## `tab_book_terms_set`

Emitted by tab-book.
The book's terms changed: through curation's `set_book_terms` change, which the registry sends when it applies (with `tab_change_applied`, kind `set_book_terms`), or through a migration that sets the treasury. Read the book's `config` again for the values.

| Attribute | Meaning |
|---|---|
| `terms` | The terms whose value changed, comma-separated in `BookTerms` field order, such as `treasury,protocol_fee_bps`, or `none` when none did. |

## `tab_round_created`

Emitted by tab-rounds.
A payout round was created and funded.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `creator` | The creator's address. |
| `creator_did` | The creator's DID. |
| `region` | Region payees must be in. |
| `min_kyc` | Lowest KYC level paid. |
| `denom` | The pool's denom. |
| `pool` | Initial pool. |
| `approvers` | Approver addresses, comma-separated. |
| `quorum` | Approvals needed. |
| `approve_by` | Approval deadline. |
| `pay_by` | Payout deadline. |

## `tab_round_mode`

Emitted by tab-rounds.
How a new round holds its split; emitted right after `tab_round_created` from tab-rounds 0.3.0 on. A round created without it (before 0.3.0) is in `lines` mode.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `mode` | `lines` (appended lines, `pay`) or `merkle` (a sealed root, `claim`). |

## `tab_round_funded`

Emitted by tab-rounds.
Someone added to a round's pool.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `from` | Who added funds. |
| `amount` | Amount added. |
| `pool` | Pool after. |

## `tab_round_contribution`

Emitted by tab-rounds.
A contribution to a round that returns its unspent pool pro rata (every round created from tab-rounds 0.4.0 on): emitted right after `tab_round_mode` for the creator's pool and right after `tab_round_funded` for each `fund`. A round created without it (before 0.4.0) returns everything unspent to `refund_to`.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `funder` | Who contributed (the creator for the pool `create_round` attached). |
| `amount` | Amount added by this call. |
| `contribution` | Everything this funder has added to the round. |
| `funders` | Contributors after this call, the creator included (at most 50). |

## `tab_split_proposed`

Emitted by tab-rounds.
A new split version was opened; earlier lines and approvals are gone.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `split_version` | The new version. |
| `records_hash` | SHA-256 of the task records, hex. |
| `draft_hash` | SHA-256 of the reviewed draft, hex. |

## `tab_lines_appended`

Emitted by tab-rounds.
Lines were added to the current draft.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `split_version` | The version. |
| `first_index` | Index of the first line added. |
| `count` | Lines added. |
| `total` | Split total after. |

## `tab_split_sealed`

Emitted by tab-rounds.
The split was fixed and its hash set.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `split_version` | The version. |
| `split_hash` | SHA-256 of the canonical split bytes, hex. |
| `line_count` | Lines in the split. |
| `total` | Split total. |

## `tab_tree_sealed`

Emitted by tab-rounds.
A Merkle-mode split was fixed: its root, line count and total, and the tree split hash approvers approve.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `split_version` | The version. |
| `root` | The Merkle root, hex. |
| `split_hash` | SHA-256 of the tree split bytes (root, line count, total), hex. |
| `line_count` | Leaves in the tree. |
| `total` | The total of the leaves, at most the pool. A version 2 root commits to it, so claims never pay past it; for a version 1 tree (see `tab_tree_version`) the contract cannot add up the leaves, so approvers check it against the published tree. |

## `tab_tree_version`

Emitted by tab-rounds.
The version of the tree just sealed; emitted right after `tab_tree_sealed` from tab-rounds 0.4.0 on. A seal without it (before 0.4.0) is version 1.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `split_version` | The version. |
| `tree_version` | `1` (the root fixes the lines; approvers check the total) or `2` (every node commits to its sum and the root to the total, so claims never pay past it). |
| `top_hash` | Version 2: the hash of the tree's top value, which the root commits to with the total, hex; `none` for version 1. |

## `tab_split_approved`

Emitted by tab-rounds.
An approver approved the sealed split.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `split_version` | The version approved. |
| `approver` | The approver's address. |
| `did` | The approver's DID. |
| `approvals` | Approvals after. |
| `quorum_reached` | Whether this approval reached quorum. |

## `tab_approval_revoked`

Emitted by tab-rounds.
An approver withdrew their approval before quorum.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `split_version` | The version. |
| `approver` | The approver's address. |
| `did` | The approver's DID. |
| `approvals` | Approvals after. |

## `tab_approval_dropped`

Emitted by tab-rounds.
The approval that reached quorum found an earlier approval stale and removed it; quorum counts only the approvals left.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `split_version` | The version. |
| `approver` | The approver's address. |
| `did` | The DID recorded for the approver. |
| `reason` | `no_id`, `inactive`, `kyc` (below level 1) or `other_did`. |
| `approvals` | Approvals after. |

## `tab_round_paid`

Emitted by tab-rounds.
One `pay` or `pay_lines` call processed lines.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `cursor` | Cursor after the call (`pay_lines` leaves it). |
| `paid_count` | Lines paid in this call. |
| `skipped_count` | Lines skipped in this call, including lines skipped again. |
| `paid_amount` | Amount paid in this call. |
| `skipped_amount` | Amount of the lines skipped in this call. |
| `done` | Whether every line is now processed. |

## `tab_round_claimed`

Emitted by tab-rounds.
One `claim` call processed Merkle-mode leaves.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `paid_count` | Leaves paid in this call. |
| `skipped_count` | Leaves skipped in this call, including leaves skipped again. |
| `paid_amount` | Amount paid in this call. |
| `skipped_amount` | Amount of the leaves skipped in this call. |
| `processed` | Leaves paid or skipped in the round after the call. |
| `done` | Whether every leaf is now processed. |

## `tab_line_paid`

Emitted by tab-rounds.
`pay`, `pay_lines` or `claim` paid a line (in Merkle mode, a leaf), which is final.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `index` | The line, or the leaf index. |
| `address` | The payee. |
| `amount` | The line's amount. |

## `tab_line_skipped`

Emitted by tab-rounds.
`pay`, `pay_lines` or `claim` skipped a line (in Merkle mode, a leaf); its amount is returned at close (see `tab_round_closed`) unless a later `pay_lines` or `claim` pays it. A retry that skips the line again emits this event again, with the current reason.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `index` | The line, or the leaf index. |
| `address` | The payee. |
| `amount` | The line's amount. |
| `reason` | `no_id`, `inactive`, `region` or `kyc`. |

## `tab_round_closed`

Emitted by tab-rounds.
A round closed and its remainder went back: all of it to `refund_to` for a round created before tab-rounds 0.4.0, otherwise pro rata to its contributors (one `tab_contribution_returned` each, right after this event).

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `returned` | Amount returned: the skipped lines plus the rest of the pool. |
| `skipped` | Of that, the amount of the skipped lines. |
| `refund_to` | Where the creator's part went (all of it for a round created before 0.4.0). |

## `tab_round_cancelled`

Emitted by tab-rounds.
The creator cancelled a round before quorum and the pool went back: all of it to `refund_to` for a round created before tab-rounds 0.4.0, otherwise each contributor's own amount to that contributor (one `tab_contribution_returned` each, right after this event).

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `returned` | Amount returned: the whole pool. |
| `skipped` | Amount of skipped lines in it (always 0 before quorum). |
| `refund_to` | Where the creator's part went (all of it for a round created before 0.4.0). |

## `tab_contribution_returned`

Emitted by tab-rounds.
One contributor's share of the unspent pool, sent when a pro rata round closed or was cancelled. Each funder other than the creator gets `floor(contribution * returned / pool)`; the creator's part is the rest (its own share and every rounding remainder) and goes to `refund_to`. On cancel every contributor gets back exactly what it added.

| Attribute | Meaning |
|---|---|
| `round_id` | The round. |
| `funder` | The contributor. |
| `contribution` | What it added. |
| `amount` | What it got back; may be 0. |
| `to` | Where it went: the funder itself, or `refund_to` for the creator's part and for a funder the bank now refuses to pay. |

## `tab_vault_deposited`

Emitted by tab-vault.
A lender deposited and received shares at the realised share price.

| Attribute | Meaning |
|---|---|
| `lender` | The lender. |
| `amount` | Amount deposited. |
| `shares` | Shares minted. |
| `total_assets` | The vault's assets after. |
| `total_shares` | All shares after, queued ones included. |

## `tab_vault_redeem_requested`

Emitted by tab-vault.
A lender moved shares into the redemption queue.

| Attribute | Meaning |
|---|---|
| `lender` | The lender. |
| `shares` | Shares queued. |
| `batch` | The batch they joined. |

## `tab_vault_queue_filled`

Emitted by tab-vault.
Idle cash filled queued shares at the realised share price, oldest batch first.

| Attribute | Meaning |
|---|---|
| `batches` | Batches that received cash. |
| `shares` | Shares filled (and retired). |
| `cash` | Cash set aside for them. |
| `queued` | Shares still queued after. |
| `idle` | Idle cash after. |

## `tab_vault_withdrawn`

Emitted by tab-vault.
A lender withdrew the cash filled for their queued shares.

| Attribute | Meaning |
|---|---|
| `lender` | The lender. |
| `amount` | Amount paid. |

## `tab_vault_recovery_claimed`

Emitted by tab-vault.
A lender claimed their share of money recovered after a realised loss.

| Attribute | Meaning |
|---|---|
| `write_down_id` | The realised loss. |
| `lender` | The lender. |
| `amount` | Amount paid. |

## `tab_vault_advanced`

Emitted by tab-vault.
The vault financed a person's deliveries with a service and paid the service at once, through tab-book's `set_financed` (its `tab_financed` names the address paid).

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `from_seq` | First delivery newly financed. |
| `through_seq` | Financed through this delivery. |
| `face` | Face value financed: open, undisputed, not prepaid. |
| `advance` | `advance_bps` of face, rounded down. |
| `discount` | `discount_bps` of face, rounded up. |
| `paid` | Paid to the service now: advance minus discount. |
| `holdback` | Owed to the service when the person pays: face minus advance. |

## `tab_vault_collected`

Emitted by tab-vault.
Money for financed deliveries came in from tab-book.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `source` | `settlement` (`on_settlement`) or `dispute_release` (`on_dispute_release`). |
| `seq` | Settled through this delivery, or the released delivery. |
| `amount` | Amount received. |
| `principal` | Advanced cash it paid back. |
| `income` | Discount kept by lenders (realised income). |
| `fee` | Discount share paid to the treasury. |
| `holdback` | Holdback released for the service. |
| `clawback` | Of that holdback, kept back for an earlier covered loss. |
| `to_lenders` | Paid to the lenders of a realised loss on this tab (after a write-down). |
| `to_service` | Made payable to the service (`pay_service`). |

## `tab_vault_loss`

Emitted by tab-vault.
A financed delivery was lost to a dispute the owner won, or a financed tab was written down; the loss was covered from holdback, then the Bond, then the share price.

| Attribute | Meaning |
|---|---|
| `did` | The person. |
| `service_id` | The service. |
| `cause` | `dispute` or `write_down`. |
| `seq` | The disputed delivery, or the oldest unpaid one written down. |
| `face` | Face value lost or written down. |
| `loss` | Advanced cash lost, plus holdback netted earlier that is now lost too. |
| `from_holdback` | Netted against holdback owed to the service. |
| `from_bond` | Taken from the service's Bond. |
| `uncovered` | The rest: lowers the share price. |
| `write_down_id` | The realised loss record, or `none` when nothing was uncovered. |

## `tab_vault_service_paid`

Emitted by tab-vault.
The vault paid a service the holdback and late recoveries it owed it.

| Attribute | Meaning |
|---|---|
| `service_id` | The service. |
| `amount` | Amount paid. |
| `to` | Its collection address, or its owner. |

## `tab_vault_params_proposed`

Emitted by tab-vault.
The registry's curation proposed new vault parameters; anyone may apply them from `accept_after`.

| Attribute | Meaning |
|---|---|
| `proposed_by` | The curation that proposed them. |
| `accept_after` | Earliest time they can apply. |
| `advance_bps` | Share of face advanced, in basis points. |
| `discount_bps` | Discount on face, in basis points. |
| `bond_cover_bps` | Most of a service's free Bond its advanced cash may reach, in basis points. |
| `did_cap_bps` | Most of the vault's assets one person's advanced cash may reach, in basis points. |
| `treasury_share_bps` | Share of the realised discount paid to the treasury, in basis points. |
| `write_down_windows` | Settlement windows before an unpaid financed tab may be written down. |
| `min_hold_secs` | Seconds shares must be held after a deposit or receipt before they can be queued. |

## `tab_vault_params_set`

Emitted by tab-vault.
The vault's parameters took effect (at instantiation, or by `apply_params`).

| Attribute | Meaning |
|---|---|
| `advance_bps` | Share of face advanced, in basis points. |
| `discount_bps` | Discount on face, in basis points. |
| `bond_cover_bps` | Most of a service's free Bond its advanced cash may reach, in basis points. |
| `did_cap_bps` | Most of the vault's assets one person's advanced cash may reach, in basis points. |
| `treasury_share_bps` | Share of the realised discount paid to the treasury, in basis points. |
| `write_down_windows` | Settlement windows before an unpaid financed tab may be written down. |
| `min_hold_secs` | Seconds shares must be held after a deposit or receipt before they can be queued. |

## `tab_vault_params_cancelled`

Emitted by tab-vault.
Curation dropped the proposed vault parameters.

| Attribute | Meaning |
|---|---|
| `by` | The curation that dropped them. |
