/**
 * Explainers for every `tab-vault` execute message (phase two). Lenders
 * deposit for shares and leave through a queue filled from
 * returning cash; a curated service sells a person's open deliveries for cash
 * now at a discount; the person's settlement repays the vault through
 * tab-book; a loss is covered from the service's holdback, then its Bond,
 * and only the rest lowers the share price. The sheet never shows a
 * projected yield: only the realised share price.
 */

import { amountOf, durationText, percentOfBps, timeText } from "./amounts.js";
import { big, checkAddress, checkDenom, checkServiceId, didText, noFunds, oneCoin } from "./checks.js";
import type { Draft } from "./explanation.js";
import type { VaultMessages } from "./messages.js";
import type { VaultConfig, VaultPool } from "./queries.js";

type Explainers<M> = { [K in keyof M]: (d: Draft, m: M[K]) => Promise<void> };

/** Locked by the first deposit, for good (`tab_types::vault::DEAD_SHARES`). */
const DEAD_SHARES = 1_000n;
/** The least the vault may pay a service, as a share of face (`book::MIN_FINANCE_BPS`). */
const MIN_FINANCE_BPS = 5_000n;

const config = (d: Draft): Promise<VaultConfig | undefined> => d.read("Tab Vault's settings", d.queries.vaultConfig());
const pool = (d: Draft): Promise<VaultPool | undefined> => d.read("Tab Vault's pool", d.queries.vaultPool());

/** `shares * assets / total`, rounded down: what shares are worth now. */
const valueOf = (p: VaultPool, shares: bigint): bigint => {
  const total = big(p.total_shares);
  return total === 0n ? 0n : (shares * big(p.total_assets)) / total;
};

function priceFact(d: Draft, p: VaultPool): void {
  const total = big(p.total_shares);
  const assets = big(p.total_assets);
  d.fact("Realised share value", total === 0n ? `1 ${p.denom} per share (no share yet)` : `${amountOf(p.denom, assets).display} for ${total} shares`);
  d.warn("info", "NO_PROJECTION", "Tab shows only the realised share value: income is counted when settlements pay it, losses when they happen. Nothing here predicts a yield.");
}

const NOT_CURATION = "Only the registry's current curation may do this. The contract will refuse it.";

async function curationCheck(d: Draft): Promise<void> {
  const registry = await d.read("the registry settings", d.queries.registryConfig());
  if (registry !== undefined && registry.curation !== d.scope.sender) d.warn("refused", "NOT_CURATION", NOT_CURATION);
}

function shareMove(d: Draft, amount: string): bigint {
  const shares = big(amount);
  if (shares === 0n) d.warn("refused", "ZERO_AMOUNT", "The amount must be above zero. The contract will refuse it.");
  d.fact("Shares", shares.toString());
  d.warn("info", "HELD_SHARES", "Shares still held from a deposit move held and keep their time. The receiver keeps at most 8 parcels of held shares, and the contract refuses a held parcel that would make one of them wait longer; shares that are not held always arrive.");
  return shares;
}

export const VAULT_EXPLAINERS: Explainers<VaultMessages> = {
  async deposit(d) {
    const [c, p] = await Promise.all([config(d), pool(d)]);
    const coin = oneCoin(d, "You lend", c?.denom);
    if (coin !== undefined) {
      await d.addRecipients([
        d.tabContract(d.scope.contractAddress, "Tab Vault", coin.shown, "Held by the vault: idle until advanced to services, and redeemable through the queue."),
      ]);
    }
    if (p !== undefined && coin !== undefined) {
      const total = big(p.total_shares);
      if (total === 0n) {
        d.warn("info", "FIRST_DEPOSIT", `The first deposit locks ${DEAD_SHARES} base units of shares on the vault for good, so the share price can never be pushed out of reach.`);
        if (coin.amount <= DEAD_SHARES) d.warn("refused", "FIRST_DEPOSIT_TOO_SMALL", `The first deposit must be above ${DEAD_SHARES} base units. The contract will refuse it.`);
        else d.fact("Shares you receive", (coin.amount - DEAD_SHARES).toString());
      } else if (big(p.total_assets) === 0n) {
        d.warn("refused", "ASSETS_LOST", "The vault's assets are all lost; it takes no deposit. The contract will refuse it.");
      } else {
        const shares = (coin.amount * total) / big(p.total_assets);
        if (shares === 0n) d.warn("refused", "ZERO_SHARES", "This deposit is too small to buy a share. The contract will refuse it.");
        d.fact("Shares you receive", `${shares} (rounded down)`);
      }
      priceFact(d, p);
    }
    d.warn("caution", "LENDER_RISK", "Your money is advanced to services against people's unpaid tabs; a loss beyond the service's holdback and Bond lowers the share value.");
    d.warn("info", "EXIT_QUEUE", "You leave through the redemption queue: idle cash pays at once, the rest as settlements return cash.");
    d.sentence = `You lend ${coin?.shown.display ?? "a coin"} to Tab Vault and receive shares at the realised share value.`;
  },

  async request_redeem(d, m) {
    noFunds(d);
    const shares = shareMove(d, m.shares);
    const [p, lender] = await Promise.all([pool(d), d.read("your vault position", d.queries.vaultLender(d.scope.sender))]);
    if (lender !== undefined && shares > big(lender.shares)) {
      d.warn("refused", "ABOVE_BALANCE", `You hold ${lender.shares} shares. The contract will refuse it.`);
    }
    if (p !== undefined) {
      const worth = amountOf(p.denom, valueOf(p, shares));
      d.amount("Worth now", p.denom, valueOf(p, shares));
      const idle = big(p.idle);
      if (big(p.queued_shares) > 0n) d.warn("caution", "QUEUE_WAITING", "Other redemptions are already waiting; returning cash fills the oldest batch first.");
      else if (big(worth.base) > idle) d.warn("caution", "PARTLY_NOW", `Only ${amountOf(p.denom, idle).display} is idle now; the rest is paid as settlements return cash.`);
      await d.addRecipients([d.person(d.scope.sender, "You", { amount: null, note: "Paid now what idle cash covers; withdraw the rest later." })]);
      priceFact(d, p);
    }
    d.warn("info", "STILL_EXPOSED", "Queued shares keep their share of the vault's results until they are filled, at the share value of that moment.");
    const hold = (await config(d))?.params.min_hold_secs ?? 0;
    if (hold > 0) d.warn("info", "HOLD", `Shares a deposit minted are held for ${durationText(hold)} after that deposit, wherever they move; only your other shares can be queued before then, and the contract refuses more.`);
    d.sentence = `You ask to redeem ${shares} shares; what idle cash covers is paid now and the rest as cash returns, pro rata with the lenders who asked with you.`;
  },

  async withdraw(d) {
    noFunds(d);
    const [c, lender] = await Promise.all([config(d), d.read("your vault position", d.queries.vaultLender(d.scope.sender))]);
    if (lender !== undefined && c !== undefined) {
      const claimable = big(lender.claimable);
      const amount = d.amount("To withdraw", c.denom, claimable);
      if (claimable === 0n) d.warn("refused", "NOTHING_TO_WITHDRAW", "No filled redemption is waiting for you. The contract will refuse it.");
      await d.addRecipients([d.person(d.scope.sender, "You", { amount, payer: null })]);
    }
    d.sentence = "You withdraw the cash the queue has filled for your redemptions.";
  },

  async process_queue(d) {
    noFunds(d);
    const p = await pool(d);
    if (p !== undefined) {
      d.amount("Idle cash", p.denom, big(p.idle));
      d.fact("Shares waiting", p.queued_shares);
    }
    d.sentence = "You let idle cash fill waiting redemptions, oldest batch first; each lender then withdraws their own part.";
  },

  async claim_recovery(d, m) {
    noFunds(d);
    const [c, recovery] = await Promise.all([config(d), d.read(`write-down ${m.write_down_id}`, d.queries.vaultRecovery(m.write_down_id, d.scope.sender))]);
    if (recovery !== undefined && c !== undefined) {
      d.fact("Your shares at the write-down", recovery.shares);
      const due = big(recovery.entitled) - big(recovery.claimed);
      const amount = d.amount("To claim", c.denom, due > 0n ? due : 0n);
      if (due <= 0n) d.warn("refused", "NOTHING_TO_CLAIM", "Nothing has come back for you from this write-down yet. The contract will refuse it.");
      await d.addRecipients([d.person(d.scope.sender, "You", { amount, payer: null })]);
    }
    d.sentence = `You claim your share of money that came back after write-down ${m.write_down_id}, in proportion to the shares you held when it happened.`;
  },

  async advance(d, m) {
    noFunds(d);
    checkServiceId(d, m.service_id);
    checkDenom(d, m.denom);
    const [c, billing, tab, p] = await Promise.all([
      config(d),
      d.read(`service ${m.service_id}`, d.queries.billing(m.service_id, m.denom)),
      d.read(`the tab of ${didText(m.did)} with ${m.service_id}`, d.queries.tab(m.did, m.service_id, m.denom)),
      pool(d),
    ]);
    if (c !== undefined && c.denom !== m.denom) d.warn("refused", "WRONG_DENOM", `This vault lends ${c.denom} only. The contract will refuse it.`);
    const service = billing?.service ?? null;
    if (billing !== undefined && service === null) d.warn("refused", "UNKNOWN_SERVICE", `There is no service ${m.service_id}. The contract will refuse it.`);
    if (service !== null) {
      if (service.owner !== d.scope.sender && service.operator !== d.scope.sender) {
        d.warn("refused", "NOT_SERVICE", `Only the owner or operator of ${m.service_id} may take an advance. The contract will refuse it.`);
      }
      if (service.tier !== "curated") d.warn("refused", "NOT_CURATED", `${m.service_id} is not curated; only curated services may take advances. The contract will refuse it.`);
      if (billing?.paused === true) d.warn("refused", "SERVICE_PAUSED", `${m.service_id} is paused. The contract will refuse it.`);
    }
    let face: bigint | undefined;
    // tab-book 0.6.0 refuses to finance a tab the cover pool paid, until a settlement repays the pool.
    if (tab !== undefined && big(tab.covered ?? "0") > 0n) {
      d.warn("refused", "COVERED_TAB", "The cover pool paid part of this tab, so tab-book will not let it be financed until a settlement pays the pool back. The contract will refuse it.");
    }
    if (tab !== undefined) {
      const floor = Math.max(tab.settled_seq, tab.financed_seq);
      d.fact("Deliveries", `${floor + 1} to ${m.through_seq}`);
      if (m.through_seq <= floor || m.through_seq > tab.last_seq) {
        d.warn("refused", "BAD_RANGE", `through_seq must be above ${floor} and at most ${tab.last_seq}. The contract will refuse it.`);
      } else {
        const due = await d.read("what the deliveries are worth", d.queries.due(m.did, m.service_id, m.denom, m.through_seq));
        if (due !== undefined) face = big(due.due) - big(due.financed);
      }
    }
    if (face !== undefined && c !== undefined) {
      d.amount("Face value", m.denom, face);
      const advance = (face * BigInt(c.params.advance_bps)) / 10_000n;
      const discount = (face * BigInt(c.params.discount_bps) + 9_999n) / 10_000n;
      const paid = advance > discount ? advance - discount : 0n;
      const min = (face * MIN_FINANCE_BPS) / 10_000n;
      const shown = d.amount("Paid to the service now", m.denom, paid);
      d.amount("Discount kept by lenders", m.denom, discount);
      d.amount("Holdback, paid when the person pays", m.denom, face - advance);
      if (paid === 0n || paid < (min > 0n ? min : 1n)) d.warn("refused", "NOTHING_TO_ADVANCE", "Nothing open can be advanced in this range. The contract will refuse it.");
      if (p !== undefined && paid > big(p.idle)) d.warn("refused", "NOT_ENOUGH_IDLE", `The vault has only ${amountOf(m.denom, big(p.idle)).display} idle. The contract will refuse it.`);
      if (p !== undefined && big(p.queued_shares) > 0n) d.warn("refused", "QUEUE_WAITING", "Redemptions are waiting; cash goes to them first. The contract will refuse it.");
      const collection = billing?.collection ?? service?.owner ?? null;
      if (collection !== null) {
        await d.addRecipients([d.person(collection, `${m.service_id} (through tab-book)`, { amount: shown, payer: null, note: "Paid by the vault through tab-book's set_financed, in this same message." })]);
      }
      d.fact("Advance and discount", `${percentOfBps(c.params.advance_bps)} of face, minus ${percentOfBps(c.params.discount_bps)} of face`);
    }
    d.warn("info", "CAPS", "The contract also refuses an advance past 95% of the service's free Bond, past the per-person cap, or for a delinquent or frozen person.");
    d.warn("caution", "SETTLEMENT_TO_VAULT", "Once financed, the person's settlement of these deliveries pays the vault; the holdback reaches you after they pay.");
    d.sentence = `You sell ${didText(m.did)}'s open deliveries with ${m.service_id} up to ${m.through_seq} to Tab Vault for cash now, at a discount.`;
  },

  async pay_service(d, m) {
    noFunds(d);
    checkServiceId(d, m.service_id);
    const [c, exposure] = await Promise.all([config(d), d.read(`what the vault owes ${m.service_id}`, d.queries.vaultService(m.service_id))]);
    const billing = c === undefined ? undefined : await d.read(`service ${m.service_id}`, d.queries.billing(m.service_id, c.denom));
    if (exposure !== undefined && c !== undefined) {
      const owed = big(exposure.payable);
      const amount = d.amount("Paid to the service", c.denom, owed);
      if (owed === 0n) d.warn("refused", "NOTHING_TO_PAY", `The vault owes ${m.service_id} nothing now. The contract will refuse it.`);
      const to = billing?.collection ?? billing?.service?.owner ?? null;
      if (to !== null) await d.addRecipients([d.person(to, m.service_id, { amount, payer: null, note: "Holdback and late recoveries the vault owes it." })]);
    }
    d.sentence = `You pay ${m.service_id} the holdback and late recoveries Tab Vault owes it.`;
  },

  async recover_dispute(d, m) {
    noFunds(d);
    const c = await config(d);
    // The dispute is keyed by the vault's denom: without the settings it cannot be looked up, and the sheet already says that read failed.
    const dispute = c === undefined ? undefined : await d.read(`the dispute on delivery ${m.seq}`, d.queries.dispute(m.did, m.service_id, c.denom, m.seq));
    if (dispute !== undefined && (!dispute.financed || dispute.status !== "refunded")) {
      d.warn("refused", "NOT_A_LOSS", `Delivery ${m.seq} is not a financed delivery whose dispute the owner won. The contract will refuse it.`);
    }
    if (dispute !== undefined && c !== undefined) d.amount("Face lost", c.denom, big(dispute.amount));
    d.warn("info", "WATERFALL", "The cash advanced for it is netted first against holdback the vault owes the service, then taken from the service's Bond; only the rest lowers the share value.");
    d.sentence = `You record that the owner won the dispute on financed delivery ${m.seq} of ${didText(m.did)} with ${m.service_id}, so the vault covers the loss from the service's holdback and Bond.`;
  },

  async write_down(d, m) {
    noFunds(d);
    const [c, position] = await Promise.all([
      config(d),
      d.read(`the vault's tab of ${didText(m.did)} with ${m.service_id}`, d.queries.vaultPositionOrNone(m.did, m.service_id)),
    ]);
    if (position === null) d.warn("refused", "NO_POSITION", "The vault financed nothing on this tab. The contract will refuse it.");
    if (position != null) {
      if (position.written_down !== null) d.warn("refused", "WRITTEN_DOWN", "This tab is already written down. The contract will refuse it.");
      if (c === undefined) d.amount("Cash still out (the vault's denom could not be read)", "", big(position.principal));
      else d.amount("Cash still out", c.denom, big(position.principal));
    }
    // With no position the contract refuses anyway; the tab may not even exist.
    if (c !== undefined && position != null) {
      const [tab, found] = await Promise.all([
        d.read(`the tab of ${didText(m.did)} with ${m.service_id}`, d.queries.tab(m.did, m.service_id, c.denom)),
        d.read(`delivery ${m.seq}`, d.queries.deliveries(m.did, m.service_id, c.denom, m.seq, m.seq)),
      ]);
      const delivery = found?.deliveries[0];
      if (tab !== undefined && found !== undefined) {
        const financedBy = tab.financed_by ?? null;
        if (financedBy !== null && financedBy !== d.scope.contractAddress) {
          d.warn("refused", "FINANCED_BY_ANOTHER", `The tab's unpaid financed deliveries belong to the vault ${financedBy}. The contract will refuse it.`);
        }
        const inRange = m.seq > tab.settled_seq && m.seq <= tab.financed_seq;
        const owed = delivery !== undefined && delivery.state === "open" && big(delivery.from_prepaid) < big(delivery.amount);
        if (!inRange || !owed) {
          d.warn("refused", "NOT_OWED", `Delivery ${m.seq} is not an unpaid delivery the vault financed that is still owed in cash. The contract will refuse it.`);
        } else if (m.seq - 1 > tab.settled_seq) {
          const before = await d.read(`what is due before delivery ${m.seq}`, d.queries.due(m.did, m.service_id, c.denom, m.seq - 1));
          if (before !== undefined && big(before.due) > 0n) {
            d.warn("refused", "EARLIER_OWED", `A financed delivery before ${m.seq} is still owed in cash; the oldest must be named. The contract will refuse it.`);
          }
        }
        if (delivery !== undefined) {
          const window = Math.max(delivery.settle_by - delivery.at, 1);
          const from = Math.max(delivery.at + window * c.params.write_down_windows, delivery.settle_by + 1);
          d.fact("Allowed from", timeText(from));
          const now = d.now();
          if (now !== undefined && now < from) d.warn("refused", "TOO_EARLY", `Delivery ${m.seq} can be written down only from ${timeText(from)}. The contract will refuse it.`);
        }
      }
      d.fact("Allowed after", `${c.params.write_down_windows} settlement windows since the delivery named`);
    }
    d.warn("info", "WATERFALL", "The cash still out is covered from the service's holdback, then its Bond; only the rest lowers the share value, and money the person pays later goes first to the lenders of this moment.");
    d.sentence = `You write down the vault's financed tab of ${didText(m.did)} with ${m.service_id}, whose delivery ${m.seq} has stayed unpaid too long.`;
  },

  async on_settlement(d, m) {
    const c = await config(d);
    if (c !== undefined && c.book !== d.scope.sender) d.warn("refused", "NOT_BOOK", "Only tab-book sends settlements to the vault. The contract will refuse it.");
    d.warn("info", "BOOK_MESSAGE", "This message is sent by tab-book inside a settlement, not signed by a person.");
    d.sentence = `tab-book pays the vault for financed deliveries of ${didText(m.did)} with ${m.service_id} settled up to ${m.through_seq}.`;
  },

  async on_dispute_release(d, m) {
    const c = await config(d);
    if (c !== undefined && c.book !== d.scope.sender) d.warn("refused", "NOT_BOOK", "Only tab-book sends dispute releases to the vault. The contract will refuse it.");
    d.warn("info", "BOOK_MESSAGE", "This message is sent by tab-book when a dispute ends for the service, not signed by a person.");
    d.sentence = `tab-book pays the vault the escrow of financed delivery ${m.seq} of ${didText(m.did)} with ${m.service_id}, released to the service.`;
  },

  async on_dispute_refund(d, m) {
    const c = await config(d);
    if (c !== undefined && c.book !== d.scope.sender) d.warn("refused", "NOT_BOOK", "Only tab-book reports refunds to the vault. The contract will refuse it.");
    d.warn("info", "BOOK_MESSAGE", "This message is sent by tab-book when the owner wins a dispute on a financed delivery, not signed by a person.");
    d.warn("info", "WATERFALL", "The cash advanced for it is netted first against holdback the vault owes the service, then taken from the service's Bond; only the rest lowers the share value.");
    d.sentence = `tab-book tells the vault the owner won the dispute on financed delivery ${m.seq} of ${didText(m.did)} with ${m.service_id}, so the vault books the loss at once.`;
  },

  async propose_params(d, m) {
    noFunds(d);
    const [registry, c] = await Promise.all([d.read("the registry settings", d.queries.registryConfig()), config(d)]);
    if (registry !== undefined && registry.curation !== d.scope.sender) d.warn("refused", "NOT_CURATION", NOT_CURATION);
    const p = m.params;
    if (p.advance_bps === 0 || p.advance_bps > 10_000 || p.discount_bps >= p.advance_bps || p.advance_bps - p.discount_bps < 5_000) {
      d.warn("refused", "BAD_RATES", "The advance must be at most 100% and pay at least half of face after the discount. The contract will refuse it.");
    }
    if (
      p.bond_cover_bps === 0 ||
      p.bond_cover_bps > 10_000 ||
      p.did_cap_bps === 0 ||
      p.did_cap_bps > 10_000 ||
      p.treasury_share_bps > 10_000 ||
      p.write_down_windows === 0 ||
      p.write_down_windows > 30 ||
      p.min_hold_secs > 30 * 86_400
    ) {
      d.warn("refused", "BAD_CAPS", "A cap or window is out of range (Bond cover at most 100%, holding period at most 30 days). The contract will refuse it.");
    }
    d.fact("Advance", percentOfBps(p.advance_bps));
    d.fact("Discount", percentOfBps(p.discount_bps));
    d.fact("Bond cover", percentOfBps(p.bond_cover_bps));
    d.fact("Per-person cap", percentOfBps(p.did_cap_bps));
    d.fact("Treasury share of the discount", percentOfBps(p.treasury_share_bps));
    d.fact("Write-down after", `${p.write_down_windows} settlement windows`);
    d.fact("Holding period before redeeming", durationText(p.min_hold_secs));
    if (registry !== undefined) {
      d.fact("Can apply after", durationText(registry.timelock_secs));
      if (d.scope.now !== undefined) d.fact("Can apply from", timeText(d.scope.now + registry.timelock_secs));
    }
    if (c?.pending_params != null) d.warn("caution", "REPLACES_PROPOSAL", "This replaces the parameters already proposed and restarts the wait.");
    d.sentence = "Curation proposes new Tab Vault parameters; anyone may apply them once the registry's timelock has passed.";
  },

  async apply_params(d) {
    noFunds(d);
    const c = await config(d);
    const pending = c?.pending_params ?? null;
    if (c !== undefined && pending === null) d.warn("refused", "NO_PROPOSAL", "No parameters are proposed. The contract will refuse it.");
    if (pending !== null) {
      d.fact("Can apply from", timeText(pending.eta));
      const now = d.now();
      if (now !== undefined && now < pending.eta) d.warn("refused", "TOO_EARLY", `The parameters can apply only from ${timeText(pending.eta)}. The contract will refuse it.`);
      if (now !== undefined && now > pending.eta + 7 * 86_400) d.warn("refused", "EXPIRED", "The proposal expired seven days after it could apply. The contract will refuse it.");
      d.fact("New discount", percentOfBps(pending.params.discount_bps));
      d.fact("New Bond cover", percentOfBps(pending.params.bond_cover_bps));
    }
    d.sentence = "You apply the Tab Vault parameters curation proposed; they govern new advances from now on.";
  },

  async cancel_params(d) {
    noFunds(d);
    const [c] = await Promise.all([config(d), curationCheck(d)]);
    if (c !== undefined && (c.pending_params ?? null) === null) d.warn("refused", "NO_PROPOSAL", "No parameters are proposed. The contract will refuse it.");
    d.sentence = "Curation drops the proposed Tab Vault parameters.";
  },

  async transfer(d, m) {
    noFunds(d);
    const shares = shareMove(d, m.amount);
    if (m.recipient === d.scope.contractAddress) d.warn("refused", "TO_VAULT", "Shares cannot be sent to the vault itself; use request_redeem. The contract will refuse it.");
    else if (checkAddress(d, m.recipient, "The recipient")) await d.addParties([d.party(m.recipient, "Receives the shares")]);
    d.sentence = `You give ${shares} Tab Vault shares to ${m.recipient}; they carry their part of the vault's results and redemptions.`;
  },

  async send(d, m) {
    noFunds(d);
    const shares = shareMove(d, m.amount);
    if (m.contract === d.scope.contractAddress) d.warn("refused", "TO_VAULT", "Shares cannot be sent to the vault itself; use request_redeem. The contract will refuse it.");
    else checkAddress(d, m.contract, "The receiving contract");
    d.warn("caution", "CONTRACT_HOOK", "The receiving contract runs its own code with these shares; check what it does before signing.");
    d.sentence = `You send ${shares} Tab Vault shares to the contract ${m.contract}, which is told of them.`;
  },

  async increase_allowance(d, m) {
    noFunds(d);
    checkAddress(d, m.spender, "The spender");
    d.fact("Allowance added", big(m.amount).toString());
    d.warn("danger", "SPENDER", `${m.spender} may move up to this many of your shares without asking again.`);
    d.sentence = `You let ${m.spender} move up to ${big(m.amount)} more of your Tab Vault shares.`;
  },

  async decrease_allowance(d, m) {
    noFunds(d);
    checkAddress(d, m.spender, "The spender");
    d.fact("Allowance removed", big(m.amount).toString());
    d.sentence = `You lower what ${m.spender} may move of your Tab Vault shares by ${big(m.amount)}.`;
  },

  async transfer_from(d, m) {
    noFunds(d);
    const shares = shareMove(d, m.amount);
    if (m.recipient === d.scope.contractAddress) d.warn("refused", "TO_VAULT", "Shares cannot be sent to the vault itself. The contract will refuse it.");
    else checkAddress(d, m.recipient, "The recipient");
    d.warn("info", "ALLOWANCE", `This uses an allowance ${m.owner} gave you; the contract refuses it beyond that allowance.`);
    d.sentence = `You move ${shares} of ${m.owner}'s Tab Vault shares to ${m.recipient}, within the allowance they gave you.`;
  },

  async send_from(d, m) {
    noFunds(d);
    const shares = shareMove(d, m.amount);
    if (m.contract === d.scope.contractAddress) d.warn("refused", "TO_VAULT", "Shares cannot be sent to the vault itself. The contract will refuse it.");
    else checkAddress(d, m.contract, "The receiving contract");
    d.warn("info", "ALLOWANCE", `This uses an allowance ${m.owner} gave you; the contract refuses it beyond that allowance.`);
    d.sentence = `You send ${shares} of ${m.owner}'s Tab Vault shares to the contract ${m.contract}, within the allowance they gave you.`;
  },
};
