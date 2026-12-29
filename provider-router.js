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
const BIQUOTE_ROUTES = Object.freeze({
  XAUUSD:{assetClass:"commodities",providerSymbol:"XAUUSD",quoteBasis:"BiQuote indicative broker CFD reference"},
  XAGUSD:{assetClass:"commodities",providerSymbol:"XAGUSD",quoteBasis:"BiQuote indicative broker CFD reference"},
  EURUSD:{assetClass:"forex",providerSymbol:"EURUSD",quoteBasis:"BiQuote indicative broker FX reference"},
  GBPUSD:{assetClass:"forex",providerSymbol:"GBPUSD",quoteBasis:"BiQuote indicative broker FX reference"},
  BTCUSD:{assetClass:"crypto",providerSymbol:"BTCUSD",quoteBasis:"BiQuote BTC/USD reference"},
  ETHUSD:{assetClass:"crypto",providerSymbol:"ETHUSD",quoteBasis:"BiQuote ETH/USD reference"},
  NVDA:{assetClass:"stocks",providerSymbol:"NVDA",quoteBasis:"BiQuote NVDA equity CFD/reference"},
  US100:{assetClass:"indices",providerSymbol:"USTEC",quoteBasis:"BiQuote US Tech 100 CFD; Nasdaq-100 proxy, not Nasdaq Composite"}
});
export function resolveProviderRoute(input) {
  const symbol=String(input||"").trim().toUpperCase();
  const route=BIQUOTE_ROUTES[symbol];
  if(route)return {
    symbol,assetClass:route.assetClass,primaryProvider:"BiQuote",fallbackProvider:null,
    browserDirectRest:false,browserDirectWs:false,volumeSupported:false,
    providerSymbols:{biquote:route.providerSymbol},biQuoteSymbol:route.providerSymbol,
    quoteBasis:route.quoteBasis,
    note:"BiQuote is the sole configured market-data source. Vela renders its validated candles; no other provider is used as a fallback."
  };
  if(symbol==="NASDAQ")return {
    symbol,assetClass:"indices",primaryProvider:null,fallbackProvider:null,
    browserDirectRest:false,browserDirectWs:false,volumeSupported:false,
    providerSymbols:{},biQuoteSymbol:null,unsupported:true,
    note:"No verified BiQuote Nasdaq Composite mapping is available. USTEC is Nasdaq-100 and is not an equivalent substitute."
  };
  return null;
}

export async function fetchBinanceCandles() {
  return {ok:false,provider:"Binance",error:"Binance is not an enabled ZENTRIX market-data provider."};
}
export function buildBinanceKlineStreamUrl() { return null; }
