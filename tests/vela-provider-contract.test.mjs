import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveProviderRoute, PROVIDER_ADAPTER_STATUS } from "../provider-router.js";
import { resolveBiQuoteSymbol } from "../biquote-adapter.js";

const app=readFileSync(new URL("../app.js",import.meta.url),"utf8");
const supported=["XAUUSD","XAGUSD","EURUSD","GBPUSD","BTCUSD","ETHUSD","NVDA","US100"];

test("BiQuote is the only enabled market-data provider",()=>{
  assert.deepEqual(Object.keys(PROVIDER_ADAPTER_STATUS),["biquote"]);
  for(const symbol of supported){
    const route=resolveProviderRoute(symbol);
    assert.equal(route.primaryProvider,"BiQuote",symbol);
    assert.equal(route.fallbackProvider,null,symbol);
    assert.equal(route.providerSymbols.biquote,resolveBiQuoteSymbol(symbol).symbol,symbol);
    assert.equal(route.browserDirectRest,false,symbol);
    assert.equal(route.browserDirectWs,false,symbol);
    assert.equal("siftingio" in route.providerSymbols,false,symbol);
    assert.equal("binance" in route.providerSymbols,false,symbol);
  }
});

test("unsupported Nasdaq Composite is never substituted with USTEC",()=>{
  const route=resolveProviderRoute("NASDAQ");
  assert.equal(route.unsupported,true);
  assert.equal(route.primaryProvider,null);
  assert.equal(route.fallbackProvider,null);
  assert.equal(route.biQuoteSymbol,null);
});

test("Vela provider registry exposes only the BiQuote adapter",()=>{
  assert.match(app,/return \{biquote:\(\)=>\(\{/);
  assert.match(app,/provider:"BiQuote",internal:mapped\.internal,timeframe:interval,onBar/);
  assert.match(app,/only BiQuote is enabled/);
  const adapter=app.slice(app.indexOf("function createZentrixVelaProviders()"),app.indexOf("async function loadZentrixVelaMarket"));
  assert.doesNotMatch(adapter,/SiftingIO|siftingio|Binance|binance/);
});

test("Vela candidate selection cannot select another provider",()=>{
  assert.match(app,/route\.primaryProvider!=="BiQuote"/);
  assert.match(app,/return \[\{key:"biquote",provider:"BiQuote"/);
  assert.doesNotMatch(app,/SiftingIO|siftingio|Binance|binance/);
});

test("Vela history requests use BiQuote only and cache validated candles",()=>{
  assert.match(app,/if\(provider!=="BiQuote"\)throw new Error\("BiQuote is the only enabled ZENTRIX market-data provider/);
  assert.match(app,/const result=await fetchBiQuoteCandles\(mapped\.internal,interval,limit\)/);
  assert.match(app,/zentrixVelaBarsCache\.set\(mapped\.internal\+"\|"\+interval/);
});

test("live stream connection is BiQuote SignalR only",()=>{
  assert.match(app,/connectBiQuoteSignalR\(\[biQuoteSymbol\]/);
  assert.match(app,/if\(activeChartProvider!=="BiQuote"\)\{closeLiveMarketStream\(false\);return;\}/);
  assert.match(app,/provider:tick\.provider\|\|"BiQuote"/);
  assert.match(app,/BIQUOTE SIGNALR · WAITING FOR FIRST TICK/);
});

test("Vela startup rejects missing history and retries only a superseded selection",()=>{
  assert.match(app,/await zentrixVelaPreview\.chart\.ready\(\)/);
  assert.match(app,/await chart\.historyComplete\(\)/);
  assert.match(app,/at least 20 are required/);
  assert.match(app,/for\(let attempt=0;attempt<6;attempt\+\+\)/);
  assert.match(app,/Retrying latest user selection after superseded request failed/);
  assert.match(app,/if\(!selected\)throw lastStartupError/);
  assert.match(app,/Legacy chart provider mode is disabled/);
});

test("legacy market-data functions cannot activate another provider",()=>{
  assert.match(app,/async function loadChart\(\)\{[\s\S]*?if\(!zentrixVelaRequired\)throw new Error/);
  assert.match(app,/async function syncMarket\([\s\S]*?if\(!zentrixVelaRequired\)return null/);
  assert.doesNotMatch(app,/SiftingIO|siftingio|Binance|binance|zentrix-price-sync|zentrix-live-stream/);
});
