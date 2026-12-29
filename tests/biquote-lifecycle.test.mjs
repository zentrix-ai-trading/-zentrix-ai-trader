import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveProviderRoute } from "../provider-router.js";
const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
test("BiQuote cache is accepted only for the selected provider", () => {
  assert.match(app, /if\(route\?\.primaryProvider==="BiQuote"&&entry\.provider!=="BiQuote"\)return false;/);
  assert.match(app, /if\(route\?\.primaryProvider==="SiftingIO"&&entry\.provider!=="SiftingIO"\)return false;/);
  assert.equal(resolveProviderRoute("XAUUSD").primaryProvider, "SiftingIO");
  assert.equal(resolveProviderRoute("XAUUSD").fallbackProvider, "BiQuote");
});
test("BiQuote stream selection is route-authoritative and fallback-only", () => {
  assert.match(app, /if\(activeChartProvider==="BiQuote"&&resolveBiQuoteSymbol\(symbol\)\)\{/);
  assert.match(app, /const biQuoteSymbol=route\?\.fallbackBiQuoteSymbol\|\|route\?\.providerSymbols\?\.biquote\|\|biSpec\.symbol/);
});
test("feed status follows the selected provider", () => {
  assert.match(app, /async function loadFeedStatus\(\)\{\s*const route=resolveProviderRoute\(selectedSymbol\(\)\);\s*if\(activeChartProvider==="BiQuote"&&resolveBiQuoteSymbol\(selectedSymbol\(\)\)\)\{/);
  const feedStart=app.indexOf("async function loadFeedStatus()");
  const feedEnd=app.indexOf("\nconst SIFTINGIO_FUNDAMENTALS_SYMBOLS",feedStart);
  const feed=app.slice(feedStart,feedEnd===-1?undefined:feedEnd);
  assert.ok(feed.includes('if(activeChartProvider==="Binance"){'));
  assert.equal(feed.includes('route?.browserDirectRest&&route.primaryProvider==="Binance"'),false);
  assert.equal(resolveProviderRoute("BTCUSD").primaryProvider, "Binance");
  assert.equal(resolveProviderRoute("EURUSD").primaryProvider, "SiftingIO");
});
