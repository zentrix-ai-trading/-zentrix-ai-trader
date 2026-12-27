import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const functionSource = readFileSync(new URL("../supabase/functions/zentrix-fundamentals/index.ts", import.meta.url), "utf8");
const appSource = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const htmlSource = readFileSync(new URL("../index.html", import.meta.url), "utf8");

test("fundamentals endpoint requires an authenticated private workspace owner", () => {
  assert.ok(functionSource.includes('req.method !== "POST"'));
  assert.ok(functionSource.includes('authHeader?.startsWith("Bearer ")'));
  assert.ok(functionSource.includes('userClient.auth.getUser()'));
  assert.ok(functionSource.includes('admin.from("zentrix_owner_access")'));
});

test("SiftingIO credentials remain server-side and symbols are allow-listed", () => {
  assert.ok(functionSource.includes('Deno.env.get("SIFTINGIO_API_KEY")'));
  assert.ok(functionSource.includes('const supportedStocks = new Set(['));
  assert.ok(functionSource.includes('if (!supportedStocks.has(symbol))'));
  assert.doesNotMatch(appSource, /SIFTINGIO_API_KEY|X-API-Key/);
});

test("fundamentals endpoint requests company profile, reported ratios and recent filings", () => {
  assert.ok(functionSource.includes('/v1/fnd/stocks/" + ticker + "/profile'));
  assert.ok(functionSource.includes('/v1/fnd/stocks/" + ticker + "/ratios'));
  assert.ok(functionSource.includes('/v1/fnd/stocks/" + ticker + "/filings?limit=5'));
  assert.ok(functionSource.includes('unavailable_valuation_multiples: ["P/E", "P/B", "EV/EBITDA"]'));
});

test("workspace loads and displays fundamentals only for supported stock routes", () => {
  assert.ok(appSource.includes('supabase.functions.invoke("zentrix-fundamentals"'));
  assert.ok(appSource.includes('route?.assetClass!=="stocks"'));
  assert.ok(htmlSource.includes('id="fundamentals-panel"'));
});

test("fundamentals panel hides ETFs and unsupported stock symbols", () => {
  assert.ok(appSource.includes('const SIFTINGIO_FUNDAMENTALS_SYMBOLS=new Set(["AAPL","MSFT","NVDA","AMZN","GOOGL","META","TSLA","AMD"])'));
  assert.ok(appSource.includes('!SIFTINGIO_FUNDAMENTALS_SYMBOLS.has(symbol)'));
});
