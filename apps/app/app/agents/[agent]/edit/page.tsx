/** `/agents/[agent]/edit` - change an agent's caps, expiry or name. */

import { AgentFormScreen } from "../../../../components/app/screens/agents";

export const metadata = { title: "Edit agent - Tab" };

export default async function EditAgentPage({ params }: { readonly params: Promise<{ readonly agent: string }> }) {
  const { agent } = await params;
  return <AgentFormScreen agent={decodeURIComponent(agent)} />;
}
