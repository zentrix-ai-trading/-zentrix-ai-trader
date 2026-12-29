import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const functionSource=readFileSync(new URL("../supabase/functions/zentrix-fundamentals/index.ts",import.meta.url),"utf8");
const appSource=readFileSync(new URL("../app.js",import.meta.url),"utf8");
const htmlSource=readFileSync(new URL("../index.html",import.meta.url),"utf8");

test("legacy fundamentals endpoint is retired and cannot call SiftingIO",()=>{
  assert.match(functionSource,/status: 410/);
  assert.match(functionSource,/retired: true/);
  assert.doesNotMatch(functionSource,/SIFTINGIO_API_KEY|sifting\.io|SiftingIO/);
});

test("workspace does not expose or invoke a non-BiQuote fundamentals feed",()=>{
  assert.doesNotMatch(appSource,/zentrix-fundamentals|loadFundamentals|SiftingIO|siftingio/);
  assert.doesNotMatch(htmlSource,/fundamentals-panel|SiftingIO|siftingio/);
});
