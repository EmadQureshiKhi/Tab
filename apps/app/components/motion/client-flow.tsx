"use client";

/**
 * What happens when a client calls, drawn as the path the call takes.
 *
 * MCP clients on the left, Tab in the middle, paid services on the right. One
 * call at a time is told in order: a client sends a call to Tab, Tab sends it
 * on to a service, the result comes back to Tab and on to the client, and only
 * then does the charge land on the tab, as the figure under Tab. The next call
 * comes from the next client to the next service, so the picture walks through
 * every client and every service without ever showing two calls at once.
 *
 * ## The marks are real, and say no more than is true
 *
 * The clients are drawn with their own marks (`client-marks.ts`, copied from
 * Simple Icons), each named for a screen reader. They are examples of MCP
 * clients that can run Tab's MCP server, and the caption says so; which clients
 * `tab connect` writes a config for is the CLI reference's to say, not this
 * picture's. The services are Tab's own paid services on both networks, with the
 * tool and the registry price of the call each one is shown answering, and a
 * slot for the reader's own API.
 *
 * ## The geometry is measured, not authored
 *
 * The wires are drawn between the real positions of the marks rather than
 * between numbers in a `viewBox`. Text inside a scaled SVG is not the size it
 * says it is: an `11px` label in a 320-unit `viewBox` stretched to 800 pixels
 * renders at 27. So every word here is HTML at its own size, and only the wires
 * are drawn. Each wire ends at a round mark, because `AnimatedBeam` stops a wire
 * at half the mark's larger side, which on a wide chip would be well short of it.
 *
 * ## Colour and motion
 *
 * A call is teal and a result coming back is slate, travelling along the same
 * wire. The resting wire stays at 30% opacity, so the picture reads as a diagram
 * when nothing is moving. Under a reduced-motion preference nothing travels and
 * the picture holds one call: the first client, the first service, its charge.
 * The order is driven by a timer only while the picture is on screen.
 */

import { useEffect, useRef, useState, type RefObject } from "react";
import { motion, useInView, useReducedMotion } from "motion/react";
import { Braces, Eye, ScrollText, ShieldCheck, type LucideIcon } from "lucide-react";

import { AnimatedBeam } from "./animated-beam";
import { CLIENT_MARKS } from "./client-marks";
import { Reveal } from "./reveal";
import { cn } from "../ui/cn";

/** One of Tab's paid services, as the picture shows it answering one call. */
export interface FlowService {
  readonly id: string;
  /** The tool the call is for. */
  readonly tool: string;
  /** Its price per call in umec, as `apps/services/services.json` and the registry hold it. */
  readonly unitPrice: string;
  readonly icon: LucideIcon;
}

/**
 * Tab's paid services, the same on testnet and mainnet. A unit test holds these
 * prices to both services files, so the picture cannot quote a price the
 * gateway would not charge.
 */
export const FLOW_SERVICES: readonly FlowService[] = [
  { id: "tab.explain", tool: "explain.tx", unitPrice: "1000000", icon: ScrollText },
  { id: "tab.watch", tool: "watch.tx", unitPrice: "500000", icon: Eye },
  { id: "tab.grants", tool: "grants.review", unitPrice: "1000000", icon: ShieldCheck },
];

/** umec as MEC (8 decimals), with no trailing zeros: `500000` is `0.005`. */
export function mecOf(umec: string): string {
  const padded = umec.padStart(9, "0");
  const whole = padded.slice(0, -8).replace(/^0+(?=\d)/, "");
  const fraction = padded.slice(-8).replace(/0+$/, "");
  return fraction === "" ? whole : `${whole}.${fraction}`;
}

const REQUEST = "#2a9d8f";
const RESULT = "#7a8ba0";

/** How long each stage of a call holds, in milliseconds. */
const STAGE_MS = 850;

/**
 * The stages of one call: in to Tab, out to the service, back to Tab, back to
 * the client, then the charge lands.
 */
const STAGES = 5;

/**
 * The most recent stage number at or before `tick` whose position in a cycle of
 * `every` stages is `offset`, or -1 when there has been none yet. It is the
 * `pass` a wire gets, so a wire's pulse starts again only when its turn comes.
 */
export function latestTurn(tick: number, every: number, offset: number): number {
  if (tick < offset) return -1;
  return tick - ((tick - offset) % every);
}

export function ClientFlow({ className }: { readonly className?: string }) {
  const container = useRef<HTMLDivElement>(null);
  const hub = useRef<HTMLDivElement>(null);
  // One ref per mark, created up front so the count is fixed across renders.
  const c0 = useRef<HTMLDivElement>(null);
  const c1 = useRef<HTMLDivElement>(null);
  const c2 = useRef<HTMLDivElement>(null);
  const c3 = useRef<HTMLDivElement>(null);
  const c4 = useRef<HTMLDivElement>(null);
  const clients: readonly RefObject<HTMLDivElement | null>[] = [c0, c1, c2, c3, c4];
  const s0 = useRef<HTMLDivElement>(null);
  const s1 = useRef<HTMLDivElement>(null);
  const s2 = useRef<HTMLDivElement>(null);
  const services: readonly RefObject<HTMLDivElement | null>[] = [s0, s1, s2];
  const yours = useRef<HTMLDivElement>(null);

  const reduced = useReducedMotion();
  const onScreen = useInView(container, { margin: "0px 0px -15% 0px" });
  // -1 is the still picture: the server's, a reduced-motion reader's, and the
  // first frame before the picture is on screen.
  const [tick, setTick] = useState(-1);

  useEffect(() => {
    if (reduced === true || !onScreen) return undefined;
    setTick((current) => current + 1);
    const timer = window.setInterval(() => setTick((current) => current + 1), STAGE_MS);
    return () => window.clearInterval(timer);
  }, [reduced, onScreen]);

  const moving = tick >= 0;
  const call = moving ? Math.floor(tick / STAGES) : 0;
  const stage = moving ? tick % STAGES : 4;
  const client = call % CLIENT_MARKS.length;
  const service = call % FLOW_SERVICES.length;
  // The charge shown is the last one that landed, and its key changes as each
  // new one lands. Before the first, the figure is the one the still picture
  // is about.
  const landed = moving ? (stage === 4 ? call : call - 1) : 0;
  const chargedPrice = FLOW_SERVICES[Math.max(0, landed) % FLOW_SERVICES.length]?.unitPrice ?? "0";
  const clientLit = moving ? stage <= 3 : true;
  const serviceLit = moving ? stage === 1 || stage === 2 : true;

  const clientCycle = STAGES * CLIENT_MARKS.length;
  const serviceCycle = STAGES * FLOW_SERVICES.length;

  return (
    <div
      className={cn(
        "relative overflow-hidden rounded-2xl border border-border/60 bg-muted/30 px-4 py-6 sm:px-8 sm:py-10",
        className,
      )}
    >
      {/*
        A faint grid behind the wires, masked to fade at the edges: it gives the
        marks a ground to sit on without boxing them in.
      */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-[0.35] [mask-image:radial-gradient(ellipse_at_center,black_35%,transparent_75%)] dark:opacity-[0.22]"
        style={{
          backgroundImage:
            "linear-gradient(to right, var(--border) 1px, transparent 1px), linear-gradient(to bottom, var(--border) 1px, transparent 1px)",
          backgroundSize: "28px 28px",
        }}
      />

      <div
        ref={container}
        className="relative mx-auto flex w-full max-w-4xl items-center justify-between gap-3 sm:gap-10"
      >
        <div className="flex flex-col items-center gap-4">
          <ul aria-label="MCP clients" className="flex flex-col gap-2.5 sm:gap-3">
            {CLIENT_MARKS.map((mark, index) => (
              <li key={mark.slug}>
                <div
                  ref={clients[index]}
                  className={cn(
                    "relative z-10 flex size-10 items-center justify-center rounded-full border transition-[border-color,box-shadow] duration-300 sm:size-12",
                    "border-black/10 bg-foreground text-background dark:border-white/10 dark:bg-card dark:text-foreground",
                    clientLit && index === client
                      ? "border-teal-500/70 shadow-[0_0_0_4px_rgb(20_184_166/0.18)] dark:border-teal-400/60"
                      : "shadow-none",
                  )}
                >
                  <svg
                    viewBox="0 0 24 24"
                    role="img"
                    aria-label={mark.name}
                    fill="currentColor"
                    className="size-[18px] sm:size-[22px]"
                  >
                    <title>{mark.name}</title>
                    <path d={mark.path} />
                  </svg>
                </div>
              </li>
            ))}
          </ul>
          <span className="max-w-28 text-center font-mono text-[10px] leading-snug tracking-[0.12em] text-muted-foreground uppercase">
            Works with any MCP client
          </span>
        </div>

        <div className="flex flex-col items-center gap-2.5">
          <div
            ref={hub}
            className="relative z-10 flex size-16 items-center justify-center rounded-2xl border border-teal-700/30 bg-background shadow-[0_0_0_6px_rgb(20_184_166/0.08)] sm:size-20 dark:border-teal-400/25 dark:bg-card"
          >
            <img src="/logo.png" alt="Tab" width={40} height={40} className="size-9 rounded-lg sm:size-10" />
          </div>
          <span className="font-mono text-[10px] tracking-[0.18em] text-muted-foreground uppercase">
            Tab
          </span>
          {/*
            The charge does not travel anywhere, which is exactly the thing a
            reader gets wrong about post-paid billing. Drawing it as a figure
            recorded here, off every wire, after the result is back, is the only
            honest place to put it.
          */}
          <motion.span
            key={`charge-${landed}`}
            data-reveal=""
            initial={{ opacity: 0, y: 4, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: reduced === true ? 0 : 0.35, ease: [0.22, 1, 0.36, 1] }}
            className="rounded-full border border-teal-700/25 bg-background px-2.5 py-1 font-mono text-[10px] whitespace-nowrap text-foreground tabular-nums dark:border-teal-400/25"
          >
            <span className="text-muted-foreground">tab </span>+{mecOf(chargedPrice)} MEC
          </motion.span>
        </div>

        <div className="flex flex-col items-center gap-4 sm:items-start">
          <ul aria-label="Paid services" className="flex flex-col gap-3 sm:gap-3.5">
            {FLOW_SERVICES.map((entry, index) => {
              const Icon = entry.icon;
              const lit = serviceLit && index === service;
              return (
                <li key={entry.id} className="flex flex-col items-center gap-1 sm:flex-row sm:gap-3">
                  <div
                    ref={services[index]}
                    className={cn(
                      "relative z-10 flex size-10 shrink-0 items-center justify-center rounded-full border bg-background transition-[border-color,box-shadow] duration-300 sm:size-12 dark:bg-card",
                      lit
                        ? "border-teal-500/70 shadow-[0_0_0_4px_rgb(20_184_166/0.18)] dark:border-teal-400/60"
                        : "border-border shadow-none",
                    )}
                  >
                    <Icon aria-hidden="true" strokeWidth={1.6} className="size-[18px] text-teal-700 sm:size-5 dark:text-teal-300" />
                  </div>
                  <span className="flex flex-col items-center sm:items-start">
                    <span className="font-mono text-[10px] text-foreground sm:text-xs">{entry.id}</span>
                    <span className="hidden font-mono text-[10px] text-muted-foreground sm:block">
                      {entry.tool}, {mecOf(entry.unitPrice)} MEC
                    </span>
                  </span>
                </li>
              );
            })}
            <li className="flex flex-col items-center gap-1 sm:flex-row sm:gap-3">
              <div
                ref={yours}
                className="relative z-10 flex size-10 shrink-0 items-center justify-center rounded-full border border-dashed border-muted-foreground/60 bg-background sm:size-12 dark:bg-card"
              >
                <Braces aria-hidden="true" strokeWidth={1.6} className="size-[18px] text-muted-foreground sm:size-5" />
              </div>
              <span className="flex flex-col items-center sm:items-start">
                <span className="font-mono text-[10px] text-foreground sm:text-xs">Your API</span>
                <span className="hidden font-mono text-[10px] text-muted-foreground sm:block">your tools, your prices</span>
              </span>
            </li>
          </ul>
          <span className="max-w-28 text-center font-mono text-[10px] leading-snug tracking-[0.12em] text-muted-foreground uppercase sm:max-w-none sm:text-left">
            Paid services
          </span>
        </div>

        {/*
          Each wire carries the call out in teal and, later, the result back in
          slate. The second pulse is drawn bare, so the wire's resting line is
          drawn once. Every wire is drawn from its outer mark to Tab, so it
          leaves a client or meets a service level and bends only as it reaches
          Tab, and never cuts across a label. A pulse's direction is its own:
          left to right, or `reverse` for right to left.
        */}
        {clients.map((ref, index) => (
          <AnimatedBeam
            key={`client-${index}`}
            containerRef={container}
            fromRef={ref}
            toRef={hub}
            color={REQUEST}
            head={false}
            duration={0.8}
            pass={latestTurn(tick, clientCycle, index * STAGES)}
          />
        ))}
        {clients.map((ref, index) => (
          <AnimatedBeam
            key={`client-back-${index}`}
            containerRef={container}
            fromRef={ref}
            toRef={hub}
            color={RESULT}
            head={false}
            reverse
            bare
            duration={0.8}
            pass={latestTurn(tick, clientCycle, index * STAGES + 3)}
          />
        ))}
        {services.map((ref, index) => (
          <AnimatedBeam
            key={`service-${index}`}
            containerRef={container}
            fromRef={ref}
            toRef={hub}
            color={REQUEST}
            head={false}
            duration={0.8}
            pass={latestTurn(tick, serviceCycle, index * STAGES + 1)}
          />
        ))}
        {services.map((ref, index) => (
          <AnimatedBeam
            key={`service-back-${index}`}
            containerRef={container}
            fromRef={ref}
            toRef={hub}
            color={RESULT}
            head={false}
            reverse
            bare
            duration={0.8}
            pass={latestTurn(tick, serviceCycle, index * STAGES + 2)}
          />
        ))}
        <AnimatedBeam containerRef={container} fromRef={yours} toRef={hub} color={REQUEST} head={false} pass={-1} />
      </div>

      <Reveal className="relative mx-auto mt-8 flex max-w-4xl flex-col gap-2.5 sm:mt-10 sm:flex-row sm:gap-8">
        <Legend
          color={REQUEST}
          label="Call"
          text="goes out carrying a claim the agent signed with its own key. Nothing is paid to send it."
        />
        <Legend
          color={RESULT}
          label="Result"
          text="comes back first. Only then is the charge recorded on its person's tab, on ME Network."
        />
      </Reveal>
    </div>
  );
}

/** One wire explained, in the wire's own colour. */
function Legend({
  color,
  label,
  text,
}: {
  readonly color: string;
  readonly label: string;
  readonly text: string;
}) {
  return (
    <p className="flex flex-1 items-start gap-2.5 text-xs leading-relaxed text-muted-foreground sm:text-[13px]">
      <span
        aria-hidden="true"
        className="mt-[8px] h-0.5 w-6 shrink-0 rounded-full"
        style={{ backgroundColor: color }}
      />
      <span>
        <span className="font-mono text-[11px] tracking-widest text-foreground uppercase">
          {label}
        </span>{" "}
        {text}
      </span>
    </p>
  );
}
