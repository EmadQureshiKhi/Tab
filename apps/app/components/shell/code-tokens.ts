/**
 * A small highlighter for the two code samples on the landing page.
 *
 * It knows exactly two languages, TypeScript and a shell session, and only as
 * much of each as the samples use: comments, strings, numbers, keywords, calls,
 * type-like names, and for the shell the command, its flags and placeholders.
 * Every line's tokens join back to the line exactly, which a unit test holds,
 * so highlighting can never change what a reader copies or reads.
 */

export type TokenKind =
  | "plain"
  | "comment"
  | "keyword"
  | "string"
  | "number"
  | "call"
  | "type"
  | "command"
  | "flag"
  | "placeholder";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
}

export type CodeLanguage = "ts" | "shell";

const TS_KEYWORDS = new Set([
  "import", "from", "export", "default", "const", "let", "await", "async", "new", "return", "if", "throw", "type",
]);

/** Adds a token, merging it into the last one when both are plain. */
function push(tokens: Token[], kind: TokenKind, text: string): void {
  if (text === "") return;
  const last = tokens[tokens.length - 1];
  if (kind === "plain" && last !== undefined && last.kind === "plain") {
    tokens[tokens.length - 1] = { kind, text: last.text + text };
    return;
  }
  tokens.push({ kind, text });
}

function tsLine(line: string): Token[] {
  const tokens: Token[] = [];
  const pattern =
    /(\/\/.*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(\b\d[\d_]*n?\b)|([A-Za-z_$][\w$]*)|([\s\S])/g;
  for (const match of line.matchAll(pattern)) {
    const [text, comment, string, number, word] = match;
    if (comment !== undefined) push(tokens, "comment", text);
    else if (string !== undefined) push(tokens, "string", text);
    else if (number !== undefined) push(tokens, "number", text);
    else if (word !== undefined) {
      const rest = line.slice((match.index ?? 0) + text.length);
      if (TS_KEYWORDS.has(word)) push(tokens, "keyword", text);
      else if (/^\s*(?:<[^>]*>)?\(/.test(rest)) push(tokens, "call", text);
      else if (/^[A-Z]/.test(word)) push(tokens, "type", text);
      else push(tokens, "plain", text);
    } else push(tokens, "plain", text);
  }
  return tokens;
}

function shellLine(line: string): Token[] {
  const tokens: Token[] = [];
  if (/^\s*#/.test(line)) {
    push(tokens, "comment", line);
    return tokens;
  }
  let first = true;
  for (const match of line.matchAll(/(<[^>]*>)|(\s+)|(--?[A-Za-z][\w-]*)|(@[\w./-]+)|(\S+)/g)) {
    const [text, placeholder, space, flag, scoped] = match;
    if (space !== undefined) push(tokens, "plain", text);
    else if (placeholder !== undefined) push(tokens, "placeholder", text);
    else if (first) push(tokens, "command", text);
    else if (flag !== undefined) push(tokens, "flag", text);
    else if (scoped !== undefined) push(tokens, "string", text);
    else push(tokens, "plain", text);
    if (space === undefined) first = false;
  }
  return tokens;
}

/** The code as lines of tokens; an empty line is an empty list. */
export function highlight(code: string, language: CodeLanguage): Token[][] {
  return code.split("\n").map((line) => (language === "ts" ? tsLine(line) : shellLine(line)));
}
