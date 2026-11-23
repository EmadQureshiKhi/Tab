/**
 * `/` - what Tab is, and where it stands.
 *
 * The landing route explains the design and where Tab runs. It shows no
 * figure that would need a chain read: the app's screens read the chain, and
 * a number this page did not read would be invented.
 */

import { Hero } from "../components/shell/hero";
import { ClientFlow } from "../components/motion/client-flow";
import { Parallax } from "../components/motion/parallax";
import { ClosingCta } from "../components/shell/closing-cta";
import { FaqSection } from "../components/shell/faq-section";
import { SettlementWalkthrough } from "../components/motion/settlement-walkthrough";
import { Reveal, RevealGroup, RevealItem } from "../components/motion/reveal";
import { docsUrl, routeContext } from "./_lib/context";

export const dynamic = "force-dynamic";

const PILLARS = [
  {
    heading: "Credit follows a verified person",
    body: "Each owner registers from the main address that holds their ME ID, read on chain. A missed settlement window blocks credit for every agent that person runs.",
  },
  {
    heading: "Agents never hold the money",
    body: "An agent signs its charges with a capped, revocable key and needs no balance, because it buys on credit. A human signs every payment after reading what it does.",
  },
  {
    heading: "Services are paid when the tab settles",
    body: "Anyone may settle a person's tab at any time, and the service is paid in the same message. Credit grows only with on-time settlement.",
  },
];

export default async function OverviewPage() {
  const context = await routeContext();

  return (
    <div className="flex flex-col gap-20 sm:gap-28 lg:gap-32">
      <Hero
        heading="Post-paid billing for AI agents, keyed to a verified ME ID"
        body="Agents are served first and their person pays later, in MEC or USDT on ME Network. Each person registers once with their ME ID, gives every agent a spending cap, and settles each service's tab in one transaction."
        docsUrl={docsUrl()}
        stats={[
          { label: "Network", value: context.network.name },
          { label: "Settles in", value: context.network.assetSymbols.join(" and ") },
          { label: "Status", value: "Live on mainnet" },
        ]}
      />

      {/*
        This section owns its own heading, because the heading has to stay stuck
        to the panel while the page scrolls through it and a wrapper out here
        could not hold both.
      */}
      <SettlementWalkthrough />

      <section className="flex flex-col gap-8">
        <Reveal from="left" className="flex flex-col gap-1">
          <p className="font-mono text-xs tracking-widest text-muted-foreground uppercase">
            What a call looks like
          </p>
          <h2 className="font-host text-2xl font-semibold text-foreground sm:text-3xl">
            The result comes back before the charge does
          </h2>
        </Reveal>
        <Reveal delay={0.08}>
          <Parallax distance={22}>
            <ClientFlow />
          </Parallax>
        </Reveal>
      </section>

      <section aria-labelledby="pillars" className="flex flex-col gap-4">
        <Reveal>
          <p className="font-mono text-xs tracking-widest text-muted-foreground uppercase">
            Why it holds
          </p>
          <h2
            id="pillars"
            className="mt-1 font-host text-2xl font-semibold text-foreground sm:text-3xl"
          >
            Every payer is a verified human
          </h2>
          <p className="mt-4 max-w-3xl text-sm leading-relaxed text-muted-foreground">
            ME Network gives every account holder an on-chain ME ID. Tab&apos;s contracts read it
            directly, so credit, caps and delinquency attach to a person rather than to a key that
            can be thrown away.
          </p>
        </Reveal>

        {/*
          Three cards of one argument, so they fan in towards the middle rather
          than all rising together: the outer two travel from the edge they sit
          on and the middle one rises.
        */}
        <RevealGroup className="grid gap-4 md:grid-cols-3">
          {PILLARS.map((step, index) => (
            <RevealItem
              key={step.heading}
              as="div"
              from={index === 0 ? "left" : index === 2 ? "right" : "up"}
              className="group relative overflow-hidden rounded-lg border border-border bg-card p-5 transition-colors duration-300 hover:border-border"
            >
              <span className="font-mono text-xs text-teal-700 dark:text-teal-300">
                {String(index + 1).padStart(2, "0")}
              </span>
              <h3 className="mt-2 font-host text-sm font-semibold text-foreground">
                {step.heading}
              </h3>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{step.body}</p>
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 -left-1/3 w-1/3 -skew-x-12 bg-gradient-to-r from-transparent via-white/25 to-transparent opacity-0 transition-opacity duration-300 group-hover:opacity-100 group-hover:animate-[glare_1.1s_ease-out] dark:via-white/10"
              />
            </RevealItem>
          ))}
        </RevealGroup>
      </section>

      <FaqSection docsUrl={docsUrl()} />

      <ClosingCta docsUrl={docsUrl()} />
    </div>
  );
}
