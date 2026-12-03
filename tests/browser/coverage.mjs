// Adds up the app.js coverage that the browser tests recorded (NBW_COVERAGE=<folder>) and fails
// when it falls below the floor in coverage-floor.json, so new code arrives with tests.
// Usage: node tests/browser/coverage.mjs <folder>        check against the floor
//        node tests/browser/coverage.mjs <folder> --list  also list the functions no test runs
// The measure is the share of app.js's non-blank characters, outside comments, that ran in at
// least one test, from Chromium's block coverage. Raise the floor when coverage rises; lower it
// only with a reason in the commit.
import { readFileSync, readdirSync } from "node:fs";

const [dir, flag] = process.argv.slice(2);
if (!dir) { console.error("usage: node tests/browser/coverage.mjs <folder> [--list]"); process.exit(2); }
const source = readFileSync(new URL("../../site/app.js", import.meta.url), "utf8");
const { floor } = JSON.parse(readFileSync(new URL("coverage-floor.json", import.meta.url), "utf8"));

// Characters that count: not whitespace, and not inside a comment.
const counts = new Uint8Array(source.length);
for (let i = 0; i < source.length; i++) counts[i] = /\s/.test(source[i]) ? 0 : 1;
for (const m of source.matchAll(/\/\*[\s\S]*?\*\/|(^|[^:"'\\])\/\/[^\n]*/g)) {
  const start = m.index + (m[1] ? m[1].length : 0);
  counts.fill(0, start, m.index + m[0].length);
}

// A character ran when the innermost coverage range around it has a count above zero. V8 lists
// a function's ranges outermost first, and functions in the order the script defines them,
// so applying them in order leaves the innermost count on each character.
const ran = new Uint8Array(source.length);
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
if (!files.length) { console.error(`no coverage files in ${dir}; run the browser tests with NBW_COVERAGE=${dir}`); process.exit(2); }
const called = new Map();
for (const f of files) {
  for (const functions of JSON.parse(readFileSync(`${dir}/${f}`, "utf8"))) {
    const run = new Uint8Array(source.length);
    for (const fn of functions) {
      for (const r of fn.ranges) run.fill(r.count > 0 ? 1 : 0, r.startOffset, Math.min(r.endOffset, source.length));
      const key = fn.ranges[0].startOffset;
      called.set(key, (called.get(key) || 0) + fn.ranges[0].count);
      if (!called.has(key + ":name")) called.set(key + ":name", fn.functionName);
    }
    for (let i = 0; i < run.length; i++) if (run[i]) ran[i] = 1;
  }
}

let total = 0, covered = 0;
for (let i = 0; i < source.length; i++) if (counts[i]) { total++; if (ran[i]) covered++; }
const pct = (100 * covered) / total;
console.log(`app.js: ${pct.toFixed(1)}% of code ran in the browser tests (${files.length} pages; floor ${floor}%)`);

if (flag === "--list") {
  const line = (offset) => source.slice(0, offset).split("\n").length;
  for (const [key, n] of called) {
    if (typeof key === "number" && n === 0) console.log(`  never run: ${called.get(key + ":name") || "(anonymous)"} at app.js:${line(key)}`);
  }
}
if (pct < floor) {
  console.error(`::error::app.js coverage ${pct.toFixed(1)}% is below the floor of ${floor}%. Add browser tests for the new code.`);
  process.exit(1);
}
