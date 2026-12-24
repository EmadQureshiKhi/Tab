/**
 * Tab's sign sheets speak to the person about to sign: "You pay 0.1 MEC".
 * A transaction already in a block is read by anybody, so there the same
 * words name the address that sent it.
 *
 * A sheet's sentence opens with "You" and a verb, with "As guardian, you" and
 * one, or with "This agent". The address takes that place, and the rest says
 * "they", whose verbs are those of "you". What a stranger wrote is quoted in a
 * sheet and stays as it was written.
 */

import type { ExplainedMessage } from "../explanation.js";

/** A quoted text, as `quoted` writes it. */
const QUOTED = /("(?:[^"\\]|\\.)*")/;
/** A word on its own: not a part of an id such as `you.example`. */
const word = (words: string): RegExp => new RegExp(`(?<![\\w.-])(?:${words})(?![\\w-]|\\.\\w)`, "gi");
const [YOURSELF, YOURS, YOUR, YOU] = [word("yourself"), word("yours"), word("your"), word("you")] as const;
const TO_YOU = word("(to|with|by|for|from|of|but|between|gave) you");
/** The second thing the same person does, in the sheets that say two. */
const AND_VERB = /(?<= and )(?:become|place|receive|return)(?= )/g;

/** The verb of "you" as an address takes it: `pay` is `pays`, `apply` is `applies`, `fix` is `fixes`. */
const third = (verb: string): string => (/(?:s|x|z|ch|sh)$/.test(verb) ? `${verb}es` : /[^aeiou]y$/.test(verb) ? `${verb.slice(0, -1)}ies` : `${verb}s`);

/** `change` on everything in `words` but what is quoted. */
const outsideQuotes = (words: string, change: (part: string) => string): string =>
  words
    .split(QUOTED)
    .map((part, index) => (index % 2 === 1 ? part : change(part)))
    .join("");

/** What the signer's own device made of a list, which says nothing to a later reader. */
const ON_THIS_DEVICE = /, (?:which this device could not check|rebuilt and checked on this device)/g;

const matching = (found: string, word: string): string => (/^[A-Z]/.test(found) ? word.charAt(0).toUpperCase() + word.slice(1) : word);

const theirs = (words: string): string =>
  outsideQuotes(words, (part) =>
    part
      .replace(ON_THIS_DEVICE, "")
      .replace(word("this address"), "their address")
      .replace(YOURSELF, "themselves")
      .replace(YOURS, "theirs")
      .replace(YOUR, (found) => matching(found, "their"))
      .replace(TO_YOU, "$1 them")
      .replace(YOU, (found) => matching(found, "they")),
  );

/** A sheet's sentence, with `who` in the place of the "You" or the "This agent" it opens with. */
export function namedSentence(sentence: string, who: string): string {
  const opening = /^((?:As guardian, )?)you ([a-z]+)/i.exec(sentence);
  if (opening === null) return theirs(sentence).replace(/^This agent /, `The agent ${who} `);
  const rest = outsideQuotes(sentence.slice(opening[0].length), (part) => part.replace(AND_VERB, third));
  return `${opening[1] ?? ""}${who} ${third(opening[2] ?? "")}${theirs(rest)}`;
}

/** The words beside an address or an amount: "You (the signer)" is "The signer", and "You pay" is "Pays". */
export function namedLabel(label: string): string {
  const role = /^You(?: \((.+)\))?$/.exec(label);
  if (role !== null && role[1] === undefined) return "The sender";
  const words = role?.[1] ?? /^You ([a-z].*)$/.exec(label)?.[1];
  if (words === undefined) return theirs(label);
  const said = /^(?:the|an?) /.test(words) ? words : words.replace(/^[a-z]+/, third);
  return matching("A", theirs(said));
}

/** The whole sheet in words for anybody, without the warnings: they are for somebody who has not signed yet. `payer` paid the network fee; `null` when the chain names nobody. */
export function namedSheet(sheet: ExplainedMessage, payer: string | null): ExplainedMessage {
  const who = sheet.sender;
  const person = <T extends { readonly role: string; readonly note: string | null }>(line: T): T => ({ ...line, role: namedLabel(line.role), note: line.note === null ? null : theirs(line.note) });
  return {
    ...sheet,
    sentence: namedSentence(sheet.sentence, who),
    amounts: sheet.amounts.map((line) => ({ ...line, label: namedLabel(line.label) })),
    recipients: sheet.recipients.map(person),
    parties: sheet.parties.map(person),
    facts: sheet.facts.map((fact) => ({ label: theirs(fact.label), value: theirs(fact.value) })),
    warnings: [],
    fee: { payer: payer ?? who, sponsored: payer !== null && payer !== who, sentence: payer === null ? "The chain names nobody who paid a network fee." : `The network fee was paid by ${payer}.` },
  };
}
