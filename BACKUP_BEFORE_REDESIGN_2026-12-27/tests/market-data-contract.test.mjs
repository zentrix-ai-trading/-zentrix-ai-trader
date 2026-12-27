import test from "node:test";
import assert from "node:assert/strict";
import { SUPPORTED_SYMBOLS, resolveSymbolToken } from "../market-data-contract.js";

test("market data contract permits only the nine active ZENTRIX symbols", () => {
  assert.deepEqual(SUPPORTED_SYMBOLS, [
    "XAUUSD", "XAGUSD", "EURUSD", "GBPUSD",
    "BTCUSD", "ETHUSD", "NVDA", "US100", "NASDAQ",
  ]);
  for (const symbol of SUPPORTED_SYMBOLS) assert.equal(resolveSymbolToken(symbol), symbol);
  for (const retired of ["USDJPY", "AAPL", "QQQ", "SPY", "NAS100", "US30", "AUDCHF"]) {
    assert.equal(resolveSymbolToken(retired), null, `${retired} must remain outside active scope`);
  }
  assert.equal(resolveSymbolToken("GOLD"), "XAUUSD");
  assert.equal(resolveSymbolToken("BTC/USD"), "BTCUSD");
});