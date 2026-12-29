import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app=readFileSync(new URL("../app.js",import.meta.url),"utf8");

test("Vela registers the configured primary and explicitly permitted fallback providers",()=>{
  assert.match(app,/providers:createZentrixVelaProviders\(\)/);
  assert.match(app,/return \{siftingio:\(\)=>makeProvider\("siftingio"\),biquote:\(\)=>makeProvider\("biquote"\),binance:\(\)=>makeProvider\("binance"\)\}/);
  assert.match(app,/async listSymbols\(\)[\s\S]{0,500}ticker:item\.providerSymbol/,"each Vela provider must publish bare provider tickers");
  assert.match(app,/async getBars\(ticker,velaTimeframe,range=\{\}\)/);
});

test("SiftingIO remains the primary FX/metals/equities reference route and is read from its own stored rows",()=>{
  assert.match(app,/if\(primary==="SiftingIO"\)add\("SiftingIO"/);
  assert.match(app,/filter\("raw_metadata->>provider_name","eq","SiftingIO"\)/);
  assert.match(app,/force_provider:"SiftingIO"/);
  assert.match(app,/provider:"SiftingIO",providerSymbol,quoteBasis/);
});

test("BiQuote and Binance are only selected according to the route or an explicit fallback",()=>{
  assert.match(app,/if\(primary==="Binance"\)add\("Binance"/);
  assert.match(app,/if\(fallback==="BiQuote"\)/);
  assert.match(app,/"explicit fallback"/);
  assert.match(app,/if\(providerKey!==key\)throw new Error\("Vela provider namespace mismatch/);
  assert.match(app,/no verified primary or explicitly mapped fallback provider/i);
});

test("Vela startup and market switches wait for history and require validated bars",()=>{
  assert.match(app,/await zentrixVelaPreview\.chart\.ready\(\)/);
  assert.match(app,/await chart\.historyComplete\(\)/);
  assert.match(app,/await chart\.setMarket\(\{symbol:candidate\.key\+":"\+candidate\.providerSymbol,timeframe\}\)/);
  assert.match(app,/history completed without validated candles/);
});

test("live ticks can be ingested while Vela is active without requiring the hidden legacy series",()=>{
  assert.match(app,/\(!candleSeries&&!zentrixVelaPreviewActive\)/);
  assert.match(app,/activeChartProvider==="BiQuote"&&resolveBiQuoteSymbol\(symbol\)/);
  assert.match(app,/route\?\.browserDirectWs&&activeChartProvider==="Binance"/);
  assert.match(app,/liveMatches=zentrixVelaPreviewActive&&mapped\.internal===selectedSymbol\(\)/);
  assert.match(app,/void connectLiveMarketStream\(\)/);
});


test("AI multi-timeframe analysis uses only the Vela-selected provider",()=>{
  assert.match(app,/fetchZentrixProviderHistory\(selectedProvider,symbol,tf,250\)/);
  assert.match(app,/res\.provider!==selectedProvider/);
  assert.match(app,/provider:selectedProvider/);
  assert.match(app,/if\(selectedProvider==="BiQuote"\)/);
});

test("market analysis stays blocked until Vela has a verified provider-routed snapshot",()=>{
  assert.match(app,/if\(marketMode&&!zentrixVelaPreviewActive\)\{throw new Error\("Market analysis is blocked because Vela has not loaded a verified snapshot from the configured provider route/);
});
