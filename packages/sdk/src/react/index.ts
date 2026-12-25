"use client";
/**
 * The button for React, `@trytabai/sdk/react`: `<PayWithTab onChange={...} />`.
 *
 * It renders `<pay-with-tab>` and passes on what it says. The element draws
 * itself in the browser, so on the server it is an empty tag.
 */

import { createElement, useEffect, useRef, type CSSProperties, type ReactElement } from "react";

import { definePayWithTab, PAY_WITH_TAB, TAB_CHANGE, type PayWithTabElement, type TabChangeDetail } from "../button/element.js";

export type { PayWithTabElement, TabButtonState, TabChangeDetail } from "../button/element.js";
export type { TabConnection } from "../button/words.js";

export interface PayWithTabProps {
  /** Where the handler is mounted; `/tab` unless it says otherwise. */
  readonly endpoint?: string | undefined;
  /** The plan to approve; without one, what is charged by use. */
  readonly plan?: string | undefined;
  readonly theme?: "auto" | "light" | "dark" | undefined;
  /** What the button says, instead of "Pay with Tab". */
  readonly label?: string | undefined;
  /** Where the customer stands: called once when it is known, and whenever it changes. */
  readonly onChange?: ((detail: TabChangeDetail) => void) | undefined;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
}

export function PayWithTab({ endpoint, plan, theme = "auto", label, onChange, className, style }: PayWithTabProps): ReactElement {
  const element = useRef<PayWithTabElement>(null);
  const heard = useRef(onChange);
  useEffect(() => {
    heard.current = onChange;
  });
  useEffect(() => {
    const at = element.current;
    const hear = (event: Event): void => heard.current?.((event as CustomEvent<TabChangeDetail>).detail);
    at?.addEventListener(TAB_CHANGE, hear);
    // Registered only now, so its first word is heard too. Where another button registered it before, this one may have spoken already.
    definePayWithTab();
    if (at !== null && at.state !== "loading") heard.current?.({ state: at.state, connection: at.connection });
    return () => at?.removeEventListener(TAB_CHANGE, hear);
  }, []);
  return createElement(PAY_WITH_TAB, { ref: element, endpoint, plan, theme, label, class: className, style });
}
