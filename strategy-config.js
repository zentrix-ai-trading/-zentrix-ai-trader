/**
 * ZENTRIX AI Trading — Centralized Configurable Strategy Parameters & Disclosures
 *
 * All analytical thresholds live here, keyed by (assetClass, timeframe, regime).
 * Every default value is explicitly labeled "initial_hypothesis_unvalidated" until
 * validated out-of-sample through the chronological backtesting harness (Phase 8).
 * Nothing in this module claims guaranteed profitability or calibrated probabilities.
 */

export const DEFAULT_CHART_PRESET = "clean_trading_view";

export const DEFAULT_TRANSACTION_COSTS = Object.freeze({
  status: "illustrative_uncalibrated",
  note: "Illustrative assumptions only — NOT verified broker/exchange fees or realized slippage.",
  crypto: Object.freeze({
    feeBpsRoundTrip: 10,
    slippageBpsPerSide: 2,
    spreadBps: 0,
  }),
  forex: Object.freeze({
    feeBpsRoundTrip: 0,
    slippageBpsPerSide: 0.5,
    spreadBps: 1.2,
  }),
  metal: Object.freeze({
    feeBpsRoundTrip: 0,
    slippageBpsPerSide: 1.0,
    spreadBps: 2.0,
  }),
  etf_proxy: Object.freeze({
    feeBpsRoundTrip: 2,
    slippageBpsPerSide: 1.0,
    spreadBps: 0.5,
  }),
});

export function buildCostSensitivityGrid(baseCost) {
  const fee = Number(baseCost?.feeBpsRoundTrip ?? 10);
  const slip = Number(baseCost?.slippageBpsPerSide ?? 2);
  const spread = Number(baseCost?.spreadBps ?? 0);
  return [
    { label: "zero_cost_reference", feeBpsRoundTrip: 0, slippageBpsPerSide: 0, spreadBps: 0 },
    { label: "base_illustrative", feeBpsRoundTrip: fee, slippageBpsPerSide: slip, spreadBps: spread },
    { label: "stress_1_5x", feeBpsRoundTrip: fee * 1.5, slippageBpsPerSide: slip * 1.5, spreadBps: spread * 1.5 },
    { label: "stress_2x", feeBpsRoundTrip: fee * 2, slippageBpsPerSide: slip * 2, spreadBps: spread * 2 },
  ];
}

export const BASE_STRATEGY_PARAMS = Object.freeze({
  validation_status: "initial_hypothesis_unvalidated",
  minBarsForStructure: 15,
  minBarsForImpulseTrend: 15,
  pivotLeft: 2,
  pivotRight: 2,
  dealingRangeLookback: 40,
  eventRecencyBars: 6,
  eqToleranceAtrRatio: 0.22,
  eqTolerancePricePct: 0.0005,
  displacementAtrMult: 0.9,
  fvgDisplacementAtrMult: 1.1,
  fvgMinGapAtrRatio: 0.1,
  srToleranceAtrRatio: 0.45,
  srTolerancePricePct: 0.0012,
  slAtrBufferMult: 0.35,
  minSlAtrMult: 0.5,
  adxTrendingThreshold: 25,
  adxImpulsiveThreshold: 22,
  adxRangingThreshold: 18,
  atrCompressedRatio: 0.72,
  atrElevatedRatio: 1.1,
  atrExpandingRatio: 1.35,
  pdEquilibriumLow: 0.48,
  pdEquilibriumHigh: 0.52,
  extendedEntryLongMaxPct: 0.85,
  extendedEntryShortMinPct: 0.15,
  impulseDirectionalCloseRatio: 0.68,
  impulseMinEmaSeparationPct: 0.002,
  impulseMinBodyToAtr: 0.35,
  harmonicRatioTolerance: 0.05,
  minSampleSizeForStats: 30,
  minRiskRewardPreferred: 1.5,
  scoreFamilyCaps: Object.freeze({
    htf_context: 25,
    structure_trigger: 25,
    liquidity_location: 20,
    momentum_regime: 15,
    volume_participation: 10,
    pattern_confluence: 5,
  }),
});

const ASSET_CLASS_OVERRIDES = Object.freeze({
  crypto: Object.freeze({
    eqTolerancePricePct: 0.0008,
    srTolerancePricePct: 0.002,
    impulseMinEmaSeparationPct: 0.003,
  }),
  forex: Object.freeze({
    eqTolerancePricePct: 0.00025,
    srTolerancePricePct: 0.0006,
    impulseMinEmaSeparationPct: 0.0008,
  }),
  metal: Object.freeze({
    eqTolerancePricePct: 0.0004,
    srTolerancePricePct: 0.001,
    impulseMinEmaSeparationPct: 0.0015,
  }),
  etf_proxy: Object.freeze({
    eqTolerancePricePct: 0.0004,
    srTolerancePricePct: 0.001,
    impulseMinEmaSeparationPct: 0.0012,
  }),
});

const TIMEFRAME_OVERRIDES = Object.freeze({
  "1m": Object.freeze({ pivotLeft: 3, pivotRight: 3, eventRecencyBars: 8 }),
  "5m": Object.freeze({ pivotLeft: 2, pivotRight: 2, eventRecencyBars: 6 }),
  "15m": Object.freeze({ pivotLeft: 2, pivotRight: 2, eventRecencyBars: 6 }),
  "30m": Object.freeze({ pivotLeft: 2, pivotRight: 2, eventRecencyBars: 6 }),
  "1h": Object.freeze({ pivotLeft: 2, pivotRight: 2, eventRecencyBars: 6 }),
  "4h": Object.freeze({ pivotLeft: 2, pivotRight: 2, eventRecencyBars: 5 }),
  "1d": Object.freeze({ pivotLeft: 2, pivotRight: 2, eventRecencyBars: 5 }),
});

const REGIME_OVERRIDES = Object.freeze({
  high_volatility: Object.freeze({ slAtrBufferMult: 0.45, displacementAtrMult: 1.05 }),
  low_volatility: Object.freeze({ slAtrBufferMult: 0.3, fvgMinGapAtrRatio: 0.12 }),
  ranging: Object.freeze({ extendedEntryLongMaxPct: 0.72, extendedEntryShortMinPct: 0.28 }),
});

export function inferAssetClass(symbol) {
  const s = String(symbol || "").trim().toUpperCase();
  if (s === "BTCUSD" || s === "ETHUSD" || s.endsWith("USDT")) return "crypto";
  if (s === "XAUUSD" || s === "XAGUSD") return "metal";
  if (s === "QQQ" || s === "SPY" || s === "DIA") return "etf_proxy";
  return "forex";
}

/**
 * Resolve a fresh, non-mutated strategy profile for (assetClass, timeframe, regime).
 */
export function resolveStrategyProfile({
  symbol = null,
  assetClass = null,
  timeframe = "15m",
  regime = null,
  overrides = null,
} = {}) {
  const resolvedClass = assetClass || inferAssetClass(symbol);
  const classOv = ASSET_CLASS_OVERRIDES[resolvedClass] || {};
  const tfOv = TIMEFRAME_OVERRIDES[timeframe] || {};
  const regOv = regime ? (REGIME_OVERRIDES[regime] || {}) : {};
  const costs = DEFAULT_TRANSACTION_COSTS[resolvedClass] || DEFAULT_TRANSACTION_COSTS.crypto;

  return {
    ...BASE_STRATEGY_PARAMS,
    ...classOv,
    ...tfOv,
    ...regOv,
    ...(overrides && typeof overrides === "object" ? overrides : {}),
    scoreFamilyCaps: {
      ...BASE_STRATEGY_PARAMS.scoreFamilyCaps,
      ...(overrides?.scoreFamilyCaps || {}),
    },
    costs: {
      ...costs,
      status: DEFAULT_TRANSACTION_COSTS.status,
      ...(overrides?.costs || {}),
    },
    profileMeta: {
      assetClass: resolvedClass,
      timeframe,
      regime: regime || "unspecified",
      validation_status: overrides ? "custom_override_unvalidated" : BASE_STRATEGY_PARAMS.validation_status,
      note: "Configurable profile thresholds; validate out-of-sample before treating any setting as optimal.",
    },
  };
}

/**
 * Canonical optional-data disclosure object.
 * Missing optional data is always disclosed explicitly — never fabricated,
 * and never treated as an automatic blanket rejection of core price-action analysis.
 */
export function buildOptionalDataStatus({
  hasVolume = false,
  volumeKind = null,
  volumeReason = null,
  macroNews = null,
  intermarket = null,
  orderFlow = null,
  brokerSpecs = null,
} = {}) {
  return {
    volume: hasVolume
      ? {
          available: true,
          kind: volumeKind || "exchange_spot_volume",
          optional: true,
          note: "Candle-level exchange spot volume available; NOT order-book CVD or institutional footprint.",
        }
      : {
          available: false,
          kind: null,
          optional: true,
          reason: volumeReason || "OHLC-only feed; VWAP, OBV, RVOL, and volume profile are unavailable.",
        },
    macro_news: macroNews?.available
      ? { available: true, optional: true, fresh: Boolean(macroNews.fresh), blocked: Boolean(macroNews.blocked), detail: macroNews.detail || null }
      : { available: false, optional: true, reason: macroNews?.reason || "No economic calendar feed attached to this analysis snapshot." },
    intermarket: intermarket?.available
      ? { available: true, optional: true, detail: intermarket.detail || null }
      : { available: false, optional: true, reason: intermarket?.reason || "No intermarket/correlation series supplied (e.g. DXY, yields)." },
    order_flow: orderFlow?.available
      ? { available: true, optional: true, detail: orderFlow.detail || null }
      : { available: false, optional: true, reason: orderFlow?.reason || "No tick-level bid/ask delta, DOM, footprint, or positioning feed supplied." },
    broker_specs: brokerSpecs?.available
      ? { available: true, optional: true, detail: brokerSpecs.detail || null }
      : { available: false, optional: true, reason: brokerSpecs?.reason || "No verified broker contract specs attached; sizing remains illustrative only." },
  };
}
