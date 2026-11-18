/**
 * Minimal hexadecimal and integer-width primitives.
 *
 * The few helpers the rest of the workspace needs are written here against
 * native `bigint`. Nothing in this file allocates a buffer or touches the
 * network.
 */

/** A `0x`-prefixed hexadecimal string of any length. */
export type Hex = `0x${string}`;

/** Largest value a `u64` field can hold: `2^64 - 1`. Heights, sequences and timestamps fit in it. */
export const UINT64_MAX = 18_446_744_073_709_551_615n;

/** Largest value a CosmWasm `Uint128` can hold: `2^128 - 1`. Every on-chain amount fits in it. */
export const UINT128_MAX = 340_282_366_920_938_463_463_374_607_431_768_211_455n;
