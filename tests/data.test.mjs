import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { onRequestGet } from "../functions/data/[name].js";

const BASE = "https://raw.example/data";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// The upstream URL carries the number of the current five-minute window.
function assertUpstream(url, name) {
  const [path, query] = url.split("?v=");
  assert.equal(path, `${BASE}/${name}`);
  assert.ok(Math.abs(Number(query) - Math.floor(Date.now() / 300000)) <= 1, url);
}

function get(name, env) {
  const request = new Request(`https://nbw.example.pages.dev/data/${name}`);
  return onRequestGet({ request, env, params: { name } });
}

test("serves a valid file from the data branch with a cache header", async () => {
  globalThis.fetch = async (url) => {
    assertUpstream(url, "summary.json");
    return new Response(JSON.stringify({ schema: 1, groups: [] }));
  };
  const res = await get("summary.json", { DATA_BASE_URL: BASE });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control"), /max-age=300/);
  assert.equal(res.headers.get("x-robots-tag"), "noindex");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
  assert.equal((await res.json()).schema, 1);
});

test("unknown file names are 404 and never fetched", async () => {
  globalThis.fetch = async () => assert.fail("fetched");
  for (const name of ["secrets.json", "zone-XX.json", "zone-DK1.json.bak", "zone-../summary.json", "zone-NO6.json", "zone-DK1.json\n"]) {
    const res = await get(name, { DATA_BASE_URL: BASE });
    assert.equal(res.status, 404, name);
    assert.equal(res.headers.get("x-robots-tag"), "noindex");
  }
});

test("serves a zone detail file for each price zone", async () => {
  globalThis.fetch = async (url) => {
    assertUpstream(url, "zone-NO2.json");
    return new Response(JSON.stringify({ schema: 1, zone: "NO2" }));
  };
  const res = await get("zone-NO2.json", { DATA_BASE_URL: BASE });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).zone, "NO2");
});

test("bad upstream data is 502", async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ schema: 2 }));
  assert.equal((await get("revisions.json", { DATA_BASE_URL: BASE })).status, 502);
  globalThis.fetch = async () => new Response("not json");
  assert.equal((await get("revisions.json", { DATA_BASE_URL: BASE })).status, 502);
  globalThis.fetch = async () => new Response("gone", { status: 404 });
  assert.equal((await get("revisions.json", { DATA_BASE_URL: BASE })).status, 502);
});

test("without a data source it serves the static file", async () => {
  const env = { ASSETS: { fetch: async () => new Response("static") } };
  assert.equal(await (await get("summary.json", env)).text(), "static");
});

test("each five-minute window has its own upstream URL", async (t) => {
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    return new Response(JSON.stringify({ schema: 1 }));
  };
  t.mock.timers.enable({ apis: ["Date"], now: 600000 });
  for (const step of [0, 299999, 1]) {
    t.mock.timers.tick(step);
    await get("summary.json", { DATA_BASE_URL: BASE });
  }
  assert.deepEqual(urls, ["2", "2", "3"].map((v) => `${BASE}/summary.json?v=${v}`));
});

test("passes on which cache answered", async () => {
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ schema: 1 }), { headers: { "cf-cache-status": "HIT", "source-age": "12" } });
  const res = await get("summary.json", { DATA_BASE_URL: BASE });
  assert.equal(res.headers.get("x-nbw-cf-cache"), "HIT");
  assert.equal(res.headers.get("x-nbw-source-age"), "12");
});

test("retries a failed upstream request once, under a new URL", async () => {
  for (const first of [() => new Response("slow down", { status: 429 }), () => { throw new Error("reset"); }]) {
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(url);
      return urls.length === 1 ? first() : new Response(JSON.stringify({ schema: 1 }));
    };
    const res = await get("summary.json", { DATA_BASE_URL: BASE });
    assert.equal(res.status, 200);
    assert.equal(urls.length, 2);
    assert.equal(urls[1], `${urls[0]}&retry=1`);
  }
});

test("a second failure is 502 and says what upstream answered", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("slow down", { status: 429 });
  };
  let res = await get("summary.json", { DATA_BASE_URL: BASE });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("x-nbw-upstream-status"), "429");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(calls, 2);
  globalThis.fetch = async () => {
    throw new Error("reset");
  };
  res = await get("summary.json", { DATA_BASE_URL: BASE });
  assert.equal(res.headers.get("x-nbw-upstream-status"), "network-error");
});
