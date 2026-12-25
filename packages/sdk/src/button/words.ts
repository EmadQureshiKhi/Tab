/**
 * What the website's own server answers the button (`GET status` of the
 * handler), and how the button says it.
 */

export interface Asset {
  readonly symbol: string;
  readonly decimals: number;
}

/** One approval of the signed-in customer. Amounts are base units, as text. */
export interface TabConnection {
  readonly state: "none" | "finishing" | "active" | "blocked" | "ended";
  readonly reason: { readonly code: string; readonly message: string } | null;
  readonly plan: string | null;
  readonly key: string | null;
  readonly did: string | null;
  readonly cap: string;
  readonly spent: string;
  /** Unix seconds. */
  readonly until: number | null;
  readonly paidThrough: number | null;
  /** What was charged under this customer's own approvals and is not settled yet, and by when it has to be. */
  readonly owed: { readonly amount: string; readonly settleBy: number | null; readonly overdue: boolean } | null;
  readonly asset: Asset;
}

export interface TabOffer {
  readonly plan: string | null;
  readonly asset: Asset;
  /** By use: the most in all, and for how many seconds. */
  readonly cap?: string;
  readonly lasts?: number;
  /** A plan. */
  readonly unitPrice?: string;
  readonly every?: string | number;
  readonly payments?: number;
}

export interface TabStatus {
  readonly chain: string;
  readonly service: string;
  readonly offer: TabOffer;
  readonly connection: TabConnection;
  readonly request: { readonly status: "open" | "approved" | "declined" | "expired"; readonly opened: boolean } | null;
  readonly manageUrl: string;
  readonly settleUrl: string;
}

/** `0.05 MEC`. */
export function amountOf(base: string, { symbol, decimals }: Asset): string {
  const digits = base.padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const rest = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${whole}${rest === "" ? "" : `.${rest}`} ${symbol}`;
}

const UNITS = [[86_400, "day"], [3_600, "hour"], [60, "minute"], [1, "second"]] as const;

/** `30 days`. */
export function lengthOf(secs: number): string {
  const [unit, word] = UNITS.find(([size]) => secs >= size && secs % size === 0) ?? [1, "second"];
  const count = secs / unit;
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

const everyOf = (every: string | number): string => (typeof every === "string" ? every : lengthOf(every).replace(/^1 /, ""));

/** The day in the reader's own calendar, or the time too when it is within a day or so. */
export function dateOf(seconds: number, now = Date.now()): string {
  const at = new Date(seconds * 1000);
  const near = Math.abs(at.getTime() - now) < 36 * 3_600_000;
  return at.toLocaleString(undefined, near ? { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", year: "numeric" });
}

/** What pressing the button would offer to approve. */
export function offerWords({ asset, cap, lasts, unitPrice, every, payments }: TabOffer): string {
  if (unitPrice !== undefined && every !== undefined && payments !== undefined) {
    return `${amountOf(unitPrice, asset)} every ${everyOf(every)}, ${payments === 1 ? "one payment" : `${payments} payments at most`}`;
  }
  return cap === undefined || lasts === undefined ? "" : `Pay for what you use: ${amountOf(cap, asset)} at most, for ${lengthOf(lasts)}`;
}

/** How an approval that can be charged stands. One of a plan was given for the price on offer: any other cannot be charged. */
export function standingWords({ plan, cap, spent, until, paidThrough, asset }: TabConnection, { unitPrice, every }: TabOffer): string {
  if (plan !== null) {
    const price = unitPrice === undefined || every === undefined ? "" : `${amountOf(unitPrice, asset)} every ${everyOf(every)}. `;
    return `${price}${paidThrough === null ? "Your first payment is on its way" : `${paidThrough * 1000 > Date.now() ? "Paid" : "Was paid"} until ${dateOf(paidThrough)}`}`;
  }
  return `${amountOf(spent, asset)} used of ${amountOf(cap, asset)}${until === null ? "" : `, until ${dateOf(until)}`}`;
}

/** What is on the customer's tab, and by when they settle it. */
export function owedWords({ owed, asset }: Pick<TabConnection, "owed" | "asset">): string {
  if (!owed) return "";
  const amount = amountOf(owed.amount, asset);
  if (owed.settleBy === null) return `${amount} on your tab here.`;
  return owed.overdue ? `${amount} on your tab here, due since ${dateOf(owed.settleBy)}.` : `${amount} on your tab here, to settle by ${dateOf(owed.settleBy)}.`;
}

/** The reasons only a new approval puts right, though the old one still stands. */
export const NEEDS_APPROVAL: readonly string[] = ["CAP_TOO_SMALL", "TAKEN_OFF", "TERMS_CHANGED", "GIVEN_BACK"];
