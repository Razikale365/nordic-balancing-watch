// Cloudflare Pages Function: GET /data/<file> — serves the collector's hourly files from the
// `data` branch, so new data needs no redeploy. Cached at the edge for five minutes: each
// five-minute window asks upstream under its own URL, so Cloudflare cannot reuse a copy from an
// older window (GitHub's own cache may still be up to five minutes old).
const FILES = new Set(["summary.json", "revisions.json"]);
// One 7-day detail file per price zone, for the zone panel.
const ZONE_FILE = /^zone-(DK[12]|FI|NO[1-5]|SE[1-4])\.json$/;
const TTL = 300;
// GitHub now and then fails a request that works a moment later.
const RETRY_DELAY_MS = 1000;
// Crawlers may fetch the files (search engines need them to render the page) but should not
// list them as search results of their own. Function responses do not get the headers in
// site/_headers, so the security headers are set here too.
const NOINDEX = {
  "x-robots-tag": "noindex",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'"
};

function json(body, status, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers, ...NOINDEX }
  });
}

// The upstream response, or null when the request itself failed.
async function fetchUpstream(url) {
  try {
    return await fetch(url, {
      cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": TTL, "300-599": 0 } }
    });
  } catch {
    return null;
  }
}

export async function onRequestGet({ request, env, params }) {
  const name = String(params.name || "");
  if (!FILES.has(name) && !ZONE_FILE.test(name)) {
    return json({ ok: false, error: "not found" }, 404);
  }
  // Without a data source (local dev), serve the static file from site/data.
  if (!env.DATA_BASE_URL) {
    return env.ASSETS.fetch(request);
  }

  // Cache only successful responses, so a missing branch or an upstream error is not pinned.
  const window = Math.floor(Date.now() / (TTL * 1000));
  const url = `${env.DATA_BASE_URL.replace(/\/$/, "")}/${name}?v=${window}`;
  let upstream = await fetchUpstream(url);
  if (!upstream?.ok) {
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    upstream = await fetchUpstream(`${url}&retry=1`);
  }
  if (!upstream?.ok) {
    // Says what upstream answered, so a failed check can tell the causes apart.
    const status = String(upstream?.status ?? "network-error");
    return json({ ok: false, error: "data unavailable" }, 502, { "x-nbw-upstream-status": status });
  }
  const text = await upstream.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ ok: false, error: "data unavailable" }, 502);
  }
  if (!body || body.schema !== 1) {
    return json({ ok: false, error: "data unavailable" }, 502);
  }
  // Which cache answered, and GitHub's cache age when the copy was fetched, for tracing a stale file.
  const trace = {};
  for (const [from, to] of [["cf-cache-status", "x-nbw-cf-cache"], ["source-age", "x-nbw-source-age"]]) {
    const value = upstream.headers.get(from);
    if (value) trace[to] = value;
  }
  return new Response(text, {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": `public, max-age=${TTL}`, ...trace, ...NOINDEX }
  });
}

export function onRequest() {
  return json({ ok: false, error: "method not allowed" }, 405);
}
