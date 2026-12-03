// Checks a deployed copy of the site against the data it really serves, not the fixtures:
// the browser tests cannot know which intervals the live revision log links to, or how many
// rows today's files hold. Run after every deploy (preview and production) and on a schedule.
// Usage: NBW_SMOKE_URL=https://nordic-balancing-watch.pages.dev node --test tests/smoke/*.smoke.mjs
// Needs Playwright with Chromium, from tests/browser (npm ci --prefix tests/browser).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { chromium } = createRequire(new URL("../browser/package.json", import.meta.url))("playwright");
const BASE = (process.env.NBW_SMOKE_URL || "https://nordic-balancing-watch.pages.dev").replace(/\/+$/, "") + "/";
const ORIGIN = new URL(BASE).origin;

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

// A page with every script error, console error and failed same-origin request collected.
async function open(viewport = { width: 1280, height: 900 }, hash = "") {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const problems = [];
  page.on("pageerror", (e) => problems.push("script error: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") problems.push("console error: " + m.text()); });
  page.on("requestfailed", (r) => { if (r.url().startsWith(ORIGIN)) problems.push("request failed: " + r.url()); });
  page.on("response", (r) => { if (r.url().startsWith(ORIGIN) && r.status() >= 400) problems.push(r.status() + " " + r.url()); });
  await page.goto(BASE + hash, { waitUntil: "networkidle" });
  await page.locator("#board tbody tr").first().waitFor();
  return { page, problems, close: () => context.close() };
}

// Waits until the explorer has drawn the view for zone (it shows "Loading…" first).
async function explorerView(page, zone) {
  await page.waitForFunction((z) => document.querySelector("#ex-when").innerText.startsWith(z + " ·") &&
    !/^Loading/.test(document.querySelector("#ex-msg").innerText), zone);
  return {
    msg: await page.locator("#ex-msg").innerText(),
    cards: await page.locator("#ex-cmp .ex-src").count()
  };
}

test("the page loads with its data and without errors, and every in-page link has a target", async () => {
  const { page, problems, close } = await open();
  try {
    assert.ok(await page.locator("#board tbody tr").count() >= 12, "the price board lists every zone");
    assert.equal(await page.locator("#empty-state").isVisible(), false, "the data files did not load");
    const dangling = await page.evaluate(() => [...document.querySelectorAll('a[href^="#"]')]
      .map((a) => a.getAttribute("href"))
      .filter((h) => h.length > 1 && !h.startsWith("#explore?") && !h.startsWith("#zone=") && !document.getElementById(decodeURIComponent(h.slice(1)))));
    assert.deepEqual(dangling, []);
    assert.deepEqual(problems, []);
  } finally {
    await close();
  }
});

test("every interval link in the revision log opens a view that shows that interval's values or changes", async () => {
  const { page, problems, close } = await open();
  try {
    const links = await page.$$eval("#rev-table a[href^='#explore?']", (as) => [...new Set(as.map((a) => a.getAttribute("href")))]);
    for (const href of links) {
      const zone = new URLSearchParams(href.slice("#explore?".length)).get("zone");
      await page.evaluate((h) => { location.hash = h; }, href);
      const view = await explorerView(page, zone);
      // The link comes from a logged change, so there is always something to show for it.
      assert.ok(view.cards >= 1, `${href} shows no source: ${view.msg}`);
      assert.equal(await page.evaluate(() => location.hash), href, "the address changed");
    }
    assert.deepEqual(problems, []);
  } finally {
    await close();
  }
});

test("every zone's newest interval shows at least one source in the explorer", async () => {
  const { page, problems, close } = await open();
  try {
    const zones = await page.$$eval("#ex-zone option", (o) => o.map((x) => x.value));
    assert.ok(zones.length >= 12, `only ${zones.length} zones in the list`);
    for (const zone of zones) {
      await page.evaluate((z) => { location.hash = "#explore?zone=" + z; }, zone);
      const view = await explorerView(page, zone);
      assert.ok(view.cards >= 1, `${zone}: ${view.msg}`);
    }
    assert.deepEqual(problems, []);
  } finally {
    await close();
  }
});

test("a zone panel opens from the board and gives the address back when it closes", async () => {
  const { page, problems, close } = await open(undefined, "#explore");
  try {
    const before = await page.evaluate(() => location.hash);
    await page.locator("#board tbody tr").first().locator("td").first().click();
    await page.locator("#zd[open]").waitFor();
    await page.locator("#zd-chart svg").first().waitFor();
    await page.keyboard.press("Escape");
    await page.locator("#zd[open]").waitFor({ state: "detached" });
    // The dialog loses [open] at once; its close event, which restores the address, comes after.
    await page.waitForFunction((h) => location.hash === h, before).catch(() => {});
    assert.equal(await page.evaluate(() => location.hash), before);
    assert.deepEqual(problems, []);
  } finally {
    await close();
  }
});

for (const width of [320, 360, 768]) {
  test(`at ${width}px wide the page does not scroll sideways`, async () => {
    const { page, problems, close } = await open({ width, height: 800 });
    try {
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(sideways <= 0, `the page is ${sideways}px wider than the screen`);
      assert.deepEqual(problems, []);
    } finally {
      await close();
    }
  });
}
