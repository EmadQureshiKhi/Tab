/**
 * The prepaid fallback beside Tab's credit: the x402 V2-style offer a credit
 * refusal can carry, and the proof that pays it.
 *
 * `wire.ts` is the format alone: the three headers, base64-JSON codecs, the
 * offer and proof shapes, and their validators. Sending `prepay` and checking it
 * on chain are the chain layer's, behind the `PrepayPayer` and `PrepayVerifier`
 * seams declared there.
 */

export * from "./wire.js";
