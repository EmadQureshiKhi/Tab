/** `/agents/new` - add an agent: key, caps, expiry, gas sponsorship. */

import { AgentFormScreen } from "../../../components/app/screens/agents";

export const metadata = { title: "Add an agent - Tab" };

export default function NewAgentPage() {
  return <AgentFormScreen />;
}
