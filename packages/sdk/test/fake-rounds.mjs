/**
 * A stand-in for ME Network with one tab-rounds contract, for the rounds
 * tests: Merkle mode at the contract's JSON interface, with its own refusal
 * texts and events, in either deployed version (`version: 1` answers no
 * `tree_versions` and seals only version 1 trees).
 *
 * Unlike the shared fake chain it has a mempool and account sequences, because
 * what these tests are about is a process that dies between signing a
 * transaction and learning what became of it. `signer().next` scripts the next
 * sends:
 * - `land` (default): broadcast, included at once, answered;
 * - `hold`: broadcast, answered as a timeout; it lands at the next `mine()`;
 * - `die-before`: the process dies after recording the hash, before broadcasting;
 * - `die-after`: it dies after broadcasting; the transaction lands at the next `mine()`;
 * - `lose`: accepted by the node, answered as a timeout, and never included.
 * - `refuse`: refused in a block for its fee, which takes no sequence: an earlier copy may still land.
 */
import { createHash } from "node:crypto";

import { CHAIN_ERROR, chainTabError } from "@tabai/chain";
import { ME_MAINNET, ME_TESTNET, treeSplitHashHex, verifyClaimForRound } from "@tabai/shared";

import { meAddress } from "./helpers.mjs";

export const ROUNDS = meAddress(200, 32);
const KYC = ["KYC_LEVEL_NONE", "KYC_LEVEL_ONE", "KYC_LEVEL_TWO", "KYC_LEVEL_THREE", "KYC_LEVEL_FOUR", "KYC_LEVEL_FIVE"];

/** What a killed process looks like from inside: nothing after this line runs. */
export class Died extends Error {}

const ok = (value) => ({ ok: true, value });
const err = (error) => ({ ok: false, error });
const refusal = (message, stage = "simulate") =>
  err(chainTabError("CHAIN", CHAIN_ERROR.contractError, `the contract refused the message: ${message}`, { details: { stage, codespace: "wasm", contractMessage: message } }));

export class FakeRoundsChain {
  constructor({ version = 2, network = "testnet" } = {}) {
    this.version = version;
    this.time = 1_800_000_000;
    this.height = 100;
    this.sequences = new Map();
    this.balances = new Map();
    this.meIds = new Map();
    this.unreadable = new Set();
    this.rounds = [];
    this.approvals = [];
    this.claims = new Map();
    this.pool = [];
    this.blocks = new Map();
    /** Hashes the node has not indexed yet, though their blocks are in. */
    this.unindexed = new Set();
    this.broadcasts = 0;
    this.idReads = 0;
    /** The network's regions, or `{ status, body }` for a node that answers something else. */
    this.regions = ["me_earth", "ken", "ind"];
    this.regionReads = 0;
    this.config = { network: network === "testnet" ? ME_TESTNET : ME_MAINNET, rpcUrl: "https://rpc.example", restUrl: "https://rest.example", fetch: (url) => this.#rest(url) };
  }

  person(n, { did = `9${String(n).padStart(6, "0")}`, active = true, kycLevel = 2, regionId = "me_earth", balance = 10_000_000n } = {}) {
    const address = meAddress(n);
    this.meIds.set(address, { did, active, kycLevel, regionId });
    if (balance > 0n) {
      this.sequences.set(address, this.sequences.get(address) ?? 0);
      this.balances.set(`${address} umec`, balance);
    }
    return address;
  }

  async #rest(input) {
    const { pathname, searchParams } = new URL(input);
    const reply = (status, body) => ({ status, text: async () => JSON.stringify(body) });
    if (pathname === "/metaearth/wstaking/all-region") {
      this.regionReads += 1;
      if (!Array.isArray(this.regions)) return reply(this.regions.status, this.regions.body);
      return reply(200, { region: this.regions.map((regionId) => ({ regionId, name: regionId.toUpperCase() })), pagination: { next_key: null, total: String(this.regions.length) } });
    }
    this.idReads += 1;
    const address = searchParams.get("address");
    if (this.unreadable.has(address)) return reply(400, { code: 3, message: "rpc error: code = Unknown desc = broken" });
    const id = this.meIds.get(address);
    if (id === undefined) return reply(500, { code: 2, message: "codespace did code 111: DID not found", details: [] });
    return reply(200, { info: { did: id.did, address, pubkey: "", status: id.active ? "DID_STATUS_ACTIVE" : "DID_STATUS_INACTIVE", regionId: id.regionId, kycLevel: KYC[id.kycLevel], sub_account: "" } });
  }

  // ---------------------------------------------------------------- reads

  async getAccount(address) {
    const sequence = this.sequences.get(address);
    return ok(sequence === undefined ? null : { address, pubkey: null, accountNumber: 1, sequence });
  }

  async getTx(hash) {
    return ok(this.unindexed.has(hash) ? null : (this.blocks.get(hash) ?? null));
  }

  async getBalance(address, denom) {
    return ok(this.balances.get(`${address} ${denom}`) ?? 0n);
  }

  async smartQuery(contract, query) {
    if (contract !== ROUNDS) return err(chainTabError("NOT_FOUND", CHAIN_ERROR.contractNotFound, `there is no contract at ${contract}`));
    const [name, args] = Object.entries(query)[0];
    const missing = (id) => err(chainTabError("CHAIN", CHAIN_ERROR.contractError, "refused", { details: { contractMessage: `round ${id} does not exist` } }));
    const round = args.round_id === undefined ? undefined : this.rounds[args.round_id - 1];
    if (args.round_id !== undefined && round === undefined) return missing(args.round_id);
    const page = (items, keyOf) => items.filter((item) => args.start_after === undefined || keyOf(item) > args.start_after).slice(0, Math.min(args.limit ?? 30, 100));
    switch (name) {
      case "config":
        return ok(this.version === 1 ? { max_chunk: 50 } : { max_chunk: 50, tree_versions: [1, 2], max_funders: 32 });
      case "round":
        return ok(structuredClone(this.version === 1 ? { round } : { round, contributions: [{ funder: round.creator, amount: round.pool }] }));
      case "rounds":
        return ok({ rounds: structuredClone(page(this.rounds, (at) => at.id)) });
      case "approvals":
        return ok({ round_id: round.id, split_version: round.split_version, approvals: this.approvals.filter((a) => a.round_id === round.id && a.split_version === round.split_version) });
      case "claims": {
        const claims = [...this.claims].filter(([key]) => key.startsWith(`${round.id}/`)).map(([key, state]) => ({ index: Number(key.split("/")[1]), state }));
        claims.sort((a, b) => a.index - b.index);
        return ok({ round_id: round.id, split_version: round.split_version, claims: page(claims, (at) => at.index) });
      }
      case "lines":
        return ok({ round_id: round.id, split_version: round.split_version, lines: page(round.test_lines ?? [], (at) => at.index) });
      default:
        throw new Error(`the fake answers no ${name}`);
    }
  }

  // ---------------------------------------------------------------- writes

  /** A signer for `address`; `next` scripts its sends, and `sent` lists what it broadcast. */
  signer(address) {
    const chain = this;
    const client = {
      address,
      next: [],
      sent: [],
      async send(messages, options = {}) {
        const sequence = chain.sequences.get(address);
        const at = options.atSequence ?? sequence;
        if (at !== sequence) return err(chainTabError("CHAIN", CHAIN_ERROR.sequenceMismatch, `nothing was sent: at ${sequence}, not ${at}`, { details: { stage: "sign" } }));
        const calls = messages.map((message) => ({ contract: message.value.contract, msg: JSON.parse(Buffer.from(message.value.msg).toString("utf8")), funds: message.value.funds }));
        const trial = chain.#run(address, calls, false);
        if (!trial.ok) return trial;
        chain.nonce = (chain.nonce ?? 0) + 1;
        // Two signatures of one transaction differ in their fee, so their hashes differ, as on chain.
        const hash = createHash("sha256").update(JSON.stringify([address, at, calls, chain.nonce])).digest("hex").toUpperCase();
        try {
          await options.onHash?.(hash, at);
        } catch (error) {
          return err(chainTabError("UNAVAILABLE", CHAIN_ERROR.hashNotRecorded, `nothing was sent: ${error.message}`));
        }
        const step = client.next.shift() ?? "land";
        if (step === "die-before") throw new Died(hash);
        chain.broadcasts += 1;
        if (step === "refuse") return err(chainTabError("CHAIN", CHAIN_ERROR.insufficientFunds, "the transaction failed in a block: the payer cannot cover the fee", { details: { stage: "deliver", txHash: hash } }));
        if (chain.pool.some((tx) => tx.address === address && tx.sequence === at)) {
          if (options.atSequence === undefined) {
            // What `MeSigningClient` does unless it is told a sequence: wait a block, and sign again at the next one.
            chain.mine();
            return client.send(messages, options);
          }
          return err(chainTabError("CHAIN", CHAIN_ERROR.sequenceMismatch, "the account sequence moved", { details: { stage: "check", txHash: hash } }));
        }
        client.sent.push({ hash, sequence: at, calls });
        const timeout = () => err(chainTabError("UPSTREAM", CHAIN_ERROR.txTimeout, `transaction ${hash} was accepted but not seen in a block in time`, { details: { txHash: hash } }));
        if (step === "lose") return timeout();
        chain.pool.push({ address, sequence: at, hash, calls });
        if (step === "die-after") throw new Died(hash);
        if (step === "hold") return timeout();
        chain.mine();
        const tx = chain.blocks.get(hash);
        if (tx.code !== 0) return err(chainTabError("CHAIN", CHAIN_ERROR.contractError, "failed in a block", { details: { stage: "deliver" } }));
        return ok({ ...tx, signer: address, fee: {} });
      },
      async executeContract(contract, msg, funds = [], options = {}) {
        return client.send([{ typeUrl: "/cosmwasm.wasm.v1.MsgExecuteContract", value: { sender: address, contract, msg: Buffer.from(JSON.stringify(msg)), funds } }], options);
      },
    };
    return client;
  }

  /** One block: every waiting transaction, in order, each at its own sequence or not at all. */
  mine() {
    this.height += 1;
    this.time += 5;
    for (const tx of this.pool.splice(0)) {
      const base = { hash: tx.hash, height: this.height, gasWanted: 1n, gasUsed: 1n, tx: new Uint8Array() };
      if (this.sequences.get(tx.address) !== tx.sequence) {
        this.blocks.set(tx.hash, { ...base, code: 32, codespace: "sdk", log: "account sequence mismatch", events: [] });
        continue;
      }
      this.sequences.set(tx.address, tx.sequence + 1);
      const done = this.#run(tx.address, tx.calls, true);
      this.blocks.set(tx.hash, done.ok ? { ...base, code: 0, codespace: "", log: "", events: done.value } : { ...base, code: 5, codespace: "wasm", log: `failed to execute message; message index: 0: ${done.error.details.contractMessage}: execute wasm contract failed`, events: [] });
    }
  }

  /** Any other transaction from this account, which takes the next sequence. */
  otherTx(address) {
    this.sequences.set(address, this.sequences.get(address) + 1);
  }

  #run(sender, calls, commit) {
    const before = { rounds: structuredClone(this.rounds), approvals: structuredClone(this.approvals), claims: new Map(this.claims), balances: new Map(this.balances) };
    const undo = () => Object.assign(this, before);
    const events = [];
    for (const { contract, msg, funds } of calls) {
      if (contract !== ROUNDS) throw new Error(`the fake executes nothing on ${contract}`);
      const [name, args] = Object.entries(msg)[0];
      const refused = this.#execute(sender, name, args, funds, events);
      if (refused !== undefined) {
        undo();
        return refusal(refused);
      }
    }
    if (!commit) undo();
    return ok(events);
  }

  #event(events, name, values) {
    events.push({ type: `wasm-tab_${name}`, attributes: [{ key: "_contract_address", value: ROUNDS }, ...Object.entries(values).map(([key, value]) => ({ key, value: String(value) }))] });
  }

  #skip(address, round, did) {
    const id = this.meIds.get(address);
    if (id === undefined || (did !== undefined && id.did !== did)) return "no_id";
    if (!id.active) return "inactive";
    if (id.regionId !== round.region) return "region";
    return id.kycLevel < round.min_kyc ? "kyc" : undefined;
  }

  #execute(sender, name, a, funds, events) {
    if (name === "create_round") return this.#create(sender, a, funds, events);
    const round = this.rounds[a.round_id - 1];
    if (round === undefined) return `round ${a.round_id} does not exist`;
    const status = (action) => `cannot ${action} a round that is ${round.status}`;
    const pay = (address, amount) => this.balances.set(`${address} ${round.denom}`, (this.balances.get(`${address} ${round.denom}`) ?? 0n) + amount);
    switch (name) {
      case "propose_split":
        if (round.creator !== sender) return "only the round's creator may do this";
        if (!["open", "drafting", "sealed"].includes(round.status)) return status("draft");
        if (this.time >= round.approve_by) return `the approval window closed at ${round.approve_by}`;
        Object.assign(round, { split_version: round.split_version + 1, status: "drafting", root: null, split_hash: null, tree_version: null, line_count: 0, total: "0", approvals: 0, records_hash: a.records_hash, draft_hash: a.draft_hash });
        return undefined;
      case "seal_tree": {
        if (round.creator !== sender) return "only the round's creator may do this";
        if (round.status !== "drafting") return status("seal");
        if (this.version === 1 && (a.tree_version !== undefined || a.top_hash !== undefined)) return "Error parsing into type: unknown field";
        const version = a.tree_version ?? 1;
        if (BigInt(a.total) > BigInt(round.pool)) return `the split totals ${a.total} but the pool holds ${round.pool}`;
        const hash = treeSplitHashHex(BigInt(round.id), BigInt(round.split_version), a.root, a.line_count, BigInt(a.total), version);
        Object.assign(round, { root: a.root, tree_version: this.version === 1 ? undefined : version, line_count: a.line_count, total: a.total, split_hash: hash, status: "sealed" });
        return undefined;
      }
      case "approve_split": {
        if (round.status !== "sealed") return status("approve");
        if (this.time >= round.approve_by) return `the approval window closed at ${round.approve_by}`;
        if (!round.approvers.some((approver) => approver.address === sender)) return `${sender} is not an approver of this round`;
        if (a.split_hash !== round.split_hash) return "the hash does not name the sealed split";
        if (this.approvals.some((x) => x.round_id === round.id && x.split_version === round.split_version && x.address === sender)) return `this approver already approved split version ${round.split_version}`;
        this.approvals.push({ round_id: round.id, split_version: round.split_version, address: sender, did: this.meIds.get(sender).did, approved_at: this.time });
        round.approvals += 1;
        if (round.approvals >= round.quorum) round.status = "approved";
        return undefined;
      }
      case "claim": {
        if (round.status !== "approved") return status("claim from");
        if (this.time >= round.pay_by) return `the payout window closed at ${round.pay_by}`;
        if (a.claims.length < 1 || a.claims.length > 50) return `give 1 to 50 claims, got ${a.claims.length}`;
        let handled = 0;
        for (const claim of a.claims) {
          if (!verifyClaimForRound(claim, round)) return `the proof of leaf ${claim.index} does not lead to the sealed root`;
          const key = `${round.id}/${claim.index}`;
          const state = this.claims.get(key);
          if (state === "paid") continue;
          if (this.unreadable.has(claim.address)) return `the ME ID of ${claim.address} could not be read`;
          const reason = this.#skip(claim.address, round, claim.did);
          const amount = BigInt(claim.amount);
          if (state !== undefined) round.skipped = String(BigInt(round.skipped) - amount);
          else round.processed += 1;
          if (reason === undefined) {
            this.claims.set(key, "paid");
            round.paid = String(BigInt(round.paid) + amount);
            pay(claim.address, amount);
            this.#event(events, "line_paid", { round_id: round.id, index: claim.index, address: claim.address, amount: claim.amount });
          } else {
            this.claims.set(key, { skipped: { reason } });
            round.skipped = String(BigInt(round.skipped) + amount);
            this.#event(events, "line_skipped", { round_id: round.id, index: claim.index, address: claim.address, amount: claim.amount, reason });
          }
          handled += 1;
        }
        return handled === 0 ? "every line is already processed; close the round" : undefined;
      }
      case "close_round": {
        if (["closed", "cancelled"].includes(round.status)) return status("close");
        const early = round.status === "approved" && round.processed >= round.line_count && round.skipped === "0";
        const from = round.status !== "approved" ? round.approve_by : early ? this.time : round.pay_by;
        if (this.time < from) return `the round cannot close before ${from}: quorum may still come, or lines are pending or skipped`;
        pay(round.refund_to, BigInt(round.pool) - BigInt(round.paid));
        round.status = "closed";
        return undefined;
      }
      case "cancel_round":
        if (round.creator !== sender) return "only the round's creator may do this";
        if (!["open", "drafting", "sealed"].includes(round.status)) return status("cancel");
        pay(round.refund_to, BigInt(round.pool));
        round.status = "cancelled";
        return undefined;
      default:
        throw new Error(`the fake executes no ${name}`);
    }
  }

  #create(sender, a, funds, events) {
    const [coin] = funds;
    const held = this.balances.get(`${sender} ${coin.denom}`) ?? 0n;
    if (held < BigInt(coin.amount)) return "insufficient funds";
    if (this.time >= a.approve_by) return `approve_by (${a.approve_by}) must be after now (${this.time})`;
    this.balances.set(`${sender} ${coin.denom}`, held - BigInt(coin.amount));
    const id = this.rounds.length + 1;
    this.rounds.push({
      id, creator: sender, creator_did: this.meIds.get(sender).did, region: a.region, min_kyc: a.min_kyc, denom: a.denom, pool: coin.amount,
      approvers: a.approvers.map((address) => ({ address, did: this.meIds.get(address).did })), quorum: a.quorum, approve_by: a.approve_by, pay_by: a.pay_by, refund_to: a.refund_to,
      title: a.title, purpose_hash: a.purpose_hash, split_version: 0, line_count: 0, total: "0", cursor: 0, processed: 0, paid: "0", skipped: "0", refunded: "0", approvals: 0, status: "open",
      created_at: this.time, mode: a.mode, ...(this.version === 1 ? {} : { return_rule: "pro_rata", funders: 1 }),
    });
    this.#event(events, "round_created", { round_id: id, creator: sender, creator_did: "1", region: a.region, min_kyc: a.min_kyc, denom: a.denom, pool: coin.amount, approvers: a.approvers.join(","), quorum: a.quorum, approve_by: a.approve_by, pay_by: a.pay_by });
    return undefined;
  }
}
