/** What the shop sells, and what a customer approves. */

/** What each costs, in MEC. `npm run register` puts these on chain; from then on customers pay what the chain says. */
export const prices = {
  poster: "0.002",
  pro: "0.01",
};

/** Paying by the poster: the most a customer lets you charge in all, and for how long. They may pick less, or more. */
export const usage = { cap: "0.05", denom: "umec", lasts: "30d" };

/** Paying by the month. One approval covers 12 payments and then it is over; nobody pays for good by accident. */
export const plansFrom = (every = "month") => ({
  pro: { tool: "pro", denom: "umec", every: /^\d+$/.test(every) ? Number(every) : every, payments: 12 },
});
