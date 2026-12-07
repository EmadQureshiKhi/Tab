/**
 * The MCP surface: four tools, their declared schemas, and the server that
 * serves them.
 *
 * `tab_discover` finds services, `tab_call` uses one and is metered onto the
 * person's tab, `tab_status` reports who the person is and what they owe and
 * may still spend, and `tab_settle` pays it down or hands the owner a link.
 * Two of the four are keyless reads of the chain. `tab_call` carries the
 * Agent's signed claim and `tab_settle` signs with the Agent's own key.
 */

export * from "./json-schema.js";
export * from "./schemas.js";
export * from "./assets.js";
export * from "./json.js";
export * from "./indexer-client.js";
export * from "./settings.js";
export * from "./chain-context.js";
export * from "./directory.js";
export * from "./authorise.js";
export * from "./toolset.js";
export * from "./server.js";
