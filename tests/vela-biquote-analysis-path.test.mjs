import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app=readFileSync(new URL("../app.js",import.meta.url),"utf8");

test("Vela market analysis uses its exact BiQuote chart snapshot",()=>{
  const start=app.indexOf("async function runAnalysis(prompt)");
  const end=app.indexOf("\n$(\"chat-form\")",start);
  assert.notEqual(start,-1,"runAnalysis must exist");
  assert.ok(end>start,"runAnalysis block must have a closing boundary");
  const source=app.slice(start,end);
  const route=source.indexOf("if(zentrixVelaPreviewActive){");
  assert.notEqual(route,-1,"Vela must have an explicit analysis route");
  assert.match(source,/const activeEntry=zentrixVelaBarsCache\.get\(activeKey\)/);
  assert.match(source,/provider:selectedProvider/);
  assert.match(source,/fetchZentrixProviderHistory\(selectedProvider,symbol,tf,250\)/);
  assert.match(source,/buildSnapshotAnalysisPayload\(activeSnapshot,localMtfAnalysis,tfBars\)/);
  assert.match(source,/trusted_for_trade_analysis=false/);
  assert.match(source,/requiredFrames\.filter\(frame=>frame!==requestedTimeframe\)/);
  assert.match(source,/analyzeMultiTimeframe\(symbol,tfBars,\{activeTimeframe:requestedTimeframe,skipFreshness:false\}\)/);
  assert.match(source,/selectedSymbol\(\)!==symbol\|\|activeTf!==requestedTimeframe/);
  assert.doesNotMatch(source,/fetchBinanceCandles|SiftingIO|siftingio|Binance|binance|zentrix-price-sync/);
});

test("Vela startup does not initialize the removed legacy chart engine",()=>{
  const start=app.indexOf("function showWorkspace(session)");
  const end=app.indexOf("\n\n",start);
  const startup=app.slice(start,end===-1?undefined:end);
  assert.doesNotMatch(startup,/initChart\(\)/);
  assert.match(startup,/toggleZentrixVelaPreview\(true\)/);
});
