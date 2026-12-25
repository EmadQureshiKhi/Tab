/**
 * The button, `@trytabai/sdk/button`: importing it registers `<pay-with-tab>`.
 * A page without a bundler loads the same thing from its own server, where the
 * handler serves it: `<script type="module" src="/tab/button.js"></script>`.
 */

import { definePayWithTab, type PAY_WITH_TAB, type PayWithTabElement, type TAB_CHANGE, type TabChangeDetail } from "./element.js";

export { definePayWithTab, PAY_WITH_TAB, TAB_CHANGE, type PayWithTabElement, type TabButtonState, type TabChangeDetail } from "./element.js";
export type { Asset, TabConnection } from "./words.js";

declare global {
  interface HTMLElementTagNameMap {
    [PAY_WITH_TAB]: PayWithTabElement;
  }
  interface HTMLElementEventMap {
    [TAB_CHANGE]: CustomEvent<TabChangeDetail>;
  }
}

definePayWithTab();
