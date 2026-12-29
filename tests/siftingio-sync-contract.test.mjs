import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveProviderRoute } from "../provider-router.js";

const syncSource = readFileSync(new URL("../supabase/functions/zentrix-price-sync/index.ts", import.meta.url), "utf8");
const routerSource = readFileSync(new URL("../provider-router.js", import.meta.url), "utf8");
const analyzeSource = readFileSync(new URL("../supabase/functions/zentrix-analyze/index.ts", import.meta.url), "utf8");

test("SiftingIO 1m history covers the last trading session across weekends", () => {
  assert.ok(syncSource.includes('"1m": (spec.path === "forex" || spec.path === "commodities" || spec.path === "stocks") ? 5 * 86_400_000 : 6 * 3_600_000'));
  assert.ok(syncSource.includes('baseUrl.searchParams.set("start", new Date(Date.now() - lookbackMs).toISOString());'));
});

test("SiftingIO timeframe refresh is isolated and partial failures stay degraded", () => {
  assert.ok(syncSource.includes("Promise.allSettled(baseFrames.map(async tf=>"));
  assert.ok(syncSource.includes('status:"degraded",last_error_at:new Date().toISOString(),last_error_summary:summary'));
  assert.ok(syncSource.includes('if(results.length===0) return reply({ok:false'));
  assert.ok(syncSource.includes("Failed timeframes remain stale and cannot qualify a trade."));
  assert.ok(!syncSource.includes('status:"connected",last_success_at:new Date().toISOString(),last_error_at:null,last_error_summary:null\n      }).eq("id",source.id);\n    return reply({ok:true,provider:"SiftingIO",symbol,asset_class:spec.assetClass'));
});

test("scheduled full refresh preserves partial successes when markets are closed", () => {
  assert.ok(syncSource.includes('const errors: Record<string,Record<string,string>> = {};'));
  assert.ok(syncSource.includes('No completed candles returned (market may be closed or provider data unavailable).'));
  assert.ok(syncSource.includes('if(totalStored===0) return reply({ok:false'));
  assert.ok(syncSource.includes('if(totalStored>0) statusUpdate.last_success_at=new Date().toISOString();'));
  assert.ok(syncSource.includes('Partial scheduled refresh. Failed timeframes remain stale; cached history was preserved and cannot qualify a trade.'));
  assert.ok(!syncSource.includes('No completed "+tf+" candles for "+market+" in scheduled full refresh.'));
});

test("stale historical OHLC can be analyzed but cannot qualify a trade", () => {
  assert.ok(analyzeSource.includes("if (enough && validQuality && sourceRecord) {"));
  assert.ok(analyzeSource.includes("const allTimeframesFresh = Object.values(freshness).every(Boolean);"));
  assert.ok(analyzeSource.includes("mandatory = aligned && setupAligned && entryAligned && ltf && directionalTrigger && contextualSupport && noNews && sourceTrusted && allTimeframesFresh;"));
  assert.ok(analyzeSource.includes('grade = sourceTrusted && allTimeframesFresh ? structureGrade : "INVALID";'));
  assert.ok(analyzeSource.includes('decision = sourceTrusted && allTimeframesFresh && mandatory && (structureGrade === "A" || structureGrade === "B") ? "WATCH" : "NO_TRADE";'));
  assert.ok(analyzeSource.includes('dataQuality = sourceTrusted && allTimeframesFresh ? "verified" : sourceTrusted ? "stale" : "unapproved";'));
  assert.ok(analyzeSource.includes("timeframe_freshness: freshness"));
  assert.ok(analyzeSource.includes("trade_qualification_blocked: !sourceTrusted || !allTimeframesFresh"));
  assert.ok(!analyzeSource.includes('grade = sourceTrusted ? structureGrade : "INVALID";'));
  assert.ok(!analyzeSource.includes('decision = sourceTrusted && mandatory && (structureGrade === "A" || structureGrade === "B") ? "WATCH" : "NO_TRADE";'));
  assert.ok(analyzeSource.includes("Per-timeframe freshness:"));
  assert.ok(analyzeSource.includes("historical/reference context only"));
});

test("provider routing keeps BiQuote fallback-only and retains verified primary routes", () => {
  for (const symbol of ["XAUUSD","XAGUSD","EURUSD","GBPUSD","NVDA"]) {
    const route=resolveProviderRoute(symbol);
    assert.notEqual(route?.primaryProvider, "BiQuote", symbol + " must never promote BiQuote to primary");
    assert.equal(route?.fallbackProvider, "BiQuote");
    assert.ok(route?.biQuoteSymbol||route?.fallbackBiQuoteSymbol);
  }
  for (const symbol of ["BTCUSD","ETHUSD"]) {
    assert.equal(resolveProviderRoute(symbol)?.primaryProvider, "Binance");
    assert.equal(resolveProviderRoute(symbol)?.fallbackProvider, "BiQuote");
  }
  assert.equal(resolveProviderRoute("BTCUSD").providerSymbols.binance, "BTCUSDT");
  assert.equal(resolveProviderRoute("ETHUSD").providerSymbols.binance, "ETHUSDT");
  assert.equal(resolveProviderRoute("US100").primaryProvider, null);
  assert.equal(resolveProviderRoute("US100").fallbackBiQuoteSymbol, "USTEC");
  assert.equal(resolveProviderRoute("NASDAQ").unsupported, true);
  assert.equal(resolveProviderRoute("NASDAQ").biQuoteSymbol, null);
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

test("OpenRouter credit exhaustion falls back to verified local chart evidence", () => {
  const appSource = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.ok(appSource.includes("function buildLocalChartFallback(context,prompt="));
  assert.ok(appSource.includes("const fallback=buildLocalChartFallback(chart_context,prompt);"));
  assert.ok(appSource.includes("historical context only; do not qualify a trade."));
  assert.ok(appSource.includes("No validated closed OHLC candles were included"));
});
