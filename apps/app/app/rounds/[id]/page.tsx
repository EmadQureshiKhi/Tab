/** `/rounds/[id]` - draft review, propose, seal, approvals, payout progress, close. */

import { notFound } from "next/navigation";

import { RoundScreen } from "../../../components/app/screens/rounds";

export const metadata = { title: "Round - Tab" };

export default async function RoundPage({ params }: { readonly params: Promise<{ readonly id: string }> }) {
  const { id } = await params;
  if (!/^[0-9]{1,15}$/.test(id)) notFound();
  return <RoundScreen id={Number(id)} />;
}
