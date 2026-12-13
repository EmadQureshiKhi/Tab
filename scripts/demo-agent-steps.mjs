/**
 * The demo agent's journey, as steps over the four MCP tools.
 *
 * `invoke(name, args)` calls one tool and answers its structured result: over
 * a real MCP client in `scripts/demo-agent.mjs`, over the toolset in the
 * gateway's in-process test. Each step checks what came back and throws on
 * anything unexpected, with the tool's whole answer in the message, so a run
 * either completes the journey or stops loudly where it broke:
 *
 * 1. `tab_discover` finds Tab's four paid services, each with an endpoint and a price.
 * 2. `tab_status` shows the person behind the agent at the credit tier.
 * 3. `tab_call` calls each service several times on credit; every call carries a charge.
 * 4. `tab_call` keeps calling until the person's headroom runs out: the service
 *    answers 402 with a prepay offer, and the call is prepaid once instead.
 * 5. `tab_status` shows the open tabs.
 * 6. `tab_settle` in link mode returns the owner's settle link for each open tab.
 */

/** Tab's paid services and a call each one is for: the person's own address, read four ways. */
export const DEMO_CALLS = {
  "tab.explain": {
    tool: "explain.msgs",
    args: (context) => ({ signer: context.ownerAddress, messages: [{ "@type": "/cosmos.bank.v1beta1.MsgSend", from_address: context.ownerAddress, to_address: context.ownerAddress, amount: [{ denom: "umec", amount: "1" }] }] }),
  },
  "tab.watch": { tool: "watch.address", args: (context) => ({ address: context.ownerAddress, limit: 3 }) },
  "tab.demo.c": { tool: "meid.lookup", args: (context) => ({ address: context.ownerAddress }) },
  "tab.grants": { tool: "grants.review", args: (context) => ({ address: context.ownerAddress }) },
};

class DemoFailure extends Error {}

const show = (value) => JSON.stringify(value, (_key, entry) => (typeof entry === "bigint" ? entry.toString() : entry), 2);

function expect(condition, what, output) {
  if (!condition) throw new DemoFailure(`demo agent: ${what}\n${show(output)}`);
}

/**
 * Runs the journey. `options.callsPerService` (default 3) and
 * `options.maxCallsToLimit` (default 60) bound the work; `log` receives one
 * line per step.
 */
export async function runDemoAgent(invoke, options = {}) {
  const log = options.log ?? (() => {});
  const perService = options.callsPerService ?? 3;
  const maxToLimit = options.maxCallsToLimit ?? 60;
  const limitService = options.limitService ?? "tab.demo.c";
  const record = { calls: [], prepaid: null, settleLinks: [], status: null };

  // 1. Discover.
  const discovered = await invoke("tab_discover", {});
  expect(discovered.error === undefined, "tab_discover failed", discovered);
  for (const serviceId of Object.keys(DEMO_CALLS)) {
    const service = discovered.services.find((entry) => entry.serviceId === serviceId);
    expect(service !== undefined, `${serviceId} is not registered`, discovered);
    expect(service.endpoint !== null, `${serviceId} has no endpoint in the service directory`, service);
    expect(service.tools.some((tool) => tool.tool === DEMO_CALLS[serviceId].tool), `${serviceId} does not price ${DEMO_CALLS[serviceId].tool}`, service);
    log(`discovered ${serviceId}: ${service.tools.map((tool) => `${tool.tool} at ${tool.priceBaseUnits} ${tool.asset}`).join(", ")}`);
  }

  // 2. Who the agent works for.
  const before = await invoke("tab_status", {});
  expect(before.error === undefined, "tab_status failed", before);
  expect(before.person !== null && before.person.tier === "credit", "the agent's person is not at the credit tier (ME ID KYC level 2 or more)", before);
  expect(before.agentInfo !== null && !before.agentInfo.revoked, "the agent is not a live agent on tab-book", before);
  const context = { ownerAddress: before.person.main };
  log(`agent ${before.agent} works for ME ID ${before.person.did} (KYC level ${before.person.kycLevel}, region ${before.person.region ?? "none"}), headroom ${before.perAsset[0]?.headroomBaseUnits ?? "0"}`);

  const callOnce = async (serviceId) => {
    const { tool, args } = DEMO_CALLS[serviceId];
    const output = await invoke("tab_call", { serviceId, tool, arguments: args(context) });
    record.calls.push({ serviceId, tool, ok: output.ok, charged: output.charge?.amountBaseUnits ?? null, prepaid: output.prepay?.txHash ?? null, code: output.error?.code ?? null });
    return output;
  };

  // 3. Several calls on credit to each service.
  for (const serviceId of Object.keys(DEMO_CALLS)) {
    for (let index = 0; index < perService; index += 1) {
      const output = await callOnce(serviceId);
      expect(output.ok === true, `a call to ${serviceId} on credit failed`, output);
      expect(output.prepay === undefined, `a call to ${serviceId} was prepaid while credit remained`, output);
      expect(output.charge !== undefined && output.tab !== undefined, `a call to ${serviceId} carried no charge block`, output);
      log(`called ${serviceId} on credit: charged ${output.charge.amountBaseUnits}, open ${output.tab.openAmountBaseUnits}, headroom ${output.tab.headroomBaseUnits}`);
    }
  }

  // 4. Until the limit: the 402 and its prepay.
  for (let index = 0; index < maxToLimit && record.prepaid === null; index += 1) {
    const output = await callOnce(limitService);
    if (output.ok === true && output.prepay !== undefined) {
      record.prepaid = output.prepay;
      log(`headroom ran out: ${limitService} answered 402 with an offer, prepaid in ${output.prepay.txHash} (ref ${output.prepay.ref})`);
      break;
    }
    expect(output.ok === true, output.error?.code === "LIMIT_EXCEEDED" ? "the 402 came without a prepay (set TAB_PREPAY_MAX_BASE_UNITS)" : `a call to ${limitService} failed`, output);
    log(`called ${limitService} on credit: headroom ${output.tab?.headroomBaseUnits ?? "unknown"}`);
  }
  expect(record.prepaid !== null, `no 402 within ${maxToLimit} calls; lower the person's limit or raise the price`, record.calls.slice(-3));

  // 5. The open tabs, once the gateway's batch has landed (it flushes every few seconds).
  const deadline = Date.now() + (options.flushWaitMs ?? 0);
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let after;
  let open = [];
  let pending = [];
  for (;;) {
    after = await invoke("tab_status", {});
    expect(after.error === undefined, "tab_status failed after the calls", after);
    open = after.perAsset.flatMap((entry) => entry.tabs.filter((tab) => tab.lastSeq > tab.settledSeq).map((tab) => ({ ...tab, asset: entry.asset })));
    pending = Object.keys(DEMO_CALLS).filter((id) => !open.some((tab) => tab.serviceId === id));
    if (pending.length === 0 || Date.now() >= deadline) break;
    log(`waiting for the gateway to record deliveries for ${pending.join(", ")}`);
    await sleep(3_000);
  }
  record.status = after;
  expect(pending.length === 0, `no open tab on chain for ${pending.join(", ")} (has the gateway flushed?)`, after);

  // 6. The owner's settle link for each open tab.
  for (const tab of open) {
    const settled = await invoke("tab_settle", { serviceId: tab.serviceId, asset: tab.asset, mode: "link" });
    expect(settled.ok === true && settled.outcome === "owner_link" && typeof settled.settleLink === "string", `no settle link for ${tab.serviceId}`, settled);
    record.settleLinks.push({ serviceId: tab.serviceId, amountBaseUnits: settled.amountBaseUnits, link: settled.settleLink });
    log(`settle link for ${tab.serviceId} (${settled.amountBaseUnits} due): ${settled.settleLink}`);
  }
  return record;
}

export { DemoFailure };
