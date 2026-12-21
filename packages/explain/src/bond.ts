/**
 * Explainers for every `tab-bond` execute message. A Bond only caps credit
 * (95% of the free Bond of a person's counterparties); only the vault may take
 * from it, and only its service's owner may withdraw it after the notice.
 * A take reaches the pending withdrawal after the free Bond, so a pending
 * withdrawal still bears first loss. The bond keeps no curation of its own:
 * it reads the registry's current curation, which proposes a vault that
 * anyone may accept after twice the notice plus one second (tab-bond 0.4.0:
 * and no sooner than the registry's migrate delay).
 *
 * tab-bond 0.4.0 adds a credit grace: a requested withdrawal keeps counting
 * toward credit for `credit_grace_secs` after the request. Only a tab-book
 * that reads the bond's `credit` answer (0.6.0) honours it; 0.5.0 reads the
 * free Bond alone, so a request lowers credit at once there.
 */

import { amountOf, durationText, timeText } from "./amounts.js";
import { big, checkAddress, checkDenom, checkPayable, checkServiceId, noFunds, oneCoin } from "./checks.js";
import type { Draft } from "./explanation.js";
import type { BondMessages } from "./messages.js";
import type { ServiceInfo } from "./queries.js";
import { generationOf } from "./versions.js";

type Explainers<M> = { [K in keyof M]: (d: Draft, m: M[K]) => Promise<void> };

/** The service, after warning when it is unknown or the sender is not its owner. */
async function ownedService(d: Draft, serviceId: string, denom: string): Promise<ServiceInfo | undefined> {
  checkServiceId(d, serviceId);
  const billing = await d.read(`service ${serviceId}`, d.queries.billing(serviceId, denom));
  if (billing === undefined) return undefined;
  if (billing.service == null) {
    d.warn("refused", "UNKNOWN_SERVICE", `There is no service ${serviceId}. The contract will refuse it.`);
    return undefined;
  }
  if (billing.service.owner !== d.scope.sender) {
    d.warn("refused", "NOT_SERVICE_OWNER", `Only the owner of ${serviceId} (${billing.service.owner}) may do this. The contract will refuse it.`);
  }
  return billing.service;
}

export const BOND_EXPLAINERS: Explainers<BondMessages> = {
  async deposit(d, m) {
    checkServiceId(d, m.service_id);
    const coin = oneCoin(d, "You deposit");
    const [billing, config] = await Promise.all([
      coin === undefined ? Promise.resolve(undefined) : d.read(`service ${m.service_id}`, d.queries.billing(m.service_id, coin.denom)),
      d.read("tab-bond's settings", d.queries.bondConfig()),
    ]);
    if (billing !== undefined && coin !== undefined) {
      if (billing.service == null) d.warn("refused", "UNKNOWN_SERVICE", `There is no service ${m.service_id}. The contract will refuse it.`);
      else if (billing.collection == null) d.warn("refused", "DENOM_NOT_ACCEPTED", `${m.service_id} does not accept ${coin.denom}. The contract will refuse it.`);
      if (billing.service != null && billing.service.owner !== d.scope.sender) {
        d.warn("caution", "NOT_YOUR_SERVICE", `You are adding to the Bond of a service you do not own; only its owner (${billing.service.owner}) can ever withdraw it.`);
      }
    }
    if (coin !== undefined) {
      await d.addRecipients([
        d.tabContract(d.scope.contractAddress, `Bond of ${m.service_id}`, coin.shown, "Held by tab-bond; it caps credit and is never slashed except by Tab Vault for a financed loss."),
      ]);
    }
    if (config !== undefined) d.fact("Withdrawal notice", durationText(config.notice_secs));
    d.sentence = `You add ${coin?.shown.display ?? "a coin"} to the Bond of ${m.service_id}; only its owner can withdraw it, after the notice period.`;
  },

  async request_withdraw(d, m) {
    noFunds(d);
    checkDenom(d, m.denom);
    const [, position, config, bond, book] = await Promise.all([
      ownedService(d, m.service_id, m.denom),
      d.read(`the Bond of ${m.service_id}`, d.queries.bondPosition(m.service_id, m.denom)),
      d.read("tab-bond's settings", d.queries.bondConfig()),
      generationOf(d, "tab-bond"),
      generationOf(d, "tab-book"),
    ]);
    // The grace holds only where both the bond keeps it (0.4.0) and the book reads it (0.6.0).
    const grace = bond === "newer" && book === "newer" ? config?.credit_grace_secs : undefined;
    const amount = d.amount("To withdraw", m.denom, big(m.amount));
    if (big(m.amount) === 0n) d.warn("refused", "ZERO_AMOUNT", "The amount must be above zero. The contract will refuse it.");
    if (position !== undefined) {
      const free = big(position?.free ?? "0");
      d.amount("Free Bond now", m.denom, free);
      if (big(m.amount) > free) d.warn("refused", "ABOVE_FREE", `Only ${amountOf(m.denom, free).display} of the Bond is free. The contract will refuse it.`);
      if (big(position?.pending ?? "0") > 0n) {
        d.warn(
          "info",
          "RESTARTS_NOTICE",
          grace === undefined
            ? "A withdrawal is already pending; this adds to it and restarts the notice."
            : "A withdrawal is already pending; this adds to it and restarts the notice, and the credit grace, for the whole pending amount.",
        );
      }
    }
    if (grace !== undefined) {
      d.warn(
        "caution",
        "CREDIT_SHRINKS",
        `The amount still counts toward the credit this service's customers can use with it for ${durationText(grace)}; after that only the free Bond does.`,
      );
      // Informational only: a missing block time just leaves the fact out.
      if (d.scope.now !== undefined) d.fact("Counts toward credit until", timeText(d.scope.now + grace));
    } else if (bond === "unknown" || book === "unknown") {
      d.warn(
        "caution",
        "CREDIT_SHRINKS",
        "A smaller free Bond lowers the credit this service's customers can use with it: at once with tab-bond 0.3.0 or tab-book 0.5.0, after the bond's credit grace with tab-bond 0.4.0 and tab-book 0.6.0.",
      );
    } else {
      d.warn("caution", "CREDIT_SHRINKS", "A smaller free Bond lowers the credit this service's customers can use with it.");
    }
    d.warn("info", "PENDING_FIRST_LOSS", "Until it is withdrawn, the pending amount still bears first loss: Tab Vault may take from it for a loss on a tab it financed.");
    const notice = config === undefined ? "the notice period" : `a notice of ${durationText(config.notice_secs)}`;
    // Informational only: a missing block time just leaves the fact out.
    if (config !== undefined && d.scope.now !== undefined) d.fact("Withdrawable from", timeText(d.scope.now + config.notice_secs));
    d.sentence = `You ask to withdraw ${amount.display} from the Bond of ${m.service_id}; it can be withdrawn after ${notice}.`;
  },

  async cancel_withdraw(d, m) {
    noFunds(d);
    const [, position] = await Promise.all([
      ownedService(d, m.service_id, m.denom),
      d.read(`the Bond of ${m.service_id}`, d.queries.bondPosition(m.service_id, m.denom)),
    ]);
    const pending = position === undefined ? undefined : big(position?.pending ?? "0");
    if (pending === 0n) d.warn("refused", "NOTHING_PENDING", "No withdrawal is pending. The contract will refuse it.");
    const shown = pending === undefined ? "the pending amount" : d.amount("Back to the free Bond", m.denom, pending).display;
    d.sentence = `You cancel the pending withdrawal and return ${shown} to the free Bond of ${m.service_id}.`;
  },

  async withdraw(d, m) {
    noFunds(d);
    const [, position] = await Promise.all([
      ownedService(d, m.service_id, m.denom),
      d.read(`the Bond of ${m.service_id}`, d.queries.bondPosition(m.service_id, m.denom)),
    ]);
    if (position === undefined) {
      d.sentence = `You withdraw the pending part of the Bond of ${m.service_id} to this address.`;
      return;
    }
    const pending = big(position?.pending ?? "0");
    if (pending === 0n) d.warn("refused", "NOTHING_PENDING", "No withdrawal is pending. The contract will refuse it.");
    const ends = position?.notice_ends ?? null;
    if (ends !== null) {
      d.fact("Notice ends", timeText(ends));
      const now = d.now();
      if (now !== undefined && now < ends) d.warn("refused", "NOTICE_RUNNING", `The notice runs until ${timeText(ends)}. The contract will refuse it.`);
    }
    const amount = amountOf(m.denom, pending);
    await d.addRecipients([d.person(d.scope.sender, "You (the service owner)", { amount, payer: null })]);
    d.sentence = `You withdraw ${amount.display} from the Bond of ${m.service_id} to this address.`;
  },

  async take(d, m) {
    noFunds(d);
    const [config, position] = await Promise.all([
      d.read("tab-bond's settings", d.queries.bondConfig()),
      d.read(`the Bond of ${m.service_id}`, d.queries.bondPosition(m.service_id, m.denom)),
    ]);
    if (config !== undefined && config.vault !== d.scope.sender) d.warn("refused", "NOT_VAULT", "Only Tab Vault may take from a Bond. The contract will refuse it.");
    d.warn("info", "VAULT_MESSAGE", "This message is sent by Tab Vault, not signed by a person.");
    const amount = d.amount("Taken", m.denom, big(m.amount));
    if (position !== undefined) {
      const free = big(position?.free ?? "0");
      const pending = big(position?.pending ?? "0");
      d.amount("Free Bond now", m.denom, free);
      if (pending > 0n) d.amount("Pending withdrawal now", m.denom, pending);
      if (big(m.amount) > free + pending) {
        d.warn("refused", "ABOVE_BOND", `The Bond holds only ${amountOf(m.denom, free + pending).display}, free and pending together. The contract will refuse it.`);
      } else if (big(m.amount) > free) {
        d.warn("caution", "TAKES_PENDING", `The take reaches past the free Bond into the pending withdrawal: a pending withdrawal still bears first loss.`);
      }
    }
    if (m.to === d.scope.contractAddress) {
      d.warn("refused", "TO_BOND", "The receiver may not be the bond contract itself. The contract will refuse it.");
    } else if (checkPayable(d, m.to, "The receiver")) {
      await d.addRecipients([d.person(m.to, "Receiver", { amount, payer: null, note: "Covers a loss on a tab the vault financed." })]);
    }
    d.sentence = `Tab Vault takes ${amount.display} from the Bond of ${m.service_id}, free part first, then any pending withdrawal, and pays it to ${m.to}.`;
  },

  async propose_vault(d, m) {
    noFunds(d);
    const [config, registry, generation] = await Promise.all([
      d.read("tab-bond's settings", d.queries.bondConfig()),
      d.read("the registry settings", d.queries.registryConfig()),
      generationOf(d, "tab-bond"),
    ]);
    const curation = registry?.curation;
    if (curation !== undefined && curation !== d.scope.sender) {
      d.warn("refused", "NOT_CURATION", "Only the registry's current curation may propose the vault. The contract will refuse it.");
    }
    if (config?.vault === m.vault) d.warn("refused", "VAULT_SET", "This is already the vault. The contract will refuse it.");
    else if (config?.vault != null) d.warn("danger", "REPLACES_VAULT", `This replaces the vault ${config.vault}; it keeps its requirement and its takes until it reports nothing advanced.`);
    if (config?.proposed_vault != null) d.warn("caution", "REPLACES_PROPOSAL", `This replaces the proposal of ${config.proposed_vault.vault} and restarts the wait.`);
    checkAddress(d, m.vault, "The vault");
    d.warn("info", "VAULT_PROBE", "The proposed vault must answer the bond's required_bond probe, or the contract refuses it.");
    // tab-bond 0.4.0 waits at least the registry's migrate delay as well.
    const delay = registry?.migrate_delay_secs ?? 0;
    const twice = config === undefined ? undefined : 2 * config.notice_secs + 1;
    const delayBinds = generation !== "older" && twice !== undefined && delay > twice;
    if (twice !== undefined) {
      const wait = generation === "older" ? twice : Math.max(twice, delay);
      if (generation === "unknown" && delayBinds) {
        d.fact("Can be accepted after", `${durationText(wait)} on tab-bond 0.4.0, ${durationText(twice)} on 0.3.0`);
      } else {
        d.fact("Can be accepted after", durationText(wait));
        // Informational only: a missing block time just leaves the fact out.
        if (d.scope.now !== undefined) d.fact("Can be accepted from", timeText(d.scope.now + wait));
      }
    }
    d.warn("danger", "VAULT_POWER", "Once accepted, the vault may take from Bonds, pending withdrawals included, for losses on tabs it financed; curation can replace it the same way.");
    d.sentence =
      generation === "newer" && delayBinds
        ? `Curation proposes ${m.vault} as Tab Vault for tab-bond; anyone may accept it after the registry's migrate delay, which is longer than twice the withdrawal notice, so every Bond owner has time to withdraw first.`
        : generation === "unknown" && delayBinds
          ? `Curation proposes ${m.vault} as Tab Vault for tab-bond; anyone may accept it after twice the withdrawal notice (tab-bond 0.3.0) or the registry's longer migrate delay (0.4.0), so every Bond owner has time to withdraw first.`
          : `Curation proposes ${m.vault} as Tab Vault for tab-bond; anyone may accept it after twice the withdrawal notice, so every Bond owner has time to withdraw first.`;
  },

  async accept_vault(d) {
    noFunds(d);
    const [config, curation] = await Promise.all([d.read("tab-bond's settings", d.queries.bondConfig()), registryCuration(d)]);
    const proposal = config?.proposed_vault ?? null;
    if (config?.vault != null && proposal !== null) d.warn("danger", "REPLACES_VAULT", `This replaces the vault ${config.vault}.`);
    if (config !== undefined && proposal === null) {
      d.warn("refused", "NO_PROPOSAL", "No vault is proposed. The contract will refuse it.");
    }
    if (proposal !== null) {
      d.fact("Proposed by", proposal.proposed_by);
      d.fact("Can be accepted from", timeText(proposal.accept_after));
      const now = d.now();
      if (now !== undefined && now < proposal.accept_after) {
        d.warn("refused", "VAULT_DELAY", `The proposal can be accepted only from ${timeText(proposal.accept_after)}. The contract will refuse it.`);
      }
      if (curation !== undefined && curation !== proposal.proposed_by) {
        d.warn("refused", "CURATION_CHANGED", "Curation has changed since the proposal. The contract will refuse it.");
      }
      d.warn("danger", "VAULT_POWER", "The vault may then take from Bonds, pending withdrawals included, for losses on tabs it financed.");
    }
    d.sentence = proposal === null ? "You accept the proposed Tab Vault for tab-bond." : `You make ${proposal.vault} Tab Vault for tab-bond.`;
  },

  async release_vaults(d) {
    noFunds(d);
    const config = await d.read("tab-bond's settings", d.queries.bondConfig());
    const retiring = config?.retiring ?? [];
    if (config !== undefined && retiring.length === 0) {
      d.warn("refused", "NOTHING_TO_RELEASE", "No replaced vault is held to its requirement. The contract will refuse it.");
    }
    for (const vault of retiring) d.fact("Replaced vault", vault);
    d.warn("info", "ONLY_EMPTY", "Only a replaced vault that reports nothing advanced and nothing owed back is released; the contract refuses when none is.");
    d.sentence = "You let tab-bond stop holding services to the requirement of replaced vaults that have nothing out any more.";
  },

  async propose_removal(d, m) {
    noFunds(d);
    const [config, registry] = await Promise.all([
      d.read("tab-bond's settings", d.queries.bondConfig()),
      d.read("the registry settings", d.queries.registryConfig()),
    ]);
    const curation = registry?.curation;
    if (curation !== undefined && curation !== d.scope.sender) {
      d.warn("refused", "NOT_CURATION", "Only the registry's current curation may propose to remove a retiring vault. The contract will refuse it.");
    }
    checkAddress(d, m.vault, "The vault");
    checkServiceId(d, m.service_id);
    checkDenom(d, m.denom);
    d.fact("Shown on", `${m.service_id} in ${m.denom}`);
    if (config !== undefined && !(config.retiring ?? []).includes(m.vault)) {
      d.warn("refused", "NOT_RETIRING", `${m.vault} is not a replaced vault the bond still holds services to. The contract will refuse it.`);
    }
    if (config?.proposed_removal != null) d.warn("caution", "REPLACES_PROPOSAL", `This replaces the proposal to remove ${config.proposed_removal.vault} and restarts the wait.`);
    d.warn("info", "TWO_DELAYS", `If the vault does not answer as a vault must on ${m.service_id} (its required_bond fails, or asks for more than that service's Bond), the removal comes into force one withdrawal notice later, and only while it still does not; otherwise after the registry's migrate delay, whatever it answers.`);
    if (config !== undefined) d.fact("In force after, if it does not answer as it must", durationText(config.notice_secs));
    if (config !== undefined && registry?.migrate_delay_secs !== undefined) {
      d.fact("In force after, otherwise", durationText(Math.max(registry.migrate_delay_secs, config.notice_secs)));
    }
    d.warn("danger", "COVER_ENDS", "Once the removal is in force, the vault can no longer take from Bonds, so its lenders lose the services' Bonds as first loss; no one needs to call remove_vault for that.");
    d.sentence = `Curation proposes to stop holding services to the requirement of the replaced vault ${m.vault}.`;
  },

  async remove_vault(d) {
    noFunds(d);
    const [config, curation] = await Promise.all([d.read("tab-bond's settings", d.queries.bondConfig()), registryCuration(d)]);
    const proposal = config?.proposed_removal ?? null;
    if (config !== undefined && proposal === null) d.warn("refused", "NO_PROPOSAL", "No vault removal is proposed. The contract will refuse it.");
    if (proposal !== null) {
      d.fact("Vault", proposal.vault);
      d.fact("Shown on", `${proposal.service_id} in ${proposal.denom}`);
      d.fact("Proposed by", proposal.proposed_by);
      d.fact("Can be removed from", timeText(proposal.remove_after));
      const now = d.now();
      if (now !== undefined && now < proposal.remove_after) {
        d.warn("refused", "REMOVAL_DELAY", `The vault can be removed only from ${timeText(proposal.remove_after)}. The contract will refuse it.`);
      }
      if (curation !== undefined && curation !== proposal.proposed_by) {
        d.warn("refused", "CURATION_CHANGED", "Curation has changed since the proposal. The contract will refuse it.");
      }
      // Once the removal is in force the bond's config no longer lists the vault.
      if (config !== undefined && (now === undefined || now < proposal.remove_after) && !(config.retiring ?? []).includes(proposal.vault)) {
        d.warn("refused", "NOT_RETIRING", `${proposal.vault} is no longer a replaced vault the bond holds services to. The contract will refuse it.`);
      }
      if (proposal.witnessed === true) {
        d.warn("info", "ONLY_BROKEN", `The contract removes the vault only if it still does not answer as a vault must on ${proposal.service_id}.`);
      }
    }
    d.sentence = proposal === null ? "You remove the replaced vault curation proposed." : `You stop tab-bond holding services to the requirement of the replaced vault ${proposal.vault}.`;
  },

  async cancel_vault(d) {
    noFunds(d);
    const [config, curation] = await Promise.all([d.read("tab-bond's settings", d.queries.bondConfig()), registryCuration(d)]);
    if (curation !== undefined && curation !== d.scope.sender) {
      d.warn("refused", "NOT_CURATION", "Only the registry's current curation may cancel a vault proposal. The contract will refuse it.");
    }
    const proposal = config?.proposed_vault ?? null;
    if (config !== undefined && proposal === null) d.warn("refused", "NO_PROPOSAL", "No vault is proposed. The contract will refuse it.");
    d.sentence = proposal === null ? "Curation cancels the vault proposal." : `Curation cancels the proposal of ${proposal.vault} as Tab Vault.`;
  },
};

/** The registry's current curation, which tab-bond reads live instead of keeping its own. */
async function registryCuration(d: Draft): Promise<string | undefined> {
  const config = await d.read("the registry settings", d.queries.registryConfig());
  return config?.curation;
}
