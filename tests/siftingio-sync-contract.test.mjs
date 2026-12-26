import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const syncSource = readFileSync(new URL("../supabase/functions/zentrix-price-sync/index.ts", import.meta.url), "utf8");
const routerSource = readFileSync(new URL("../provider-router.js", import.meta.url), "utf8");

test("SiftingIO descending history is limited to Forex and commodities", () => {
  assert.match(syncSource, /const descending = spec\.path === "forex" \|\| spec\.path === "commodities";/);
  assert.match(syncSource, /if \(descending\) url\.searchParams\.set\("order", "desc"\);/);
  assert.equal(syncSource.split('url.searchParams.set("order", "desc");').length - 1, 1);
});

test("SiftingIO ascending-only stock and crypto endpoints request a large recent-window page", () => {
  assert.match(syncSource, /const lookbackMs = Math\.max\(frame\.ms \* frame\.size \* 2,/);
  assert.match(syncSource, /if \(descending\) url\.searchParams\.set\("order", "desc"\);/);
});

test("provider routing keeps Binance primary for BTC and ETH and SiftingIO as explicit fallback", () => {
  assert.match(routerSource, /primaryProvider:"Binance",fallbackProvider:"SiftingIO"/);
  assert.match(routerSource, /browserDirectRest:true,browserDirectWs:true/);
  assert.match(routerSource, /quoteBasis:"USDT spot proxy"/);
});

test("legacy providers are not referenced by the active provider router or price sync", () => {
  assert.doesNotMatch(routerSource + syncSource, /fastFOREX|FastForex|Twelve Data|twelvedata/i);
});
  assert.match(syncSource, /const pageLimit = descending \\? Math\\.min\\(frame\\.size, 2000\\) : spec\\.path === "stocks" \\? 1000 : 2000;/);
  assert.match(syncSource, /url\\.searchParams\\.set\\("limit", String\\(pageLimit\\)\\);/);
  assert.match(syncSource, /const minimumLookbackMs = spec\\.path === "stocks" \\? 2 \\* 86_400_000 : descending \\? 7 \\* 86_400_000 : 0;/);
