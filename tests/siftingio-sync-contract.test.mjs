import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const syncSource = readFileSync(new URL("../supabase/functions/zentrix-price-sync/index.ts", import.meta.url), "utf8");
const routerSource = readFileSync(new URL("../provider-router.js", import.meta.url), "utf8");
const analyzeSource = readFileSync(new URL("../supabase/functions/zentrix-analyze/index.ts", import.meta.url), "utf8");

test("SiftingIO descending history is limited to Forex and commodities", () => {
  assert.ok(syncSource.includes('const descending = spec.path === "forex" || spec.path === "commodities";'));
  assert.ok(syncSource.includes('if (descending) url.searchParams.set("order", "desc");'));
  assert.equal(syncSource.split('url.searchParams.set("order", "desc");').length - 1, 1);
});

test("SiftingIO applies documented per-market page limits and bounded recent windows", () => {
  assert.ok(syncSource.includes('const pageLimit = descending ? Math.min(frame.size, 2000) : spec.path === "stocks" ? 1000 : 2000;'));
  assert.ok(syncSource.includes('url.searchParams.set("limit", String(pageLimit));'));
  assert.ok(syncSource.includes('const minimumLookbackMs = spec.path === "stocks" ? 2 * 86_400_000 : descending ? 7 * 86_400_000 : 0;'));
  assert.ok(syncSource.includes('const lookbackMs = Math.max(frame.ms * frame.size * 2, minimumLookbackMs);'));
});

test("provider routing keeps Binance primary for BTC and ETH and SiftingIO as explicit fallback", () => {
  assert.ok(routerSource.includes('primaryProvider:"Binance",fallbackProvider:"SiftingIO"'));
  assert.ok(routerSource.includes('browserDirectRest:true,browserDirectWs:true'));
  assert.ok(routerSource.includes('quoteBasis:"USDT spot proxy"'));
});

test("legacy providers are not referenced by the active provider router or price sync", () => {
  assert.doesNotMatch(routerSource + syncSource, /fastFOREX|FastForex|Twelve Data|twelvedata/i);
});

test("SiftingIO stock 4h candles are grouped from regular-session starts", () => {
  assert.ok(syncSource.includes('function aggregate4h(hourBars: any[], now: number, assetClass = "")'));
  assert.ok(syncSource.includes('if (assetClass === "stocks")'));
  assert.ok(syncSource.includes('bar.openTime !== current[current.length-1].openTime + 3_600_000'));
  assert.ok(syncSource.includes('aggregate4h(normalized,Date.now(),spec.assetClass)'));
});

test("SiftingIO crypto fallback cannot replace a failed Binance feed with stale candles", () => {
  const appSource = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.ok(appSource.includes('if(!activeSnapshot.isFresh)throw new Error("SiftingIO crypto fallback candles are stale; refusing to present them as current market data.")'));
});


test("live analysis consumes provider tick activity without misrepresenting it as traded volume", () => {
  assert.ok(analyzeSource.includes('tick_volume,quality_status'));
  assert.ok(analyzeSource.includes('volume: num(r.tick_volume)'));
  assert.ok(analyzeSource.includes('provider_tick_volume_proxy'));
  assert.ok(analyzeSource.includes('Verified traded volume, bid/ask delta and order-book data are unavailable'));
});


test("live structural FVG/OB filters require displacement, ATR normalization and untouched zones", () => {
  assert.ok(analyzeSource.includes('const candidateAtr = candidateRanges.length'));
  assert.ok(analyzeSource.includes('gapSize >= candidateAtr * 0.15'));
  assert.ok(analyzeSource.includes('middle.close > middle.open && displacement'));
  assert.ok(analyzeSource.includes('middle.close < middle.open && displacement'));
  assert.ok(analyzeSource.includes('!touched && !fullyFilled'));
  assert.ok(analyzeSource.includes('breakBody >= atr14 * 0.9'));
  assert.ok(analyzeSource.includes('if (!invalidated && !retested) orderBlock'));
});


test("OpenRouter streaming retries low-credit requests with a compact budget", () => {
  const streamSource = analyzeSource.slice(analyzeSource.indexOf("async function streamOpenRouterResponse"), analyzeSource.indexOf("type Bar ="));
  assert.ok(streamSource.includes("Math.min(Math.max(256, maxTokens), 700)"));
  assert.ok(streamSource.includes("if (response.status === 402)"));
  assert.ok(streamSource.includes("requestStream(384)"));
  assert.ok(streamSource.includes('code: insufficientCredits ? "AI_CREDITS_INSUFFICIENT" : "AI_PROVIDER_REQUEST_FAILED"'));
});
