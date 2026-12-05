/**
 * Live testnet checks of the chain layer. They send real transactions on
 * mechain_400-1 and are skipped unless TAB_LIVE_TESTNET=1.
 *
 *   TAB_LIVE_TESTNET=1 \
 *   TAB_TESTNET_DEPLOYER_MNEMONIC_FILE=/path/to/funded-standard.mnemonic \
 *   TAB_TESTNET_EVM_MNEMONIC_FILE=/path/to/evm-throwaway.mnemonic \
 *   pnpm --filter @tabai/chain test:live
 *
 * Re-runnable: the EVM-style key is funded only when low, and every grant
 * replaces the previous one. Each transaction's explorer link is printed.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { decodeTxRaw } from "@cosmjs/proto-signing";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";

import {
  chainConfig,
  grantFeeAllowance,
  keySigner,
  loadKey,
  MeChainClient,
  MeSigningClient,
  queryFeeAllowance,
  readMeId,
  revokeFeeAllowance,
  TabProbeContractClient,
  txLink,
  whois,
} from "../../dist/node.js";

const LIVE = process.env.TAB_LIVE_TESTNET === "1";
const DEPLOYER_FILE = process.env.TAB_TESTNET_DEPLOYER_MNEMONIC_FILE;
const EVM_FILE = process.env.TAB_TESTNET_EVM_MNEMONIC_FILE;
const skip = !LIVE ? "set TAB_LIVE_TESTNET=1 to run" : !DEPLOYER_FILE || !EVM_FILE ? "set both mnemonic file variables" : false;

const probeRecord = JSON.parse(readFileSync(new URL("../../../../deploy/records/testnet-probe.json", import.meta.url), "utf8"));
const PROBE = probeRecord.contract;
const KNOWN_ID = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const EXTENSION_WALLET = "me1nkceghphspwlg2swr2vtkr7q7xwuafyn60evts";

const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};

test("live testnet: both key styles, fee grants, ME ID", { skip, timeout: 900_000 }, async (t) => {
  const config = value(chainConfig("testnet"));
  const chain = value(await MeChainClient.connect(config));
  t.after(() => chain.disconnect());
  const deployer = value(await loadKey({ mnemonicFile: DEPLOYER_FILE }));
  const evm = value(await loadKey({ mnemonicFile: EVM_FILE }, { kind: "ethsecp256k1" }));
  const fromDeployer = new MeSigningClient(chain, keySigner(deployer));
  const fromEvm = new MeSigningClient(chain, keySigner(evm));
  const link = (label, hash) => t.diagnostic(`${label}: ${txLink(config.network, hash)}`);

  await t.test("the parser reads an EVM-style account made by the wallet extension", async () => {
    const account = value(await chain.getAccount(EXTENSION_WALLET));
    assert.equal(account.pubkey.type, "os/PubKeyEthSecp256k1");
  });

  await t.test("the EVM-style key holds enough to pay its own fees", async () => {
    if (value(await chain.getBalance(evm.address, "umec")) >= 200_000n) return;
    const sent = value(
      await fromDeployer.send([
        {
          typeUrl: "/cosmos.bank.v1beta1.MsgSend",
          value: MsgSend.fromPartial({ fromAddress: deployer.address, toAddress: evm.address, amount: [{ denom: "umec", amount: "1000000" }] }),
        },
      ]),
    );
    link("fund 0.01 MEC", sent.hash);
  });

  for (const [label, client, key] of [
    ["standard", fromDeployer, deployer],
    ["EVM-style", fromEvm, evm],
  ]) {
    await t.test(`whoami from the ${label} key lands with the right key type`, async () => {
      const outcome = await new TabProbeContractClient(client, key.address, PROBE).whoami();
      link(`whoami (${label})`, outcome.hash);
      const tx = decodeTxRaw(outcome.tx);
      assert.equal(
        tx.authInfo.signerInfos[0].publicKey.typeUrl,
        key.kind === "secp256k1" ? "/cosmos.crypto.secp256k1.PubKey" : "/ethermint.crypto.v1.ethsecp256k1.PubKey",
      );
      const event = outcome.events.find((e) => e.type === "wasm" && e.attributes.some((a) => a.key === "action" && a.value === "whoami"));
      assert.equal(event.attributes.find((a) => a.key === "address").value, key.address);
      assert.ok(BigInt(tx.authInfo.fee.amount[0].amount) >= 10_000n);
    });
  }

  await t.test("a fee grant pays the EVM-style key's contract call, runs out, and is revoked", async () => {
    const day = new Date(Date.now() + 86_400_000);
    link("grant 30,000 umec", value(await grantFeeAllowance(fromDeployer, evm.address, { spendLimit: 30_000n, denom: "umec", expiration: day }, { replace: true })).hash);
    const allowance = value(await queryFeeAllowance(chain, deployer.address, evm.address));
    assert.deepEqual(allowance.allowedMessages, ["/cosmwasm.wasm.v1.MsgExecuteContract"]);
    assert.equal(allowance.spendLimit[0].amount, 30_000n);

    const before = value(await chain.getBalance(evm.address, "umec"));
    const sponsored = value(await fromEvm.executeContract(PROBE, { whoami: {} }, [], { feeGranter: deployer.address }));
    link("sponsored whoami", sponsored.hash);
    assert.equal(decodeTxRaw(sponsored.tx).authInfo.fee.granter, deployer.address);
    assert.equal(value(await chain.getBalance(evm.address, "umec")), before, "the granter paid");

    link("grant 5,000 umec", value(await grantFeeAllowance(fromDeployer, evm.address, { spendLimit: 5_000n, denom: "umec", expiration: day }, { replace: true })).hash);
    const exhausted = await fromEvm.executeContract(PROBE, { whoami: {} }, [], { feeGranter: deployer.address });
    assert.equal(exhausted.error.code, "FEE_GRANT_EXHAUSTED");

    link("revoke", value(await revokeFeeAllowance(fromDeployer, evm.address)).hash);
    assert.equal(value(await queryFeeAllowance(chain, deployer.address, evm.address)), null);
    const none = await fromEvm.executeContract(PROBE, { whoami: {} }, [], { feeGranter: deployer.address });
    assert.equal(none.error.code, "FEE_GRANT_UNAVAILABLE");
  });

  await t.test("ME ID over REST agrees with the contract's own read", async () => {
    const rest = value(await readMeId(config, KNOWN_ID));
    const contract = value(await whois(chain, PROBE, KNOWN_ID));
    assert.equal(rest.found, true);
    assert.deepEqual(contract.lookup, rest);
    assert.equal(contract.tier, 2);
    assert.deepEqual(value(await readMeId(config, evm.address)), { found: false });
    assert.deepEqual(value(await whois(chain, PROBE, evm.address)).lookup, { found: false });
  });
});
