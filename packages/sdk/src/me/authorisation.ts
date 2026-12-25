import type { MeChainClient, TabBookContractTypes as Book } from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

/** The agent's authorisation of one service in one denom, `undefined` when there is none. */
export async function findAuthorisation(chain: Pick<MeChainClient, "smartQuery">, book: string, agent: string, serviceId: string, denom: string): Promise<Result<Book.AuthorisationInfo | undefined>> {
  let after: { readonly service_id: string; readonly denom: string } | undefined;
  for (;;) {
    const page: Result<Book.AuthorisationsResponse> = await chain.smartQuery<Book.AuthorisationsResponse>(book, { authorisations: { agent, limit: 100, ...(after === undefined ? {} : { start_after: after }) } });
    if (!page.ok) return page;
    const { authorisations } = page.value;
    const found = authorisations.find((entry) => entry.service_id === serviceId && entry.denom === denom);
    const last = authorisations.at(-1);
    if (found !== undefined || last === undefined || authorisations.length < 100) return ok(found);
    after = { service_id: last.service_id, denom: last.denom };
  }
}
