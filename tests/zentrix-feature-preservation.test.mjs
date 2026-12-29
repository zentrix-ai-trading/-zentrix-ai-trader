import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import { resolveProviderRoute } from "../provider-router.js";
const html=readFileSync(new URL("../index.html",import.meta.url),"utf8");
const app=readFileSync(new URL("../app.js",import.meta.url),"utf8");
test("existing ZENTRIX chat and model selector remain in the workspace",()=>{
 for(const id of ["chat-log","chat-form","prompt","conversation-select","new-chat","ai-choice","model-identity"])assert.match(html,new RegExp('id="'+id+'"'),id);
 assert.match(app,/function persistCurrentChat\(/);
 assert.match(app,/function loadConversation\(/);
 assert.match(app,/function selectedOpenRouterModel\(/);
});
test("original market and timeframe controls remain available",()=>{
 for(const id of ["symbol","timeframes","chart-refresh","layout-single","layout-quad","vela-preview-toggle"])assert.match(html,new RegExp('id="'+id+'"'),id);
 for(const tf of ["1m","5m","15m","30m","1h","4h","1d"])assert.match(html,new RegExp('data-tf="'+tf+'"'),tf);
 assert.match(app,/\$\("symbol"\)\.addEventListener\("change"/);
 assert.match(app,/\$\("timeframes"\)\.addEventListener\("click"/);
 assert.ok(app.includes("providers:createZentrixVelaProviders()"));
 assert.ok(app.includes('return {siftingio:()=>makeProvider("siftingio"),biquote:()=>makeProvider("biquote"),binance:()=>makeProvider("binance")}'));
 assert.ok(app.includes("resolveZentrixVelaProviderCandidates(symbol)"));
 assert.ok(app.includes("Vela live polling is active"));
});
test("manual drawings stay in ZENTRIX state and are bridged to Vela",()=>{
 for(const marker of ["userDrawings","function saveUserDrawings","function loadUserDrawings","function zentrixVelaDrawingRecords","...userDrawings","chart.drawings.add","chart.drawings.update","chart.drawings.remove"])assert.ok(app.includes(marker),"missing "+marker);
 assert.match(app,/localStorage\.setItem\(drawingStorageKey\(\),JSON\.stringify\(userDrawings\)\)/);
});
test("AI reads Vela viewport/cursor and only removes ZENTRIX-owned Vela drawings",()=>{
 assert.match(app,/chart\.renderer\?\.onCrosshairMove/);
 assert.match(app,/chart\.on\?\.\("viewport:changed"/);
 assert.match(app,/zentrixVelaPreviewActive\?\(pinnedCursor\|\|zentrixVelaCursorState/);
 assert.match(app,/for \(const \[sourceId,velaId\] of \[\.\.\.zentrixVelaDrawingIds\.entries\(\)\]\)/);
 assert.match(app,/chart\.drawings\.remove\(velaId\)/);
 assert.match(app,/legacyHost\.hidden=true/);
 assert.match(app,/legacy rendering remains disabled/);
});
