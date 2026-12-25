/** Asks for a poster, shows it, and has the buttons look again at what was paid. */

const maker = document.querySelector("#maker");
const said = document.querySelector("#said");
const make = document.querySelector("#make");
const image = document.querySelector("#poster");

maker?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const { words, style } = Object.fromEntries(new FormData(maker));
  make.disabled = true;
  said.className = "";
  said.textContent = "Making it. The charge takes a few seconds to reach the chain.";
  try {
    const response = await fetch("/posters", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ words, style }) });
    const { svg, paid, error } = await response.json();
    said.textContent = error ?? `${paid}.`;
    said.className = response.ok ? "" : "wrong";
    if (response.ok) {
      image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
      image.alt = `A poster that says: ${words}`;
      image.hidden = false;
    }
  } catch {
    said.textContent = "The shop did not answer. Ask for the same poster again: you will not pay for it twice.";
    said.className = "wrong";
  } finally {
    make.disabled = false;
    for (const button of document.querySelectorAll("pay-with-tab")) button.refresh();
  }
});
