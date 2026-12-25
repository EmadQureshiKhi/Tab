/** The one page of the shop. */

import { MAX_WORDS, styles } from "./posters.mjs";

const escaped = (text) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const signUp = `
      <form method="post" action="/sign-up" class="card">
        <label for="name">Your name</label>
        <input id="name" name="name" required maxlength="40" autocomplete="nickname">
        <button>Come in</button>
      </form>`;

const shop = (name) => `
      <form id="maker" class="card">
        <label for="words">Your words</label>
        <textarea id="words" name="words" rows="3" required maxlength="${MAX_WORDS}">Small steps, long roads</textarea>
        <fieldset>
          <legend>Style</legend>
          ${Object.keys(styles)
            .map((style, i) => `<label><input type="radio" name="style" value="${style}"${i === 0 ? " checked" : ""}> ${style}</label>`)
            .join("\n          ")}
        </fieldset>
        <button id="make">Make the poster</button>
        <p id="said" role="status"></p>
      </form>
      <section class="card">
        <h2>How you pay</h2>
        <h3>By the poster</h3>
        <pay-with-tab></pay-with-tab>
        <h3>Pro</h3>
        <pay-with-tab plan="pro" label="Go Pro: every poster included"></pay-with-tab>
      </section>
      <img id="poster" alt="" hidden>
      <form method="post" action="/sign-out" class="who">You are ${escaped(name)}. <button class="link">Sign out</button></form>`;

/** `customer` is who is signed in, or `null`. */
export const page = (customer) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Wall Words</title>
    <link rel="stylesheet" href="/shop.css">
    <script type="module" src="/shop.js"></script>
    <script type="module" src="/tab/button.js"></script>
  </head>
  <body>
    <main>
      <h1>Wall Words</h1>
      <p>Posters of a few words. You get it first and pay for it later.</p>${customer === null ? signUp : shop(customer.name)}
    </main>
  </body>
</html>
`;
