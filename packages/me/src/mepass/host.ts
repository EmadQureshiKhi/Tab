/**
 * What a page open inside ME Pass has to do differently: ME Pass runs it full
 * screen in a WebView, so the page offers its own way out, and there are no
 * tabs, so a link with `target="_blank"` does nothing or replaces the page.
 */

import { fail, ok, type Result } from "../error.js";
import { appWords } from "../words.js";
import { words } from "./answer.js";
import { sharedBridge, type BridgeOptions, type MePassMethod } from "./bridge.js";

type HostOptions = Pick<BridgeOptions, "appName">;

/** Posts `method`; an answer with `result` false is a refusal. */
async function ask(host: object, method: MePassMethod, params: Record<string, unknown>, timeoutMs: number, options: HostOptions): Promise<Result<void>> {
  const bridge = sharedBridge(host, options);
  if (bridge === undefined) return fail("unavailable", "This page is not open inside ME Pass.", `Open ${appWords(options.appName).name} from ME Pass.`);
  const answer = await bridge.call(method, params, { timeoutMs });
  if (!answer.ok) return answer;
  const { result, message, code } = answer.value;
  if (result === false || result === "false") return fail("rejected", `ME Pass refused: ${words(message) ?? words(code) ?? "no reason given"}`, "Use the phone's own way instead.");
  return ok(undefined);
}

/**
 * Closes the page and goes back to ME Pass. A page that is still open gets an
 * error to fall back from: go back in the history, or close the window.
 */
export const closeMiniApp = (host: object = globalThis, options: HostOptions = {}): Promise<Result<void>> => ask(host, "closeMiniApp", {}, 3_000, options);

/**
 * Opens `url` in the phone's own browser. ME Pass may open it without ever
 * answering, so silence counts as opened; on an error, open the link in place.
 */
export async function openOutside(url: string, host: object = globalThis, options: HostOptions = {}): Promise<Result<void>> {
  const opened = await ask(host, "openLink", { type: "external", url }, 5_000, options);
  return opened.ok || opened.error.code !== "timeout" ? opened : ok(undefined);
}
