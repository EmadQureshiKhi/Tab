/**
 * Reading an agent's key from what a person pastes, and the caps and expiry
 * they type, into exactly the `add_agent` and `update_agent` messages.
 *
 * The paste may be the JSON `tab agent new --json` prints (`address`,
 * `pubkey`, `consent`), its three plain lines, with `agent` and
 * `public_key` accepted as the same fields) or any text holding one `me1`
 * address and one 33-byte compressed public key in hex or base64.
 *
 * The signature is the agent key's consent: 64-byte compact secp256k1 over
 * SHA-256 of `tab-on-me/add-agent/v1`, the chain id, the tab-book address and
 * the owner's DID, joined by newlines. The owner never holds the agent key, so
 * the key's holder makes it and the form checks it before anything is signed. The book derives an agent's address from its key the standard way
 * and refuses a mismatch, so the form checks the same before anything is
 * signed.
 */

import { Secp256k1, Secp256k1Signature, sha256 } from "@cosmjs/crypto";
import { fromBase64, fromHex, keyAddress, toBase64, utf8Bytes } from "@trytabai/explain";
import { isMeAddress, parseDisplayAmount, type MeAsset } from "@tabai/shared";

import { servicesError, typedServices } from "./v2";

export interface PastedKey {
  readonly address: string | undefined;
  readonly pubkey: string | undefined;
  readonly signature?: string | undefined;
}

/** The bytes an agent key signs to agree to work for one owner. */
export function addAgentConsentBytes(chainId: string, book: string, ownerDid: string): Uint8Array {
  return utf8Bytes(["tab-on-me/add-agent/v1", chainId, book, ownerDid].join("\n"));
}

/** The 64 bytes of a compact signature written in base64 or hex, or `undefined`. */
export function signatureBytes(text: string): Uint8Array | undefined {
  const value = text.trim().replace(/^0x/i, "");
  try {
    const bytes = /^[0-9a-fA-F]{128}$/.test(value) ? fromHex(value) : /^[A-Za-z0-9+/]{86}(==)?$/.test(value) ? fromBase64(value) : undefined;
    return bytes?.length === 64 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `signature` is `pubkey`'s consent to work for `ownerDid` through this book. */
export async function verifyAgentConsent(pubkey: Uint8Array, signature: Uint8Array, chainId: string, book: string, ownerDid: string): Promise<boolean> {
  try {
    return await Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(signature), sha256(addAgentConsentBytes(chainId, book, ownerDid)), pubkey);
  } catch {
    return false;
  }
}

const ADDRESS = /\bme1[02-9ac-hj-np-z]{38}\b/;
const HEX_KEY = /\b(?:0x)?(0[23][0-9a-fA-F]{64})\b/;
// 33 bytes are 44 base64 characters with no padding; a first byte of 0x02 or 0x03 makes "A" then g to v, or w to z, a digit, + or /.
const B64_KEY = /(?:^|[^A-Za-z0-9+/=])(A[g-z0-9+/][A-Za-z0-9+/]{42})(?=$|[^A-Za-z0-9+/=])/;

/** Pulls an address and a public key out of pasted text. */
export function parsePastedKey(text: string): PastedKey {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const value = JSON.parse(trimmed) as Record<string, unknown>;
      const address = [value["address"], value["agent"]].find((v) => typeof v === "string") as string | undefined;
      const pubkey = [value["pubkey"], value["public_key"], value["pubKey"]].find((v) => typeof v === "string") as string | undefined;
      const signature = [value["consent"], value["signature"], value["consent_signature"]].find((v) => typeof v === "string") as string | undefined;
      return { address: address?.trim(), pubkey: pubkey?.trim(), signature: signature?.trim() };
    } catch {
      // Not JSON after all: read it as text.
    }
  }
  const address = ADDRESS.exec(trimmed)?.[0];
  const hex = HEX_KEY.exec(trimmed)?.[1];
  const b64 = B64_KEY.exec(trimmed)?.[1];
  // `tab agent new` prints `consent <base64>` on its own line.
  const consent = /^\s*(?:consent|signature)\s*:?\s+([A-Za-z0-9+/]{86}==|[0-9a-fA-F]{128})\s*$/m.exec(trimmed)?.[1];
  return { address, pubkey: hex ?? b64, signature: consent };
}

/** The 33 bytes of a compressed public key written in hex or base64, or `undefined`. */
export function pubkeyBytes(text: string): Uint8Array | undefined {
  const value = text.trim().replace(/^0x/i, "");
  let bytes: Uint8Array | undefined;
  try {
    bytes = /^[0-9a-fA-F]{66}$/.test(value) ? fromHex(value) : /^[A-Za-z0-9+/]{43}=?$/.test(value) || /^[A-Za-z0-9+/]{44}$/.test(value) ? fromBase64(value) : undefined;
  } catch {
    bytes = undefined;
  }
  if (bytes === undefined || bytes.length !== 33 || (bytes[0] !== 2 && bytes[0] !== 3)) return undefined;
  return bytes;
}

export interface AgentForm {
  readonly address: string;
  readonly pubkey: string;
  readonly label: string;
  /** Display amounts per denom, as typed. */
  readonly caps: Readonly<Record<string, string>>;
  /** Expiry as `YYYY-MM-DDTHH:MM` in UTC. */
  readonly expiry: string;
  /** The agent key's consent signature, as pasted. */
  readonly signature?: string;
  /** Which services it may use (tab-book 0.6.0): any, or only those typed in `services`. */
  readonly servicesMode?: "any" | "listed";
  /** The service ids it may use, as typed: separated by commas, spaces or new lines. */
  readonly services?: string;
}

/** How the consent signature stands, after checking it against the key and the owner. */
export type ConsentCheck = "missing" | "malformed" | "valid" | "invalid";

export interface AgentFormCheck {
  readonly errors: Partial<Record<"address" | "pubkey" | "label" | "expiry" | "signature" | "services" | `cap:${string}`, string>>;
  readonly msg: { add_agent: { agent: string; pubkey: string; caps: { denom: string; max_spend: string }[]; expiry: number; label: string; signature: string; services?: string[] } } | undefined;
}

/** The services the form names, or `undefined` for any service. */
export function formServices(form: Pick<AgentForm, "servicesMode" | "services">): string[] | undefined {
  return form.servicesMode === "listed" ? typedServices(form.services ?? "") : undefined;
}

const CONSENT_ERRORS: Record<Exclude<ConsentCheck, "valid">, string> = {
  missing: "Paste the agent's consent: tab agent new --owner-did <your ME ID> prints it with the address and key.",
  malformed: "That is not a signature: it is 64 bytes, in base64 or hex.",
  invalid: "This signature was not made by this agent key for your ME ID on this network. Make it again with your ME ID.",
};

/**
 * Checks the form; when it is valid, the exact `add_agent` message. `consent`
 * is the result of checking the pasted signature with `verifyAgentConsent`;
 * the book refuses an agent without one, so the form does too.
 * `agentServices` says whether the book takes a service list (tab-book
 * 0.6.0); an older book refuses the field, so it is never sent there.
 */
export function checkAgentForm(form: AgentForm, assets: readonly MeAsset[], nowSeconds: number, mode: "add" | "edit" = "add", consent: ConsentCheck = "missing", agentServices = false): AgentFormCheck {
  const errors: AgentFormCheck["errors"] & Record<string, string> = {};
  const services = agentServices ? formServices(form) : undefined;
  if (services !== undefined) {
    const wrong = servicesError(services);
    if (wrong !== undefined) errors.services = wrong;
  }
  if (mode === "add" && consent !== "valid") errors.signature = CONSENT_ERRORS[consent];
  const address = form.address.trim();
  if (!isMeAddress(address)) errors.address = "Paste the agent's me1 address.";
  let pubkeyB64 = "";
  if (mode === "add") {
    const bytes = pubkeyBytes(form.pubkey);
    if (bytes === undefined) {
      errors.pubkey = "Paste the agent's public key: 33 bytes, in hex (66 characters starting 02 or 03) or base64.";
    } else {
      const derived = keyAddress(bytes);
      if (isMeAddress(address) && derived !== address) {
        errors.pubkey = `This key belongs to ${derived}, not the address above. Agents use standard-style keys; check you copied both from the same agent.`;
      }
      pubkeyB64 = toBase64(bytes);
    }
  }
  if (form.label.length > 64) errors.label = "Keep the name to 64 characters.";
  const caps: { denom: string; max_spend: string }[] = [];
  for (const asset of assets) {
    const raw = (form.caps[asset.denom] ?? "").trim();
    if (raw === "") continue;
    const base = parseDisplayAmount(raw, asset.decimals);
    if (base === undefined) errors[`cap:${asset.denom}`] = `Type an amount in ${asset.symbol}, with at most ${asset.decimals} decimals.`;
    else caps.push({ denom: asset.denom, max_spend: base.toString() });
  }
  if (caps.length === 0 && Object.keys(errors).every((key) => !key.startsWith("cap:"))) {
    errors[`cap:${assets[0]?.denom ?? "umec"}`] = "Give the agent a spending cap in at least one currency.";
  }
  const expiryMs = Date.parse(`${form.expiry}:00Z`);
  if (Number.isNaN(expiryMs)) errors.expiry = "Pick when the agent stops working.";
  else if (expiryMs / 1000 <= nowSeconds) errors.expiry = "Pick a time in the future.";
  if (Object.keys(errors).length > 0) return { errors, msg: undefined };
  return {
    errors,
    msg: {
      add_agent: {
        agent: address,
        pubkey: pubkeyB64,
        caps,
        expiry: Math.floor(expiryMs / 1000),
        label: form.label.trim(),
        signature: toBase64(signatureBytes(form.signature ?? "") ?? new Uint8Array()),
        // Left out for any service, which is what the book reads its absence as.
        ...(services === undefined ? {} : { services }),
      },
    },
  };
}

/** `YYYY-MM-DDTHH:MM` in UTC for a time in seconds. */
export const utcInputValue = (seconds: number): string => new Date(seconds * 1000).toISOString().slice(0, 16);
