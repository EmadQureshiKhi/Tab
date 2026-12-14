/**
 * `/mepass` - the ME Pass check: what the page finds inside ME Pass, the
 * address it shares, one zero-funds test call, and the log to send back.
 *
 * Both networks' probes are resolved here, on the server and independent of the
 * masthead's network, because ME Pass signs on its own wallet's network and
 * the page must offer the probe on each.
 */

import { MePassScreen } from "../../components/app/screens/mepass";
import { serverContracts } from "../../src/config/contracts";
import { timeoutSeconds } from "../../src/signer/mepass-host";
import { firstParam, type SearchParams } from "../_lib/context";

export const metadata = { title: "ME Pass check - Tab" };

export default async function MePassPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const params = await searchParams;
  const mainnet = serverContracts("mainnet").probe;
  const testnet = serverContracts("testnet").probe;
  return (
    <MePassScreen
      probes={{ ...(mainnet === undefined ? {} : { mainnet }), ...(testnet === undefined ? {} : { testnet }) }}
      timeoutS={timeoutSeconds(firstParam(params, "timeout"))}
    />
  );
}
