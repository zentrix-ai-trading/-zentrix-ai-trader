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

test("BiQuote is the sole active market-data route; legacy sync is not called by Vela",()=>{
  for(const symbol of ["XAUUSD","XAGUSD","EURUSD","GBPUSD","BTCUSD","ETHUSD","NVDA","US100"]){
    const route=resolveProviderRoute(symbol);
    assert.equal(route.primaryProvider,"BiQuote",symbol);
    assert.equal(route.fallbackProvider,null,symbol);
    assert.equal("siftingio" in route.providerSymbols,false,symbol);
    assert.equal("binance" in route.providerSymbols,false,symbol);
  }
  assert.equal(resolveProviderRoute("NASDAQ").unsupported,true);
  const appSource=readFileSync(new URL("../app.js",import.meta.url),"utf8");
  assert.match(appSource,/function createZentrixVelaProviders\(\)/);
  assert.match(appSource,/if\(provider!=="BiQuote"\)throw new Error/);
  assert.match(appSource,/connectBiQuoteSignalR\(\[biQuoteSymbol\]/);
  const velaAdapter=appSource.slice(appSource.indexOf("function createZentrixVelaProviders()"),appSource.indexOf("async function loadZentrixVelaMarket"));
  assert.doesNotMatch(velaAdapter,/SiftingIO|siftingio|Binance|binance/);
  const streamStart=appSource.indexOf("async function connectLiveMarketStream()");
  const streamEnd=appSource.indexOf("function applyLiveTick(",streamStart);
  const activeStream=appSource.slice(streamStart,streamEnd);
  assert.doesNotMatch(activeStream,/SiftingIO|siftingio|Binance|binance/);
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
