"use client";

/**
 * A beam between two elements, with a pulse that travels along it.
 *
 * The path is measured from the real DOM rather than authored as coordinates,
 * which is what makes a diagram survive a reflow: the marks are laid out by the
 * grid that owns them, at whatever size the breakpoint gives, and the beam is
 * drawn between wherever they actually landed. A `ResizeObserver` on the
 * container recomputes it, so the picture is correct at 390px and at 1920px
 * without either one being a special case.
 *
 * ## Motion decides how, never whether
 *
 * The path, the resting stroke and the gradient are all rendered in every case.
 * When motion is reduced the gradient simply does not travel. Reading the
 * preference to decide markup would be a hydration mismatch, because the server
 * has no preference to read, and `test/motion.test.mjs` refuses it.
 *
 * ## The pulse crosses its own wire
 *
 * The travelling window is sized to the wire and sweeps from just before its
 * start to just past its end, so a short wire and a long one both show the
 * pulse for the whole of `duration`. Swept across the whole container instead,
 * a wire in one corner would be lit for a fraction of the time and the timing a
 * caller sets would not be the timing a reader sees.
 *
 * ## Looping, or driven from outside
 *
 * Left alone the pulse loops. A caller that tells a story in order (this call,
 * then that one) passes `pass` instead: the pulse travels once each time it
 * changes to a new number of 0 or more, and rests until it changes again.
 */

import { type RefObject, useCallback, useEffect, useId, useState } from "react";
import { motion, useReducedMotion } from "motion/react";

export interface AnimatedBeamProps {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly fromRef: RefObject<HTMLElement | null>;
  readonly toRef: RefObject<HTMLElement | null>;
  /** Height of the arc, in pixels. Positive bows the path upward. */
  readonly curvature?: number;
  /** Travel from `to` towards `from` instead. */
  readonly reverse?: boolean;
  readonly duration?: number;
  readonly delay?: number;
  /** Pause between passes. Set it to sequence several beams into one round. */
  readonly repeatDelay?: number;
  readonly pathWidth?: number;
  /** The pulse's colour. One colour, faded at both ends, rather than a two-hue ramp. */
  readonly color?: string;
  /**
   * Draw an arrowhead where the beam lands.
   *
   * Worth it on a diagram whose wires run in both directions and are read as a
   * still picture most of the time. Not worth it where several beams converge on
   * one mark, since the heads then stack into a smudge and the travelling light
   * already says which way the thing is going.
   */
  readonly head?: boolean;
  readonly startYOffset?: number;
  readonly endYOffset?: number;
  /**
   * Drives the pulse from outside: it travels once each time this changes to a
   * new value of 0 or more. Below 0 it rests. Left out, the pulse loops.
   */
  readonly pass?: number;
  /**
   * Draws the pulse alone, with no resting wire, for a second pulse along a wire
   * another beam already draws (a result coming back on the call's own wire).
   */
  readonly bare?: boolean;
}

/** The left and right ends of a wire, which the travelling window sweeps between. */
interface Span {
  readonly left: number;
  readonly right: number;
}

/** Where a beam ends: the centre of a mark, nudged by an offset. */
interface Point {
  readonly x: number;
  readonly y: number;
}

function centreOf(box: DOMRect, container: DOMRect, yOffset: number): Point {
  return {
    x: box.left - container.left + box.width / 2,
    y: box.top - container.top + box.height / 2 + yOffset,
  };
}

/** Half the mark's larger side, which is where its boundary is on a straight run. */
function reachOf(box: DOMRect): number {
  return Math.max(box.width, box.height) / 2;
}

export function AnimatedBeam({
  containerRef,
  fromRef,
  toRef,
  curvature = 0,
  reverse = false,
  duration = 3.2,
  delay = 0,
  repeatDelay = 0.35,
  pathWidth = 1.5,
  color = "#2a9d8f",
  head = true,
  startYOffset = 0,
  endYOffset = 0,
  pass,
  bare = false,
}: AnimatedBeamProps) {
  const id = useId();
  const reduced = useReducedMotion();
  const [path, setPath] = useState("");
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [span, setSpan] = useState<Span>({ left: 0, right: 0 });

  const measure = useCallback(() => {
    const container = containerRef.current;
    const from = fromRef.current;
    const to = toRef.current;
    if (container === null || from === null || to === null) return;

    const box = container.getBoundingClientRect();
    setSize({ width: box.width, height: box.height });

    const fromBox = from.getBoundingClientRect();
    const toBox = to.getBoundingClientRect();
    const a = centreOf(fromBox, box, startYOffset);
    const b = centreOf(toBox, box, endYOffset);

    // Both ends stop at the mark's boundary rather than at its centre. The marks
    // are painted over this SVG, so a path drawn to the centre would put its
    // arrowhead underneath the very node it points at, out of sight.
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length = Math.hypot(dx, dy) || 1;
    const ux = dx / length;
    const uy = dy / length;
    const start = { x: a.x + ux * (reachOf(fromBox) + 3), y: a.y + uy * (reachOf(fromBox) + 3) };
    const clearance = head ? 9 : 3;
    const end = {
      x: b.x - ux * (reachOf(toBox) + clearance),
      y: b.y - uy * (reachOf(toBox) + clearance),
    };

    // A quadratic through a single control point above the midpoint. Curvature
    // zero gives a straight line, which is what most of these want.
    setPath(
      `M ${start.x},${start.y} Q ${(start.x + end.x) / 2},${start.y - curvature} ${end.x},${end.y}`,
    );
    setSpan({ left: Math.min(start.x, end.x), right: Math.max(start.x, end.x) });
  }, [containerRef, fromRef, toRef, curvature, head, startYOffset, endYOffset]);

  useEffect(() => {
    measure();
    const container = containerRef.current;
    if (container === null) return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    // The marks can change size without the container doing so, which happens
    // whenever a font finishes loading.
    const from = fromRef.current;
    const to = toRef.current;
    if (from !== null) observer.observe(from);
    if (to !== null) observer.observe(to);
    return () => observer.disconnect();
  }, [measure, containerRef, fromRef, toRef]);

  // The gradient is a window that slides along the wire in user space, from
  // just before one end to just past the other. It is sized to the wire, so a
  // short wire shows its pulse for as long as a long one.
  const length = Math.max(1, span.right - span.left);
  const reach = Math.max(24, length * 0.45);
  // Written out rather than indexed from a pair, so the resting frame and the
  // travelling one are both named and neither can be `undefined`.
  const before = { x1: span.left - reach, x2: span.left };
  const after = { x1: span.right, x2: span.right + reach };
  const from = reverse ? after : before;
  const to = reverse ? before : after;
  const rest = { x1: from.x1, x2: from.x2, y1: 0, y2: 0 } as const;
  const driven = pass !== undefined;
  const travels = reduced !== true && (!driven || pass >= 0);
  const travelling = {
    x1: [from.x1, to.x1],
    y1: [0, 0],
    x2: [from.x2, to.x2],
    y2: [0, 0],
  };

  return (
    <svg
      aria-hidden="true"
      fill="none"
      width={size.width}
      height={size.height}
      viewBox={`0 0 ${size.width} ${size.height}`}
      className="pointer-events-none absolute top-0 left-0"
    >
      <path
        d={path}
        stroke="currentColor"
        strokeOpacity={bare ? 0 : 0.3}
        strokeWidth={pathWidth}
        strokeLinecap="round"
        markerEnd={head && !bare ? `url(#${id}-head)` : undefined}
        className="text-muted-foreground"
      />
      <path d={path} stroke={`url(#${id})`} strokeWidth={pathWidth + 0.5} strokeLinecap="round" />
      <defs>
        {/*
          The head is what makes the picture legible when nothing is moving. A
          wire with a pulse on it reads as directional only while the pulse is
          travelling, and most of the time a reader is looking at a still frame.
        */}
        <marker
          id={`${id}-head`}
          viewBox="0 0 8 8"
          refX="7"
          refY="4"
          markerWidth="9"
          markerHeight="9"
          orient="auto-start-reverse"
        >
          <path d="M0.5 0.5 L7.5 4 L0.5 7.5 z" fill={color} fillOpacity="0.9" />
        </marker>
        {/*
          Keyed on the pass when driven, so a new pass starts the window from
          its resting frame again; a looping beam keeps one element for good.
        */}
        <motion.linearGradient
          key={driven ? `pass-${pass}` : "loop"}
          id={id}
          gradientUnits="userSpaceOnUse"
          initial={rest}
          animate={travels ? travelling : rest}
          transition={{
            delay,
            duration,
            ease: driven ? [0.45, 0, 0.25, 1] : [0.16, 1, 0.3, 1],
            repeat: driven || reduced === true ? 0 : Infinity,
            repeatDelay,
          }}
        >
          <stop stopColor={color} stopOpacity="0" />
          <stop offset="35%" stopColor={color} stopOpacity="0.85" />
          <stop offset="65%" stopColor={color} stopOpacity="0.85" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </motion.linearGradient>
      </defs>
    </svg>
  );
}
