/** The work itself: a poster of a few words, as SVG. Replace it with what you sell. */

import { createHash } from "node:crypto";

export const styles = {
  sunrise: { paper: "#ffefd9", ink: "#7a1f0c", accent: "#f2683c" },
  sea: { paper: "#e2f1f1", ink: "#0c3b46", accent: "#26a69a" },
  night: { paper: "#14161f", ink: "#f2f0e6", accent: "#8a7dff" },
};

export const MAX_WORDS = 80;
const LINE = 12;

/** Thrown for a request that cannot be served as asked. */
export class BadRequest extends Error {}

const escaped = (text) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** Words on lines of about 12 letters; a longer word has a line of its own. */
function linesOf(words) {
  const lines = [];
  for (const word of words.split(" ")) {
    const last = lines.at(-1);
    if (last !== undefined && [...last].length + 1 + [...word].length <= LINE) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

/** A poster and its `id`, which is the same for the same words in the same style. */
export function poster({ words, style }) {
  if (typeof words !== "string" || typeof style !== "string") throw new BadRequest("send words and a style");
  const text = words.replace(/[\p{Cc}\s]+/gu, " ").trim();
  if (text === "") throw new BadRequest("Write a few words first.");
  if ([...text].length > MAX_WORDS) throw new BadRequest(`At most ${MAX_WORDS} letters fit on a poster.`);
  if (!Object.hasOwn(styles, style)) throw new BadRequest(`Pick one of ${Object.keys(styles).join(", ")}.`);
  const { paper, ink, accent } = styles[style];

  const lines = linesOf(text);
  const longest = Math.max(...lines.map((line) => [...line].length));
  const size = Math.min(150, Math.floor(820 / (longest * 0.62)), Math.floor(900 / (lines.length * 1.15)));
  const step = Math.round(size * 1.15);
  const first = 1180 - (lines.length - 1) * step;
  const written = lines.map((line, i) => `<text x="90" y="${first + i * step}">${escaped(line)}</text>`).join("");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1300" width="1000" height="1300"><rect width="1000" height="1300" fill="${paper}"/>` +
    `<circle cx="760" cy="230" r="130" fill="${accent}"/><rect x="90" y="1230" width="120" height="14" fill="${accent}"/>` +
    `<g fill="${ink}" font-family="Georgia, 'Times New Roman', serif" font-weight="700" font-size="${size}">${written}</g></svg>`;
  return { id: createHash("sha256").update(JSON.stringify([text, style])).digest("hex"), svg };
}
