// Shared chain helpers: keys, fees, one-shot broadcasting and polling.
//
// Rules kept here so every script follows them:
// - a mnemonic is read from its file and never printed or logged;
// - every transaction is simulated first, and its fee respects both the
//   node's live minimum gas price and the chain's 10,000 umec floor;
// - a transaction is broadcast once, then found by hash; if the broadcast
//   call itself fails in an unknown way, it is looked up by sender and
//   sequence instead of being sent again.

import { readFileSync, statSync } from "node:fs";
import { DirectSecp256k1HdWallet } from "@cosmjs/proto-signing";
import { BroadcastTxError } from "@cosmjs/stargate";

const GAS_MULTIPLIER_PERCENT = 130n;
const POLL_INTERVAL_MS = 2_500;
const POLL_TIMEOUT_MS = 120_000;

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Reads a mnemonic file without ever echoing its content. */
export function readMnemonic(file) {
  const mode = statSync(file).mode & 0o777;
  if (mode & 0o077) {
    console.warn(`warning: ${file} is readable by others (mode ${mode.toString(8)}); chmod 600 it`);
  }
  const words = readFileSync(file, "utf8").trim().split(/\s+/);
  if (![12, 15, 18, 21, 24].includes(words.length)) {
    throw new Error(`${file} does not hold a mnemonic of 12 to 24 words`);
  }
  return words.join(" ");
}

/** The wallet for a mnemonic file, on the standard path m/44'/118'/0'/0/0. */
export async function walletFromFile(file, prefix) {
  return DirectSecp256k1HdWallet.fromMnemonic(readMnemonic(file), { prefix });
}

/**
 * GET a REST path and parse JSON; returns {status, body}. A read sends
 * nothing, so a dropped connection is tried again, up to three times.
 */
export async function rest(network, path) {
  let response;
  for (let attempt = 1; ; attempt += 1) {
    try {
      response = await fetch(`${network.rest}${path}`, { signal: AbortSignal.timeout(30_000) });
      break;
    } catch (err) {
      if (attempt >= 3) throw err;
      await sleep(2_000 * attempt);
    }
  }
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

/**
 * The node's minimum gas price as an exact fraction of the denom, read live
 * from /cosmos/base/node/v1beta1/config, e.g. "0.020000000000000000umec".
 */
export async function minGasPrice(network) {
  const { body } = await rest(network, "/cosmos/base/node/v1beta1/config");
  const raw = String(body?.minimum_gas_price ?? "");
  const match = raw.match(/^(\d+)(?:\.(\d+))?([a-z][a-z0-9/:._-]*)$/i);
  if (!match || match[3] !== network.denom) {
    throw new Error(`unexpected minimum gas price ${JSON.stringify(raw)}`);
  }
  const decimals = match[2] ?? "";
  return {
    text: raw,
    numerator: BigInt(match[1] + decimals),
    denominator: 10n ** BigInt(decimals.length),
  };
}

/** Fee for `gasUsed` simulated gas: 30% headroom, ceil(gas * price), never under the floor. */
export function feeFor(network, price, gasUsed) {
  const gasLimit = (BigInt(gasUsed) * GAS_MULTIPLIER_PERCENT + 99n) / 100n;
  const byPrice = (gasLimit * price.numerator + price.denominator - 1n) / price.denominator;
  const amount = byPrice > network.feeFloor ? byPrice : network.feeFloor;
  return {
    amount: [{ denom: network.denom, amount: amount.toString() }],
    gas: gasLimit.toString(),
  };
}

/** Polls for a transaction by hash until it is in a block or the timeout passes. */
export async function waitForTx(client, hash, timeoutMs = POLL_TIMEOUT_MS) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const tx = await client.getTx(hash).catch(() => null);
    if (tx) return tx;
    await sleep(POLL_INTERVAL_MS);
  }
  return null;
}

async function findBySequence(client, address, sequence, timeoutMs = POLL_TIMEOUT_MS) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const found = await client.searchTx(`tx.acc_seq='${address}/${sequence}'`).catch(() => []);
    if (found.length > 0) return found[0].hash;
    await sleep(POLL_INTERVAL_MS);
  }
  return null;
}

/**
 * Simulates, then signs and broadcasts `messages` exactly once, then waits for
 * the transaction by hash. Throws if it fails on chain.
 */
export async function sendOnce({ client, network, price, address, messages, memo = "", label, onHash, maxFee }) {
  // Other scripts may send from the same key at the same time. A CheckTx
  // "account sequence mismatch" (code 32) means nothing entered the mempool,
  // so it is safe to re-read the sequence and sign again, a few times.
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await sendOnceAttempt({ client, network, price, address, messages, memo, label, onHash, maxFee });
    } catch (err) {
      if (!(err instanceof SequenceMismatch)) throw err;
      if (attempt >= SEQUENCE_ATTEMPTS) throw err.cause;
      console.warn(`${label}: account sequence mismatch (another sender on this key); retrying (${attempt})`);
      await sleep(4_000 * attempt);
    }
  }
}

const SEQUENCE_ATTEMPTS = 6;
class SequenceMismatch extends Error {}

async function sendOnceAttempt({ client, network, price, address, messages, memo, label, onHash, maxFee }) {
  const gasSimulated = await client.simulate(address, messages, memo);
  const fee = feeFor(network, price, gasSimulated);
  // A caller's fee ceiling (an approved mainnet batch) is checked before anything is signed.
  if (maxFee !== undefined && BigInt(fee.amount[0].amount) > BigInt(maxFee)) {
    throw new Error(`${label}: the fee ${fee.amount[0].amount} umec (gas ${gasSimulated}) is above the ${maxFee} umec left under the batch's fee ceiling; nothing was signed`);
  }
  const { sequence } = await client.getSequence(address);

  let hash;
  try {
    hash = await client.signAndBroadcastSync(address, messages, fee, memo);
  } catch (err) {
    if (err instanceof BroadcastTxError) {
      // CheckTx refused it: nothing entered the mempool.
      const refused = new Error(`${label}: refused at broadcast (code ${err.code}): ${err.log ?? err.message}`);
      if (err.code === 32) throw new SequenceMismatch(refused.message, { cause: refused });
      throw refused;
    }
    console.warn(`${label}: broadcast outcome unknown (${err.message}); looking it up by sequence ${sequence}`);
    hash = await findBySequence(client, address, sequence);
    if (!hash) {
      throw new Error(`${label}: no transaction from ${address} at sequence ${sequence} appeared; not sending again`);
    }
  }

  // Let the caller persist the hash before polling, so a rerun can look it up.
  onHash?.(hash);
  return { ...(await confirmTx(client, hash, label)), gasSimulated, fee: fee.amount[0].amount };
}

/** Waits for `hash` in a block and returns its outcome; throws if it is missing or failed. */
export async function confirmTx(client, hash, label, timeoutMs = POLL_TIMEOUT_MS) {
  const tx = await waitForTx(client, hash, timeoutMs);
  if (!tx) {
    throw new Error(`${label}: ${hash} not found in a block after ${timeoutMs / 1000}s; check it later, do not resend`);
  }
  if (tx.code !== 0) {
    throw new Error(`${label}: ${hash} failed on chain (code ${tx.code}): ${tx.rawLog}`);
  }
  return {
    hash,
    height: tx.height,
    gasWanted: Number(tx.gasWanted),
    gasUsed: Number(tx.gasUsed),
    events: tx.events,
  };
}

/** Attributes of the first event of `type`, as an object. */
export function eventAttributes(events, type) {
  const event = events.find((e) => e.type === type);
  return Object.fromEntries((event?.attributes ?? []).map((a) => [a.key, a.value]));
}
