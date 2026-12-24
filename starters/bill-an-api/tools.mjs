/**
 * What you sell. Each tool takes the caller's JSON and returns yours.
 *
 * The names are the ones in your price list on chain. A tool that throws
 * answers 400 or 500, and an answer like that is not charged for.
 */

/** Thrown for a request that cannot be served as asked. */
export class BadRequest extends Error {}

export const tools = {
  /** Replace this with your own work: a database, a model, another API. */
  async forecast({ city }) {
    if (typeof city !== "string" || city.trim() === "") throw new BadRequest('send {"city": "Nairobi"}');
    return { city: city.trim(), forecast: "sunny", high: 27 };
  },
};
