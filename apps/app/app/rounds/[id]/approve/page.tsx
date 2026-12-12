/** `/rounds/[id]/approve` - the approver's phone view: the exact split, one button. */

import { notFound } from "next/navigation";

import { ApproveScreen } from "../../../../components/app/screens/rounds";

export const metadata = { title: "Approve a split - Tab" };

export default async function ApprovePage({ params }: { readonly params: Promise<{ readonly id: string }> }) {
  const { id } = await params;
  if (!/^[0-9]{1,15}$/.test(id)) notFound();
  return <ApproveScreen id={Number(id)} />;
}
