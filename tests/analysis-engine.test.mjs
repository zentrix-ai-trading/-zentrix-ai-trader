import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeBars,
  computeIndicators,
  detectSwingPivots,
  detectStructureEvents,
  detectLiquidityPools,
  detectFVGs,
  detectOrderBlocks,
  detectDealingRange,
  detectCandlestickPatterns,
  detectSupportResistance,
  detectTrendlines,
  computeRiskReward,
  analyzeTimeframe,
  analyzeMultiTimeframe,
} from "../analysis-engine.js";

import {
  snapTimestampToBar,
  inferDrawingLayer,
  shouldSuppressLegacyTrendline,
} from "../drawing-engine.js";

import {
  createSetupRecord,
  evaluateSetupAgainstCandle,
  addSetupDeduplicated,
  transitionSetup,
  setupToChartDrawing,
} from "../setup-tracker.js";

function makeBars(specs, startTime = 1_700_000_000, step = 900) {
  return specs.map(([o, h, l, c], i) => ({
    time: startTime + i * step,
    open: o,
    high: h,
    low: l,
    close: c,
  }));
}

function makeTrendBars(count, startPrice = 2000, delta = 4, step = 900, startTime = 1_700_000_000) {
  const out = [];
  let p = startPrice;
  for (let i = 0; i < count; i++) {
    // Create clean alternating pullbacks every 5 bars to produce real HH/HL or LH/LL pivots
    const wave = i % 6 === 3 ? -delta * 2.2 : i % 6 === 4 ? -delta * 1.4 : delta * 1.6;
    const o = p;
    const c = o + wave;
    const h = Math.max(o, c) + Math.abs(delta) * 0.6;
    const l = Math.min(o, c) - Math.abs(delta) * 0.6;
    out.push({ time: startTime + i * step, open: o, high: h, low: l, close: c });
    p = c;
  }
  return out;
}

test("normalizeBars filters invalid OHLC, sorts ascending, and deduplicates", () => {
  const raw = [
    { time: 2000, open: 10, high: 12, low: 9, close: 11 },
    { time: 1000, open: 10, high: 8, low: 9, close: 10 }, // invalid high < open
    { time: 1000, open: 9, high: 11, low: 8, close: 10 }, // valid
    { time: 2000, open: 10, high: 13, low: 9, close: 12 }, // duplicate timestamp (later wins)
    [3000, 12, 14, 11, 13], // tuple form
    [4000, -5, 1, -6, 0], // invalid negative
  ];
  const out = normalizeBars(raw);
  assert.equal(out.length, 3);
  assert.deepEqual(out.map((b) => b.time), [1000, 2000, 3000]);
  assert.equal(out[1].close, 12);
});

test("detectSwingPivots identifies HH/HL sequence in uptrend", () => {
  const bars = makeTrendBars(40, 2000, 5);
  const pivots = detectSwingPivots(bars, 2, 2);
  assert.ok(pivots.highs.length >= 2, "expected multiple swing highs");
  assert.ok(pivots.lows.length >= 2, "expected multiple swing lows");
  assert.ok(pivots.highs.some((h) => h.label === "HH"), "expected HH label");
  assert.ok(pivots.lows.some((l) => l.label === "HL"), "expected HL label");
});

test("detectStructureEvents distinguishes wick sweep from confirmed BOS", () => {
  const base = makeBars([
    [100, 102, 98, 101],
    [101, 103, 99, 102],
    [102, 110, 101, 105], // swing high at 110 (index 2)
    [105, 107, 102, 103],
    [103, 104, 99, 100],
    [100, 101, 95, 98],  // swing low at 95 (index 5)
    [98, 101, 97, 100],
    [100, 104, 99, 103],
    [103, 112, 102, 108], // wick above 110, close 108 -> SWEEP ONLY, NOT BOS
    [108, 115, 107, 114], // close 114 > 110 -> CONFIRMED BOS
  ]);
  const pivots = detectSwingPivots(base, 2, 2);
  const res = detectStructureEvents(base, pivots, 3);
  assert.ok(res.sweeps.some((s) => s.type === "BSL_SWEEP" && s.breakType === "wick_only"), "expected BSL wick sweep");
  assert.ok(res.events.some((e) => e.type === "BOS" && e.breakType === "candle_close" && e.direction === "buy"), "expected confirmed bullish BOS");
});

test("detectLiquidityPools identifies EQH cluster", () => {
  const bars = makeBars([
    [100, 102, 99, 101],
    [101, 103, 100, 102],
    [102, 120.0, 101, 104], // swing high #1 near 120
    [104, 106, 100, 101],
    [101, 102, 97, 98],
    [98, 105, 97, 104],
    [104, 120.2, 103, 106], // swing high #2 near 120 (EQH)
    [106, 107, 101, 102],
    [102, 104, 99, 100],
  ]);
  const pivots = detectSwingPivots(bars, 2, 2);
  const pools = detectLiquidityPools(bars, pivots, 1.0);
  assert.ok(pools.some((p) => p.kind === "EQH" && p.touches === 2 && p.status === "active"));
  const bsl = pools.find((p) => p.side === "BSL");
  assert.ok(bsl && bsl.zoneHigh > bsl.zoneLow, "best buy-side pool must expose a drawable price band");
  assert.ok(pools.length <= 2, "liquidity output must be capped at one zone per side");
});

test("detectFVGs detects bullish imbalance and tracks partial mitigation & invalidation", () => {
  const activeBars = makeBars([
    [100, 102, 99, 101],  // a.high = 102
    [101, 112, 101, 111], // displacement candle
    [110, 115, 108, 114], // c.low = 108 -> FVG 102..108
    [114, 116, 112, 115], // untouched -> active
  ]);
  const f1 = detectFVGs(activeBars, 2);
  assert.equal(f1.active.length, 1);
  assert.equal(f1.active[0].direction, "buy");
  assert.equal(f1.active[0].low, 102);
  assert.equal(f1.active[0].high, 108);
  assert.equal(f1.active[0].ce, 105);
  assert.equal(f1.active[0].status, "active");

  const partialBars = [...activeBars, { time: activeBars.at(-1).time + 900, open: 115, high: 115, low: 106, close: 112 }];
  const f2 = detectFVGs(partialBars, 2);
  assert.equal(f2.active.length, 0, "partially mitigated gaps must not remain active");
  assert.equal(f2.all[0].status, "partially_mitigated", "partial mitigation remains available in diagnostics/history");

  const invalidBars = [...activeBars, { time: activeBars.at(-1).time + 900, open: 115, high: 115, low: 100, close: 101 }];
  const f3 = detectFVGs(invalidBars, 2);
  assert.equal(f3.active.length, 0);
  assert.equal(f3.all[0].status, "invalidated");
});

test("detectCandlestickPatterns recognizes bullish engulfing and pin bar", () => {
  const engulf = makeBars([
    [100, 102, 99, 101],
    [105, 106, 100, 100.5], // bearish body 105 -> 100.5
    [100, 109, 99.5, 108],  // bullish engulfing 100 -> 108
  ]);
  const p1 = detectCandlestickPatterns(engulf, 4);
  assert.ok(p1.some((p) => p.name === "Bullish Engulfing"));

  const pin = makeBars([
    [100, 101, 99, 100],
    [100, 102, 99, 100],
    [100, 101, 88, 100.5], // long lower wick
  ]);
  const p2 = detectCandlestickPatterns(pin, 4);
  assert.ok(p2.some((p) => p.name.includes("Pin Bar")));
});

test("analyzeMultiTimeframe flags HTF conflict and missing timeframes honestly", () => {
  const bull = makeTrendBars(60, 2000, 4, 3600);
  const bear = makeTrendBars(60, 2400, -5, 86400);
  const m15 = makeTrendBars(60, 2100, 2, 900);
  const res = analyzeMultiTimeframe("XAUUSD", { "1d": bear, "1h": bull, "15m": m15 }, { activeTimeframe: "15m", skipFreshness: true });
  assert.equal(res.htf_conflict, true);
  assert.ok(res.missing_timeframes.includes("4h"));
  assert.ok(res.missing_timeframes.includes("5m"));
  assert.ok(res.missing_timeframes.includes("1m"));
  assert.ok(res.conflicts.some((c) => /conflict/i.test(c)));
});

test("computeRiskReward calculates accurate ratios and rejects invalid geometry", () => {
  assert.equal(computeRiskReward("buy", 100, 95, 115), 3);
  assert.equal(computeRiskReward("sell", 100, 105, 85), 3);
  assert.equal(computeRiskReward("buy", 100, 105, 115), null);
});

test("setup lifecycle tracker deduplicates, guards stale feeds, and transitions accurately", () => {
  const baseTime = "2026-12-26T10:00:00.000Z";
  const baseSec = Math.floor(Date.parse(baseTime) / 1000);
  const s = createSetupRecord({
    symbol: "XAUUSD",
    timeframe: "15m",
    direction: "long",
    entryZone: { low: 2600, high: 2602, mid: 2601 },
    stopLoss: 2595,
    targets: [{ label: "TP1", price: 2613, rr: 2 }],
    riskReward: 2,
    status: "confirmed",
    nowIso: baseTime,
  });

  // Deduplication
  const firstAdd = addSetupDeduplicated([], s);
  assert.equal(firstAdd.duplicate, false);
  const dupAdd = addSetupDeduplicated(firstAdd.list, { ...s, id: "other" });
  assert.equal(dupAdd.duplicate, true);

  // Stale feed must NEVER trigger transition
  const staleRes = evaluateSetupAgainstCandle(s, { time: baseSec + 900, open: 2601, high: 2620, low: 2590, close: 2615 }, { feedFresh: false, nowMs: Date.parse(baseTime) + 1000 });
  assert.equal(staleRes.setup.status, "confirmed");
  assert.equal(staleRes.setup.monitoring_state, "paused_stale_feed");

  // Entry touch activates confirmed setup
  const actRes = evaluateSetupAgainstCandle(s, { time: baseSec + 900, open: 2604, high: 2605, low: 2601, close: 2604 }, { feedFresh: true, nowMs: Date.parse(baseTime) + 900_000 });
  assert.equal(actRes.setup.status, "active");

  // Conservative SL-first when both SL and TP touched in same candle
  const bothRes = evaluateSetupAgainstCandle(actRes.setup, { time: baseSec + 1800, open: 2604, high: 2620, low: 2594, close: 2615 }, { feedFresh: true, nowMs: Date.parse(baseTime) + 1_800_000 });
  assert.equal(bothRes.setup.status, "stop_loss_reached");

  // Target hit on clean bar
  const tpRes = evaluateSetupAgainstCandle(actRes.setup, { time: baseSec + 1800, open: 2604, high: 2615, low: 2603, close: 2614 }, { feedFresh: true, nowMs: Date.parse(baseTime) + 1_800_000 });
  assert.equal(tpRes.setup.status, "target_reached");

  // Chart drawing conversion
  const drawing = setupToChartDrawing(s);
  assert.equal(drawing.type, "rr_box");
  assert.equal(drawing.entry, 2601);
});

test("drawing helpers snap timestamps and classify layers cleanly", () => {
  assert.equal(snapTimestampToBar(1050, [1000, 1100, 1200]), 1000);
  assert.equal(snapTimestampToBar(1100, [1000, 1100, 1200]), 1100);
  assert.equal(inferDrawingLayer({ type: "fvg" }), "fvg");
  assert.equal(inferDrawingLayer({ type: "bos_line" }), "structure");
  assert.equal(inferDrawingLayer({ type: "rr_box" }), "setup");
  assert.equal(inferDrawingLayer({ type: "scenario_arrow" }), "scenarios");
});


test("future-dated candles remain quarantined even when test freshness bypass is enabled", () => {
  const nowSec = 1_700_000_000;
  const futureBars = makeTrendBars(40, 2000, 5, 900, nowSec + 100_000);
  const result = analyzeTimeframe(futureBars, "15m", { nowSec, skipFreshness: true });
  assert.equal(result.status, "ok");
  assert.equal(result.isStale, true);
  assert.ok(result.warnings.some((warning) => /future/i.test(warning)));
});


test("OHLC normalization preserves tick activity separately from traded volume", () => {
  const bars = normalizeBars([
    { time: 1_700_000_000, open: 100, high: 103, low: 99, close: 102, tick_volume: 55 },
  ]);
  assert.equal(bars[0].tickVolume, 55);
  assert.equal(bars[0].volume, undefined);
  assert.equal(computeIndicators(bars).volume_based_metrics.available, false);
});



test("liquidity pools reject a level after candle-close acceptance through it", () => {
  const bars = makeBars([
    [100, 102, 99, 101],
    [101, 110, 100, 108],
    [108, 109, 104, 105],
    [105, 106, 98, 100],
    [100, 109.8, 99, 108],
    [108, 111, 107, 110.5], // accepts above BSL rather than rejecting it
    [110.5, 110.8, 107, 108],
    [108, 109, 106, 108],
  ]);
  const pivots = {
    highs: [
      { price: 110, index: 1, time: bars[1].time, label: "H1" },
      { price: 109.8, index: 4, time: bars[4].time, label: "H2" },
    ],
    lows: [],
  };
  const pools = detectLiquidityPools(bars, pivots, 0.5, 3);
  assert.equal(pools.some((pool) => pool.side === "BSL"), false, "a close accepted beyond the level must not remain a future liquidity pool");
});

test("liquidity output is limited to one clean, untouched zone per side", () => {
  const bars = makeBars([
    [100, 102, 99, 101],
    [101, 103, 100, 102],
    [102, 110, 101, 104],
    [104, 106, 100, 101],
    [101, 102, 97, 98],
    [98, 105, 97, 104],
    [104, 110.2, 103, 106],
    [106, 107, 101, 102],
    [102, 104, 99, 100],
  ]);
  const pivots = detectSwingPivots(bars, 2, 2);
  const pools = detectLiquidityPools(bars, pivots, 1, 5);
  assert.ok(pools.length <= 2);
  assert.ok(pools.every((pool) => pool.status === "active" && pool.zoneHigh > pool.zoneLow));
  assert.ok(pools.every((pool) => pool.side === "BSL" ? pool.price > 100 : pool.price < 100));
});


test("legacy falling-low trendline labels are suppressed from AI chart overlays", () => {
  assert.equal(shouldSuppressLegacyTrendline({ label: "Falling Low TL" }), true);
  assert.equal(shouldSuppressLegacyTrendline({ label: "Falling Lows TL" }), true);
  assert.equal(shouldSuppressLegacyTrendline({ kind: "falling_lows_line" }), true);
  assert.equal(shouldSuppressLegacyTrendline({ label: "Buy-side Liquidity" }), false);
});
