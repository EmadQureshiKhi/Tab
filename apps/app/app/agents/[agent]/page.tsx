/** `/agents/[agent]` - spent against caps, authorisations, delegates, revoke and freeze. */

import { AgentDetailScreen } from "../../../components/app/screens/agents";

export const metadata = { title: "Agent - Tab" };

export default async function AgentPage({ params }: { readonly params: Promise<{ readonly agent: string }> }) {
  const { agent } = await params;
  return <AgentDetailScreen agent={decodeURIComponent(agent)} />;
}
