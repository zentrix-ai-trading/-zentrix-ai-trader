import test from "node:test";
import assert from "node:assert/strict";
import { SUPPORTED_SYMBOLS, resolveSymbolToken, validateClosedCandles, buildMarketDataSnapshot } from "../market-data-contract.js";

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

test("closed-candle validation preserves provider tick activity and rejects future bars", () => {
  const nowMs = 1_000_000;
  const accepted = validateClosedCandles([
    { time: 800, open: 100, high: 103, low: 99, close: 102, tick_volume: 42 },
  ], "1m", nowMs);
  assert.equal(accepted.bars.length, 1);
  assert.equal(accepted.bars[0].tickVolume, 42);
  assert.equal(accepted.bars[0].volume, undefined);

  const future = validateClosedCandles([
    { time: 1_000, open: 100, high: 103, low: 99, close: 102, volume: 42 },
  ], "1m", nowMs);
  assert.equal(future.bars.length, 0);
  assert.equal(future.rejected[0].reason, "future_or_not_yet_closed_timestamp");
});

test("snapshot quarantines future closed candles and future-dated ticks", () => {
  const nowMs = 1_000_000;
  const futureBar = buildMarketDataSnapshot({
    symbol: "XAUUSD", timeframe: "1m", nowMs,
    closedCandles: [{ time: 1_000, open: 100, high: 103, low: 99, close: 102 }],
  });
  assert.equal(futureBar.sourceStatus, "invalid_future_timestamp");
  assert.equal(futureBar.isFresh, false);
  assert.equal(futureBar.isStale, true);
  assert.equal(futureBar.validation.future_timestamp_detected, true);

  const futureTick = buildMarketDataSnapshot({
    symbol: "XAUUSD", timeframe: "1m", nowMs,
    closedCandles: [{ time: 800, open: 100, high: 103, low: 99, close: 102 }],
    liveTick: { symbol: "XAUUSD", price: 104, receivedAtMs: nowMs + 10_000 },
  });
  assert.notEqual(futureTick.sourceStatus, "live");
  assert.notEqual(futureTick.latestPriceKind, "live_tick");
});


test("snapshot rejects a forming candle whose open time is in the future", () => {
  const snapshot = buildMarketDataSnapshot({
    symbol: "XAUUSD", timeframe: "1m", nowMs: 1_000_000,
    closedCandles: [{ time: 800, open: 100, high: 103, low: 99, close: 102 }],
    formingCandle: { time: 1_010, open: 102, high: 103, low: 101, close: 102 },
  });
  assert.equal(snapshot.formingCandle, null);
  assert.equal(snapshot.latestPriceKind, "closed_candle_close");
});


test("snapshot excludes stale forming candles and explicitly unclosed history rows", () => {
  const nowMs = 1_000_000;
  const snapshot = buildMarketDataSnapshot({
    symbol: "XAUUSD", timeframe: "1m", nowMs,
    closedCandles: [
      { time: 800, open: 100, high: 103, low: 99, close: 102 },
      { time: 900, open: 102, high: 104, low: 101, close: 103, closed: false },
    ],
    formingCandle: { time: 900, open: 103, high: 104, low: 102, close: 103 },
  });
  assert.equal(snapshot.closedCandles.length, 1);
  assert.equal(snapshot.formingCandle, null, "a forming candle from a completed prior bucket is stale");
  assert.equal(snapshot.validation.rejected, 1);
});
