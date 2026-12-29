import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app=readFileSync(new URL("../app.js",import.meta.url),"utf8");

test("Vela BiQuote provider follows the DataProvider ticker contract",()=>{
  const start=app.indexOf("async function toggleZentrixVelaPreview");
  const end=app.indexOf("\nfunction ",start+30);
  const source=app.slice(start,end<0?undefined:end);
  assert.match(source,/ticker:route\.symbol/, "listSymbols must return bare provider tickers");
  assert.match(source,/parts\.length>1\?\(parts\.shift\(\)\|\|""\)\.toLowerCase\(\):"biquote"/,
    "getBars must accept the bare ticker Vela passes after stripping the provider prefix");
  assert.match(source,/if\(providerName!=="biquote"\)/,"explicit non-BiQuote provider names must still be rejected");
});

test("market analysis cannot fall through to legacy SiftingIO when Vela has no verified chart",()=>{
  assert.match(app,/if\(marketMode&&!zentrixVelaPreviewActive\)\{throw new Error\("Market analysis is blocked because the Vela chart has not loaded verified BiQuote candles/,
    "block analysis while Vela startup is unavailable");
});
