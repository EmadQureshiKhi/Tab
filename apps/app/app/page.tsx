/**
 * `/` - what Tab is, and where it stands.
 *
 * The landing route explains the design and where Tab runs. It shows no
 * figure that would need a chain read: the app's screens read the chain, and
 * a number this page did not read would be invented. The one kind of figure it
 * does show is the price per call of Tab's own services, in the call picture and
 * the walkthrough, as an illustration; `test/landing.test.tsx` holds the
 * picture's prices to the gateway's services files.
 */

import { ArrowUpRight, BadgeCheck, HandCoins, KeyRound } from "lucide-react";

import { Hero } from "../components/shell/hero";
import { ClientFlow } from "../components/motion/client-flow";
import { Parallax } from "../components/motion/parallax";
import { ClosingCta } from "../components/shell/closing-cta";
import { DeveloperSection } from "../components/shell/developer-section";
import { FaqSection } from "../components/shell/faq-section";
import { SectionHeading } from "../components/shell/section-heading";
import { SettlementWalkthrough } from "../components/motion/settlement-walkthrough";
import { Reveal, RevealGroup, RevealItem } from "../components/motion/reveal";
import { docsUrl, routeContext } from "./_lib/context";

export const dynamic = "force-dynamic";

const PILLARS = [
  {
    icon: BadgeCheck,
    heading: "Credit follows a verified person",
    body: "Each owner registers from the main address that holds their ME ID, read on chain. A tab marked overdue after its settlement window stops every agent that person runs until it is paid.",
  },
  {
    icon: KeyRound,
    heading: "Agents never hold the money",
    body: "An agent signs its charges with a capped, revocable key and buys on credit, so it holds no spending money, only a little MEC for network fees unless its person sponsors them. In the app, every payment is explained in plain words before anyone signs it.",
  },
  {
    icon: HandCoins,
    heading: "Services are paid when the tab settles",
    body: "Anyone may settle a person's tab at any time, and the service is paid in the same message. Credit grows only with on-time settlement.",
  },
];

/** The product in a minute, with nothing to install or connect. */
const TOUR = [
  { href: "/home", heading: "1. Open a live account", body: "A real credit limit, what is owed and the agents behind it, read from the chain as you watch. No wallet needed." },
  { href: "/charges", heading: "2. See what a person signs", body: "Press Try a dispute. The amount, who holds it and any warning come first, in plain words, and nothing can be sent." },
  { href: "/records", heading: "3. Check it on chain", body: "The transactions of Tab's deploys and recorded runs on mainnet and testnet, each one a click from the ME Network explorer." },
];

export default async function OverviewPage() {
  const context = await routeContext();

  return (
    <div className="flex flex-col gap-24 sm:gap-32 lg:gap-36">
      <Hero
        eyebrow="Live on ME Network mainnet"
        heading="Post-paid billing for AI agents, keyed to a verified ME ID"
        body="Agents are served first and their person pays later, in MEC or USDT on ME Network. Each person registers once with their ME ID, gives every agent a spending cap, and settles each service's tab in one transaction."
        docsUrl={docsUrl()}
        stats={[
          { label: "Network", value: context.network.name },
          { label: "Settles in", value: context.network.assetSymbols.join(" and ") },
          { label: "Status", value: "Live on mainnet" },
        ]}
      />

      <section aria-labelledby="tour" className="flex flex-col gap-8" data-testid="tour">
        <SectionHeading id="tour" kicker="Try it" title="Look around in one minute" />
        <RevealGroup as="ol" className="grid gap-4 md:grid-cols-3">
          {TOUR.map((step) => (
            <RevealItem key={step.href} as="li">
              <a
                href={step.href}
                className="group raised-panel flex h-full flex-col gap-3 rounded-xl p-6 no-underline transition-[border-color,transform] duration-300 hover:-translate-y-0.5 hover:border-teal-600/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring dark:hover:border-teal-400/40"
              >
                <span className="flex items-start justify-between gap-3">
                  <span className="font-host text-lg leading-snug font-semibold text-foreground">{step.heading}</span>
                  <ArrowUpRight
                    aria-hidden="true"
                    className="mt-0.5 size-5 shrink-0 text-muted-foreground transition-[color,transform] duration-300 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-teal-700 dark:group-hover:text-teal-300"
                  />
                </span>
                <span className="text-sm leading-relaxed text-muted-foreground">{step.body}</span>
              </a>
            </RevealItem>
          ))}
        </RevealGroup>
      </section>

      {/*
        This section owns its own heading, because the heading has to stay stuck
        to the panel while the page scrolls through it and a wrapper out here
        could not hold both.
      */}
      <SettlementWalkthrough />

      <section aria-labelledby="call" className="flex flex-col gap-8 sm:gap-10" data-shot="flow">
        <SectionHeading
          id="call"
          kicker="What a call looks like"
          title="The result comes back before the charge does"
          lede="An agent in any MCP client calls a paid service through Tab. It gets the answer first; the charge is recorded on its person's tab afterwards, and nothing is paid until that tab is settled."
          from="left"
        />
        <Reveal delay={0.08}>
          <Parallax distance={22}>
            <ClientFlow />
          </Parallax>
        </Reveal>
      </section>

      <DeveloperSection docsUrl={docsUrl()} />

      <section aria-labelledby="pillars" className="flex flex-col gap-8 sm:gap-10">
        <SectionHeading
          id="pillars"
          kicker="Why it holds"
          title="Every tab belongs to a verified human"
          lede={
            <>
              Anyone on ME Network can hold an on-chain ME ID. Tab&apos;s contracts read it
              directly, so credit, caps and delinquency attach to a person rather than to a key that
              can be thrown away.
            </>
          }
        />

        {/*
          Three cards of one argument, so they fan in towards the middle rather
          than all rising together: the outer two travel from the edge they sit
          on and the middle one rises.
        */}
        <RevealGroup className="grid gap-4 md:grid-cols-3">
          {PILLARS.map((step, index) => {
            const Icon = step.icon;
            return (
              <RevealItem
                key={step.heading}
                as="div"
                from={index === 0 ? "left" : index === 2 ? "right" : "up"}
                className="group relative overflow-hidden rounded-xl border border-border bg-card p-6 transition-colors duration-300"
              >
                <span className="flex items-center justify-between">
                  <span className="flex size-10 items-center justify-center rounded-lg border border-teal-700/20 bg-teal-500/10 text-teal-700 dark:border-teal-400/20 dark:bg-teal-400/10 dark:text-teal-300">
                    <Icon aria-hidden="true" className="size-5" strokeWidth={1.7} />
                  </span>
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                </span>
                <h3 className="mt-5 font-host text-lg leading-snug font-semibold text-foreground">
                  {step.heading}
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{step.body}</p>
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 -left-1/3 w-1/3 -skew-x-12 bg-gradient-to-r from-transparent via-white/25 to-transparent opacity-0 transition-opacity duration-300 group-hover:opacity-100 group-hover:animate-[glare_1.1s_ease-out] dark:via-white/10"
                />
              </RevealItem>
            );
          })}
        </RevealGroup>
      </section>

      <FaqSection docsUrl={docsUrl()} />

      <ClosingCta docsUrl={docsUrl()} />
    </div>
  );
}
