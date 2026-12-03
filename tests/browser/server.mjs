// A local stand-in for Cloudflare Pages for the browser tests: serves site/ with the headers
// from site/_headers (so the pages run under the real Content-Security-Policy), /data/* from
// the fixtures, and 404.html for anything unknown.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { parseHeaders } from "../headers.mjs";

const SITE = new URL("../../site/", import.meta.url);
const FIXTURES = new URL("../fixtures/data/", import.meta.url);
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".json": "application/json", ".svg": "image/svg+xml", ".txt": "text/plain", ".xml": "application/xml" };
const RULES = parseHeaders(readFileSync(new URL("_headers", SITE), "utf8"));

// Headers for a static file; /data/* stands in for a Pages Function, which _headers skips.
function staticHeaders(path) {
  if (path.startsWith("/data/")) return {};
  const out = {};
  for (const rule of RULES) {
    const match = rule.path.endsWith("*") ? path.startsWith(rule.path.slice(0, -1)) : path === rule.path;
    if (match) Object.assign(out, rule.headers);
  }
  return out;
}

export async function startServer() {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    const [base, rel] = path === "/" ? [SITE, "index.html"]
      : path.startsWith("/data/") ? [FIXTURES, path.slice(6)]
      : [SITE, path.slice(1)];
    const file = new URL(rel, base);
    try {
      // Serve nothing outside the folder: "/data//etc/passwd" would otherwise resolve to /etc/passwd.
      if (!file.href.startsWith(base.href)) throw new Error("outside the served folder");
      const body = await readFile(file);
      res.writeHead(200, { ...staticHeaders(path), "content-type": TYPES[extname(file.pathname)] || "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404, { ...staticHeaders(path), "content-type": TYPES[".html"] });
      res.end(await readFile(new URL("404.html", SITE)));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

// Opens a page and collects uncaught script errors and Content-Security-Policy violations;
// close() fails the test if the policy blocked anything the page tried to do. `storage` sets
// saved reader choices (localStorage, as JSON) before the page loads, and `clock` is a time
// (a Date) at which the page's clock starts, so a test can move it forward.
export async function openPage(browser, url, { javaScriptEnabled = true, route, contextOptions, storage, clock } = {}) {
  const context = await browser.newContext({ javaScriptEnabled, ...contextOptions });
  if (clock) await context.clock.install({ time: clock });
  if (storage) {
    await context.addInitScript((s) => { for (const [k, v] of Object.entries(s)) localStorage.setItem(k, JSON.stringify(v)); }, storage);
  }
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [], violations = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) violations.push(m.text()); });
  if (route) await page.route(route.match, route.handle);
  // With NBW_COVERAGE set to a folder, each page records which parts of app.js ran;
  // tests/browser/coverage.mjs adds them up and fails below the agreed floor.
  const coverage = process.env.NBW_COVERAGE && javaScriptEnabled;
  if (coverage) await page.coverage.startJSCoverage({ resetOnNavigation: false });
  await page.goto(url, { waitUntil: "load" });
  return {
    page, errors, context,
    close: async () => {
      if (coverage) {
        const runs = (await page.coverage.stopJSCoverage().catch(() => [])).filter((e) => new URL(e.url).pathname === "/app.js");
        mkdirSync(process.env.NBW_COVERAGE, { recursive: true });
        writeFileSync(`${process.env.NBW_COVERAGE}/${randomUUID()}.json`, JSON.stringify(runs.map((e) => e.functions)));
      }
      await context.close();
      if (violations.length) throw new Error("blocked by the Content-Security-Policy:\n" + violations.join("\n"));
    }
  };
}
