import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveProviderRoute } from "../provider-router.js";
const app=readFileSync(new URL("../app.js",import.meta.url),"utf8");

test("Vela accepts only BiQuote snapshots for mapped markets",()=>{
  assert.match(app,/if\(route\?\.primaryProvider==="BiQuote"&&entry\.provider!=="BiQuote"\)return false/);
  for(const symbol of ["XAUUSD","EURUSD","BTCUSD","US100"])assert.equal(resolveProviderRoute(symbol).primaryProvider,"BiQuote");
});
test("BiQuote SignalR is the only active live market stream",()=>{
  assert.match(app,/connectBiQuoteSignalR\(\[biQuoteSymbol\]/);
  assert.match(app,/if\(activeChartProvider!=="BiQuote"\)\{closeLiveMarketStream\(false\);return;\}/);
  assert.match(app,/provider:tick\.provider\|\|"BiQuote"/);
});
test("feed status never labels a BiQuote connection as another provider",()=>{
  const start=app.indexOf("function restoreLiveStreamStatus()");
  const end=app.indexOf("async function loadFeedStatus()",start);
  const fn=app.slice(start,end);
  assert.match(fn,/activeChartProvider!=="BiQuote"/);
  assert.match(fn,/BIQUOTE SIGNALR · WAITING FOR FIRST TICK/);
  assert.doesNotMatch(fn,/SiftingIO|Binance/);
});
