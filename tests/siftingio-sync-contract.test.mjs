import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveProviderRoute } from "../provider-router.js";

const syncSource=readFileSync(new URL("../supabase/functions/zentrix-price-sync/index.ts",import.meta.url),"utf8");
const streamSource=readFileSync(new URL("../supabase/functions/zentrix-live-stream/index.ts",import.meta.url),"utf8");
const fundamentalsSource=readFileSync(new URL("../supabase/functions/zentrix-fundamentals/index.ts",import.meta.url),"utf8");
const statusSource=readFileSync(new URL("../supabase/functions/zentrix-status/index.ts",import.meta.url),"utf8");
const analyzeSource=readFileSync(new URL("../supabase/functions/zentrix-analyze/index.ts",import.meta.url),"utf8");
const appSource=readFileSync(new URL("../app.js",import.meta.url),"utf8");
const cloudScanSource=readFileSync(new URL("../supabase/functions/zentrix-cloud-scan/index.ts",import.meta.url),"utf8");

test("legacy SiftingIO market-data endpoints are retired",()=>{
  for(const source of [syncSource,streamSource,fundamentalsSource,statusSource]){
    assert.match(source,/status: 410/);
    assert.match(source,/retired: true/);
    assert.doesNotMatch(source,/SIFTINGIO_API_KEY|sifting\.io|SiftingIO/);
  }
});

test("BiQuote is the sole active market-data route; Vela does not call legacy sync",()=>{
  for(const symbol of ["XAUUSD","XAGUSD","EURUSD","GBPUSD","BTCUSD","ETHUSD","NVDA","US100"]){
    const route=resolveProviderRoute(symbol);
    assert.equal(route.primaryProvider,"BiQuote",symbol);
    assert.equal(route.fallbackProvider,null,symbol);
    assert.equal("siftingio" in route.providerSymbols,false,symbol);
    assert.equal("binance" in route.providerSymbols,false,symbol);
  }
  assert.equal(resolveProviderRoute("NASDAQ").unsupported,true);
  assert.match(appSource,/function createZentrixVelaProviders\(\)/);
  assert.match(appSource,/if\(provider!=="BiQuote"\)throw new Error/);
  assert.match(appSource,/connectBiQuoteSignalR\(\[biQuoteSymbol\]/);
  assert.doesNotMatch(appSource,/supabase\.functions\.invoke\("zentrix-price-sync"/);
  assert.doesNotMatch(appSource,/supabase\.functions\.invoke\("zentrix-live-stream"/);
  assert.doesNotMatch(appSource,/supabase\.functions\.invoke\("zentrix-fundamentals"/);
  const velaAdapter=appSource.slice(appSource.indexOf("function createZentrixVelaProviders()"),appSource.indexOf("async function loadZentrixVelaMarket"));
  assert.doesNotMatch(velaAdapter,/SiftingIO|siftingio|Binance|binance/);
  const streamStart=appSource.indexOf("async function connectLiveMarketStream()");
  const streamEnd=appSource.indexOf("function applyLiveTick(",streamStart);
  assert.doesNotMatch(appSource.slice(streamStart,streamEnd),/SiftingIO|siftingio|Binance|binance/);
});

test("stale historical OHLC cannot qualify a trade",()=>{
  assert.ok(analyzeSource.includes("const allTimeframesFresh = Object.values(freshness).every(Boolean);"));
  assert.ok(analyzeSource.includes("trade_qualification_blocked: !sourceTrusted || !allTimeframesFresh"));
  assert.ok(analyzeSource.includes("historical/reference context only"));
});

test("scheduled scans cannot invoke legacy price-sync or SiftingIO analysis",()=>{
  assert.doesNotMatch(cloudScanSource,/zentrix-price-sync|zentrix-analyze|SiftingIO|siftingio/);
  assert.match(cloudScanSource,/market_state: "scan_paused"/);
  assert.match(cloudScanSource,/same validated BiQuote snapshot used by Vela/);
  assert.match(analyzeSource,/if \(body\?\.mode === "market"\)/);
  assert.match(analyzeSource,/BIQUOTE_SNAPSHOT_REQUIRED/);
  assert.match(analyzeSource,/\}, 409\);/);
});
