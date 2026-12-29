import test from "node:test";
import assert from "node:assert/strict";
import {resolveProviderRoute,PROVIDER_ADAPTER_STATUS} from "../provider-router.js";
import {buildMarketDataSnapshot,assertDataConsistency,buildCompactAIContext,buildSnapshotAnalysisPayload} from "../market-data-contract.js";
import {analyzeMultiTimeframe} from "../analysis-engine.js";
import {classifyUserIntent,executeChartAction} from "../chart-actions.js";

function bars(count=65,start=1766700000,step=900){
  return Array.from({length:count},(_,i)=>{
    const open=2300+i*.2,close=open+(i%2?-.1:.15);
    return {time:start+i*step,open,high:Math.max(open,close)+.2,low:Math.min(open,close)-.2,close,closed:true};
  });
}
test("one BiQuote snapshot stays consistent across chart, analysis, AI context and drawings",()=>{
  const route=resolveProviderRoute("XAUUSD"),closed=bars();
  const snapshot=buildMarketDataSnapshot({symbol:"XAUUSD",timeframe:"15m",provider:"BiQuote",providerSymbol:route.providerSymbols.biquote,quoteBasis:route.quoteBasis,closedCandles:closed});
  const frames={"15m":snapshot.closedCandles};
  const mtf=analyzeMultiTimeframe("XAUUSD",frames,{activeTimeframe:"15m",skipFreshness:false});
  const payload=buildSnapshotAnalysisPayload(snapshot,mtf,frames);
  assert.equal(payload.provider,"BiQuote");
  assert.equal(payload.provider_symbol,"XAUUSD");
  assert.equal(assertDataConsistency(snapshot,payload).consistent,true);
  const ctx=buildCompactAIContext(snapshot,{layoutMode:"single_chart",activeAnalysis:mtf,serverAnalysis:payload});
  assert.equal(ctx.chart.price_source,"BiQuote");
  assert.equal(ctx.chart.provider_symbol,"XAUUSD");
  const saved=[];
  const result=executeChartAction(classifyUserIntent("draw a 1:3 long setup"),{
    getSnapshot:()=>snapshot,getActiveAnalysis:()=>mtf,
    addAIDrawing:d=>{saved.push(d);return {verifiedInState:true,renderedOnCanvas:true};}
  });
  assert.equal(result.ok,true);
  assert.equal(saved[0].provider,"BiQuote");
  const read=executeChartAction(classifyUserIntent("read the latest candle"),{getSnapshot:()=>snapshot});
  assert.equal(read.ok,true);
});
test("data consistency rejects mixed-provider or quote-basis analysis",()=>{
  const snapshot=buildMarketDataSnapshot({symbol:"XAUUSD",timeframe:"15m",provider:"BiQuote",providerSymbol:"XAUUSD",quoteBasis:"BiQuote indicative broker CFD reference",closedCandles:bars()});
  const mismatched={symbol:"XAUUSD",analysis:{source_validation:{provider:"Other",provider_symbol:"XAUUSD",quote_basis:"different"},timeframes:{"15m":{lastClose:snapshot.lastClosedCandle.close*1.02}}}};
  const result=assertDataConsistency(snapshot,mismatched);
  assert.equal(result.consistent,false);
  assert.ok(result.reasons.length>0);
});
test("provider status exposes BiQuote only",()=>{
  assert.deepEqual(Object.keys(PROVIDER_ADAPTER_STATUS),["biquote"]);
});
