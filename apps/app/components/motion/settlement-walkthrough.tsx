"use client";

/**
 * One settlement, end to end.
 *
 * ## Why this is not a node graph
 *
 * A wire diagram, marks on two lanes with curved wires crossing between them,
 * is the picture an engineer draws on a whiteboard, and it has a real weakness
 * on a page - the crossings are the most visually prominent thing in it, and
 * crossings carry no meaning. The reader's eye goes to the
 * tangle rather than to the order of events, which is the only thing the section
 * is there to teach.
 *
 * So it is five steps with one panel, which is the shape almost every product
 * page that has to explain a sequence has converged on: emphasis moves down a
 * list, and a single surface beside it shows the artefact of whichever step is
 * running. Nothing crosses anything. One thing changes at a time.
 *
 * ## The panel shows the real thing
 *
 * Each step draws the record it produces: the discovery, the metered call,
 * the 402 that arrives when headroom runs out, the one transaction that
 * settles, and the headroom that comes back. The figures are illustrative: one
 * cycle with a real service and price, and the note under the last step says so. A diagram
 * of abstract boxes would teach nobody what a settlement looks like.
 *
 * Every step carries the same number of rows so the panel never changes height,
 * because a panel that resizes on a timer is a page that jumps while you read it.
 *
 * ## The scroll is the control
 *
 * Where there is room for it, the section holds still while the page scrolls
 * past it and the reader's own scrolling is what advances the step. That is the
 * right control for this content: the five stages are one movement in time, and
 * scrolling is the gesture a reader already uses to move through time on a page.
 * It also means nobody waits - a reader who wants step five goes and gets it.
 *
 * Below `lg` there is not enough height to hold a section still without trapping
 * the page, so the steps advance on a timer instead. Both paths render the same
 * markup; only the thing driving the index differs, and it is chosen after mount,
 * so the server and the first client paint agree.
 *
 * The steps are real tabs either way: they take focus, they answer the arrow
 * keys, and taking hold of one stops the timer. Under a reduced-motion
 * preference nothing advances on its own and the same tree is rendered, which is
 * the rule `test/motion.test.mjs` enforces.
 */

import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  motion,
  useInView,
  useMotionValueEvent,
  useReducedMotion,
  useScroll,
  useTransform,
} from "motion/react";

import { SectionHeading } from "../shell/section-heading";
import { cn } from "../ui/cn";

/** Milliseconds a step holds before emphasis moves on. */
const DWELL = 5200;

interface Row {
  readonly label: string;
  readonly value: string;
  /** The one figure the step exists to produce. */
  readonly lead?: boolean;
}

interface Step {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  /** Where the step happens: on the wire between agent and service, or on ME Network. */
  readonly where: string;
  /** True where the step is a chain transaction, which the mark shows without a word. */
  readonly onChain?: boolean;
  readonly call: string;
  readonly rows: readonly Row[];
  readonly note: string;
}

const STEPS: readonly Step[] = [
  {
    key: "discover",
    title: "Discover",
    detail: "The agent lists the services on the registry and what each tool costs, fixed on chain.",
    where: "Agent to registry",
    call: "tab_discover",
    rows: [
      { label: "Service", value: "tab.watch" },
      { label: "Tool", value: "watch.tx" },
      { label: "Price", value: "0.005 MEC per call" },
      { label: "Prepayment", value: "not required", lead: true },
    ],
    note: "Nothing has to be deposited before the first call. The agent's person already has credit.",
  },
  {
    key: "call",
    title: "Call on credit",
    detail: "The agent signs a claim for the call. The service delivers first and records the charge after it.",
    where: "ME Network",
    onChain: true,
    call: "record_deliveries",
    rows: [
      { label: "Delivered", value: "1 call" },
      { label: "Price", value: "0.005 MEC" },
      { label: "Headroom before", value: "0.05 MEC" },
      { label: "Owed on the tab", value: "0.005 MEC", lead: true },
    ],
    note: "The charge lands on one tab per service per person. No payment blocked the call.",
  },
  {
    key: "refuse",
    title: "402",
    detail: "When headroom is gone the gateway answers 402 and offers to take a prepaid payment for the one call.",
    where: "Gateway to agent",
    call: "HTTP 402 Payment Required",
    rows: [
      { label: "Owed on the tab", value: "0.05 MEC" },
      { label: "Credit limit", value: "0.05 MEC" },
      { label: "Headroom", value: "0 MEC" },
      { label: "Settle to continue", value: "0.05 MEC", lead: true },
    ],
    note: "The response names the service, the denom and the amount. Nothing else is needed.",
  },
  {
    key: "settle",
    title: "Settle",
    detail: "Anyone may settle the tab: the owner, the agent or a friend. The service is paid in the same message.",
    where: "ME Network",
    onChain: true,
    call: "settle",
    rows: [
      { label: "Paid by", value: "the owner" },
      { label: "To the service", value: "0.04975 MEC (0.5% fee to Tab)" },
      { label: "On time", value: "yes" },
      { label: "Applied to tab", value: "0.05 MEC", lead: true },
    ],
    note: "The money moves and the tab is updated in one transaction. Tab holds nothing; its 0.5% fee goes to its treasury in the same message.",
  },
  {
    key: "restored",
    title: "Headroom back",
    detail: "The tab is clear and the headroom is back, and an on-time settlement counts toward credit.",
    where: "ME Network",
    onChain: true,
    call: "credit_limit",
    rows: [
      { label: "Owed on the tab", value: "0 MEC" },
      { label: "On-time settlements", value: "1" },
      { label: "Credit limit", value: "0.05 MEC" },
      { label: "Headroom", value: "0.05 MEC", lead: true },
    ],
    note: "The figures here illustrate one cycle. The app shows real ones, read from the chain.",
  },
];

export function SettlementWalkthrough({ className }: { readonly className?: string }) {
  const reduced = useReducedMotion();
  const track = useRef<HTMLDivElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const onScreen = useInView(container, { margin: "0px 0px -20% 0px" });
  const base = useId();

  const [mounted, setMounted] = useState(false);
  const [scrollDriven, setScrollDriven] = useState(false);
  const [active, setActive] = useState(0);
  const [held, setHeld] = useState(false);
  useEffect(() => setMounted(true), []);

  // The tall track is only laid out from `lg` and where motion is welcome, so the
  // scroll drive only applies there. Read after mount, which is why it cannot
  // change what is rendered on the server.
  useEffect(() => {
    const query = window.matchMedia("(min-width: 1024px) and (prefers-reduced-motion: no-preference)");
    const sync = () => setScrollDriven(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  const { scrollYProgress } = useScroll({ target: track, offset: ["start start", "end end"] });
  useMotionValueEvent(scrollYProgress, "change", (progress) => {
    if (!scrollDriven) return;
    // Five equal bands; the clamp keeps the very end of the track (progress 1)
    // on the last step.
    const index = Math.floor(progress * STEPS.length);
    setActive(Math.min(STEPS.length - 1, Math.max(0, index)));
  });

  /*
    How far through the running step the reader is, as a height.

    A `MotionValue` rather than state: this is written on every scroll frame, and
    putting it through React would re-render the whole section a hundred times a
    second to move one rule by a pixel. Motion writes it straight to the element.
  */
  const fill = useTransform(scrollYProgress, (progress) => {
    const scaled = Math.min(STEPS.length, Math.max(0, progress * STEPS.length));
    return `${Math.min(100, (scaled - Math.floor(scaled === STEPS.length ? scaled - 1 : scaled)) * 100)}%`;
  });

  const running = mounted && reduced !== true && onScreen && !held && !scrollDriven;
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => setActive((n) => (n + 1) % STEPS.length), DWELL);
    return () => clearInterval(timer);
  }, [running]);

  const step = STEPS[active] ?? STEPS[0];
  if (step === undefined) return null;

  /** The arrow keys move between tabs (left and up go back, right and down go on), which is what a tablist owes a keyboard. */
  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const delta = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (delta === 0) return;
    event.preventDefault();
    setHeld(true);
    const next = (active + delta + STEPS.length) % STEPS.length;
    setActive(next);
    document.getElementById(`${base}-tab-${next}`)?.focus();
  }

  return (
    /*
      The track is what the reader scrolls through. Its height is the budget the
      section gets: at 220vh the five steps share a little over one screen of
      scrolling (the track's height less the pinned screen). It only exists from
      `lg`; below that the section is its own height and the timer drives it.

      It also only exists where scrolling moves the steps: with less motion asked
      for, or no script (the boot script marks the page `js`), the track would be
      more than a screen of scrolling past a panel that never changes, so the
      section is its own height there too.
    */
    <section
      ref={track}
      data-testid="walkthrough"
      className={cn("relative lg:motion-safe:in-[.js]:h-[220vh]", className)}
    >
      {/*
        The pinned block fills the screen below the masthead and centres what it
        holds. Pinned to the top instead, the card would leave a band of empty
        page under it for the whole time the section is held, which reads as the
        page having stopped rather than as the section having taken the screen.
      */}
      <div className="flex flex-col justify-center gap-8 lg:sticky lg:top-20 lg:min-h-[calc(100dvh-5rem)]">
        <SectionHeading kicker="How it works" title="One settlement, end to end" />

        <div
          ref={container}
          className="grid gap-6 rounded-xl border border-border/60 bg-muted/30 p-5 sm:p-7 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] lg:gap-10"
        >
      <div
        role="tablist"
        aria-label="The five stages of one settlement"
        aria-orientation="vertical"
        onKeyDown={onKeyDown}
        className="flex flex-col"
      >
        {STEPS.map((entry, index) => {
          const current = index === active;
          return (
            <button
              key={entry.key}
              id={`${base}-tab-${index}`}
              type="button"
              role="tab"
              aria-selected={current}
              aria-controls={`${base}-panel`}
              tabIndex={current ? 0 : -1}
              onClick={() => {
                setHeld(true);
                setActive(index);
              }}
              className={cn(
                "group relative w-full cursor-pointer border-s-2 py-4 ps-5 pe-2 text-start transition-colors duration-300",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
                current
                  ? "border-s-teal-600 bg-foreground/[0.03] dark:border-s-teal-400"
                  : "border-s-border/70",
              )}
            >
              <span className="flex items-baseline gap-3">
                <span
                  className={cn(
                    "font-mono text-[11px] tracking-widest tabular-nums transition-colors duration-300",
                    current ? "text-teal-700 dark:text-teal-400" : "text-muted-foreground",
                  )}
                >
                  {String(index + 1).padStart(2, "0")}
                </span>
                <span
                  className={cn(
                    "font-host text-base font-semibold transition-colors duration-300 sm:text-lg",
                    current ? "text-foreground" : "text-muted-foreground",
                  )}
                >
                  {entry.title}
                </span>
              </span>
              <span
                className={cn(
                  "mt-1.5 block max-w-md text-sm leading-relaxed transition-colors duration-300",
                  current ? "text-muted-foreground" : "text-muted-foreground/55",
                )}
              >
                {entry.detail}
              </span>

              {/*
                The rule fills over the dwell. It is drawn on top of the resting
                border rather than replacing it, so the list's left edge is a
                continuous line whether or not anything is running.
              */}
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 -start-0.5 w-0.5 overflow-hidden"
              >
                {scrollDriven ? (
                  <motion.span
                    className="block w-full bg-teal-600 dark:bg-teal-400"
                    style={{ height: current ? fill : "0%" }}
                  />
                ) : (
                  <motion.span
                    key={`${entry.key}-${active}-${String(running)}`}
                    className="block w-full bg-teal-600 dark:bg-teal-400"
                    initial={{ height: "0%" }}
                    animate={{ height: current ? "100%" : "0%" }}
                    transition={
                      current && running
                        ? { duration: DWELL / 1000, ease: "linear" }
                        : { duration: 0.25 }
                    }
                  />
                )}
              </span>
            </button>
          );
        })}
      </div>

      <div
        id={`${base}-panel`}
        role="tabpanel"
        aria-labelledby={`${base}-tab-${active}`}
        className="flex flex-col overflow-hidden rounded-lg border border-border/70 bg-[var(--panel)]"
      >
        <div className="flex items-center justify-between gap-3 border-b border-border/70 px-4 py-3 sm:px-5">
          <span className="inline-flex items-center gap-2 font-mono text-[10px] tracking-[0.16em] text-muted-foreground uppercase">
            <ChainDot onChain={step.onChain === true} />
            {step.where}
          </span>
          <span className="font-mono text-[10px] tracking-[0.16em] text-muted-foreground uppercase">
            Step {active + 1} of {STEPS.length}
          </span>
        </div>

        {/*
          Keyed on the step so the whole block is replaced rather than diffed,
          which is what lets the rows stagger in each time.
        */}
        <motion.div
          key={step.key}
          data-reveal=""
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.3 }}
          className="flex flex-1 flex-col gap-4 px-4 py-4 sm:px-5 sm:py-5"
        >
          <p className="font-mono text-[13px] break-all text-foreground">{step.call}</p>

          <dl className="flex flex-1 flex-col">
            {step.rows.map((row, index) => (
              <Line key={row.label} index={index} still={reduced === true}>
                <dt className="font-mono text-xs text-muted-foreground">{row.label}</dt>
                <dd
                  className={cn(
                    "text-end font-mono text-xs break-all",
                    row.lead ? "text-teal-700 dark:text-teal-300" : "text-foreground",
                  )}
                >
                  {row.value}
                </dd>
              </Line>
            ))}
          </dl>

          <p className="mt-auto border-t border-border/70 pt-3 text-xs leading-relaxed text-muted-foreground">
            {step.note}
          </p>
        </motion.div>
        </div>
        </div>
      </div>
    </section>
  );
}

/** One row of the record, arriving a beat after the one above it. */
function Line({
  index,
  still,
  children,
}: {
  readonly index: number;
  readonly still: boolean;
  readonly children: ReactNode;
}) {
  return (
    <motion.div
      data-reveal=""
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={still ? { duration: 0 } : { duration: 0.3, delay: 0.06 + index * 0.07 }}
      className="flex flex-1 items-center justify-between gap-4 border-b border-border/50 py-3 last:border-b-0"
    >
      {children}
    </motion.div>
  );
}

/** Whether the step is a chain transaction, said twice: by the word and by the mark. */
function ChainDot({ onChain }: { readonly onChain: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 rounded-full",
        onChain ? "bg-teal-600 dark:bg-teal-400" : "bg-[#7a8ba0]",
      )}
    />
  );
}
