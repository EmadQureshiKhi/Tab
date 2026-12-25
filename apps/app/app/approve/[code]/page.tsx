/** `/approve/[code]?chain=` - one request to charge this person's tab: who asks, what for, and the signature. */

import { ApproveScreen } from "../../../components/app/screens/approve";
import { chainNamed } from "../../../src/dashboard/network";
import { firstParam, type SearchParams } from "../../_lib/context";

export const metadata = { title: "Approve - Tab", robots: { index: false }, referrer: "no-referrer" as const };

export default async function ApproveRequestPage({ params, searchParams }: { readonly params: Promise<{ readonly code: string }>; readonly searchParams: Promise<SearchParams> }) {
  const [{ code }, query] = await Promise.all([params, searchParams]);
  const chain = firstParam(query, "chain");
  return <ApproveScreen code={code} chain={chainNamed(chain) === undefined ? undefined : chain} />;
}
