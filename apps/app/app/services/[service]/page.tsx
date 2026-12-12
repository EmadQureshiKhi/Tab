/** `/services/[service]` - price list, queued changes, Bond, dispute inbox, lost disputes. */

import { ServiceDetailScreen } from "../../../components/app/screens/services";

export const metadata = { title: "Service - Tab" };

export default async function ServicePage({ params }: { readonly params: Promise<{ readonly service: string }> }) {
  const { service } = await params;
  return <ServiceDetailScreen serviceId={decodeURIComponent(service)} />;
}
