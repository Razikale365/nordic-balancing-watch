// The interval explorer: one zone and one UTC quarter-hour, every source side by side. A link
// must restore the same zone and interval in a fresh tab, nothing may be rounded or swapped
// for a nearby interval, and the CSV must hold exactly what is shown.
// Needs Playwright with Chromium: node --test tests/browser/*.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { startServer, openPage } from "./server.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");

let browser, server, origin;
before(async () => {
  server = await startServer();
  origin = server.origin;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.close();
});

const fixture = (name) => JSON.parse(readFileSync(new URL(`../fixtures/data/${name}`, import.meta.url), "utf8"));
const ZONE_SE3 = fixture("zone-SE3.json");
const SUMMARY = fixture("summary.json");
const REVISIONS = fixture("revisions.json");

// Serves changed copies of the fixture files; each change gets a structured clone to edit.
// `zones` adds files for other zones, each a copy of SE3's under that zone's name.
function routeData({ zone, summary, revisions, zones = {} } = {}) {
  const files = {};
  if (zone) { const z = structuredClone(ZONE_SE3); zone(z); files["zone-SE3.json"] = z; }
  for (const [name, change] of Object.entries(zones)) {
    const z = structuredClone(ZONE_SE3);
    z.zone = name;
    change(z);
    files[`zone-${name}.json`] = z;
  }
  if (summary) { const s = structuredClone(SUMMARY); summary(s); files["summary.json"] = s; }
  if (revisions) { const r = structuredClone(REVISIONS); revisions(r); files["revisions.json"] = r; }
  return {
    match: "**/data/*.json",
    handle: (r) => {
      const name = new URL(r.request().url()).pathname.split("/").pop();
      return files[name] ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(files[name]) }) : r.fallback();
    }
  };
}

const at = (hash, options) => openPage(browser, `${origin}/${hash}`, options);
// The fixture's grid starts 2026-10-17T19:00Z; index 659 is 15:45Z on 24 October, where both
// sources first showed 98.50 and now show 120.00, and index 665 (17:15Z) has eSett at 0.00
// against ENTSO-E at 46.80.
const SE3_1545 = "#explore?zone=SE3&start=2026-10-24T15:45Z";

async function shown(page) {
  await page.locator("#ex-msg").filter({ hasNotText: /^Loading/ }).waitFor();
  return {
    hash: await page.evaluate(() => location.hash),
    zone: await page.locator("#ex-zone").inputValue(),
    on: await page.locator("#ex-map .ex-zone.on").evaluateAll((g) => g.map((e) => e.getAttribute("data-zone"))),
    label: await page.locator("#ex-map .ex-label.on .ex-code").allTextContents(),
    date: await page.locator("#ex-date").inputValue(),
    time: await page.locator("#ex-time").inputValue(),
    when: await page.locator("#ex-when").innerText(),
    local: await page.locator("#ex-local").innerText(),
    msg: await page.locator("#ex-msg").innerText(),
    cards: await page.locator("#ex-cmp .ex-src").allInnerTexts(),
    csv: !(await page.locator("#ex-csv").isDisabled()),
    copy: !(await page.locator("#ex-copy").isDisabled())
  };
}

// Waits until the view shows the interval starting at hh:mm UTC (the address changes first).
async function view(page, hm) {
  await page.waitForFunction((t) => document.querySelector("#ex-when").innerText.includes(t + "–"), hm);
  return shown(page);
}

async function csvOf(page) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#ex-csv").click()]);
  const chunks = [];
  for await (const c of await download.createReadStream()) chunks.push(c);
  return { name: download.suggestedFilename(), text: Buffer.concat(chunks).toString("utf8") };
}

// Copies the link with the page's own button and returns what reached the clipboard.
async function copyLink(page, context) {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.locator("#ex-copy").click();
  await page.locator("#ex-copy-msg").filter({ hasText: "Link copied." }).waitFor();
  return page.evaluate(() => navigator.clipboard.readText());
}

test("a deep link opens the same zone and UTC interval, and the copied link restores it in a fresh tab", async () => {
  const first = await at(SE3_1545);
  let link, view;
  try {
    view = await shown(first.page);
    assert.equal(view.hash, SE3_1545);
    assert.equal(view.zone, "SE3");
    assert.deepEqual(view.on, ["SE3"]);
    assert.deepEqual(view.label, ["SE3"]);
    assert.equal(view.date, "2026-10-24");
    assert.equal(view.time, "15:45");
    assert.equal(view.when, "SE3 · 24 Oct 2026, 15:45–16:00 UTC");
    assert.equal(view.local, "Swedish time: 24 Oct 2026, 17:45–18:00 CEST (UTC+02:00)");
    assert.match(view.msg, /^All 2 sources show 120\.00 EUR\/MWh\./);
    assert.equal(view.cards.length, 2);
    assert.match(view.cards[0], /^eSett\s+Price\s+Latest value\s+120\.00 EUR\/MWh/);
    assert.match(view.cards[0], /First observed by NBW\s+98\.50 at 24 Oct, 17:45 UTC/);
    assert.match(view.cards[0], /Changed to 120\.00; when is not in the public log/);
    assert.match(view.cards[0], /Source’s own publication time\s+Not in the public files/);
    assert.match(view.cards[1], /^ENTSO-E\b/);
    assert.match(view.cards[1], /First observed by NBW\s+98\.50 at 24 Oct, 17:20 UTC/);
    // Arriving from a link puts the view on screen with the focus on its heading.
    assert.equal(await first.page.evaluate(() => document.activeElement.id), "ex-when");
    const top = await first.page.locator("#explore").evaluate((e) => e.getBoundingClientRect().top);
    assert.ok(top >= 0 && top < 160, `the explorer is not at the top of the screen (${top}px)`);
    link = await copyLink(first.page, first.context);
    assert.equal(link, `${origin}/${SE3_1545}`);
    assert.deepEqual(first.errors, []);
  } finally {
    await first.close();
  }
  // A fresh browser context: nothing from the first tab carries over except the link.
  const again = await openPage(browser, link);
  try {
    const restored = await shown(again.page);
    for (const k of ["hash", "zone", "on", "date", "time", "when", "local", "msg", "cards"]) assert.deepEqual(restored[k], view[k], k);
    assert.deepEqual(again.errors, []);
  } finally {
    await again.close();
  }
});

test("selecting SE3 on the map highlights it, names it in the address, and the shared link reopens it", async () => {
  // DK1 first: its zone file is not in the fixture, so the view says so and offers the map.
  const first = await at("#explore?zone=DK1&start=2026-10-24T17:15Z");
  let link, view;
  try {
    const dk1 = await shown(first.page);
    assert.deepEqual(dk1.on, ["DK1"]);
    assert.match(dk1.msg, /The data for DK1 could not be loaded right now\. This link stays valid/);
    assert.equal(dk1.cards.length, 0);
    assert.equal(dk1.csv, false);
    await first.page.locator('#ex-map .ex-label[data-zone="SE3"]').click();
    await first.page.waitForFunction(() => /zone=SE3/.test(location.hash));
    view = await shown(first.page);
    // The interval stays the same when the zone changes.
    assert.equal(view.hash, "#explore?zone=SE3&start=2026-10-24T17:15Z");
    assert.equal(view.zone, "SE3");
    assert.deepEqual(view.on, ["SE3"]);
    assert.match(view.msg, /^The sources differ: eSett 0\.00, ENTSO-E 46\.80 EUR\/MWh\./);
    link = await copyLink(first.page, first.context);
    assert.equal(link, `${origin}/#explore?zone=SE3&start=2026-10-24T17:15Z`);
    assert.deepEqual(first.errors.filter((e) => !/zone data/.test(e)), []);
  } finally {
    await first.close();
  }
  const again = await openPage(browser, link);
  try {
    const restored = await shown(again.page);
    for (const k of ["hash", "zone", "on", "label", "date", "time", "when", "msg", "cards"]) assert.deepEqual(restored[k], view[k], k);
  } finally {
    await again.close();
  }
});

test("the zone list and the map stay in step, and the selection can be changed with the keyboard alone", async () => {
  // A plain visit: the view starts on the newest interval every source of the zone has.
  const { page, errors, close } = await at("");
  try {
    let got = await view(page, "18:15");
    assert.equal(got.zone, "SE3");
    assert.deepEqual(got.on, ["SE3"]);
    assert.equal(got.hash, "", "nothing is written to the address before the reader chooses");
    // From the top of the page, Tab reaches the zone list.
    const tabTo = async (id) => {
      let steps = 0;
      while ((await page.evaluate(() => document.activeElement.id)) !== id) {
        await page.keyboard.press("Tab");
        assert.ok(++steps < 80, `Tab never reached #${id}`);
      }
    };
    await tabTo("ex-zone");
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction(() => /zone=SE4/.test(location.hash));
    got = await shown(page);
    assert.equal(got.zone, "SE4");
    assert.deepEqual(got.on, ["SE4"]);
    assert.deepEqual(got.label, ["SE4"]);
    assert.equal(got.hash, "#explore?zone=SE4&start=2026-10-24T18:15Z", "the interval stays when the zone changes");
    await page.keyboard.press("ArrowUp");
    await page.waitForFunction(() => /zone=SE3/.test(location.hash));
    // On to the interval list: one step down is the next quarter-hour.
    await tabTo("ex-time");
    await page.keyboard.press("ArrowDown");
    await page.waitForFunction(() => /start=2026-10-24T18:30Z/.test(location.hash));
    // And the next-interval button with Enter.
    await tabTo("ex-next");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => /start=2026-10-24T18:45Z/.test(location.hash));
    got = await view(page, "18:45");
    assert.equal(got.zone, "SE3");
    assert.deepEqual(got.on, ["SE3"]);
    assert.equal(got.time, "18:45");
    assert.equal(got.when, "SE3 · 24 Oct 2026, 18:45–19:00 UTC");
    assert.match(got.msg, /^No source has a value for this interval in the public files\./);
    // The focused control shows a visible outline.
    assert.notEqual(await page.locator("#ex-next").evaluate((b) => getComputedStyle(b).outlineStyle), "none");
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

for (const [label, hash, says] of [
  ["a zone that is not a bidding zone", "#explore?zone=SE9&start=2026-10-24T15:45Z", /“SE9” is not a Nordic bidding zone\./],
  ["minutes that do not start a quarter-hour", "#explore?zone=SE3&start=2026-10-24T15:47Z", /“2026-10-24T15:47Z” is not the start of a UTC quarter-hour\./],
  ["a date that does not exist", "#explore?zone=SE3&start=2026-02-30T00:00Z", /“2026-02-30T00:00Z” is not the start of a UTC quarter-hour\./],
  ["a time without a time zone", "#explore?zone=SE3&start=2026-10-24T15:45", /is not the start of a UTC quarter-hour\./],
  ["text in place of a time", "#explore?zone=SE3&start=%3Cb%3Ex%3C%2Fb%3E", /“<b>x<\/b>” is not the start of a UTC quarter-hour\./]
]) {
  test(`a link with ${label} says so and shows no other interval`, async () => {
    const { page, errors, close } = await at(hash);
    try {
      const view = await shown(page);
      assert.match(view.msg, says);
      assert.equal(view.hash, hash, "the address is left as it was");
      assert.equal(view.cards.length, 0);
      assert.equal(view.csv, false);
      assert.equal(view.copy, false);
      assert.equal(await page.locator("#ex-msg b").count(), 1, "the link's text is shown, never run as markup");
      // Choosing the zone already selected clears the error and shows its newest interval.
      await page.locator(`#ex-map .ex-label[data-zone="${view.zone}"]`).click();
      const after = await shown(page);
      assert.doesNotMatch(after.msg, /is not/);
      assert.ok(after.hash.startsWith(`#explore?zone=${view.zone}&start=`), after.hash);
      assert.match(after.hash, /&start=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  });
}

test("an interval older than the published window keeps its address and says it has aged out", async () => {
  const hash = "#explore?zone=SE3&start=2026-10-17T18:45Z";
  const { page, errors, close } = await at(hash, { route: routeData({ summary: (s) => { s.collecting_since = "2026-10-01T00:00:00Z"; } }) });
  try {
    const view = await shown(page);
    assert.equal(view.hash, hash);
    assert.equal(view.when, "SE3 · 17 Oct 2026, 18:45–19:00 UTC");
    assert.match(view.msg, /^This interval is older than the 7 days the public files keep\. They start at 17 Oct, 19:00 UTC\. The link still names this zone and interval/);
    assert.equal(view.cards.length, 0);
    assert.equal(view.csv, false);
    assert.equal(view.copy, true, "the link stays meaningful and can be shared");
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

// A late change to an interval the zone file has already dropped stays in the revision log
// (it keeps changes made in the last 7 days).
test("an aged-out interval with logged changes shows exactly those changes, and nothing from other intervals", async () => {
  const hash = "#explore?zone=SE3&start=2026-10-17T18:45Z";
  const late = (source, old, nu, firstAt, revisedAt, interval = "2026-10-17T18:45:00Z", zone = "SE3") => ({
    source, data: "imbalance", zone, interval_start: interval, interval_minutes: 15, field: "imbalance_price_eur",
    unit: "EUR/MWh", old, new: nu, first_published_at: firstAt, revised_at: revisedAt, kind: "changed"
  });
  const route = routeData({
    summary: (s) => { s.collecting_since = "2026-10-01T00:00:00Z"; },
    revisions: (r) => {
      r.revisions.push(
        late("esett", 61.2, 64.8, "2026-10-17T20:05:00Z", "2026-10-24T18:10:00Z"),
        late("esett", 64.8, 66.0, "2026-10-17T20:05:00Z", "2026-10-24T18:40:00Z"),
        // Neighbours that must not stand in: the next quarter-hour, the same time in another zone, and a 60-minute row.
        late("entsoe", 10, 11, "2026-10-17T20:05:00Z", "2026-10-24T18:20:00Z", "2026-10-17T19:00:00Z"),
        late("entsoe", 20, 21, "2026-10-17T20:05:00Z", "2026-10-24T18:20:00Z", "2026-10-17T18:45:00Z", "SE4"),
        Object.assign(late("entsoe", 30, 31, "2026-10-17T20:05:00Z", "2026-10-24T18:20:00Z"), { interval_minutes: 60 })
      );
      r.kept.imbalance += 5; r.kept.imbalance_total += 5;
    }
  });
  const { page, errors, close } = await at(hash, { route });
  try {
    const view = await shown(page);
    assert.equal(view.hash, hash);
    assert.equal(view.when, "SE3 · 17 Oct 2026, 18:45–19:00 UTC");
    assert.match(view.msg, /^This interval is older than the 7 days the zone files keep, so its latest values are not shown\. The revision log still holds 2 changes NBW observed to it in the last 7 days, from eSett\./);
    assert.equal(view.cards.length, 1, "only the source with logged changes for this exact interval");
    assert.match(view.cards[0], /^eSett\s+Older than 7 days\s+Latest value\s+—/);
    assert.match(view.cards[0], /First observed by NBW\s+61\.20 at 17 Oct, 20:05 UTC/);
    assert.match(view.cards[0], /24 Oct, 18:10 UTC\s*61\.20 → 64\.80/);
    assert.match(view.cards[0], /24 Oct, 18:40 UTC\s*64\.80 → 66\.00/);
    assert.doesNotMatch(view.cards.join(" "), /10\.00|20\.00|30\.00|31\.00/);
    assert.equal(view.csv, true);
    const csv = await csvOf(page);
    const rows = csv.text.trim().split(/\r?\n/);
    assert.equal(rows.length, 5, csv.text);
    assert.ok(rows.slice(1).every((r) => r.startsWith("SE3,2026-10-17T18:45:00Z,2026-10-17T19:00:00Z,eSett,")), csv.text);
    assert.match(rows[1], /,Latest value,,,Not in the public files,/);
    assert.match(rows[2], /,First observed value,61\.2,EUR\/MWh,,2026-10-17T20:05:00Z,First observed by NBW,/);
    assert.match(rows[4], /,Changed,66,EUR\/MWh,Changed,2026-10-24T18:40:00Z,Change observed by NBW,From 64\.80/);
    assert.equal(await page.locator("#ex-strip-box").evaluate((e) => e.classList.contains("off")), true, "no chart without values");
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test("a zone panel opened over an explorer link gives the link back when it closes", async () => {
  const { page, errors, close } = await at(SE3_1545);
  try {
    await shown(page);
    await page.locator("#board tbody tr").first().locator("td").first().click();
    await page.locator("#zd[open]").waitFor();
    assert.match(await page.evaluate(() => location.hash), /^#zone=[A-Z0-9]+$/);
    await page.keyboard.press("Escape");
    await page.locator("#zd[open]").waitFor({ state: "detached" });
    // The dialog loses [open] at once; its close event, which restores the address, comes after.
    await page.waitForFunction((h) => location.hash === h, SE3_1545).catch(() => {});
    assert.equal(await page.evaluate(() => location.hash), SE3_1545);
    assert.equal(await page.locator("#ex-when").innerText(), "SE3 · 24 Oct 2026, 15:45–16:00 UTC");
    // The panel's own explorer link wins over the address it replaced.
    await page.locator("#board tbody tr").first().locator("td").first().click();
    await page.locator("#zd[open]").waitFor();
    const zone = (await page.evaluate(() => location.hash)).slice("#zone=".length);
    const target = await page.locator("#zd-explore").getAttribute("href");
    assert.ok(target.startsWith(`#explore?zone=${zone}&start=`), target);
    await page.locator("#zd-explore").click();
    await page.locator("#zd[open]").waitFor({ state: "detached" });
    await page.waitForFunction((z) => document.querySelector("#ex-when").innerText.startsWith(z + " ·"), zone);
    assert.equal(await page.evaluate(() => location.hash), target);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test("intervals before collection, newer than the data, or not yet over are named as such", async () => {
  for (const [hash, says, clock] of [
    ["#explore?zone=SE3&start=2026-10-20T12:00Z", /^Collection started on 21 Oct 2026, after this interval ended\. NBW has no observations for it\./],
    ["#explore?zone=SE3&start=2026-10-24T19:00Z", /^This interval is newer than the published data \(as of 24 Oct, 19:00 UTC\)\./],
    ["#explore?zone=SE3&start=2026-10-24T19:00Z", /^This interval has not ended yet, so no imbalance price exists for it\./, new Date("2026-10-24T19:05:00Z")]
  ]) {
    const { page, errors, close } = await at(hash, { clock });
    try {
      const view = await shown(page);
      assert.match(view.msg, says, hash);
      assert.equal(view.hash, hash);
      assert.equal(view.cards.length, 0);
      assert.deepEqual(errors, []);
    } finally {
      await close();
    }
  }
});

test("local time carries its offset, and a wall-clock time that happens twice when the clocks go back says so", async () => {
  for (const [hash, local, twice] of [
    ["#explore?zone=SE3&start=2026-10-25T00:15Z", "Swedish time: 25 Oct 2026, 02:15–02:30 CEST (UTC+02:00)", true],
    ["#explore?zone=SE3&start=2026-10-25T01:15Z", "Swedish time: 25 Oct 2026, 02:15–02:30 CET (UTC+01:00)", true],
    ["#explore?zone=SE3&start=2026-10-25T00:45Z", "Swedish time: 25 Oct 2026, 02:45 CEST (UTC+02:00) – 02:00 CET (UTC+01:00)", true],
    ["#explore?zone=FI&start=2026-10-25T00:15Z", "Finnish time: 25 Oct 2026, 03:15–03:30 EEST (UTC+03:00)", true],
    ["#explore?zone=DK1&start=2026-10-25T02:15Z", "Danish time: 25 Oct 2026, 03:15–03:30 CET (UTC+01:00)", false],
    ["#explore?zone=NO2&start=2027-03-28T00:45Z", "Norwegian time: 28 Mar 2027, 01:45 CET (UTC+01:00) – 03:00 CEST (UTC+02:00)", false]
  ]) {
    const { page, close } = await at(hash);
    try {
      const view = await shown(page);
      assert.ok(view.local.startsWith(local), `${hash}: ${view.local}`);
      assert.equal(/happens twice that night/.test(view.local), twice, hash);
      assert.equal(view.hash, hash, "the UTC interval is kept as asked");
    } finally {
      await close();
    }
  }
});

test("a 0.00 price, a missing value, a withdrawn price and a value not yet observed are told apart", async () => {
  const route = routeData({
    zone: (z) => {
      z.series.esett[660] = null;            // 16:00Z: no eSett value, ENTSO-E has one
      z.series.esett[658] = null;            // 15:30Z: withdrawn, see the log below
      z.series.entsoe[666] = 0;               // 17:30Z: both sources at 0.00
      z.series.esett[666] = 0;
    },
    revisions: (r) => {
      r.revisions.unshift({ source: "esett", data: "imbalance", zone: "SE3", interval_start: "2026-10-24T15:30:00Z", interval_minutes: 15,
        field: "imbalance_price_eur", unit: "EUR/MWh", old: 118.4, new: null, first_published_at: "2026-10-24T16:45:00Z",
        revised_at: "2026-10-24T18:45:00Z", kind: "withdrawn", withdrawal: "removed" });
    }
  });
  const card = async (page, hash, source) => {
    await page.evaluate((h) => { location.hash = h; }, hash);
    const v = await view(page, hash.slice(-6, -1));
    return v.cards.find((c) => c.startsWith(source)) || "";
  };
  const { page, errors, close } = await at(SE3_1545, { route });
  try {
    await shown(page);
    // Each card reads: source, status, the latest value, then why.
    const zeroAlone = await card(page, "#explore?zone=SE3&start=2026-10-24T17:15Z", "eSett");
    assert.match(zeroAlone, /^eSett\s+0\.00 as published\s+Latest value\s+0\.00 EUR\/MWh\s+ENTSO-E shows 46\.80\. The data cannot tell a real 0\.00 price from a placeholder\./);
    const zeroBoth = await card(page, "#explore?zone=SE3&start=2026-10-24T17:30Z", "eSett");
    assert.match(zeroBoth, /^eSett\s+0\.00 as published\s+Latest value\s+0\.00 EUR\/MWh\s+The same 0\.00 as ENTSO-E\./);
    const missing = await card(page, "#explore?zone=SE3&start=2026-10-24T16:00Z", "eSett");
    assert.match(missing, /^eSett\s+No value, cause not recorded\s+Latest value\s+—\s+The public files cannot tell whether eSett did not publish this interval, published it without a price, or the collector missed it\./);
    const withdrawn = await card(page, "#explore?zone=SE3&start=2026-10-24T15:30Z", "eSett");
    assert.match(withdrawn, /^eSett\s+Withdrawn: row removed\s+Latest value\s+—/);
    assert.match(withdrawn, /First observed by NBW\s+118\.40 at 24 Oct, 16:45 UTC/);
    assert.match(withdrawn, /Observed afterwards\s+24 Oct, 18:45 UTC\s+118\.40 → withdrawn \(row removed\)\s+Withdrawn/);
    const notYet = await card(page, "#explore?zone=SE3&start=2026-10-24T18:30Z", "eSett");
    assert.match(notYet, /^eSett\s+Not observed yet\s+Latest value\s+—\s+The newest eSett value in the file is for 24 Oct, 18:15 UTC\./);
    const price = await card(page, "#explore?zone=SE3&start=2026-10-24T18:30Z", "ENTSO-E");
    assert.match(price, /^ENTSO-E\s+Price\s+Latest value\s+42\.60 EUR\/MWh/);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test("the CSV holds exactly the displayed slice, with source, times, units and status", async () => {
  const { page, errors, close } = await at(SE3_1545);
  try {
    await shown(page);
    const { name, text } = await csvOf(page);
    assert.equal(name, "nbw-SE3-2026-10-24T1545Z.csv");
    const head = "SE3,2026-10-24T15:45:00Z,2026-10-24T16:00:00Z";
    assert.equal(text, [
      "Zone,Interval start (UTC),Interval end (UTC),Source,Row,Value,Unit,Status,Time (UTC),Time meaning,Note",
      `${head},eSett,Latest value,120,EUR/MWh,Price,2026-10-24T19:00:00Z,Data file generated,`,
      `${head},eSett,First observed value,98.5,EUR/MWh,,2026-10-24T17:45:00Z,First observed by NBW,Source publication time is not in the public files`,
      `${head},eSett,Changed,120,EUR/MWh,Changed,,,Changed after first observation; the time of the change is not in the public files`,
      `${head},ENTSO-E,Latest value,120,EUR/MWh,Price,2026-10-24T19:00:00Z,Data file generated,`,
      `${head},ENTSO-E,First observed value,98.5,EUR/MWh,,2026-10-24T17:20:00Z,First observed by NBW,Source publication time is not in the public files`,
      `${head},ENTSO-E,Changed,120,EUR/MWh,Changed,,,Changed after first observation; the time of the change is not in the public files`,
      ""
    ].join("\n"));
    // Times in the file are UTC whatever the page shows.
    await page.locator('.tz button[data-tz="Europe/Stockholm"]').click();
    assert.equal((await csvOf(page)).text, text);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test("the CSV of a withdrawn and a not-yet-observed value keeps them apart", async () => {
  const route = routeData({
    zone: (z) => { z.series.esett[658] = null; },
    revisions: (r) => {
      r.revisions.unshift({ source: "esett", data: "imbalance", zone: "SE3", interval_start: "2026-10-24T15:30:00Z", interval_minutes: 15,
        field: "imbalance_price_eur", unit: "EUR/MWh", old: 118.4, new: null, first_published_at: "2026-10-24T16:45:00Z",
        revised_at: "2026-10-24T18:45:00Z", kind: "withdrawn", withdrawal: "blanked" });
    }
  });
  const { page, errors, close } = await at("#explore?zone=SE3&start=2026-10-24T15:30Z", { route });
  try {
    await shown(page);
    const rows = (await csvOf(page)).text.trim().split("\n").filter((l) => /,eSett,/.test(l)).map((l) => l.split(",").slice(3).join(","));
    assert.deepEqual(rows, [
      "eSett,Latest value,,,Withdrawn: price blanked,2026-10-24T19:00:00Z,Data file generated,",
      "eSett,First observed value,118.4,EUR/MWh,,2026-10-24T16:45:00Z,First observed by NBW,Source publication time is not in the public files",
      "eSett,Withdrawn,,,Withdrawn: price blanked,2026-10-24T18:45:00Z,Change observed by NBW,From 118.40"
    ]);
    await page.evaluate(() => { location.hash = "#explore?zone=SE3&start=2026-10-24T18:30Z"; });
    await view(page, "18:30");
    const later = (await csvOf(page)).text.trim().split("\n").filter((l) => /,eSett,Latest/.test(l))[0];
    assert.equal(later, "SE3,2026-10-24T18:30:00Z,2026-10-24T18:45:00Z,eSett,Latest value,,,Not observed yet,2026-10-24T19:00:00Z,Data file generated,Newest value in the file is for the interval starting 2026-10-24T18:15:00Z");
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test("a revision log row and the zone chart open the explorer at that exact interval", async () => {
  const { page, errors, close } = await at("");
  try {
    await page.locator("#rev-table tbody tr").first().waitFor();
    const link = page.locator('#rev-table a[href^="#explore"]').first();
    assert.equal(await link.getAttribute("href"), "#explore?zone=FI&start=2026-10-24T16:45Z");
    await link.click();
    await page.waitForFunction(() => /^FI /.test(document.querySelector("#ex-when").innerText));
    let got = await view(page, "16:45");
    assert.equal(got.hash, "#explore?zone=FI&start=2026-10-24T16:45Z");
    assert.equal(got.when, "FI · 24 Oct 2026, 16:45–17:00 UTC");
    assert.equal(got.local, "Finnish time: 24 Oct 2026, 19:45–20:00 EEST (UTC+03:00)");
    // Reserve rows are hourly products the zone files do not hold: no link.
    assert.equal(await page.locator("#rev-table tbody tr").filter({ hasText: "FCR" }).locator("a").count(), 0);
    // The zone panel: a click on the chart opens the interval under the pointer.
    await page.locator("tr.zd-row[data-zone=SE3]").click();
    const hit = page.locator("#zd-chart .zd-hit");
    await hit.waitFor();
    const box = await hit.boundingBox();
    await page.mouse.move(box.x + box.width - 2, box.y + 20);
    assert.match(await page.locator("#zd-explore").innerText(), /^Compare sources at 24 Oct, 18:30 UTC$/);
    await page.mouse.click(box.x + box.width - 2, box.y + 20);
    await page.waitForFunction(() => /^SE3 /.test(document.querySelector("#ex-when").innerText));
    assert.equal(await page.locator("#zd").evaluate((d) => d.open), false);
    got = await view(page, "18:30");
    assert.equal(got.hash, "#explore?zone=SE3&start=2026-10-24T18:30Z");
    assert.deepEqual(got.on, ["SE3"]);
    assert.deepEqual(errors.filter((e) => !/zone data/.test(e)), []);
  } finally {
    await close();
  }
});

test("the map shades each zone by its eSett price at the chosen interval and names it on hover", async () => {
  const { page, errors, close } = await at(SE3_1545);
  try {
    await shown(page);
    // The fixture has only SE3's file: SE3 is shaded and labelled, the rest say no value.
    await page.waitForFunction(() => [...document.querySelectorAll("#ex-map .ex-zone")].every((z) => z.dataset.bin !== "wait"));
    const zones = await page.locator("#ex-map .ex-zone").evaluateAll((z) => Object.fromEntries(z.map((e) => [e.dataset.zone, e.dataset.bin])));
    assert.equal(zones.SE3, "b3", "120.00 is in the 100–200 step");
    assert.deepEqual(Object.entries(zones).filter(([z]) => z !== "SE3").map(([, b]) => b), Array(11).fill("none"));
    assert.equal(await page.locator('#ex-map .ex-label[data-zone="SE3"] .ex-val').textContent(), "120.00");
    assert.equal(await page.locator('#ex-map .ex-label[data-zone="NO1"] .ex-val').textContent(), "—");
    assert.equal(await page.locator("#ex-legend-when").innerText(), "at 24 Oct 2026, 15:45–16:00 UTC");
    // The selected zone is drawn last, so its outline is never covered by a neighbour.
    assert.equal(await page.locator("#ex-map .ex-zones .ex-zone").last().getAttribute("data-zone"), "SE3");
    // Hover names the zone and gives every source's value; the static titles are gone so
    // only one tooltip shows.
    assert.equal(await page.locator("#ex-map title").count(), 0);
    await page.locator('#ex-map .ex-label[data-zone="SE3"]').hover();
    const tip = await page.locator("#tooltip").innerText();
    assert.match(tip, /^SE3 · Sweden, Stockholm\s+eSett\s+120\.00\s+ENTSO-E\s+120\.00\s+EUR\/MWh · shown below$/);
    await page.locator('#ex-map .ex-label[data-zone="FI"]').hover();
    assert.match(await page.locator("#tooltip").innerText(), /^FI · Finland\s+Data not available right now$/);
    // A click anywhere on a zone's shape, not only its label, selects it: find a point the
    // SE1 outline really covers on screen and click there.
    const spot = await page.evaluate(() => {
      const path = document.querySelector('#ex-map .ex-zone[data-zone="SE1"]'), svg = path.ownerSVGElement;
      const b = path.getBBox(), m = path.getScreenCTM(), pt = svg.createSVGPoint();
      for (let fy = 0.2; fy < 0.9; fy += 0.05) {
        for (let fx = 0.2; fx < 0.9; fx += 0.05) {
          pt.x = b.x + b.width * fx; pt.y = b.y + b.height * fy;
          if (!path.isPointInFill(pt)) continue;
          const s = pt.matrixTransform(m);
          if (document.elementFromPoint(s.x, s.y) === path) return { x: s.x, y: s.y };
        }
      }
      return null;
    });
    assert.ok(spot, "no clickable point inside SE1");
    await page.mouse.click(spot.x, spot.y);
    await page.waitForFunction(() => /zone=SE1&start=2026-10-24T15:45Z/.test(location.hash));
    assert.equal(await page.locator("#ex-zone").inputValue(), "SE1");
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test("the map's price steps start at 25, 50, 100 and 200 EUR/MWh, negative prices in the lowest", async () => {
  const at1545 = (v) => (z) => { z.series.esett[659] = v; };
  const route = routeData({ zones: {
    FI: at1545(-5), SE4: at1545(24.99), NO1: at1545(25), NO2: at1545(50), NO3: at1545(99.99), NO4: at1545(100),
    NO5: at1545(200), DK1: at1545(null)
  } });
  const { page, errors, close } = await at(SE3_1545, { route });
  try {
    await shown(page);
    await page.waitForFunction(() => [...document.querySelectorAll("#ex-map .ex-zone")].every((z) => z.dataset.bin !== "wait"));
    const bins = await page.locator("#ex-map .ex-zone").evaluateAll((z) => Object.fromEntries(z.map((e) => [e.dataset.zone, e.dataset.bin])));
    assert.deepEqual({ FI: bins.FI, SE4: bins.SE4, NO1: bins.NO1, NO2: bins.NO2, NO3: bins.NO3, NO4: bins.NO4, NO5: bins.NO5, DK1: bins.DK1, SE3: bins.SE3 },
      { FI: "b0", SE4: "b0", NO1: "b1", NO2: "b2", NO3: "b2", NO4: "b3", NO5: "b4", DK1: "none", SE3: "b3" });
    assert.equal(await page.locator('#ex-map .ex-label[data-zone="FI"] .ex-val').textContent(), "-5.00");
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test("with no valid interval the map waits and its tooltip says no interval is chosen", async () => {
  const { page, errors, close } = await at("#explore?zone=SE3&start=bad");
  try {
    await shown(page);
    await page.waitForTimeout(300);
    const bins = await page.locator("#ex-map .ex-zone").evaluateAll((z) => [...new Set(z.map((e) => e.dataset.bin))]);
    assert.deepEqual(bins, ["wait"]);
    await page.locator('#ex-map .ex-label[data-zone="SE3"]').hover();
    assert.match(await page.locator("#tooltip").innerText(), /^SE3 · Sweden, Stockholm\s+No interval chosen$/);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test("after the window is resized, a click on the context strip still picks the column under the pointer", async () => {
  const { page, errors, close } = await at(SE3_1545);
  try {
    await shown(page);
    await page.setViewportSize({ width: 900, height: 900 });
    await page.waitForTimeout(400);
    await page.locator("#ex-strip").scrollIntoViewIfNeeded();
    const band = await page.locator("#ex-strip .ex-strip-on").boundingBox();
    const hit = await page.locator("#ex-strip .ex-strip-hit").boundingBox();
    // Two columns to the left of the highlighted one.
    await page.mouse.click(band.x - band.width * 1.5, hit.y + 10);
    const got = await view(page, "15:15");
    assert.equal(got.hash, "#explore?zone=SE3&start=2026-10-24T15:15Z");
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test("the context strip shows the hours around the interval, and a click there moves to another interval", async () => {
  const { page, errors, close } = await at(SE3_1545);
  try {
    await shown(page);
    assert.match(await page.locator("#ex-strip svg").getAttribute("aria-label"), /three hours either side/);
    assert.deepEqual(await page.locator("#ex-strip-legend span").allInnerTexts(), ["eSett", "ENTSO-E"]);
    await page.locator("#ex-strip").scrollIntoViewIfNeeded();
    const band = await page.locator("#ex-strip .ex-strip-on").boundingBox();
    const hit = await page.locator("#ex-strip .ex-strip-hit").boundingBox();
    // One column to the right of the highlighted one is the next quarter-hour.
    await page.mouse.move(band.x + band.width * 1.5, hit.y + 10);
    assert.match(await page.locator("#tooltip").innerText(), /16:00–16:15[\s\S]*Click to show this interval/);
    await page.mouse.click(band.x + band.width * 1.5, hit.y + 10);
    const got = await view(page, "16:00");
    assert.equal(got.hash, "#explore?zone=SE3&start=2026-10-24T16:00Z");
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test("without JavaScript the explorer's heading, text and zone map stay readable", async () => {
  const { page, close } = await at("#explore?zone=SE3&start=2026-10-24T15:45Z", { javaScriptEnabled: false });
  try {
    assert.ok(await page.locator("#explore-h").isVisible());
    assert.match(await page.locator("#explore .section-head p").innerText(), /every later change/);
    assert.ok(await page.locator("#ex-map").isVisible());
    assert.equal(await page.locator("#ex-map .ex-zone").count(), 12);
    assert.deepEqual((await page.locator("#ex-map .ex-code").allTextContents()).sort(),
      ["DK1", "DK2", "FI", "NO1", "NO2", "NO3", "NO4", "NO5", "SE1", "SE2", "SE3", "SE4"]);
    // Each zone names itself on hover without the script, through its title.
    assert.equal(await page.locator('#ex-map .ex-zone[data-zone="SE3"] title').textContent(), "SE3 · Sweden, Stockholm");
    assert.match(await page.locator(".ex-map-card figcaption").innerText(), /approximate[\s\S]*entsoe-py/);
    assert.equal(await page.locator(".ex-legend").isVisible(), false, "the price legend needs the data");
    assert.equal(await page.locator(".ex-main").isVisible(), false);
  } finally {
    await close();
  }
});

test("on a phone the map, the controls and the source cards fit without sideways scrolling", async () => {
  const { page, errors, close } = await at(SE3_1545, { contextOptions: { viewport: { width: 375, height: 800 } } });
  try {
    await shown(page);
    const r = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth, inside = (e) => { const b = e.getBoundingClientRect(); return b.left >= -0.5 && b.right <= vw + 0.5; };
      return {
        sideways: document.documentElement.scrollWidth - vw,
        all: [...document.querySelectorAll("#ex-map, .ex-controls label, .ex-src, #ex-strip svg, #ex-copy, #ex-csv")].every(inside),
        stacked: new Set([...document.querySelectorAll(".ex-src")].map((e) => Math.round(e.getBoundingClientRect().left))).size
      };
    });
    assert.equal(r.sideways, 0);
    assert.ok(r.all, "something in the explorer is off screen");
    assert.equal(r.stacked, 1, "the source cards stack on a phone");
    // A tap on the map works like a click.
    await page.locator('#ex-map .ex-label[data-zone="SE4"]').tap().catch(() => page.locator('#ex-map .ex-label[data-zone="SE4"]').click());
    await page.waitForFunction(() => /zone=SE4/.test(location.hash));
    assert.deepEqual(errors.filter((e) => !/zone data/.test(e)), []);
  } finally {
    await close();
  }
});
