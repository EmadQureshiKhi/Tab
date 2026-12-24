"use client";

/**
 * The hero, in two columns.
 *
 * Words and calls to action on the left, the turning mark on the right, and the
 * facts pinned to the bottom of the left column so the two columns finish
 * at the same line. On a narrow screen the order changes rather than the layout
 * squeezing: heading, mark, actions, facts.
 *
 * The facts under the heading are only ones that are true without reading the
 * chain, such as the selected network and what it settles in. A figure that
 * needs a read is never shown until something has actually read it.
 */

import { motion, useReducedMotion } from "motion/react";

import { Button } from "../ui/button";
import { Logo3D } from "../motion/logo-3d";
import { NumberTicker } from "../motion/number-ticker";
import { SplitHeading } from "../motion/split-heading";

export interface HeroStat {
  readonly label: string;
  readonly value: string;
  readonly target?: number;
}

export interface HeroProps {
  /** A short line above the heading, such as where Tab is live. */
  readonly eyebrow?: string;
  readonly heading: string;
  readonly body: string;
  readonly stats: readonly HeroStat[];
  readonly docsUrl: string;
}

export function Hero({ eyebrow, heading, body, stats, docsUrl }: HeroProps) {
  const reduced = useReducedMotion() === true;
  const fade = {
    // The mark the stylesheet looks for: with no script, or with less motion asked for, it is simply there.
    "data-reveal": "",
    initial: { opacity: 0, y: 10 },
    animate: { opacity: 1, y: 0 },
    transition: { duration: reduced ? 0 : 0.5, ease: [0.22, 1, 0.36, 1] as const },
  };

  return (
    <section className="relative py-2 sm:py-6 lg:py-10">
      {/*
        A single soft light behind the hero, and nothing else on the page.
        It sits under the content at low opacity and is masked to a radial falloff,
        so it reads as the mark lighting the ground rather than as a coloured panel.
        `aria-hidden` and `pointer-events-none`: it is atmosphere, and it must never
        take a click or be read out.
      */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
      >
        {/*
          Clipped by the wrapper rather than sized to fit. A glow wide enough to
          fall off both edges is what makes it read as light rather than as a
          shape, and without the clip that extra width would scroll the page
          sideways on a phone or a tablet.
        */}
        <div
          className="absolute -top-24 left-1/2 h-[520px] w-[min(1100px,140%)] -translate-x-1/2 opacity-60 dark:opacity-45"
          style={{
            background:
              "radial-gradient(ellipse 60% 50% at 70% 40%, rgb(20 184 166 / 0.16), transparent 70%)",
          }}
        />
      </div>
      {/*
        One heading, one logo and one set of actions, placed by the grid: a phone
        reads them top to bottom, a desktop puts the logo beside the words and
        the facts at the foot of their column.
      */}
      <div className="grid gap-8 lg:min-h-[460px] lg:grid-cols-2 lg:grid-rows-[auto_auto_1fr] lg:gap-x-12 lg:gap-y-0">
        <div className="flex max-w-xl flex-col gap-4 lg:col-start-1 lg:gap-5">
          {eyebrow === undefined ? null : (
            <motion.p
              {...fade}
              className="inline-flex w-fit items-center gap-2.5 rounded-full border border-teal-700/25 bg-teal-500/5 px-3 py-1 font-mono text-[11px] tracking-[0.14em] text-teal-800 uppercase dark:border-teal-400/25 dark:bg-teal-400/10 dark:text-teal-200"
            >
              <span aria-hidden="true" className="relative flex size-2">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-teal-500 opacity-60" />
                <span className="relative inline-flex size-2 rounded-full bg-teal-500" />
              </span>
              {eyebrow}
            </motion.p>
          )}
          <SplitHeading className="font-host text-[2.125rem] leading-[1.08] font-semibold tracking-tight text-balance text-foreground sm:text-5xl xl:text-[3.375rem]">{heading}</SplitHeading>
          <motion.p {...fade} transition={{ ...fade.transition, delay: reduced ? 0 : 0.15 }} className="max-w-lg text-base leading-relaxed text-pretty text-foreground/80 lg:text-lg">
            {body}
          </motion.p>
        </div>

        <div className="h-[300px] lg:col-start-2 lg:row-span-3 lg:row-start-1 lg:h-full">
          <Logo3D className="h-full" delay={reduced ? 0 : 0.4} />
        </div>

        <motion.div {...fade} transition={{ ...fade.transition, delay: reduced ? 0 : 0.25 }} className="flex flex-col gap-4 lg:col-start-1 lg:row-start-2 lg:flex-row lg:flex-wrap lg:pt-9">
          <Actions docsUrl={docsUrl} />
        </motion.div>

        <motion.div {...fade} transition={{ ...fade.transition, delay: reduced ? 0 : 0.35 }} className="lg:col-start-1 lg:row-start-3 lg:self-end lg:pt-10">
          <Stats stats={stats} />
        </motion.div>
      </div>
    </section>
  );
}

function Actions({ docsUrl }: { readonly docsUrl: string }) {
  return (
    <>
      <Button asChild variant="customTallPrimary" size="tall" className="w-full lg:w-auto lg:min-w-[220px]">
        <a href="/home" className="no-underline">
          OPEN THE APP
        </a>
      </Button>
      <Button asChild variant="customTallSecondary" size="tall" className="w-full lg:w-auto lg:min-w-[220px]">
        <a href={docsUrl} target="_blank" rel="noreferrer" className="no-underline">
          READ THE DOCS
        </a>
      </Button>
    </>
  );
}

function Stats({ stats }: { readonly stats: readonly HeroStat[] }) {
  return (
    <dl className="flex flex-wrap gap-x-6 gap-y-2 font-mono text-sm tracking-wider text-muted-foreground uppercase">
      {stats.map((stat) => (
        <div key={stat.label} className="flex items-baseline gap-2">
          <dt>{stat.label}:</dt>
          <dd className="font-medium text-foreground">
            <NumberTicker value={stat.value} {...(stat.target === undefined ? {} : { target: stat.target })} />
          </dd>
        </div>
      ))}
    </dl>
  );
}
