/** `/connect` - pick a wallet, see the network, test the wallet. */

import { ConnectScreen } from "../../components/app/screens/connect";
import { serverContracts } from "../../src/config/contracts";

export const metadata = { title: "Connect - Tab" };

export default function ConnectPage() {
  // ME Pass signs on Mainnet whatever network the masthead shows, so its test call needs the Mainnet probe.
  return <ConnectScreen mainnetProbe={serverContracts("mainnet").probe} />;
}
