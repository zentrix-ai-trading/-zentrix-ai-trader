import test from "node:test";
import assert from "node:assert/strict";
import { resolveBiQuoteSymbol, resolveBiQuoteInternalSymbol, normalizeBiQuoteBars, fetchBiQuoteCandles, BIQUOTE_TIMEFRAMES } from "../biquote-adapter.js";
test("maps supported instruments without conflating Nasdaq Composite",()=>{
  for(const s of ["XAUUSD","XAGUSD","EURUSD","GBPUSD","BTCUSD","ETHUSD","NVDA","US100"]) assert.ok(resolveBiQuoteSymbol(s),s);
  assert.equal(resolveBiQuoteSymbol("NASDAQ"),null);
  assert.equal(resolveBiQuoteSymbol("US100").symbol,"USTEC");
  assert.equal(resolveBiQuoteInternalSymbol("USTEC"),"US100");
  assert.equal(resolveBiQuoteInternalSymbol("XAUUSD"),"XAUUSD");
  assert.equal(resolveBiQuoteInternalSymbol("NASDAQ"),null);
});
test("supports all documented BiQuote intervals",()=>assert.deepEqual(BIQUOTE_TIMEFRAMES,["1m","5m","15m","30m","1h","4h","1d"]));
test("normalizes closed and current candles and rejects malformed bars",()=>{
  const now=Date.parse("2026-12-28T12:02:30Z");
  const payload={bars:[
    {openTime:"2026-12-28T12:00:00Z",open:100,high:102,low:99,close:101,isOpen:false,tickVolume:8},
    {openTime:"2026-12-28T12:02:00Z",open:101,high:103,low:100,close:102,isOpen:true,tickVolume:2},
    {openTime:"2026-12-28T12:02:00Z",open:101,high:90,low:100,close:102,isOpen:true}
  ]};
  const out=normalizeBiQuoteBars(payload,"1m",now);
  assert.equal(out.closedCandles.length,1);
  assert.equal(out.formingCandle.close,102);
  assert.equal(out.rejected,1);
});

test("retries a transient BiQuote candle HTTP failure before returning validated bars",async()=>{
  const originalFetch=globalThis.fetch;
  let calls=0;
  const openTime=new Date(Date.now()-120000).toISOString();
  globalThis.fetch=async()=>{
    calls++;
    if(calls===1){
      const temporary={ok:false,status:503,clone(){return {json:async()=>({message:"temporary unavailable"})};},json:async()=>({message:"temporary unavailable"})};
      return temporary;
    }
    return {ok:true,status:200,json:async()=>({bars:[{openTime,open:100,high:102,low:99,close:101,isOpen:false}]})};
  };
  try{
    const result=await fetchBiQuoteCandles("XAUUSD","1m",20);
    assert.equal(calls,2);
    assert.equal(result.ok,true);
    assert.equal(result.closedCandles.length,1);
  }finally{globalThis.fetch=originalFetch;}
});
