/** The shop's pages and what they call. Tab's own addresses, `/tab/...`, are answered by the SDK. */

import { readFileSync } from "node:fs";
import { createServer } from "node:http";

import { formatBaseUnits } from "@trytabai/sdk";
import { expressConnect } from "@trytabai/sdk/connect";

import { page } from "./page.mjs";
import { BadRequest, poster } from "./posters.mjs";
import { createSessions } from "./sessions.mjs";

const MAX_BODY = 8 * 1024;
const files = { "/shop.css": "text/css", "/shop.js": "text/javascript" };

async function bodyOf(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BadRequest("That is too long.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** `tab` is what `createTabConnect` made. */
export function createShop({ tab, secret, siteUrl }) {
  const origin = new URL(siteUrl).origin;
  const sessions = createSessions({ secret, secure: origin.startsWith("https:") });
  const answer = (response, status, type, body, headers = {}) => {
    response.writeHead(status, {
      "content-type": `${type}; charset=utf-8`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      // Nothing of anybody else's runs here, and nobody frames a page that pays.
      "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      ...headers,
    });
    response.end(body);
  };
  const json = (response, status, body) => answer(response, status, "application/json", JSON.stringify(body));
  const coins = (amount, denom) => {
    const { symbol, decimals } = tab.asset(denom);
    return `${formatBaseUnits(amount, decimals)} ${symbol}`;
  };

  /** Makes a poster and charges for it, unless Pro is paid. */
  async function sell(customer, wanted) {
    const made = poster(wanted);
    const pro = await tab.subscription(customer.id, "pro");
    // Whether they are on Pro is not known now: charging for the poster could charge them twice.
    if (!pro.ok) return refused(pro.error);
    const { active, connection, reason } = pro.value;
    if (active) return [200, { svg: made.svg, paid: "Part of Pro" }];
    // On Pro, and this month is not paid: they are told why, not charged by the poster without having asked.
    if (connection.state === "blocked" || connection.state === "finishing") return [402, { error: reason.message }];
    // The id is the poster's own, so nobody pays twice for one poster, however often this is asked.
    const charge = await tab.charge(customer.id, { tool: "poster", id: made.id });
    if (!charge.ok) return refused(charge.error);
    const { amount, denom, before, givenBack } = charge.value;
    if (givenBack) return [402, { error: "You had your money back for this poster. Change a word or the style, and it is a new one." }];
    return [200, { svg: made.svg, paid: before ? "Yours already: not charged again" : `${coins(amount, denom)} went on your tab` }];
  }
  /** What a customer can put right is in the message. Everything else is for your log. */
  function refused(error) {
    if (error.details?.reason !== undefined) return [402, { error: error.message }];
    console.error(`a poster was not charged: ${error.code}: ${error.message}`);
    return [503, { error: "Payments do not answer just now. Ask for the same poster again in a moment: you never pay for it twice." }];
  }

  const connect = expressConnect(tab, {
    customerOf(request) {
      const customer = sessions.customerOf(request);
      // `account` is shown to them in Tab. With real accounts, give a confirmed email address or the like: something nobody else can choose.
      return customer === null ? null : { id: customer.id, account: customer.name };
    },
  });

  async function serve(request, response) {
    const path = URL.parse(request.url, origin)?.pathname;
    if (request.method === "GET") {
      if (path === "/") return answer(response, 200, "text/html", page(sessions.customerOf(request)));
      if (path === "/health") return json(response, 200, { ok: true });
      if (Object.hasOwn(files, path)) return answer(response, 200, files[path], readFileSync(new URL(`.${path}`, import.meta.url)));
      return answer(response, 404, "text/plain", "There is nothing here.");
    }
    if (request.method !== "POST") return answer(response, 405, "text/plain", "GET or POST", { allow: "GET, POST" });
    // Another site's page can send this shop a form with your customer's cookie. A browser says where it came from.
    if (request.headers.origin !== origin) return answer(response, 403, "text/plain", `This shop answers its own pages only, at ${origin}.`);
    const home = (cookie) => answer(response, 303, "text/plain", "", { location: "/", "set-cookie": cookie });
    if (path === "/sign-out") return home(sessions.signOut());
    if (path === "/sign-up") {
      const name = new URLSearchParams(await bodyOf(request)).get("name")?.trim() ?? "";
      if (name === "" || name.length > 40) throw new BadRequest("A name has 1 to 40 letters.");
      return home(sessions.signUp(name));
    }
    if (path === "/posters") {
      const customer = sessions.customerOf(request);
      if (customer === null) return json(response, 401, { error: "Sign up first." });
      let wanted;
      try {
        wanted = JSON.parse(await bodyOf(request));
      } catch (error) {
        throw error instanceof BadRequest ? error : new BadRequest("send JSON");
      }
      return json(response, ...(await sell(customer, wanted ?? {})));
    }
    return answer(response, 404, "text/plain", "There is nothing here.");
  }

  return createServer((request, response) =>
    connect(request, response, () =>
      serve(request, response).catch((error) => {
        if (response.headersSent) return response.end();
        if (error instanceof BadRequest) return json(response, 400, { error: error.message });
        console.error(error);
        json(response, 500, { error: "This did not work." });
      }),
    ),
  );
}
