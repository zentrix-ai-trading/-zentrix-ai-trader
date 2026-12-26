import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_CHART_PRESET,
  DEFAULT_TRANSACTION_COSTS,
  buildCostSensitivityGrid,
  resolveStrategyProfile,
  buildOptionalDataStatus,
} from "../strategy-config.js";
import {
  normalizeBars,
  computeIndicators,
  detectSwingPivots,
  detectStructureEvents,
  detectImpulsiveTrend,
  analyzeTimeframe,
  analyzeMultiTimeframe,
} from "../analysis-engine.js";
import { buildMarketDataSnapshot, validateClosedCandles } from "../market-data-contract.js";

function makeTrendBars(count, startPrice = 50000, stepDelta = 120, stepSec = 900, startSec = 1_766_700_000, withVolume = false) {
  return Array.from({ length: count }, (_, i) => {
    const o = startPrice + i * stepDelta;
    const c = o + stepDelta * 0.95;
    const h = Math.max(o, c) + Math.abs(stepDelta) * 0.2;
    const l = Math.min(o, c) - Math.abs(stepDelta) * 0.15;
    const bar = { time: startSec + i * stepSec, open: o, high: h, low: l, close: c };
    if (withVolume) bar.volume = 10 + (i === count - 1 ? 25 : (i % 5) * 2);
    return bar;
  });
}

function makePullbackTrend(count, startPrice = 45000, delta = 40, stepSec = 900, startSec = 1_766_700_000) {
  const out = [];
  let p = startPrice;
  for (let i = 0; i < count; i++) {
    const w = i % 6 === 3 ? -delta * 2.2 : i % 6 === 4 ? -delta * 1.4 : delta * 1.6;
    const o = p;
    const c = o + w;
    out.push({
      time: startSec + i * stepSec,
      open: o,
      high: Math.max(o, c) + Math.abs(delta) * 0.6,
      low: Math.min(o, c) - Math.abs(delta) * 0.6,
      close: c,
    });
    p = c;
  }
  return out;
}

test("Phase 0: strategy-config defaults, preset, cost sensitivity grid, and non-mutation", () => {
  assert.equal(DEFAULT_CHART_PRESET, "clean_trading_view");
  assert.equal(DEFAULT_TRANSACTION_COSTS.status, "illustrative_uncalibrated");

  const btc1m = resolveStrategyProfile({ symbol: "BTCUSD", timeframe: "1m" });
  const fx15m = resolveStrategyProfile({ symbol: "EURUSD", timeframe: "15m", regime: "high_volatility" });
  const custom = resolveStrategyProfile({ symbol: "XAUUSD", timeframe: "1h", overrides: { slAtrBufferMult: 0.6 } });

  assert.equal(btc1m.profileMeta.assetClass, "crypto");
  assert.equal(btc1m.pivotLeft, 3);
  assert.equal(btc1m.pivotRight, 3);
  assert.equal(btc1m.profileMeta.validation_status, "initial_hypothesis_unvalidated");
  assert.equal(btc1m.costs.feeBpsRoundTrip, 10);
  assert.equal(btc1m.costs.slippageBpsPerSide, 2);

  assert.equal(fx15m.profileMeta.assetClass, "forex");
  assert.equal(fx15m.pivotRight, 2);
  assert.equal(fx15m.slAtrBufferMult, 0.45);
  assert.equal(fx15m.costs.spreadBps, 1.2);

  assert.equal(custom.slAtrBufferMult, 0.6);
  assert.equal(custom.profileMeta.validation_status, "custom_override_unvalidated");

  const grid = buildCostSensitivityGrid(btc1m.costs);
  assert.equal(grid.length, 4);
  assert.equal(grid[0].feeBpsRoundTrip, 0);
  assert.equal(grid[3].feeBpsRoundTrip, 20);
  assert.equal(grid[3].slippageBpsPerSide, 4);
});

test("Phase 0: optional_data_status honestly separates available spot volume from missing feeds", () => {
  const btcBars = makeTrendBars(25, 50000, 100, 900, 1_766_700_000, true);
  const fxBars = makeTrendBars(25, 1.08, 0.0005, 900, 1_766_700_000, false);

  const btcSnap = buildMarketDataSnapshot({
    symbol: "BTCUSD", timeframe: "15m", provider: "Binance", providerSymbol: "BTCUSDT", quoteBasis: "USDT spot proxy", closedCandles: btcBars,
  });
  const fxSnap = buildMarketDataSnapshot({
    symbol: "EURUSD", timeframe: "15m", provider: "Twelve Data", providerSymbol: "EUR/USD", quoteBasis: "spot FX/metal reference", closedCandles: fxBars,
  });

  assert.equal(btcSnap.optionalDataStatus.volume.available, true);
  assert.equal(btcSnap.optionalDataStatus.volume.kind, "exchange_spot_volume");
  assert.equal(btcSnap.optionalDataStatus.order_flow.available, false);
  assert.equal(btcSnap.optionalDataStatus.macro_news.available, false);
  assert.equal(btcSnap.optionalDataStatus.intermarket.available, false);

  assert.equal(fxSnap.optionalDataStatus.volume.available, false);
  assert.equal(fxSnap.optionalDataStatus.order_flow.available, false);

  // validateClosedCandles preserves optional volume cleanly
  const tupleRes = validateClosedCandles([[1_766_700_000, 100, 105, 99, 103, 42.5]], "15m");
  assert.equal(tupleRes.bars[0].volume, 42.5);
  const helper = buildOptionalDataStatus({ hasVolume: false });
  assert.equal(helper.volume.available, false);
});

test("Phase 1: strict look-ahead invariance — appending future bars never alters past events on 1m or 15m", () => {
  const cutoffIdx = 45;
  for (const tf of ["1m", "15m"]) {
    const step = tf === "1m" ? 60 : 900;
    const right = tf === "1m" ? 3 : 2;
    const baseBars = makePullbackTrend(cutoffIdx + 1, 50000, 35, step);
    const futureWildBars = [
      ...baseBars,
      ...Array.from({ length: 18 }, (_, k) => {
        const last = baseBars.at(-1).close;
        const swing = k % 2 === 0 ? 450 : -520;
        const o = last + swing * 0.2;
        const c = o + swing;
        return {
          time: baseBars.at(-1).time + (k + 1) * step,
          open: o,
          high: Math.max(o, c) + 200,
          low: Math.min(o, c) - 200,
          close: c,
        };
      }),
    ];

    const pBase = detectSwingPivots(baseBars, right, right);
    const pFuture = detectSwingPivots(futureWildBars, right, right);
    const evBase = detectStructureEvents(baseBars, pBase, 40, { pivotRight: right });
    const evFuture = detectStructureEvents(futureWildBars, pFuture, 40, { pivotRight: right });

    const pastEventsBase = evBase.events.filter((e) => e.index <= cutoffIdx);
    const pastEventsFuture = evFuture.events.filter((e) => e.index <= cutoffIdx);
    assert.deepEqual(
      pastEventsFuture.map(({ index, type, direction, price, swingIndex }) => ({ index, type, direction, price, swingIndex })),
      pastEventsBase.map(({ index, type, direction, price, swingIndex }) => ({ index, type, direction, price, swingIndex })),
      `look-ahead leak detected on ${tf} events`
    );

    // Also assert EVERY event only references swings strictly confirmed at (index - right) or earlier
    for (const e of evFuture.events) {
      assert.ok(e.swingIndex <= e.index - right, `${tf} event at ${e.index} used unconfirmed swing ${e.swingIndex} (right=${right})`);
    }
    for (const s of evFuture.sweeps) {
      assert.ok(s.swingIndex <= s.index - right, `${tf} sweep at ${s.index} used unconfirmed swing ${s.swingIndex} (right=${right})`);
    }
  }
});

test("Phase 1: no-pullback impulsive pump & dump detected as developing_impulsive_trend (not direction=none)", () => {
  const bullPump = makeTrendBars(50, 50000, 120, 900);
  const bearDump = makeTrendBars(50, 56000, -120, 900);

  const rBull = analyzeTimeframe(bullPump, "15m", { symbol: "BTCUSD", skipFreshness: true });
  const rBear = analyzeTimeframe(bearDump, "15m", { symbol: "BTCUSD", skipFreshness: true });

  assert.equal(rBull.direction, "buy");
  assert.equal(rBull.directionSource, "developing_impulsive_trend");
  assert.equal(rBull.confirmationStatus, "developing");
  assert.equal(rBull.impulseTrend.direction, "buy");

  assert.equal(rBear.direction, "sell");
  assert.equal(rBear.directionSource, "developing_impulsive_trend");
  assert.equal(rBear.confirmationStatus, "developing");
  assert.equal(rBear.impulseTrend.direction, "sell");

  // Direct helper unit check
  const ind = computeIndicators(bullPump);
  assert.equal(detectImpulsiveTrend(bullPump, ind).direction, "buy");
});

test("Phase 1: pure oscillating sine-wave chop stays range_bound with direction=none", () => {
  const chop = Array.from({ length: 50 }, (_, i) => {
    const o = 50000 + Math.sin(i * 0.9) * 200;
    const c = o + Math.cos(i * 0.9) * 90;
    return {
      time: 1_766_700_000 + i * 900,
      open: o,
      high: Math.max(o, c) + 60,
      low: Math.min(o, c) - 60,
      close: c,
    };
  });
  const res = analyzeTimeframe(chop, "15m", { symbol: "BTCUSD", skipFreshness: true });
  assert.equal(res.marketCondition.condition, "range_bound");
  assert.equal(res.direction, "none");
  assert.equal(res.directionSource, "range_bound_no_breakout");
});

test("Phase 1: normalizeBars preserves real volume, computes Bollinger (20,2), Donchian (20), and RVOL20 honestly", () => {
  const withVol = makeTrendBars(35, 50000, 80, 900, 1_766_700_000, true);
  const normVol = normalizeBars(withVol);
  assert.equal(normVol.at(-1).volume, 35);

  const indVol = computeIndicators(normVol);
  assert.equal(indVol.volume_based_metrics.available, true);
  assert.equal(indVol.volume_based_metrics.kind, "candle_exchange_volume");
  assert.ok(indVol.volume_based_metrics.rvol20 > 1.5, "spike bar should yield elevated RVOL20");
  assert.ok(indVol.volatility.bollinger20_2.upper > indVol.volatility.bollinger20_2.middle);
  assert.ok(indVol.volatility.bollinger20_2.middle > indVol.volatility.bollinger20_2.lower);
  assert.ok(indVol.breakout_reference.donchian20.high > indVol.breakout_reference.donchian20.low);
  assert.equal(indVol.breakout_reference.status, "close_above_prior_20_bar_high");

  const ohlcOnly = makeTrendBars(35, 1.08, 0.0005, 900, 1_766_700_000, false);
  const indNoVol = computeIndicators(ohlcOnly);
  assert.equal(indNoVol.volume_based_metrics.available, false);

  const mtf = analyzeMultiTimeframe("BTCUSD", { "15m": withVol }, { activeTimeframe: "15m", skipFreshness: true });
  assert.equal(mtf.optional_data_status.volume.available, true);
  assert.equal(mtf.strategy_profile_used.assetClass, "crypto");
  assert.equal(mtf.direction_source, "developing_impulsive_trend");
});
