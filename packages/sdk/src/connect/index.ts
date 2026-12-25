/**
 * Tab Connect, the server's side: `@trytabai/sdk/connect`.
 *
 * A customer approves a website once, in Tab, and the website charges that
 * approval by use or each period. {@link createTabConnect} does the work,
 * {@link connectHandler} and {@link expressConnect} serve what the button and
 * Tab's approval page call.
 */

export {
  createTabConnect,
  TAB_APP_URL,
  type Connection,
  type ConnectInvitation,
  type ConnectionState,
  type InvitationProgress,
  type Offer,
  type PlanOptions,
  type Subscription,
  type TabConnect,
  type TabConnectOptions,
  type UsageOptions,
  type Which,
} from "./connect.js";
export type { Charge, Owed } from "./charges.js";
export { connectHandler, expressConnect, type ConnectHandlerOptions, type ConnectNodeRequest, type ConnectNodeResponse, type SignedIn } from "./handler.js";
export { CONNECT_REASONS, type ConnectReason, type ConnectReasonCode } from "./reasons.js";
