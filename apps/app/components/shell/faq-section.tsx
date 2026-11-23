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
        Yes, on ME Network mainnet and testnet. On mainnet, Tab&apos;s owner and a service owner
        signed in ME Pass with real money: three paid services registered and bonded, an agent
        billed on credit, every tab settled in one transaction, a charge disputed and refunded, a
        USDT Bond and settlement, and a payout round paid and closed. Both networks run
        Tab&apos;s gateway with its paid services, the indexer, the keeper and the AI service, and
        every transaction Tab has made is listed on the records page. Where a page cannot read
        the chain, it shows no figures at all rather than placeholders.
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
            pays later, so it never needs a balance of its own.
          </div>
          <div>
            <strong>A service that charges for them.</strong> It bills each call after it
            delivers, at a price fixed on chain, on one tab per service per person.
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
        payouts; credit starts at level 2. A missed settlement window blocks credit for every
        agent that person runs, and a fresh wallet without an ME ID cannot register at all.
      </>
    ),
  },
  {
    question: "Does Tab ever hold my keys or my funds?",
    answer: (
      <>
        Tab never holds your keys. An agent signs its charges with its own capped, revocable key
        and never touches the owner&apos;s main key or money. Tab&apos;s contracts hold only what
        their rules say, a disputed amount in escrow, a service&apos;s Bond or a round&apos;s pool,
        and release it only by those rules: an escalated dispute is ruled by the curation multisig
        within its window, and any contract upgrade waits 35 days on mainnet, longer than every
        exit. Settling a tab is a payment anyone may send, and the service is paid in the same
        message. Before a person signs anything, the app explains
        it in plain words, including who receives the money.
      </>
    ),
  },
  {
    question: "What if a charge is wrong?",
    answer: (
      <>
        Inside the dispute window the owner can flag one specific charge. The disputed amount
        waits in escrow until the service accepts, contests, or a deadline passes, and the rest
        of the tab settles as normal.
      </>
    ),
  },
  {
    question: "What happens if a tab is not settled in time?",
    answer: (
      <>
        Once the settlement window closes, anyone may mark the tab overdue. That sets the
        person&apos;s credit to zero for every agent they run until the overdue charge is paid.
        Nothing is slashed, and settling clears the mark at once.
      </>
    ),
  },
  {
    question: "What does it cost to use?",
    answer: (
      <>
        Each service sets its own price per tool, in MEC or USDT base units. Every transaction
        on ME Network also pays gas in MEC, about 0.0001 MEC for a typical call.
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
