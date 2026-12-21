"use client";

/**
 * The questions a reader has after the diagrams, answered in their own words.
 *
 * Title on the left and the questions on the right, because a reader scans the
 * questions rather than reading them in order and a column of them is faster to
 * scan than a full-width list.
 *
 * It is a real disclosure and it is written as one. Where the honest answer is a
 * limit rather than a feature, the limit is the answer: what Tab does not do is
 * more useful to somebody deciding whether to build on it than another sentence
 * about what it does.
 *
 * Built on `details` and `summary` rather than on a scripted accordion. They open
 * with no JavaScript at all, they are keyboard operable and announced correctly
 * without a single ARIA attribute, and the browser's own find-in-page can reach
 * text inside a closed one.
 */

import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";

import { Reveal, RevealGroup, RevealItem } from "../motion/reveal";
import { Link } from "../ui/link";

interface Question {
  readonly question: string;
  readonly answer: ReactNode;
}

const QUESTIONS: readonly Question[] = [
  {
    question: "Is Tab live?",
    answer: (
      <>
        Yes, on ME Network mainnet and testnet. On mainnet, with real MEC and USDT, a service
        owner registered three paid services in ME Pass and Tab bonded them; an agent was billed
        on credit; Tab&apos;s owner, in ME Pass, settled every MEC tab in one transaction,
        disputed a charge and was refunded, and bonded and settled in USDT; and a payout round
        was paid and closed. Both networks run Tab&apos;s gateway with its paid services, the
        indexer, the keeper and the AI service, and the records page lists the transactions of
        Tab&apos;s deploys and recorded runs. Where a page cannot read the chain, it shows no
        figures at all rather than placeholders.
      </>
    ),
  },
  {
    question: "What is Tab, and who is it for?",
    answer: (
      <>
        Tab is post-paid billing and a credit line for AI agents on ME Network, owned by a
        verified person&apos;s ME ID and settled in MEC or USDT. There are three ends to it.
        <div className="mt-3 space-y-2">
          <div>
            <strong>A person who runs agents.</strong> They register once from the main address
            that holds their ME ID, name their agents and give each one a spending cap.
          </div>
          <div>
            <strong>An agent that uses paid tools.</strong> It is served first and its person
            pays later, so it never holds money for its calls. It needs only a little MEC for the
            network fee when it authorises a service, unless its person sponsors that fee.
          </div>
          <div>
            <strong>A service that charges for them.</strong> It bills each call after it
            delivers, at a price fixed on chain, on one tab per person and currency.
          </div>
        </div>
      </>
    ),
  },
  {
    question: "Why does it need an ME ID?",
    answer: (
      <>
        Because credit follows a person, not a key. The contracts read the owner&apos;s ME ID on
        chain at registration and at every charge. KYC level 1 can use prepaid calls and receive
        payouts; credit starts at level 2. Once a tab passes its settlement window and is
        marked overdue, no agent that person runs can be charged until it is paid, and a fresh
        wallet without an ME ID cannot register at all.
      </>
    ),
  },
  {
    question: "Does Tab ever hold my keys or my funds?",
    answer: (
      <>
        Tab never holds your keys. An agent signs its charges with its own capped, revocable key
        and never holds the owner&apos;s main key. Tab&apos;s contracts hold only what
        their rules say, a disputed amount in escrow, a service&apos;s Bond or a round&apos;s pool,
        and release it only by those rules: an escalated dispute is ruled by the curation multisig
        within its window, and any contract upgrade waits 35 days on mainnet, longer than every
        exit. Settling a tab is a payment anyone may send, and the service is paid in the same
        message, less Tab&apos;s 0.5% protocol fee. Before a person signs anything, the app explains
        it in plain words, including who receives the money.
      </>
    ),
  },
  {
    question: "What if a charge is wrong?",
    answer: (
      <>
        Inside the dispute window the owner can flag one specific charge and pay its amount
        into escrow. If the service accepts, the owner is refunded; if it contests, the owner may
        escalate to curation, which rules. A missed deadline favours the payer, except that a
        contested charge the owner does not escalate goes to the service. The rest of the tab
        settles as normal.
      </>
    ),
  },
  {
    question: "What happens if a tab is not settled in time?",
    answer: (
      <>
        Once the settlement window closes, anyone may mark the tab overdue. From then on no
        agent that person runs can be charged until every overdue charge is paid. Nothing is
        slashed, and settling a marked tab clears its mark at once.
      </>
    ),
  },
  {
    question: "What does it cost to use?",
    answer: (
      <>
        Each service sets its own price per tool, in MEC or USDT base units, and Tab keeps a
        0.5% protocol fee from what each settlement pays the service. Every transaction on ME
        Network also pays gas in MEC, about 0.0001 MEC for a typical call.
      </>
    ),
  },
];

export interface FaqSectionProps {
  /** Where the longer answers live. The documentation is its own deployment. */
  readonly docsUrl: string;
}

export function FaqSection({ docsUrl }: FaqSectionProps) {
  return (
    <section className="grid items-start gap-8 md:grid-cols-2 md:gap-12">
      <Reveal from="left" className="flex flex-col gap-1">
        <p className="font-mono text-xs tracking-widest text-muted-foreground uppercase">
          Questions
        </p>
        <h2 className="font-host text-2xl leading-tight font-bold text-foreground sm:text-3xl">
          Frequently asked
          <br />
          questions
        </h2>
        {/*
          The column beside a two-line heading is otherwise empty for the whole
          height of the accordion, which at a desktop width is most of a screen of
          nothing. This says what the answers have in common and points at the
          longer version, which is what a reader who did not find their question
          in the list actually needs.
        */}
        <p className="mt-4 max-w-sm text-sm leading-relaxed text-muted-foreground">
          Tab is live on ME Network mainnet and testnet. These answers are the short version;
          the documentation has the rest.
        </p>
        <Link
          href={docsUrl}
          external
          className="mt-5 w-fit font-mono text-xs tracking-widest uppercase"
          size="xs"
        >
          Read the documentation
        </Link>
      </Reveal>

      <RevealGroup className="flex flex-col gap-3">
        {QUESTIONS.map((entry) => (
          <RevealItem key={entry.question} from="right">
            <details className="group rounded-md border border-border/60 bg-muted/30 transition-colors duration-300 open:bg-muted/50 hover:border-border">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 px-4 py-3.5 [&::-webkit-details-marker]:hidden">
                <span className="font-mono text-sm leading-relaxed text-muted-foreground uppercase transition-colors duration-300 group-open:text-foreground group-hover:text-foreground">
                  {entry.question}
                </span>
                <ChevronDown
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground transition-transform duration-300 group-open:rotate-180"
                />
              </summary>
              <div className="px-4 pb-4 text-sm leading-relaxed text-foreground">{entry.answer}</div>
            </details>
          </RevealItem>
        ))}
      </RevealGroup>
    </section>
  );
}
