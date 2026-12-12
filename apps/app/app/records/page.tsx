/**
 * `/records` - every transaction the product made, per network, with explorer
 * links, from `deploy/records/*.json` and `RUN_RECORDS.md`.
 */

import { ME_MAINNET, ME_TESTNET } from "@tabai/shared";

import { RecordsView } from "../../components/app/screens/records";
import { indexerUrl } from "../../src/config/contracts";
import { mergeRecords } from "../../src/records/parse";
import { readIndexerRecords, readRunRecords } from "../../src/records/read";

export const dynamic = "force-dynamic";
export const metadata = { title: "Run records - Tab" };

export default async function RecordsPage() {
  const { records, sources } = await readRunRecords();
  const [testnet, mainnet] = await Promise.all([readIndexerRecords("testnet", indexerUrl("testnet")), readIndexerRecords("mainnet", indexerUrl("mainnet"))]);
  // Deploy records first, so a hash both name keeps its deploy label; the indexer adds what the files do not hold.
  const indexed = [testnet, mainnet].flatMap((answer) => (answer.state === "ok" ? answer.records : []));
  return (
    <RecordsView
      records={mergeRecords([records, indexed])}
      sources={sources}
      indexer={{ testnet, mainnet }}
      explorers={{ testnet: ME_TESTNET.explorerUrl, mainnet: ME_MAINNET.explorerUrl }}
    />
  );
}
