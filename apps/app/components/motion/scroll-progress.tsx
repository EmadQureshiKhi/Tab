"use client";

/**
 * How far down the page you are, as a line along the top edge of the masthead.
 *
 * It is the same idea as the marker the documentation runs down its contents
 * list, brought to the product so the two feel like one thing. On a page of
 * settlements it also answers a real question: whether the table you are reading
 * is most of the page or the start of it.
 *
 * ## Why the top edge, not the bottom
 *
 * The masthead's bottom border is a full-width hairline. A progress line laid
 * on that border read as the border itself, so a page scrolled most of the way
 * down showed a masthead whose border stopped short of the right edge (about
 * 30 px at 1280 px one wheel step above the bottom). On the top edge the two
 * never meet: the border always spans the viewport and the line is plainly
 * progress.
 *
 * ## Measured here, not by `useScroll`
 *
 * The page's height changes after it paints (lists load, panels open) without a
 * scroll event, and a progress value computed only on scroll keeps the old
 * height's answer: a page that was short while it loaded showed a full line at
 * its top. This reads the position on scroll, on resize and whenever the body's
 * size changes, and shows no line at all on a page too short to scroll.
 *
 * `scaleX` on a transform rather than a width, so it never triggers layout while
 * scrolling.
 *
 * The element is always rendered and the preference decides only whether it is
 * visible. Returning `null` under the preference instead is a hydration mismatch:
 * the server has no preference to read and renders the bar, a browser set to
 * reduce motion renders nothing, and React throws and re-renders the tree.
 * `test/motion.test.mjs` refuses that shape in every component.
 */

import { useEffect, useState } from "react";
import { motion, useMotionValue, useReducedMotion, useSpring } from "motion/react";

/** Below this many pixels of scroll, the page counts as not scrolling. */
const MIN_SCROLL = 2;

export function ScrollProgress() {
  const reduced = useReducedMotion();
  const progress = useMotionValue(0);
  // Damped, so a flick of the wheel does not snap the line across the screen.
  const scaleX = useSpring(progress, { stiffness: 180, damping: 30, restDelta: 0.001 });

  const [mounted, setMounted] = useState(false);
  const [scrollable, setScrollable] = useState(false);
  useEffect(() => {
    setMounted(true);
    const root = document.documentElement;
    const measure = () => {
      const max = root.scrollHeight - window.innerHeight;
      const scrolls = max >= MIN_SCROLL;
      setScrollable(scrolls);
      progress.set(scrolls ? Math.min(1, Math.max(0, window.scrollY / max)) : 0);
    };
    measure();
    window.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(document.body);
    return () => {
      window.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [progress]);
  const visible = mounted && reduced === false && scrollable;

  return (
    <motion.div
      aria-hidden="true"
      data-shell="scroll-progress"
      className="pointer-events-none absolute inset-x-0 top-0 h-px origin-left bg-gradient-to-r from-teal-500 to-teal-300"
      style={{ scaleX, opacity: visible ? 1 : 0 }}
    />
  );
}
