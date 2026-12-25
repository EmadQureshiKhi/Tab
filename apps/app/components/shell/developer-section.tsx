"use client";

/**
 * The developer tools, for the three people who build on Tab: whoever runs an
 * agent, whoever runs a service an agent pays for, and whoever has a website.
 *
 * One card with a tab for each. The words are on the left: a two-tone heading,
 * four points that are each true of Tab as built (the README, the SDK and the
 * contracts say so, and the FAQ on this page says it at length), and one call
 * to action. The code is on the right, highlighted from the exact strings in
 * `developer-snippets.ts`, so what is shown is what was checked.
 *
 * ## Dark in both themes
 *
 * The card is a terminal-coloured surface on a light page as well as a dark
 * one. It sets the presentation layer's `.dark` scope and the generated
 * tokens' `data-tab-theme="dark"` on its own wrapper, so every token inside it
 * resolves to its dark value, the focus ring included, without a second set of
 * classes.
 */

import { useState } from "react";
import { AppWindow, Check, Copy, FileCode2, ServerCog, SquareTerminal, Bot } from "lucide-react";

import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { FOCUS_RING } from "../ui/focus-ring";
import { Link } from "../ui/link";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { Reveal } from "../motion/reveal";
import { highlight, type CodeLanguage, type TokenKind } from "./code-tokens";
import { AGENT_SNIPPET, SERVICE_SNIPPET, WEBSITE_SNIPPET } from "./developer-snippets";
import { SectionHeading } from "./section-heading";

export const NPM_URL = "https://www.npmjs.com/package/@trytabai/sdk";

interface Point {
  readonly lead: string;
  readonly text: string;
}

interface Audience {
  readonly value: "agents" | "services" | "websites";
  readonly label: string;
  readonly icon: typeof Bot;
  readonly heading: string;
  readonly headingMuted: string;
  readonly points: readonly Point[];
  /** A row of names under the points: what the package plugs into. */
  readonly fits: { readonly label: string; readonly names: readonly string[] };
  readonly action: { readonly label: string; readonly href: string };
  readonly guide: { readonly label: string; readonly path: string };
  readonly file: string;
  readonly language: CodeLanguage;
  readonly code: string;
}

const AUDIENCES: readonly Audience[] = [
  {
    value: "agents",
    label: "Agents",
    icon: Bot,
    heading: "One line gives your agent four tools.",
    headingMuted: "Find a paid service, check what it may spend, call it and settle, from Claude, Cursor or any MCP client.",
    points: [
      { lead: "Served first.", text: "The service answers the call, and the charge lands on the tab after it." },
      {
        lead: "No money in the agent.",
        text: "It signs with its own capped, revocable key and holds only a little MEC for network fees, unless its person sponsors them.",
      },
      { lead: "A verified person behind it.", text: "The contracts read its owner's ME ID on chain at registration and at every charge." },
      { lead: "One message settles.", text: "Anyone may settle a tab in MEC or USDT, and the service is paid in the same message." },
    ],
    fits: { label: "tab connect sets up", names: ["Claude Code", "Claude Desktop", "Cursor", "Windsurf", "VS Code"] },
    action: { label: "Add an agent", href: "/agents" },
    guide: { label: "CLI reference", path: "/agents/cli" },
    file: "terminal",
    language: "shell",
    code: AGENT_SNIPPET,
  },
  {
    value: "services",
    label: "Services",
    icon: ServerCog,
    heading: "Bill per call, after you deliver.",
    headingMuted: "Put the SDK's plugin in front of the API you already run, and each delivered call is charged to a verified person's tab.",
    points: [
      { lead: "Delivered, then billed.", text: "Your handler runs first; the call is recorded once its response exists." },
      { lead: "Failed calls are free.", text: "By default a response with a status of 400 or more is not charged." },
      { lead: "Paid when the tab settles.", text: "Straight to your collection address, less Tab's 0.5% protocol fee." },
      { lead: "Every caller is a verified person.", text: "Each agent belongs to an owner whose ME ID the contracts read on chain." },
    ],
    fits: { label: "Adapters in the package", names: ["Hono", "Express", "Next.js"] },
    action: { label: "Register a service", href: "/services/new" },
    guide: { label: "Bill your own API", path: "/services/bill-your-api" },
    file: "server.ts",
    language: "ts",
    code: SERVICE_SNIPPET,
  },
  {
    value: "websites",
    label: "Websites",
    icon: AppWindow,
    heading: "A Pay with Tab button for any website.",
    headingMuted: "A customer approves your site once, in Tab, and your server charges what they use, or a fixed amount each month.",
    points: [
      { lead: "One signature.", text: "The customer sees who asks, the most it may cost and until when, and approves that." },
      { lead: "Stopped at any time.", text: "They can lower the cap or stop your site in Tab, and what they paid for stays theirs." },
      { lead: "Nothing is charged twice.", text: "Each charge carries your own order number, and each period of a plan has one place on chain." },
      { lead: "No database for it.", text: "Every customer's key comes from one secret of yours, and what they approved is read from the chain." },
    ],
    fits: { label: "The button comes as", names: ["HTML element", "React"] },
    action: { label: "Register your service", href: "/services/new" },
    guide: { label: "Pay with Tab", path: "/kit/pay-with-tab" },
    file: "shop.ts",
    language: "ts",
    code: WEBSITE_SNIPPET,
  },
];

/** Colour per token, from the declared steps (Tailwind's default palette is cleared). */
const TOKEN_CLASS: Readonly<Record<TokenKind, string>> = {
  plain: "text-slate-300",
  comment: "text-slate-400",
  keyword: "text-purple-400",
  string: "text-emerald-400",
  number: "text-amber-400",
  call: "text-blue-400",
  type: "text-teal-300",
  command: "text-teal-300",
  flag: "text-blue-400",
  placeholder: "text-amber-400",
};

export interface DeveloperSectionProps {
  readonly docsUrl: string;
  /** Which tab opens first; the agents' by default. */
  readonly initial?: Audience["value"];
}

export function DeveloperSection({ docsUrl, initial = "agents" }: DeveloperSectionProps) {
  const docs = docsUrl.replace(/\/+$/, "");
  return (
    <section aria-labelledby="developers" data-shot="build" className="flex flex-col gap-8 sm:gap-10">
      <SectionHeading
        id="developers"
        kicker="For developers"
        title="One package: an MCP server, a CLI and an SDK"
        lede={
          <>
            Everything ships in <code className="font-mono text-[0.92em] text-foreground">@trytabai/sdk</code> on
            npm, for the agent that calls, the service that bills and the website that sells.
          </>
        }
      />

      <Reveal delay={0.06}>
        <div className="dark rounded-2xl" data-tab-theme="dark" style={{ colorScheme: "dark" }}>
          <div className="relative overflow-hidden rounded-2xl border border-white/10 bg-card p-5 text-foreground shadow-[0_30px_80px_-40px_rgb(13_148_136/0.3)] sm:p-8 lg:p-10">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-40 -left-24 h-[420px] w-[620px] opacity-70"
              style={{ background: "radial-gradient(ellipse 50% 50% at 40% 50%, rgb(20 184 166 / 0.16), transparent 70%)" }}
            />
            <Tabs defaultValue={initial} className="relative gap-8">
              <TabsList aria-label="Who is building" className="h-10 rounded-full border border-white/10 bg-white/5 p-1">
                {AUDIENCES.map((audience) => {
                  const Icon = audience.icon;
                  return (
                    <TabsTrigger
                      key={audience.value}
                      value={audience.value}
                      className="h-8 rounded-full px-4 text-[13px] tracking-wide"
                    >
                      <Icon aria-hidden="true" className="size-4" />
                      {audience.label}
                    </TabsTrigger>
                  );
                })}
              </TabsList>

              {AUDIENCES.map((audience) => (
                <TabsContent key={audience.value} value={audience.value} className="rounded-xl">
                  <Panel audience={audience} docs={docs} />
                </TabsContent>
              ))}
            </Tabs>
          </div>
        </div>
      </Reveal>
    </section>
  );
}

function Panel({ audience, docs }: { readonly audience: Audience; readonly docs: string }) {
  return (
    <div className="grid gap-10 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] lg:gap-12">
      <div className="flex flex-col gap-7">
        <h3 className="font-host text-[1.375rem] leading-[1.25] font-semibold tracking-tight text-balance sm:text-2xl lg:text-[1.75rem] lg:leading-[1.2]">
          <span className="text-foreground">{audience.heading}</span>{" "}
          <span className="text-muted-foreground">{audience.headingMuted}</span>
        </h3>

        <ul className="flex flex-col gap-4">
          {audience.points.map((point) => (
            <li key={point.lead} className="flex items-start gap-3 text-sm leading-relaxed">
              <span
                aria-hidden="true"
                className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-teal-400/15 text-teal-300"
              >
                <Check className="size-3.5" strokeWidth={2.5} />
              </span>
              <span className="text-muted-foreground">
                <strong className="font-semibold text-foreground">{point.lead}</strong> {point.text}
              </span>
            </li>
          ))}
        </ul>

        <div className="flex flex-col gap-3">
          <p className="font-mono text-xs text-slate-400">{audience.fits.label}</p>
          <ul className="flex flex-wrap gap-2">
            {audience.fits.names.map((name) => (
              <li key={name} className="rounded-full border border-white/10 bg-white/5 px-3 py-1 font-mono text-xs text-slate-300">
                {name}
              </li>
            ))}
          </ul>
        </div>

        <div className="mt-auto flex flex-col gap-4 pt-1">
          <Button asChild variant="customTallPrimary" size="tall" className="w-full">
            <a href={audience.action.href} className="no-underline">
              {audience.action.label}
            </a>
          </Button>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <Link href={NPM_URL} external mono size="xs" variant="subtle" className="tracking-widest uppercase">
              npm package
            </Link>
            <Link href={`${docs}${audience.guide.path}`} external mono size="xs" variant="subtle" className="tracking-widest uppercase">
              {audience.guide.label}
            </Link>
          </div>
        </div>
      </div>

      <CodeWindow file={audience.file} language={audience.language} code={audience.code} />
    </div>
  );
}

/** The sample, with line numbers kept out of a selection and out of the copy. */
function CodeWindow({ file, language, code }: { readonly file: string; readonly language: CodeLanguage; readonly code: string }) {
  const lines = highlight(code, language);
  const FileIcon = language === "shell" ? SquareTerminal : FileCode2;
  return (
    <figure className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-white/10 bg-black/70">
      <figcaption className="flex items-center justify-between gap-3 border-b border-white/10 bg-white/[0.03] px-4 py-2">
        <span className="flex items-center gap-2 font-mono text-xs text-slate-400">
          <FileIcon aria-hidden="true" className="size-4" />
          {file}
        </span>
        <CopyButton text={code} what={language === "shell" ? "the commands" : "the code"} />
      </figcaption>
      <pre className="min-w-0 flex-1 overflow-x-auto py-4 font-mono text-[11.5px] leading-[1.75] sm:text-[12.5px] xl:text-[13px]">
        <code className="block min-w-max">
          {lines.map((tokens, index) => (
            <span key={index} className="flex pr-5">
              <span aria-hidden="true" className="w-9 shrink-0 pr-3 text-right text-slate-500 tabular-nums select-none sm:w-11 sm:pr-4">
                {index + 1}
              </span>
              <span className="whitespace-pre">
                {tokens.length === 0
                  ? " "
                  : tokens.map((token, at) => (
                      <span key={at} className={TOKEN_CLASS[token.kind]}>
                        {token.text}
                      </span>
                    ))}
              </span>
            </span>
          ))}
        </code>
      </pre>
    </figure>
  );
}

function CopyButton({ text, what }: { readonly text: string; readonly what: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard
          ?.writeText(text)
          .then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          })
          .catch(() => setCopied(false));
      }}
      className={cn(
        "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-2.5 font-mono text-xs text-slate-300 transition-colors hover:bg-white/10 hover:text-white",
        FOCUS_RING,
      )}
    >
      {copied ? <Check aria-hidden="true" className="size-3.5" /> : <Copy aria-hidden="true" className="size-3.5" />}
      <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
      <span className="sr-only"> {what}</span>
    </button>
  );
}
