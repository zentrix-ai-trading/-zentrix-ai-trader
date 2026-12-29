/**
 * ZENTRIX market-data routing.
 * Vela is the chart engine; BiQuote is the sole market-data provider.
 * No alternate provider, broker feed, or silent quote-basis substitution is allowed.
 */
export const PROVIDER_ADAPTER_STATUS = Object.freeze({
  biquote: { live: true, role: "sole_market_data_provider", requiresApiKey: false },
});
export const BIQUOTE_TIMEFRAME_MAP = Object.freeze({
  "1m":"1m","5m":"5m","15m":"15m","30m":"30m","1h":"1h","4h":"4h","1d":"1d"
});
export const TIMEFRAME_MS = Object.freeze({
  "1m":60000,"5m":300000,"15m":900000,"30m":1800000,"1h":3600000,"4h":14400000,"1d":86400000
});
export function resolveProviderRoute(input) {
  const symbol=String(input||"").trim().toUpperCase();
  const { resolveBiQuoteSymbol } = globalThis.__zentrixBiQuoteAdapter || {};
  const known = {
    XAUUSD:"XAUUSD", XAGUSD:"XAGUSD", EURUSD:"EURUSD", GBPUSD:"GBPUSD",
    BTCUSD:"BTCUSD", ETHUSD:"ETHUSD", NVDA:"NVDA", US100:"USTEC"
  };
  const providerSymbol=known[symbol];
  if(!providerSymbol) {
    return symbol==="NASDAQ" ? {
      symbol,assetClass:"indices",primaryProvider:null,fallbackProvider:null,
      browserDirectRest:false,browserDirectWs:false,volumeSupported:false,
      providerSymbols:{},biQuoteSymbol:null,unsupported:true,
      note:"No verified BiQuote Nasdaq Composite mapping is available. USTEC is Nasdaq-100 and is not an equivalent substitute."
    } : null;
  }
  const quoteBasis = ({
    XAUUSD:"BiQuote indicative broker CFD reference",
    XAGUSD:"BiQuote indicative broker CFD reference",
    EURUSD:"BiQuote indicative broker FX reference",
    GBPUSD:"BiQuote indicative broker FX reference",
    BTCUSD:"BiQuote BTC/USD reference",
    ETHUSD:"BiQuote ETH/USD reference",
    NVDA:"BiQuote NVDA equity CFD/reference",
    US100:"BiQuote US Tech 100 CFD; Nasdaq-100 proxy, not Nasdaq Composite"
  })[symbol];
  return {
    symbol,
    assetClass:({XAUUSD:"commodities",XAGUSD:"commodities",EURUSD:"forex",GBPUSD:"forex",BTCUSD:"crypto",ETHUSD:"crypto",NVDA:"stocks",US100:"indices"})[symbol],
    primaryProvider:"BiQuote",fallbackProvider:null,
    browserDirectRest:false,browserDirectWs:false,
    volumeSupported:false,
    providerSymbols:{biquote:providerSymbol},
    biQuoteSymbol:providerSymbol,
    quoteBasis,
    note:"BiQuote is the sole configured market-data source. Vela renders its validated candles; no other provider is used as a fallback."
  };
}
export function normalizeBinanceKlines() {
  throw new Error("Binance is not an enabled ZENTRIX market-data provider.");
}
export function buildBinanceKlineStreamUrl() { return null; }
