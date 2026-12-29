import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");

test("Vela market analysis uses its exact selected-provider chart snapshot", () => {
  const start = app.indexOf('async function runAnalysis(prompt)');
  const end = app.indexOf('async function ', start + 30);
  assert.notEqual(start, -1, "runAnalysis must exist");
  const source = app.slice(start, end === -1 ? undefined : end);
  const velaBranch = source.indexOf("else if(zentrixVelaPreviewActive)");
  const legacyRefresh = source.indexOf('setAnalysisStage("Refreshing all seven timeframes for "+symbol+"…",true)');
  assert.notEqual(velaBranch, -1, "Vela must have an explicit analysis route");
  assert.ok(legacyRefresh > velaBranch, "Vela route must run before the legacy provider refresh route");
  const route = source.slice(velaBranch, legacyRefresh);
  assert.match(route, /zentrixVelaBarsCache\.get\(activeKey\)/, "active candles must come from the Vela-loaded cache");
  assert.match(route, /provider:selectedProvider/, "snapshot provider must match the Vela-selected provider");
  assert.match(route, /fetchZentrixProviderHistory\(selectedProvider,symbol,tf,250\)/, "other timeframes must use the same selected provider");
  assert.match(route, /buildSnapshotAnalysisPayload\(activeSnapshot,localMtfAnalysis,tfBars\)/, "analysis payload must be built from the validated snapshot");
  assert.match(route, /trusted_for_trade_analysis=false/, "indicative BiQuote data must not qualify trades when BiQuote is selected");
  assert.doesNotMatch(route, /syncMarket\(/, "Vela analysis must not silently refresh another provider");
  const guardedServerCall = source.indexOf('if(!useDirectBinance&&!zentrixVelaPreviewActive){');
  const serverInvoke = source.indexOf('supabase.functions.invoke("zentrix-analyze"');
  assert.ok(guardedServerCall >= 0 && serverInvoke > guardedServerCall, "server analysis must not overwrite the Vela provider payload");
  assert.match(route, /requiredFrames\.filter\(frame=>frame!==requestedTimeframe\)/, "timeframe requests must use the timeframe captured when analysis began");
  assert.match(route, /analyzeMultiTimeframe\(symbol,tfBars,\{activeTimeframe:requestedTimeframe,skipFreshness:false\}\)/, "MTF analysis must use the captured timeframe, not a later UI selection");
  assert.match(source, /const useDirectBinance=Boolean\(marketMode&&!zentrixVelaPreviewActive&&/, "Binance must not bypass the BiQuote Vela chart for crypto analysis");
  assert.match(route, /selectedSymbol\(\)!==symbol\|\|activeTf!==requestedTimeframe/, "discard results if the user changes market or timeframe mid-request");
});

test("Vela startup does not initialize the removed legacy chart engine", () => {
  const start = app.indexOf("function showWorkspace(session)");
  const end = app.indexOf("\n\n", start);
  const startup = app.slice(start, end === -1 ? undefined : end);
  assert.doesNotMatch(startup, /initChart\(\)/);
  assert.match(startup, /toggleZentrixVelaPreview\(true\)/);
});
