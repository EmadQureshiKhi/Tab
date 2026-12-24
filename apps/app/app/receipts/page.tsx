/** `/receipts` - your own payout receipts, or anyone's by address. */

import { redirect } from "next/navigation";

import { ReceiptsScreen } from "../../components/app/screens/receipts";
import { typedAddress } from "../../src/screens/address-input";
import { firstParam, type SearchParams } from "../_lib/context";

export const metadata = { title: "Receipts - Tab" };

export default async function ReceiptsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  // The field sent before the page's script was ready arrives here.
  const address = typedAddress(firstParam(await searchParams, "address") ?? "");
  if (address !== "") redirect(`/receipts/${encodeURIComponent(address)}`);
  return <ReceiptsScreen />;
}
