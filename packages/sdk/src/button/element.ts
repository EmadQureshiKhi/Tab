/**
 * `<pay-with-tab>`: the button a website puts on its page.
 *
 * It asks the website's own server where the signed-in customer stands, shows
 * that, and when pressed gets a request to approve: a code, a QR code and a link
 * into Tab. It then watches the request until the approval can be charged. It
 * holds no key, reads no chain and calls nobody but the website's own server.
 */

import { qrCode } from "./qr.js";
import { STYLE } from "./style.js";
import { dateOf, NEEDS_APPROVAL, offerWords, owedWords, standingWords, type TabConnection, type TabStatus } from "./words.js";

export const PAY_WITH_TAB = "pay-with-tab";
/** Fired when what the customer has approved changes, and once when it is first known. */
export const TAB_CHANGE = "tab-change";

export type TabButtonState = "loading" | "signed-out" | "unreachable" | TabConnection["state"];

export interface TabChangeDetail {
  readonly state: TabButtonState;
  readonly connection: TabConnection | null;
}

export interface PayWithTabElement extends HTMLElement {
  readonly state: TabButtonState;
  readonly connection: TabConnection | null;
  /** Looks again: after your page signed somebody in, or charged something. */
  refresh(): Promise<void>;
}

interface Invitation {
  readonly code: string;
  readonly url: string;
  readonly expiresAt: number;
  /** Names the request to the website's server. */
  readonly ticket: string;
}
type Answer<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly status: number; readonly message: string };

const LOOK_MS = 2_500;
/** A page left open somewhere behind asks less. */
const LOOK_CLOSED_MS = 5_000;
const LOOK_SLOWEST_MS = 20_000;
/** An approval is finished in a few seconds. Past this, something is in its way. */
const FINISHING_MS = 120_000;
const SVG = "http://www.w3.org/2000/svg";

type Child = Node | string | undefined;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Readonly<Record<string, string | boolean | (() => void) | undefined>> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (typeof value === "function") element.addEventListener(name, value);
    else if (value === true) element.setAttribute(name, "");
    else if (typeof value === "string") element.setAttribute(name, value);
  }
  element.append(...children.filter((child): child is Node | string => child !== undefined));
  return element;
}
function drawing(viewBox: string, attributes: Readonly<Record<string, string>>): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", viewBox);
  const path = document.createElementNS(SVG, "path");
  for (const [name, value] of Object.entries(attributes)) path.setAttribute(name, value);
  svg.append(path);
  return svg;
}
function mark(): SVGSVGElement {
  const svg = drawing("0 0 1024 1024", { d: "M290 205 490 400 558 165M755 285 622 458 832 604M768 772 562 604 508 838M165 408 434 498 292 762", fill: "none", stroke: "#26a69a", "stroke-width": "104", "stroke-linejoin": "round" });
  svg.setAttribute("class", "mark");
  svg.setAttribute("aria-hidden", "true");
  return svg;
}
function qr(text: string): HTMLElement | undefined {
  const rows = qrCode(text);
  if (rows === undefined) return undefined;
  const size = rows.length + 8;
  const d = rows.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x + 4} ${y + 4}h1v1h-1z`] : []))).join("");
  const svg = drawing(`0 0 ${size} ${size}`, { d, fill: "currentColor" });
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "QR code that opens this in Tab");
  svg.setAttribute("shape-rendering", "crispEdges");
  return h("div", { class: "qr" }, svg);
}

/** A link that is one: never `javascript:`, whatever the answer says. */
const linkOf = (url: string): string => (/^https?:\/\//i.test(url) ? url : "#");

let sheet: CSSStyleSheet | undefined;
function dress(root: ShadowRoot): void {
  // A shared sheet needs no `style-src 'unsafe-inline'` of the page.
  if (!("adoptedStyleSheets" in root)) {
    (root as ShadowRoot).append(h("style", {}, STYLE));
    return;
  }
  if (sheet === undefined) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(STYLE);
  }
  root.adoptedStyleSheets = [sheet];
}

function elementClass(): CustomElementConstructor {
  return class extends HTMLElement implements PayWithTabElement {
    static readonly observedAttributes = ["endpoint", "plan", "label"];

    #root: ShadowRoot;
    #panel = h("div", { class: "stack" });
    #dialog = h("dialog", { "aria-labelledby": "title" });
    /** Read out as it changes. */
    #news = h("p", { class: "news", role: "status" });
    /** What the dialog shows, its news aside. */
    #shown = "";

    #status: TabStatus | undefined;
    #state: TabButtonState = "loading";
    #said = "";
    #problem: string | undefined;
    #invitation: Invitation | undefined;
    /** What came of the request on screen, once it is over. */
    #outcome: "declined" | "expired" | "done" | undefined;
    #busy = false;
    #ending = false;
    #timer: ReturnType<typeof setTimeout> | undefined;
    #failures = 0;
    /** Since when an approval has been about to be finished. */
    #finishingSince: number | undefined;
    /** One for each thing asked for; an answer to an earlier one is dropped. */
    #turn = 0;
    /** The key of the approval there was when a new one was asked for. */
    #keyBefore: string | null = null;
    #onPage = false;

    constructor() {
      super();
      this.#root = this.attachShadow({ mode: "open" });
      dress(this.#root);
      this.#root.append(this.#panel, this.#dialog);
      this.#dialog.addEventListener("close", () => {
        if (this.#outcome !== undefined) this.#forget();
        this.#render();
        // What was pressed to open it may be gone: whoever uses the keyboard goes on from here.
        if (document.activeElement === document.body || document.activeElement === this) this.#panel.querySelector<HTMLElement>("button,a")?.focus();
      });
      // Pressed beside it.
      this.#dialog.addEventListener("click", (event) => void (event.target === this.#dialog ? this.#dialog.close() : undefined));
    }

    get state(): TabButtonState {
      return this.#state;
    }
    get connection(): TabConnection | null {
      return this.#status?.connection ?? null;
    }

    connectedCallback(): void {
      this.#onPage = true;
      if (!this.hasAttribute("theme")) this.setAttribute("theme", "auto");
      document.addEventListener("visibilitychange", this.#seen);
      this.#render();
      void this.refresh();
    }
    disconnectedCallback(): void {
      this.#onPage = false;
      document.removeEventListener("visibilitychange", this.#seen);
      clearTimeout(this.#timer);
      this.#turn += 1;
    }
    attributeChangedCallback(name: string, before: string | null, after: string | null): void {
      // Those the page was written with come before the element is connected, and are read then.
      if (before === after || !this.#onPage) return;
      if (name === "label") return this.#render();
      this.#forget();
      if (this.#dialog.open) this.#dialog.close();
      this.#status = undefined;
      this.#state = "loading";
      this.#render();
      void this.refresh();
    }

    /** Somebody comes back to the page, maybe from Tab. */
    #seen = (): void => {
      if (document.visibilityState === "visible" && this.#state !== "loading") void this.refresh();
    };

    async refresh(): Promise<void> {
      clearTimeout(this.#timer);
      const turn = (this.#turn += 1);
      const ticket = this.#outcome === undefined ? this.#invitation?.ticket : undefined;
      // Asked to wait, the server answers once an approval that landed can be charged.
      const answer = await this.#call<TabStatus>("GET", "status", { ...(ticket === undefined ? {} : { ticket }), ...(this.#state === "finishing" ? { wait: "1" } : {}) });
      if (turn !== this.#turn) return;
      if (answer.ok) {
        this.#failures = 0;
        this.#problem = undefined;
        this.#take(answer.value);
      } else if (answer.status === 401) {
        this.#status = undefined;
        this.#forget();
        this.#state = "signed-out";
      } else {
        this.#failures += 1;
        // One look that failed changes nothing on screen: the next one follows.
        if (this.#status === undefined) {
          this.#state = "unreachable";
          this.#problem = answer.message;
        }
      }
      this.#render();
      this.#tell();
      this.#later();
    }

    #take(status: TabStatus): void {
      this.#status = status;
      this.#state = status.connection.state;
      this.#finishingSince = this.#state === "finishing" ? (this.#finishingSince ?? Date.now()) : undefined;
      // It has been approved, so there is no code to show any more: the card says what can be done.
      if (this.#isLate()) this.#forget();
      if (this.#invitation === undefined || this.#outcome !== undefined) return;
      const asked = status.request?.status;
      if (asked === "approved") {
        // Read a moment apart, the request can be approved already where the approval is still the one before it: the next look shows the new one.
        if (status.connection.key === this.#keyBefore) return;
        if (this.#state === "active") this.#outcome = "done";
        // Approved, and there is still something to put right: the card says what.
        else if (this.#state === "blocked" || this.#state === "ended") this.#forget();
      } else if (asked === "declined" || asked === "expired") this.#outcome = asked;
      // The server's word counts, and this clock only when it has none.
      else if (asked === undefined && Date.now() / 1000 > this.#invitation.expiresAt + 30) this.#outcome = "expired";
    }

    /** Whether an approval has been about to be finished for far too long. */
    #isLate(): boolean {
      return this.#finishingSince !== undefined && Date.now() - this.#finishingSince > FINISHING_MS;
    }

    /** Whether, and when, to look again. */
    #later(): void {
      const open = this.#invitation !== undefined && this.#outcome === undefined;
      if (!this.isConnected || (!open && this.#state !== "finishing" && !(this.#failures > 0 && this.#status === undefined))) return;
      const pace = this.#isLate() ? LOOK_SLOWEST_MS : this.#dialog.open || this.#state === "finishing" ? LOOK_MS : LOOK_CLOSED_MS;
      this.#timer = setTimeout(() => void this.refresh(), Math.min(pace * 2 ** Math.min(this.#failures, 5), LOOK_SLOWEST_MS));
    }

    #forget(): void {
      this.#invitation = undefined;
      this.#outcome = undefined;
    }

    /** Tells the page, when there is news. */
    #tell(): void {
      const connection = this.connection;
      const say = JSON.stringify([this.#state, connection]);
      if (say === this.#said || this.#state === "unreachable") return;
      this.#said = say;
      this.dispatchEvent(new CustomEvent<TabChangeDetail>(TAB_CHANGE, { bubbles: true, composed: true, detail: { state: this.#state, connection } }));
    }

    async #call<T>(method: "GET" | "POST", route: string, fields: Readonly<Record<string, string | boolean>>): Promise<Answer<T>> {
      const plan = this.getAttribute("plan");
      const all = { ...(plan === null || plan === "" ? {} : { plan }), ...fields };
      const base = (this.getAttribute("endpoint") ?? "/tab").replace(/\/+$/, "");
      const query = method === "GET" && Object.keys(all).length > 0 ? `?${new URLSearchParams(Object.entries(all).map(([key, value]) => [key, String(value)]))}` : "";
      try {
        const response = await fetch(`${base}/${route}${query}`, {
          method,
          credentials: "same-origin",
          cache: "no-store",
          headers: { accept: "application/json", ...(method === "GET" ? {} : { "content-type": "application/json" }) },
          ...(method === "GET" ? {} : { body: JSON.stringify(all) }),
        });
        const answer = (await response.json()) as T & { error?: { message?: unknown } };
        if (response.ok) return { ok: true, value: answer };
        return { ok: false, status: response.status, message: typeof answer.error?.message === "string" ? answer.error.message : "This did not work. Try again in a moment." };
      } catch {
        return { ok: false, status: 0, message: "This page's server did not answer. Try again in a moment." };
      }
    }

    /** Gets a request to approve, and shows it. */
    async #ask(): Promise<void> {
      if (this.#busy) return;
      this.#busy = true;
      this.#problem = undefined;
      this.#forget();
      this.#render();
      clearTimeout(this.#timer);
      const turn = (this.#turn += 1);
      const again = this.#state === "active" || this.#state === "blocked";
      const made = await this.#call<Invitation>("POST", "connect", again ? { again } : {});
      this.#busy = false;
      if (turn !== this.#turn) return this.#render();
      if (made.ok) {
        this.#invitation = made.value;
        this.#keyBefore = this.#status?.connection.key ?? null;
        this.#render();
        if (!this.#dialog.open) this.#dialog.showModal();
        this.#later();
        return;
      }
      if (made.status === 401) this.#state = "signed-out";
      else this.#problem = made.message;
      if (this.#dialog.open) this.#dialog.close();
      this.#render();
    }

    async #end(): Promise<void> {
      if (this.#busy) return;
      this.#busy = true;
      this.#render();
      const turn = (this.#turn += 1);
      const ended = await this.#call<{ readonly connection: TabConnection }>("POST", "end", {});
      this.#busy = false;
      this.#ending = false;
      if (turn !== this.#turn) return this.#render();
      this.#problem = ended.ok ? undefined : ended.message;
      this.#render();
      if (ended.ok) await this.refresh();
    }

    /* ---- what is on screen */

    #render(): void {
      const focused = (this.#root.activeElement as HTMLElement | null)?.dataset["key"];
      // What did not change stays, so nothing is read out twice and no picture is drawn again.
      const panel = h("div", {}, ...this.#inline());
      if (panel.innerHTML !== this.#panel.innerHTML) this.#panel.replaceChildren(...panel.childNodes);
      if (this.#invitation !== undefined) this.#sheet(this.#invitation);
      else if (this.#dialog.open) this.#dialog.close();
      if (focused !== undefined) this.#root.querySelector<HTMLElement>(`[data-key="${focused}"]`)?.focus();
    }

    #press(key: string, words: string, act: () => void, look = ""): HTMLButtonElement {
      return h("button", { type: "button", "data-key": key, class: look, disabled: this.#busy, click: act }, look === "" ? mark() : undefined, words);
    }

    #inline(): Node[] {
      const status = this.#status;
      const problem = this.#problem === undefined ? undefined : h("p", { class: "soft bad", role: "alert" }, this.#problem);
      const label = this.getAttribute("label") ?? "Pay with Tab";
      const ask = (words = label): HTMLElement => this.#press("ask", words, () => void this.#ask());
      const kept = (nodes: (Node | undefined)[]): Node[] => nodes.filter((node): node is Node => node !== undefined);
      const test = status?.chain === "mechain_400-1" ? h("p", { class: "soft" }, "ME Network Testnet: no real money") : undefined;

      if (this.#state === "loading" || this.#state === "signed-out") {
        const button = ask();
        button.toggleAttribute("disabled", true);
        return kept([button, this.#state === "signed-out" ? h("p", { class: "soft" }, "Sign in here first.") : undefined]);
      }
      if (status === undefined) return kept([this.#press("retry", label, () => void this.refresh()), problem]);

      const { connection, manageUrl, settleUrl, offer } = status;
      if (this.#invitation !== undefined && this.#outcome === undefined && !this.#dialog.open) {
        return [h("p", { class: "soft busy", role: "status" }, this.#state === "finishing" ? "Tab is finishing your approval" : "Waiting for you in Tab"), this.#press("show", "Show the code", () => { this.#dialog.showModal(); this.#render(); }, "quiet")];
      }
      if (this.#state === "none") return kept([ask(), h("p", { class: "soft" }, offerWords(offer)), test, problem]);
      if (this.#state === "finishing" && !this.#isLate()) return [h("div", { class: "card" }, h("p", { class: "busy", role: "status" }, "Tab is finishing your approval"))];

      const active = this.#state === "active";
      // Nothing is wrong with the approval: only the time now is not paid for.
      const back = connection.reason?.code === "GIVEN_BACK";
      const paid = connection.paidThrough !== null && connection.paidThrough * 1000 > Date.now();
      const renew = this.#state === "ended" || NEEDS_APPROVAL.includes(connection.reason?.code ?? "");
      const manage = h("a", { href: linkOf(manageUrl), target: "_blank", rel: "noopener noreferrer", "data-key": "manage" }, active || this.#state === "finishing" ? "Manage in Tab" : "Open Tab");
      if (this.#state === "finishing") {
        const late = h(
          "div",
          { class: "stack" },
          h("p", { class: "name" }, h("span", { class: "dot off" }), "Not finished yet"),
          h("p", { class: "soft" }, "You approved this in Tab, but this site could not finish it. Nothing was charged. Try again in a moment."),
          h("div", { class: "row" }, this.#press("retry", "Try again", () => { this.#finishingSince = undefined; void this.refresh(); }, "quiet small"), manage),
        );
        return [h("div", { class: "card" }, late)];
      }
      const lines = h(
        "div",
        { class: "stack" },
        h("p", { class: "name" }, h("span", { class: active ? "dot" : "dot off" }), active ? "Paying with Tab" : this.#state === "ended" ? "Not paying with Tab" : back ? "Not paid for now" : "Tab cannot be charged"),
        active ? h("p", { class: "soft" }, standingWords(connection, offer)) : undefined,
        !active && connection.reason !== null ? h("p", { class: "soft" }, connection.reason.message) : undefined,
        owedWords(connection) === "" ? undefined : h("p", { class: connection.owed?.overdue === true ? "soft bad" : "soft" }, `${owedWords(connection)} `, manageUrl === settleUrl ? undefined : h("a", { href: linkOf(settleUrl), target: "_blank", rel: "noopener noreferrer", "data-key": "settle" }, "Settle in Tab")),
        !active && paid ? h("p", { class: "soft" }, `What you paid for lasts until ${dateOf(connection.paidThrough ?? 0)}.`) : undefined,
        test,
        problem,
      );
      if (this.#ending) {
        lines.append(
          h("p", {}, connection.plan === null ? "End it? Nothing more can be charged. What is on your tab stays to be settled." : `End it? No more payments are taken.${paid ? ` What you paid for lasts until ${dateOf(connection.paidThrough ?? 0)}.` : ""}`),
          h("div", { class: "row" }, this.#press("end-yes", "End it", () => void this.#end(), "quiet small"), this.#press("end-no", "Keep it", () => { this.#ending = false; this.#render(); }, "quiet small")),
        );
      } else {
        const end = active || back ? this.#press("end", "End", () => { this.#ending = true; this.#render(); }, "quiet small") : undefined;
        lines.append(h("div", { class: "row" }, renew ? ask("Approve again") : undefined, this.#state === "ended" ? undefined : manage, end));
      }
      return [h("div", { class: "card" }, lines)];
    }

    #sheet({ code, url, expiresAt }: Invitation): void {
      const close = (words: string): HTMLElement => this.#press("close", words, () => this.#dialog.close(), "quiet");
      const title = (words: string): HTMLElement => h("h2", { id: "title" }, words);
      const { service, offer } = this.#status ?? {};
      const say = (words: string, busy = false): HTMLElement => {
        if (this.#news.textContent !== words) this.#news.textContent = words;
        this.#news.classList.toggle("busy", busy);
        return this.#news;
      };
      const news = this.#state === "finishing" || this.#status?.request?.status === "approved" ? "Approved. Tab is finishing it" : this.#status?.request?.opened === true ? "Open in Tab. Approve it there" : "Waiting for you in Tab";
      const shown = JSON.stringify([code, this.#outcome, this.#busy]);
      if (shown === this.#shown) {
        if (this.#outcome === undefined) say(news, true);
        return;
      }
      this.#shown = shown;
      let inside: Child[];
      if (this.#outcome === "done") inside = [title("You pay with Tab"), say(`${service ?? "This site"} can charge your tab now.`), this.#press("close", "Go on", () => this.#dialog.close(), "plain")];
      else if (this.#outcome !== undefined) {
        inside = [title(this.#outcome === "declined" ? "Turned down" : "The code ran out"), say(this.#outcome === "declined" ? "This was turned down in Tab. Nothing was approved." : "A code is good for 15 minutes. Nothing was approved."), this.#press("again", "Get a new code", () => void this.#ask(), "plain"), close("Close")];
      } else {
        inside = [
          title("Approve it in Tab"),
          offer === undefined ? undefined : h("p", { class: "soft" }, offerWords(offer)),
          qr(url),
          h("a", { class: "press", href: linkOf(url), target: "_blank", rel: "noopener noreferrer", "data-key": "open" }, mark(), "Open Tab"),
          h("p", { class: "soft" }, "Paying from ME Pass? Open Tab there, go to Apps, and enter this code:"),
          h("p", { class: "code", translate: "no" }, code),
          say(news, true),
          h("p", { class: "soft" }, `The code is good until ${new Date(expiresAt * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}. Tab shows the same one: approve only if it matches.`),
          close("Close"),
        ];
      }
      this.#dialog.replaceChildren(h("div", { class: "stack" }, ...inside));
    }
  };
}

/** Registers the element, once. Nothing happens on a server, where there are no elements. */
export function definePayWithTab(): void {
  if (typeof customElements !== "undefined" && customElements.get(PAY_WITH_TAB) === undefined) customElements.define(PAY_WITH_TAB, elementClass());
}
