/**
 * A Markdown file from the repository, rendered into a page at build time.
 *
 * The contract reference pages show `contracts/INTERFACES.md` and
 * `contracts/EVENTS.md` themselves rather than a copy, so the site cannot drift
 * from the files every part of Tab is built against: a change there is a change
 * here at the next build. The file's own first heading is dropped, because the
 * page already carries its title.
 *
 * A server component with no client runtime: the file is read and turned into
 * HTML while the page is generated, and only the HTML ships.
 *
 * The page's "On this page" rail is built from the MDX source, which cannot see
 * the headings inside this HTML, so `repoMarkdownToc` walks the same rendered
 * tree and hands the page every heading with the id the HTML carries.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import rehypeSlug from "rehype-slug";
import rehypeStringify from "rehype-stringify";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import type { TOCItemType } from "fumadocs-core/toc";

/** The repository root: the nearest directory above the working one that holds the workspace file. */
function repositoryRoot(): string {
  // Read only while pages are generated, never at request time, so the server
  // bundle must not trace the repository: the ignore comments say so.
  let dir = resolve(/*turbopackIgnore: true*/ process.cwd());
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error("repo-markdown: no pnpm-workspace.yaml above the working directory");
    dir = parent;
  }
}

/** Only these files may be shown, so a page cannot reach anything else on disk. */
const ALLOWED = new Set(["contracts/INTERFACES.md", "contracts/EVENTS.md"]);

/** The Markdown of an allowed repository file, without its first heading. */
export async function readRepoMarkdown(file: string): Promise<string> {
  if (!ALLOWED.has(file)) throw new Error(`repo-markdown: ${file} is not an allowed file`);
  const source = await readFile(join(/*turbopackIgnore: true*/ repositoryRoot(), file), "utf8");
  return source.replace(/^# [^\n]*\n+/, "");
}

/**
 * Replaces each `<RepoMarkdown file="..." />` in a page's raw source with the
 * file itself, so "Copy as Markdown" hands over the reference, not the tag.
 */
export async function inlineRepoMarkdown(raw: string): Promise<string> {
  let out = raw;
  for (const match of raw.matchAll(/<RepoMarkdown file="([^"]+)" \/>/g)) {
    out = out.replace(match[0], await readRepoMarkdown(match[1] ?? ""));
  }
  return out;
}

/** The one pipeline, so the rail's ids are the ids the HTML carries. */
const pipeline = () => unified().use(remarkParse).use(remarkGfm).use(remarkRehype).use(rehypeSlug);

/** The part of the rendered tree the rail reads: elements, their ids and their text. */
interface RenderedNode {
  readonly type: string;
  readonly tagName?: string;
  readonly properties?: { readonly id?: unknown };
  readonly children?: readonly RenderedNode[];
  readonly value?: string;
}

const textOf = (node: RenderedNode): string => (node.type === "text" ? (node.value ?? "") : (node.children ?? []).map(textOf).join(""));

/** The H2 and H3 headings of an allowed file as "On this page" entries. */
export async function repoMarkdownToc(file: string): Promise<TOCItemType[]> {
  const processor = pipeline();
  const tree = (await processor.run(processor.parse(await readRepoMarkdown(file)))) as unknown as RenderedNode;
  const items: TOCItemType[] = [];
  const walk = (node: RenderedNode): void => {
    if (node.type === "element" && (node.tagName === "h2" || node.tagName === "h3") && typeof node.properties?.id === "string") {
      items.push({ title: textOf(node), url: `#${node.properties.id}`, depth: node.tagName === "h2" ? 2 : 3 });
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  return items;
}

/** The rail entries for every `<RepoMarkdown file="..." />` in a page's raw source, in page order. */
export async function repoMarkdownTocOf(raw: string): Promise<TOCItemType[]> {
  const items: TOCItemType[] = [];
  for (const match of raw.matchAll(/<RepoMarkdown file="([^"]+)" \/>/g)) items.push(...(await repoMarkdownToc(match[1] ?? "")));
  return items;
}

export async function RepoMarkdown({ file }: { readonly file: string }) {
  const html = String(await pipeline().use(rehypeStringify).process(await readRepoMarkdown(file)));
  return <div className="repo-markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}
