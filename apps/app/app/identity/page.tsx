/** `/identity` - the ME ID card read live from chain, and registering as an owner. */

import { IdentityScreen } from "../../components/app/screens/identity";

export const metadata = { title: "Your ME ID - Tab" };

export default function IdentityPage() {
  return <IdentityScreen />;
}
