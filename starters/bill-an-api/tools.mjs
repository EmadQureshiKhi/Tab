/**
 * What you sell, and for how much. Each tool takes the caller's JSON and
 * returns yours. One that throws answers 400 or 500, and an answer like that
 * is not charged for.
 */

/** What one call costs, in MEC. `npm run register` puts these on chain; from then on callers pay what the chain says. */
export const prices = {
  forecast: "0.001",
};

/** Thrown for a request that cannot be served as asked. */
export class BadRequest extends Error {}

export const tools = {
  /** Replace this with your own work: a database, a model, another API. */
  async forecast({ city }) {
    if (typeof city !== "string" || city.trim() === "") throw new BadRequest('send {"city": "Nairobi"}');
    return { city: city.trim(), forecast: "sunny", high: 27 };
  },
};
