/**
 * The payment-strategy seam, assembled: the strategy interface, the registry
 * strategies resolve through, the `tab.config` loader that fills it, and the
 * auto-settle policy.
 *
 * The ME settlement strategy itself is `createMeStrategy` in `src/me/`.
 */

export * from "./strategy.js";
export * from "./registry.js";
export * from "./config.js";
export * from "./auto-settle.js";
