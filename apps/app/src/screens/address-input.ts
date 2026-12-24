/** An ME address typed or pasted into a field: cleaned, and what is wrong with it in words. */

import { isMeAddress } from "@tabai/shared";

/** What a person typed or pasted, without the spaces and line breaks a copy can bring along. */
export const typedAddress = (text: string): string => text.replace(/\s+/g, "");

/** What is wrong with a typed address, in words, or `undefined` for a good one. */
export function addressProblem(text: string): string | undefined {
  const address = typedAddress(text);
  if (address === "") return "Paste the address to look up.";
  if (isMeAddress(address)) return undefined;
  if (/^0x/i.test(address)) return "That is an address in the 0x form. Use the one that starts with me1.";
  if (!/^me1/.test(address)) return "An ME address starts with me1.";
  return "That address is not complete or has a wrong character in it. Copy it again, whole.";
}
