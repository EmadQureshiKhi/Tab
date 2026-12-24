/**
 * `tab webhook add|list|test|rotate|remove`: Tab's events sent to an endpoint
 * of yours.
 *
 * Each command signs one short text with an ME key and sends it to Tab's data
 * API: no transaction, no fee, and the key stays on this machine. The key is
 * `--key-file <path>` or `TAB_OWNER_MNEMONIC_FILE`, of an address with a part
 * in Tab: a service's owner or operator, a registered owner, an agent, or a
 * round's creator or approver.
 *
 * The API is Tab's own on the network, or the one `--indexer-url` (or
 * `INDEXER_API_URL`) names.
 */

import type { Result } from "@tabai/shared";

import { createTabApi } from "../api/client.js";
import type { TabApiTarget } from "../api/fetch.js";
import type { Webhook, WebhookFilter } from "../api/schema.js";
import { createTabWebhooks, type NewTabWebhook } from "../api/webhooks.js";
import { keyFor, type DelegateFlags, type DelegateOptions } from "./delegate.js";

const COMMANDS = ["add", "list", "test", "rotate", "remove"];

const events = ({ types, service, did, round }: WebhookFilter): string =>
  [
    types.includes("*") ? "everything" : types.join(", "),
    ...(service === null ? [] : [`about ${service}`]),
    ...(did === null ? [] : [`of ME ID ${did}`]),
    ...(round === null ? [] : [`in round ${round}`]),
  ].join(" ");

const time = (seconds: number): string => new Date(seconds * 1000).toISOString();

function lines(webhook: Webhook): string[] {
  const { failure } = webhook;
  return [
    `Webhook    ${webhook.id}  ${webhook.status}${webhook.pausedReason === null ? "" : `: ${webhook.pausedReason}`}`,
    `Sends      ${events(webhook.filter)}`,
    `To         ${webhook.url}`,
    `Last taken ${webhook.lastDeliveredAt === null ? "nothing yet" : `${time(webhook.lastDeliveredAt)} (${String(webhook.lastDeliveredId)})`}`,
    ...(failure === null || webhook.status === "paused" ? [] : [`Failing    ${failure.count} times since ${time(failure.since)}: ${failure.reason}; next try ${time(failure.nextAttemptAt)}`]),
  ];
}

/** Answers an exit code. */
export async function runWebhook(flags: DelegateFlags, options: DelegateOptions): Promise<number> {
  const { io, settings } = options;
  const json = flags.booleans.has("json");
  const say = (...text: string[]): void => {
    if (!json) for (const line of text) io.err(line);
  };
  const stop = (message: string): number => {
    io.err(`tab webhook: ${message}`);
    return 1;
  };
  const [, sub = "", argument] = flags.positional;
  if (!COMMANDS.includes(sub)) return stop("the subcommand is add, list, test, rotate or remove, for example: tab webhook add https://example.com/tab --types round.*");
  if (sub !== "list" && argument === undefined) return stop(sub === "add" ? "name the endpoint, for example: tab webhook add https://example.com/tab" : `name the webhook, for example: tab webhook ${sub} wh_... (tab webhook list shows them)`);

  const round = flags.values["round"];
  if (round !== undefined && !/^\d{1,15}$/.test(round)) return stop("--round is a round's number");

  const key = await keyFor(flags, options.env, "TAB_OWNER");
  if (!key.ok) return stop(key.error.message);
  const target: TabApiTarget = settings.indexerUrl === undefined ? { network: settings.network.key } : { baseUrl: settings.indexerUrl };
  const status = await createTabApi(target).getStatus();
  if (!status.ok) return stop(`${status.error.code}: ${status.error.message}`);
  const { chainId } = status.value.index;
  if (chainId !== settings.network.chainId) return stop(`the API at ${settings.indexerUrl ?? "Tab's address"} reads ${chainId}, not ${settings.network.chainId}; set ME_CHAIN_ID or --indexer-url`);
  const webhooks = createTabWebhooks({ ...target, key: key.value, ...(options.now === undefined ? {} : { now: () => Math.floor((options.now as () => number)() / 1000) }) });

  /** Prints an answer in both forms, or the failure. */
  const finish = <T>(answer: Result<T>, words: (value: T) => string[]): number => {
    if (!answer.ok) return stop(`${answer.error.code}: ${answer.error.message}`);
    if (json) io.out(JSON.stringify(answer.value, null, 2));
    say("", ...words(answer.value));
    return 0;
  };
  const SECRET = "           This is the only time it is shown. Keep it where your endpoint can read it, and out of your repository.";

  switch (sub) {
    case "add": {
      const types = flags.values["types"]?.split(",").map((type) => type.trim()) as NewTabWebhook["types"];
      const { service, did } = flags.values;
      const asked: NewTabWebhook = {
        url: argument as string,
        ...(types === undefined ? {} : { types }),
        ...(service === undefined ? {} : { service }),
        ...(did === undefined ? {} : { did }),
        ...(round === undefined ? {} : { round: Number(round) }),
      };
      return finish(await webhooks.add(asked), ({ webhook, secret }) => [...lines(webhook), `Secret     ${secret}`, SECRET]);
    }
    case "list":
      return finish(await webhooks.list(), (all) => (all.length === 0 ? [`${key.value.address} has no webhooks on ${chainId}.`] : all.flatMap((webhook, at) => [...(at === 0 ? [] : [""]), ...lines(webhook)])));
    case "test": {
      const answer = await webhooks.test(argument as string);
      const code = finish(answer, ({ webhook, delivered, reason }) => [...lines(webhook), delivered ? "Test       taken" : `Test       not taken: ${String(reason)}`]);
      return answer.ok && !answer.value.delivered ? 1 : code;
    }
    case "rotate":
      return finish(await webhooks.rotate(argument as string), ({ webhook, secret }) => [
        ...lines(webhook),
        `Secret     ${secret}`,
        SECRET,
        ...(webhook.previousSecretUntil === null ? [] : [`           The old one signs every message too until ${time(webhook.previousSecretUntil)}.`]),
      ]);
    default:
      return finish(await webhooks.remove(argument as string), ({ id }) => [`Removed ${id}.`]);
  }
}
