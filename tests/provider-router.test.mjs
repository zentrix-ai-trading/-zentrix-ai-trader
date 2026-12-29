import test from "node:test";
import assert from "node:assert/strict";
import {resolveProviderRoute,PROVIDER_ADAPTER_STATUS} from "../provider-router.js";

test("all supported markets route directly to BiQuote and have no alternate provider",()=>{
  assert.deepEqual(Object.keys(PROVIDER_ADAPTER_STATUS),["biquote"]);
  const expected={XAUUSD:"XAUUSD",XAGUSD:"XAGUSD",EURUSD:"EURUSD",GBPUSD:"GBPUSD",BTCUSD:"BTCUSD",ETHUSD:"ETHUSD",NVDA:"NVDA",US100:"USTEC"};
  for(const [symbol,providerSymbol] of Object.entries(expected)){
    const route=resolveProviderRoute(symbol);
    assert.equal(route.primaryProvider,"BiQuote");
    assert.equal(route.fallbackProvider,null);
    assert.equal(route.providerSymbols.biquote,providerSymbol);
    assert.equal(route.browserDirectRest,false);
    assert.equal(route.browserDirectWs,false);
    assert.equal("siftingio" in route.providerSymbols,false);
    assert.equal("binance" in route.providerSymbols,false);
  }
});
test("Nasdaq Composite stays unsupported and is not substituted with Nasdaq-100",()=>{
  const route=resolveProviderRoute("NASDAQ");
  assert.equal(route.unsupported,true);
  assert.equal(route.primaryProvider,null);
  assert.equal(route.fallbackProvider,null);
  assert.equal(route.biQuoteSymbol,null);
  assert.equal(resolveProviderRoute("UNKNOWN"),null);
});
