/**
 * `tab.grants`: every standing permission an address has given or holds on
 * ME Network, explained in plain words with its risk.
 *
 * - authz grants it gave (others may act for it) and holds (it may act for
 *   others), with what each lets the grantee do, its limit and expiry;
 * - fee allowances it pays for and that pay its fees;
 * - when the address is a Tab agent key on this network: the services it lets
 *   bill it, with each one's maximum, what is spent and the expiry, and (from
 *   tab-book 0.6.0) the services its owner lets it use: an authorisation of a
 *   service the owner left out is said to bill nothing.
 *
 * Only what the chain's own queries return; an expired grant is marked, a
 * read that failed is named, nothing is assumed.
 */

import { isNotFound } from "@tabai/chain";
import { allowanceWords, amountOf, authorisationWords, holderOf, type Deployment, type WarningLevel } from "@trytabai/explain";
import { err, isMeAddress, ok, type Result } from "@tabai/shared";

import { invalid, type ChainReads, type NetworkReads } from "./reads.js";

const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export interface GrantLine {
  readonly direction: "given" | "held";
  /** The other side: the grantee of a grant given, the granter of a grant held. */
  readonly counterparty: string;
  readonly counterpartyKind: string;
  readonly kind: "authz" | "fee_allowance" | "tab_authorisation";
  readonly sentence: string;
  readonly expiry: string | null;
  readonly expired: boolean;
  readonly risk: WarningLevel;
  readonly note: string | null;
}

const kindWords = (address: string): string => {
  const holder = holderOf(address);
  return holder === "contract" ? "contract" : holder === "module_account" ? "module account" : holder === "account" ? "account" : holder;
};

async function readAll(reads: ChainReads, path: string, field: string, what: string): Promise<Result<Record<string, unknown>[]>> {
  const out: Record<string, unknown>[] = [];
  let key: string | null = null;
  for (let page = 0; page < 5; page += 1) {
    const answer = await reads.restOk(`${path}${path.includes("?") ? "&" : "?"}pagination.limit=100${key === null ? "" : `&pagination.key=${encodeURIComponent(key)}`}`, what);
    if (!answer.ok) return answer;
    const body = answer.value as Record<string, unknown>;
    out.push(...(Array.isArray(body[field]) ? (body[field] as unknown[]).filter(isRecord) : []));
    key = text((body["pagination"] as { next_key?: unknown } | undefined)?.next_key) || null;
    if (key === null) break;
  }
  return ok(out);
}

const expiredAt = (expiry: string | null, now: number): boolean => expiry !== null && Date.parse(expiry) <= now;

/** `grants.review`. */
export async function reviewGrants(body: Record<string, unknown>, networks: NetworkReads, deployments: Readonly<Record<string, Deployment>>, now: () => number = Date.now): Promise<Result<unknown>> {
  const address = typeof body["address"] === "string" ? body["address"].trim() : "";
  if (!isMeAddress(address)) return err(invalid("ADDRESS_INVALID", 'send {"address": "me1..."} and optionally "network"'));
  const picked = networks.pick(body["network"]);
  if (!picked.ok) return picked;
  const reads = picked.value;
  const at = now();
  const lines: GrantLine[] = [];
  const unread: string[] = [];

  const authz = async (direction: "given" | "held"): Promise<void> => {
    const list = await readAll(reads, `/cosmos/authz/v1beta1/grants/${direction === "given" ? "granter" : "grantee"}/${address}`, "grants", `authz grants ${direction === "given" ? "from" : "to"} ${address}`);
    if (!list.ok) return void unread.push(list.error.message);
    for (const grant of list.value) {
      const counterparty = text(direction === "given" ? grant["grantee"] : grant["granter"]);
      const words = authorisationWords(grant["authorization"]);
      const expiry = text(grant["expiration"]) || null;
      const expired = expiredAt(expiry, at);
      lines.push({
        direction,
        counterparty,
        counterpartyKind: kindWords(counterparty),
        kind: "authz",
        sentence: direction === "given" ? `${counterparty} may ${words.words}.` : `This address may act for ${counterparty}: ${words.words.replace("the granter's", `${counterparty}'s`)}.`,
        expiry,
        expired,
        risk: expired || direction === "held" ? "info" : words.risk,
        note: expired ? "Expired: the chain no longer honours it." : direction === "held" ? null : expiry === null ? `${words.note} It never expires; revoke it when it is no longer needed.` : words.note,
      });
    }
  };

  const fees = async (direction: "given" | "held"): Promise<void> => {
    const list = await readAll(reads, direction === "given" ? `/cosmos/feegrant/v1beta1/issued/${address}` : `/cosmos/feegrant/v1beta1/allowances/${address}`, "allowances", `fee allowances ${direction === "given" ? "from" : "to"} ${address}`);
    if (!list.ok) return void unread.push(list.error.message);
    for (const grant of list.value) {
      const counterparty = text(direction === "given" ? grant["grantee"] : grant["granter"]);
      const words = allowanceWords(grant["allowance"]);
      const expired = expiredAt(words.expiry, at);
      lines.push({
        direction,
        counterparty,
        counterpartyKind: kindWords(counterparty),
        kind: "fee_allowance",
        sentence: direction === "given" ? `This address pays ${counterparty}'s network fees: it may ${words.words}.` : `${counterparty} pays this address's network fees: it may ${words.words}.`,
        expiry: words.expiry,
        expired,
        risk: !expired && direction === "given" && (words.unlimited || words.unreadable) ? "danger" : "info",
        note: expired
          ? "Expired: the chain no longer honours it."
          : direction === "held"
            ? null
            : words.unlimited
              ? "No spending limit: the grantee's fees can drain this balance."
              : words.unreadable
                ? "How much the grantee may spend cannot be read from this allowance."
                : null,
      });
    }
  };

  await Promise.all([authz("given"), authz("held"), fees("given"), fees("held")]);

  const book = deployments[reads.network.chainId]?.["tab-book"];
  let tab: unknown = null;
  if (book !== undefined) {
    const agent = await reads.smart(book, { agent: { agent: address } });
    // The book's own "is not an agent" means no Tab line; any other failure is a read that did not happen.
    if (!agent.ok && !isNotFound(agent.error)) unread.push(agent.error.message);
    if (agent.ok) {
      const info = (agent.value as { agent?: Record<string, unknown> }).agent ?? {};
      // tab-book 0.6.0 on: the services the owner lets this agent use; absent or null means any.
      const listed = Array.isArray(info["services"]) ? (info["services"] as unknown[]).map(text) : null;
      const auths = await reads.smart(book, { authorisations: { agent: address, start_after: null, limit: 30 } });
      const list = auths.ok ? ((auths.value as { authorisations?: unknown[] }).authorisations ?? []).filter(isRecord) : [];
      if (!auths.ok) unread.push(auths.error.message);
      for (const auth of list) {
        const expirySecs = Number(auth["expiry"] ?? 0);
        const expiry = Number.isSafeInteger(expirySecs) && expirySecs > 0 ? new Date(expirySecs * 1000).toISOString().replace(".000Z", "Z") : null;
        const expired = expirySecs * 1000 <= at;
        const denom = text(auth["denom"]);
        const max = amountOf(denom, BigInt(text(auth["max"]) || "0")).display;
        const spent = amountOf(denom, BigInt(text(auth["spent"]) || "0")).display;
        const serviceId = text(auth["service_id"]);
        const allowed = listed === null || listed.includes(serviceId);
        lines.push({
          direction: "given",
          counterparty: serviceId,
          counterpartyKind: "Tab service",
          kind: "tab_authorisation",
          sentence: allowed
            ? `Tab service ${serviceId} may bill this agent up to ${max} in all (${spent} used so far).`
            : `Tab service ${serviceId} was authorised up to ${max} in all (${spent} used so far), but the agent's owner left it out of the services this agent may use, so it bills nothing.`,
          expiry,
          expired,
          risk: "info",
          note: expired ? "Expired: the service can no longer bill this agent." : allowed ? null : "Only the agent's owner can let it bill again, by adding it to the agent's services.",
        });
      }
      tab = { agentKey: true, revoked: info["revoked"] === true, label: text(info["label"]) || null, services: listed };
    }
  }

  const live = lines.filter((line) => !line.expired);
  const danger = live.filter((line) => line.risk === "danger");
  return ok({
    network: reads.network.chainId,
    address,
    sentence:
      lines.length === 0
        ? `${address} has given and holds no authz grants or fee allowances on ${reads.network.name}.`
        : `${live.filter((l) => l.direction === "given").length} live permission(s) given, ${live.filter((l) => l.direction === "held").length} held; ${danger.length} can move this address's funds or drain its balance.`,
    grants: lines,
    tab,
    unread,
    complete: unread.length === 0,
    revokeHint: danger.length > 0 ? "Revoke an authz grant with MsgRevoke (granter, grantee, msg_type_url) and a fee allowance with MsgRevokeAllowance; tab.explain's explain.msgs checks either before you sign." : null,
  });
}
