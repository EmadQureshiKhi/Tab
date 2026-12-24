/** `/receipts/[address]` - every payout round that named an address, for the payee. */

import { ReceiptsScreen } from "../../../components/app/screens/receipts";

export const metadata = { title: "Receipts - Tab" };

export default async function ReceiptsPage({ params }: { readonly params: Promise<{ readonly address: string }> }) {
  const { address } = await params;
  return <ReceiptsScreen address={decodeURIComponent(address)} />;
}
