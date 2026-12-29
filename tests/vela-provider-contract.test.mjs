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
  assert.doesNotMatch(app,/return \{siftingio:/);
  assert.doesNotMatch(app,/return \{[^\n]*binance:/);
});

test("Vela candidate selection cannot select SiftingIO or Binance",()=>{
  assert.match(app,/route\.primaryProvider!=="BiQuote"/);
  assert.match(app,/return \[\{key:"biquote",provider:"BiQuote"/);
  assert.doesNotMatch(app,/if\(primary==="SiftingIO"\)add/);
  assert.doesNotMatch(app,/if\(primary==="Binance"\)add/);
});

test("Vela history requests use BiQuote only and cache validated candles",()=>{
  assert.match(app,/if\(provider!=="BiQuote"\)throw new Error\("BiQuote is the only enabled ZENTRIX market-data provider/);
  assert.match(app,/const result=await fetchBiQuoteCandles\(mapped\.internal,interval,limit\)/);
  assert.match(app,/zentrixVelaBarsCache\.set\(mapped\.internal\+"\|"\+interval/);
  const velaAdapter=app.slice(app.indexOf("function createZentrixVelaProviders()"),app.indexOf("async function loadZentrixVelaMarket"));
  assert.doesNotMatch(velaAdapter,/SiftingIO|siftingio|Binance|binance/);
});

test("live stream connection is BiQuote SignalR only",()=>{
  assert.match(app,/if\(activeChartProvider!=="BiQuote"\)\{closeLiveMarketStream\(false\);return;\}/);
  assert.match(app,/connectBiQuoteSignalR\(\[biQuoteSymbol\]/);
  assert.match(app,/provider:tick\.provider\|\|"BiQuote"/);
  assert.match(app,/function restoreLiveStreamStatus\(\)\{[\s\S]*?BIQUOTE SIGNALR · WAITING FOR FIRST TICK/);
  assert.doesNotMatch(app,/SIFTINGIO STREAM · WAITING FOR FIRST TICK/);
});

test("Vela startup rejects missing history and retries only a superseded selection",()=>{
  assert.match(app,/await zentrixVelaPreview\.chart\.ready\(\)/);
  assert.match(app,/await chart\.historyComplete\(\)/);
  assert.match(app,/at least 20 are required/);
  assert.match(app,/for\(let attempt=0;attempt<6;attempt\+\+\)/);
  assert.match(app,/Retrying latest user selection after superseded request failed/);
  assert.match(app,/if\(!selected\)throw lastStartupError/);
  assert.match(app,/legacy chart fallback is disabled/);
});

test("legacy non-Vela provider paths cannot start while Vela is required",()=>{
  assert.match(app,/let zentrixVelaRequired = true/);
  assert.match(app,/if\(zentrixVelaRequired\)\{/);
  assert.match(app,/if\(zentrixVelaRequired\)return/);
  assert.match(app,/if\(activeChartProvider!=="BiQuote"\)\{closeLiveMarketStream\(false\);return;\}/);
});
