/**
 * Merkle-mode payout rounds in a real browser, at phone and desktop widths,
 * against the fake chain, wallet, AI service and indexer of `world.ts`:
 * create a large round, review a 5,000-line draft, propose and seal it, see
 * the tree published (after the indexer catches up with the seal), approve
 * against a tree that matches and be refused one that does not, and claim a
 * payee's own line.
 */

import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";
import { treeDocument } from "@tabai/shared";

import {
  APPROVER_B,
  CLAIM_TX_HASH,
  INDEXER_PAYOUT_HASH,
  installWorld,
  merklePayee,
  NODE_PAYOUT_HASH,
  OWNER,
  PAYEE_A,
  PAYEE_B,
  ROUND_SIX_PAYEE_INDEX,
  ROUNDS,
  roundFiveTree,
  roundFourTree,
  SKIP_TX_HASH,
  walletRequests,
} from "./world";

const READY = { waitUntil: "domcontentloaded" } as const;

async function connect(page: Page): Promise<void> {
  await page.goto("/connect", READY);
  await page.getByTestId("connect-mewallet").click();
  await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
}

/** Signs whatever the sheet shows and waits for it to go final, then closes it; `last` waits for it to stay closed. */
async function signSheet(page: Page, check?: (sheet: ReturnType<Page["getByRole"]>) => Promise<void>, last = true): Promise<void> {
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByTestId("sheet-sentence")).toBeVisible();
  if (check !== undefined) await check(sheet);
  await sheet.getByTestId("sheet-sign").click();
  await expect(sheet.getByText(/^Final in block/)).toBeVisible();
  await sheet.getByTestId("sheet-done").click();
  if (last) await expect(sheet).toBeHidden();
}

/** Nothing on the page scrolls sideways, at any width. */
async function noSidewaysScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

for (const size of [
  { name: "phone", viewport: { width: 375, height: 812 } },
  { name: "desktop", viewport: { width: 1280, height: 900 } },
]) {
  test.describe(`Merkle rounds (${size.name})`, () => {
    test.use({ viewport: size.viewport });

    test("create: the large size is chosen, the sheet says Merkle, and create_round carries mode merkle", async ({ page }) => {
      const world = await installWorld(page);
      await connect(page);
      await page.goto("/rounds/new", READY);
      // The wallet reconnects after hydration and fills in the refund address: the form is live from then on.
      await expect(page.getByLabel("Refund address")).toHaveValue(OWNER);
      await page.getByLabel("Title").fill("Every street, December");
      await page.getByLabel("Amount").fill("1000");
      await page.getByLabel("Approver addresses").fill(`${OWNER}\n${APPROVER_B}`);
      await page.getByTestId("round-mode-merkle").check();
      await expect(page.getByTestId("round-mode-merkle")).toBeChecked();
      await noSidewaysScroll(page);
      await page.getByRole("button", { name: "Review and create" }).click();
      await signSheet(page, async (sheet) => {
        await expect(sheet.getByText(/Merkle: the payout lines stay off chain/)).toBeVisible();
      });
      const [request] = world.signed();
      expect(request?.contractAddress).toBe(ROUNDS);
      expect((request?.msg["create_round"] as { mode?: string }).mode).toBe("merkle");
      await expect(page).toHaveURL(/\/rounds\/4$/);
    });

    test("draft on tab-rounds 0.3.0: 5,000 lines reviewed, searched and paged, proposed and sealed as version 1, then published once the indexer caught up", async ({ page }) => {
      const world = await installWorld(page, { versions: "v1" });
      await connect(page);
      await page.goto("/rounds/4", READY);
      await page.getByLabel("Task records (CSV)").fill("address,role,task,hours\nme1...,volunteer,cleanup,4");
      await page.getByTestId("draft-request").click();
      const review = page.getByTestId("merkle-draft-review");
      await expect(review).toBeVisible();
      await expect(review.getByTestId("merkle-draft-count")).toHaveText("5,000");
      await expect(review.getByTestId("flagged-line")).toHaveCount(2);
      await expect(review.getByTestId("merkle-plan")).toContainText('Records whose role is "organiser" share 10% of the pool');
      const list = review.getByTestId("merkle-draft-lines");
      await expect(list.getByTestId("merkle-draft-lines-line")).toHaveCount(25);
      await expect(list).toContainText("1 to 25 of 5,000");
      await list.getByTestId("merkle-draft-lines-next").click();
      await expect(list).toContainText("26 to 50 of 5,000");
      await list.getByLabel("Find a line").fill(merklePayee(4_321));
      await expect(list.getByTestId("merkle-draft-lines-line")).toHaveCount(1);
      await expect(list.getByTestId("merkle-draft-lines-line")).toContainText("#4322");
      await list.getByLabel("Find a line").fill("#5000");
      await expect(list.getByTestId("merkle-draft-lines-line")).toContainText("#5000");
      await noSidewaysScroll(page);

      const download = page.waitForEvent("download");
      await review.getByTestId("merkle-draft-download").click();
      const file = await download;
      const saved = JSON.parse(readFileSync((await file.path()) ?? "", "utf8")) as { root: string; line_count: number };
      expect(saved.root).toBe(roundFourTree().rootHex);
      expect(saved.line_count).toBe(5_000);

      await review.getByTestId("merkle-propose").click();
      await signSheet(page, async (sheet) => {
        await expect(sheet.getByText(/You open split version 1 of/)).toBeVisible();
      }, false);
      await signSheet(page, async (sheet) => {
        await expect(sheet.getByText("Lines checked")).toBeVisible();
        await expect(sheet.getByText(/the tree rebuilds to this root: 5000 lines/)).toBeVisible();
      });
      const requests = await walletRequests(page);
      expect(requests.map((r) => Object.keys(r.msg)[0])).toEqual(["propose_split", "seal_tree"]);
      expect(requests[1]?.msg["seal_tree"]).toEqual({ round_id: 4, root: roundFourTree().rootHex, line_count: 5_000, total: roundFourTree().total.toString() });

      // The first post finds the seal not indexed yet; the page tries again by itself.
      const tree = page.getByTestId("tree-panel");
      await expect(tree.getByText("Published", { exact: true })).toBeVisible({ timeout: 20_000 });
      expect(world.treePosts()).toBe(2);
      expect(world.postedTree()).toEqual(JSON.parse(JSON.stringify(treeDocument(roundFourTree()))));
      await expect(tree.getByTestId("tree-checked")).toContainText("the tree you drafted on this device");
      await noSidewaysScroll(page);
    });

    test("draft on tab-rounds 0.4.0: the contract's config asks for a version 2 tree, sealed with its version and top hash, then published", async ({ page }) => {
      const world = await installWorld(page);
      await connect(page);
      await page.goto("/rounds/4", READY);
      await page.getByLabel("Task records (CSV)").fill("address,role,task,hours\nme1...,volunteer,cleanup,4");
      await page.getByTestId("draft-request").click();
      const review = page.getByTestId("merkle-draft-review");
      await expect(review).toBeVisible();
      await expect(review.getByTestId("merkle-draft-count")).toHaveText("5,000");
      expect(world.draftRequests().map((body) => body["tree_version"])).toEqual([2]);
      await review.getByTestId("merkle-propose").click();
      await signSheet(page, async (sheet) => {
        await expect(sheet.getByText(/You open split version 1 of/)).toBeVisible();
      }, false);
      await signSheet(page, async (sheet) => {
        await expect(sheet.getByText("2: every node commits to its sum and the root to the total")).toBeVisible();
        await expect(sheet.getByText(/the tree rebuilds to this root: 5000 lines/)).toBeVisible();
      });
      const v2 = roundFourTree(2);
      const requests = await walletRequests(page);
      expect(requests.map((r) => Object.keys(r.msg)[0])).toEqual(["propose_split", "seal_tree"]);
      expect(requests[1]?.msg["seal_tree"]).toEqual({ round_id: 4, root: v2.rootHex, line_count: 5_000, total: v2.total.toString(), tree_version: 2, top_hash: v2.topHex });
      const tree = page.getByTestId("tree-panel");
      await expect(tree.getByText("Published", { exact: true })).toBeVisible({ timeout: 20_000 });
      expect(world.postedTree()).toEqual(JSON.parse(JSON.stringify(treeDocument(v2))));
      expect((world.postedTree() as { v: string }).v).toBe("tab-on-me/merkle-tree/v2");
      await noSidewaysScroll(page);
    });

    test("approve: the published tree matches the round, the sheet checks the same lines, and approve_split is signed", async ({ page }) => {
      await installWorld(page, { address: APPROVER_B });
      await connect(page);
      await page.goto("/rounds/5", READY);
      const tree = page.getByTestId("tree-panel");
      await expect(tree.getByTestId("tree-checked")).toContainText("the tree the indexer publishes: 300 lines");
      await expect(tree.getByTestId("tree-lines-line")).toHaveCount(25);
      await expect(tree.getByTestId("tree-root")).toContainText(roundFiveTree().rootHex.slice(0, 10));
      await noSidewaysScroll(page);
      await page.getByTestId("approve-split").click();
      await signSheet(page, async (sheet) => {
        await expect(sheet.getByText("Payees shown")).toBeVisible();
      });
      const [request] = await walletRequests(page);
      expect(request?.msg).toEqual({ approve_split: { round_id: 5, split_hash: roundFiveTree().splitHashHex } });
      await page.goto("/rounds/5/approve", READY);
      await expect(page.getByTestId("tree-checked")).toBeVisible();
      await expect(page.getByText("You approved this split.")).toBeVisible();
      await noSidewaysScroll(page);
    });

    test("approve: a tampered tree is refused in plain words, and the creator's file brings approval back", async ({ page }) => {
      await installWorld(page, { address: APPROVER_B, merkleTree: "tampered" });
      await connect(page);
      await page.goto("/rounds/5", READY);
      await expect(page.getByTestId("tree-mismatch")).toContainText("From the tree the indexer publishes: The tree does not match this round");
      await expect(page.getByTestId("tree-mismatch")).toContainText("its lines hash to root");
      await expect(page.getByTestId("approve-split")).toBeDisabled();
      await expect(page.getByText(/The tree does not match this round, so approving would approve lines nobody has checked\. Do not approve\./)).toBeVisible();
      await noSidewaysScroll(page);
      await page.getByTestId("tree-file").setInputFiles({ name: "tree.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(treeDocument(roundFiveTree()))) });
      await expect(page.getByTestId("tree-checked")).toContainText("the tree file you loaded: 300 lines");
      await expect(page.getByTestId("approve-split")).toBeEnabled();
      await page.goto("/rounds/5/approve", READY);
      await expect(page.getByTestId("tree-mismatch")).toBeVisible();
      await expect(page.getByTestId("approve-phone")).toBeDisabled();
      expect(await walletRequests(page)).toEqual([]);
    });

    test("phone view: no tree published yet, the creator's file is checked, published from here and downloadable", async ({ page }) => {
      await installWorld(page, { address: APPROVER_B, merkleTree: "missing" });
      await connect(page);
      await page.goto("/rounds/5/approve", READY);
      await expect(page.getByText("No tree published yet")).toBeVisible();
      await expect(page.getByTestId("tree-recheck")).toHaveText("Check again");
      await expect(page.getByTestId("approve-phone")).toBeDisabled();
      await page.getByTestId("tree-file").setInputFiles({ name: "tree.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(treeDocument(roundFiveTree()))) });
      await expect(page.getByTestId("tree-checked")).toContainText("the tree file you loaded: 300 lines");
      await expect(page.getByTestId("approve-phone")).toBeEnabled();
      await page.getByTestId("tree-publish").click();
      await expect(page.getByText("Published", { exact: true })).toBeVisible();
      const download = page.waitForEvent("download");
      await page.getByTestId("tree-download").click();
      const saved = JSON.parse(readFileSync((await (await download).path()) ?? "", "utf8")) as { root: string };
      expect(saved.root).toBe(roundFiveTree().rootHex);
      await noSidewaysScroll(page);
      // Published now: a fresh page reads it from the indexer.
      await page.reload(READY);
      await expect(page.getByTestId("tree-checked")).toContainText("the tree the indexer publishes: 300 lines");
    });

    test("claim: a payee sees their line proven, claims it, and sees it paid", async ({ page }) => {
      await installWorld(page, { address: PAYEE_A });
      await connect(page);
      await page.goto("/rounds/6", READY);
      const panel = page.getByTestId("claim-panel");
      await expect(panel).toBeVisible();
      await expect(panel.getByTestId("claim-leaf")).toHaveText(`#${ROUND_SIX_PAYEE_INDEX + 1} of 120`);
      await expect(panel.getByText("Not claimed yet")).toBeVisible();
      await panel.getByText(/^Proof hashes \(7\)$/).click();
      await expect(panel.getByText("Level 7")).toBeVisible();
      await noSidewaysScroll(page);
      await panel.getByTestId("claim-submit").click();
      await signSheet(page);
      const [request] = await walletRequests(page);
      const claims = (request?.msg["claim"] as { round_id: number; claims: { index: number; address: string }[] }) ?? { claims: [] };
      expect(claims.round_id).toBe(6);
      expect(claims.claims.map((item) => [item.index, item.address])).toEqual([[ROUND_SIX_PAYEE_INDEX, PAYEE_A]]);
      await expect(panel.getByText("Paid", { exact: true })).toBeVisible();
      await expect(panel.getByTestId("claim-submit")).toHaveCount(0);
    });

    test("receipts: a payee's Merkle leaf waits, then shows paid with its claim transaction, beside lines-mode lines", async ({ page }) => {
      await installWorld(page, { address: PAYEE_A });
      await connect(page);
      await page.goto(`/receipts/${PAYEE_A}`, READY);
      const receipts = page.getByTestId("receipt");
      await expect(receipts).toHaveCount(3);
      const leaf = receipts.filter({ hasText: "Water carriers, October" });
      await expect(leaf.getByTestId("receipt-where")).toHaveText(`Merkle leaf #${ROUND_SIX_PAYEE_INDEX + 1}`);
      await expect(leaf.getByText("Waiting", { exact: true })).toBeVisible();
      await expect(leaf.getByTestId("receipt-note")).toContainText("Not claimed yet: anyone can claim it until");
      await expect(leaf.getByTestId("receipt-tx")).toHaveCount(0);
      await expect(receipts.filter({ hasText: "Market clean-up, November" }).getByTestId("receipt-tx")).toHaveText(INDEXER_PAYOUT_HASH);
      await expect(receipts.filter({ hasText: "Community helpers, December" }).getByText("Waiting for approval")).toBeVisible();
      await expect(page.getByTestId("read-source")).toContainText("From the indexer");
      await noSidewaysScroll(page);

      await page.goto("/rounds/6", READY);
      await page.getByTestId("claim-panel").getByTestId("claim-submit").click();
      await signSheet(page);
      await page.goto(`/receipts/${PAYEE_A}`, READY);
      await expect(leaf.getByText("Paid", { exact: true })).toBeVisible();
      await expect(leaf.getByTestId("receipt-tx")).toHaveText(CLAIM_TX_HASH);
      await expect(leaf.getByTestId("receipt-tx")).toHaveAttribute("href", new RegExp(`/en-US/transactions/${CLAIM_TX_HASH}$`));
      await expect(leaf).toContainText("0.025 MEC");
      await noSidewaysScroll(page);
    });

    test("receipts read from the node: the claimed Merkle leaf is found by its event, a skipped line says why and until when", async ({ page }) => {
      await installWorld(page, { address: PAYEE_A, indexer: "behind" });
      await connect(page);
      await page.goto("/rounds/6", READY);
      await page.getByTestId("claim-panel").getByTestId("claim-submit").click();
      await signSheet(page);
      await page.goto(`/receipts/${PAYEE_A}`, READY);
      await expect(page.getByTestId("read-source")).toHaveText("Read from the node because the indexer is 50 blocks behind; this may be incomplete.");
      await expect(page.getByTestId("receipts-node-note")).toBeVisible();
      const leaf = page.getByTestId("receipt").filter({ hasText: "Water carriers, October" });
      await expect(leaf.getByText("Paid", { exact: true })).toBeVisible();
      await expect(leaf.getByTestId("receipt-tx")).toHaveText(CLAIM_TX_HASH);
      await expect(page.getByTestId("receipt").filter({ hasText: "Market clean-up, November" }).getByTestId("receipt-tx")).toHaveText(NODE_PAYOUT_HASH);

      await page.goto(`/receipts/${PAYEE_B}`, READY);
      const skipped = page.getByTestId("receipt").filter({ hasText: "Market clean-up, November" });
      await expect(skipped.getByText("Skipped: KYC too low")).toBeVisible();
      await expect(skipped.getByTestId("receipt-note")).toContainText("Retryable until");
      await expect(skipped.getByTestId("receipt-tx")).toHaveText(SKIP_TX_HASH);
      await noSidewaysScroll(page);
    });

    test("claim: an address without a line gets a plain note and nothing to sign", async ({ page }) => {
      await installWorld(page, { address: APPROVER_B });
      await connect(page);
      await page.goto("/rounds/6", READY);
      await expect(page.getByTestId("claim-none")).toHaveText("This round's tree has no line for your address.");
      await expect(page.getByTestId("claim-submit")).toHaveCount(0);
    });
  });
}
