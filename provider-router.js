/**
 * ZENTRIX provider router.
 * Primary feeds: SiftingIO for FX/metals and Binance public spot for crypto.
 * BiQuote is configured only as a fallback; it is never the preferred chart feed.
 * No provider credentials are shipped to the browser.
 */
export const BINANCE_VISION_REST = "https://data-api.binance.vision/api/v3";
export const BINANCE_VISION_WS = "wss://data-stream.binance.vision/ws";
export const PROVIDER_ADAPTER_STATUS = Object.freeze({
  binance: { live: true, role: "primary_crypto", requiresApiKey: false },
  siftingio: { live: true, role: "primary_fx_metals_equities_reference", requiresApiKey: true },
  biquote: { live: true, role: "fallback_only", requiresApiKey: false },
});
export const BINANCE_TIMEFRAME_MAP = Object.freeze({
  "1m":"1m","5m":"5m","15m":"15m","30m":"30m","1h":"1h","4h":"4h","1d":"1d"
});
export const TIMEFRAME_MS = Object.freeze({
  "1m":60000,"5m":300000,"15m":900000,"30m":1800000,"1h":3600000,"4h":14400000,"1d":86400000
});
const CRYPTO = Object.freeze({
  BTCUSD:{binance:"BTCUSDT",siftingio:"BTCUSD",biquote:"BTCUSD"},
  ETHUSD:{binance:"ETHUSDT",siftingio:"ETHUSD",biquote:"ETHUSD"}
});
const METALS = new Set(["XAUUSD","XAGUSD"]);
const FX = new Set(["EURUSD","GBPUSD"]);
const STOCKS = new Set(["NVDA","US100","NASDAQ"]);
export function resolveProviderRoute(input) {
  const symbol=String(input||"").trim().toUpperCase();
  if(CRYPTO[symbol]) return {
    symbol,assetClass:"crypto",primaryProvider:"Binance",fallbackProvider:"BiQuote",
    browserDirectRest:true,browserDirectWs:true,volumeSupported:true,
    providerSymbols:{binance:CRYPTO[symbol].binance,siftingio:CRYPTO[symbol].siftingio,biquote:CRYPTO[symbol].biquote},
    biQuoteSymbol:CRYPTO[symbol].biquote,
    quoteBasis:"USDT spot proxy",
    note:"Binance public BTCUSDT/ETHUSDT spot is primary. BiQuote USD reference is a separate fallback quote basis and must be explicitly labelled if used."
  };
  if(METALS.has(symbol)) return {
    symbol,assetClass:"commodities",primaryProvider:"SiftingIO",fallbackProvider:"BiQuote",browserDirectRest:false,browserDirectWs:false,
    volumeSupported:false,providerSymbols:{siftingio:symbol,biquote:symbol},biQuoteSymbol:symbol,quoteBasis:"SiftingIO aggregated USD reference (not OANDA broker pricing)",
    note:"SiftingIO aggregated reference candles are primary until an OANDA-aligned feed is configured. BiQuote is fallback only; neither is an executable broker quote."
  };
  if(FX.has(symbol)) return {
    symbol,assetClass:"forex",primaryProvider:"SiftingIO",fallbackProvider:"BiQuote",browserDirectRest:false,browserDirectWs:false,
    volumeSupported:false,providerSymbols:{siftingio:symbol,biquote:symbol},biQuoteSymbol:symbol,quoteBasis:"SiftingIO aggregated FX reference (not broker executable pricing)",
    note:"SiftingIO aggregated reference candles are primary until an OANDA-aligned feed is configured. BiQuote is fallback only; FX source basis can differ from broker quotes."
  };
  if(symbol==="NASDAQ") return {
    symbol,assetClass:"indices",primaryProvider:null,fallbackProvider:"BiQuote",browserDirectRest:false,browserDirectWs:false,
    volumeSupported:false,providerSymbols:{},biQuoteSymbol:null,fallbackBiQuoteSymbol:null,quoteBasis:null,unsupported:true,
    note:"NASDAQ is configured as Nasdaq Composite. No verified BiQuote Composite symbol is available; do not substitute USTEC (Nasdaq-100) or SiftingIO legacy data."
  };
  if(STOCKS.has(symbol)) return {
    symbol,assetClass:symbol==="NVDA"?"stocks":"indices",primaryProvider:symbol==="NVDA"?"SiftingIO":null,fallbackProvider:"BiQuote",browserDirectRest:false,browserDirectWs:false,
    volumeSupported:symbol==="NVDA",providerSymbols:{siftingio:symbol,biquote:symbol==="US100"?"USTEC":symbol},biQuoteSymbol:null,fallbackBiQuoteSymbol:symbol==="US100"?"USTEC":symbol,quoteBasis:symbol==="NVDA"?"SiftingIO NVIDIA equity reference":null,unsupported:symbol!=="NVDA",
    note:symbol==="NVDA"?"SiftingIO NVIDIA reference; regular US market sessions only.":"No verified primary feed is configured for US100. BiQuote USTEC is fallback only and must not be promoted to primary."
  };
  return null;
}
export function siftingIoProductForSymbol(input) {
  const route=resolveProviderRoute(input);
  return ({crypto:"cex",forex:"fx",commodities:"com",stocks:"us"})[route?.assetClass]||null;
}
export function normalizeBinanceKlines(raw,timeframe="1m",nowMs=Date.now()) {
  const closedCandles=[];let formingCandle=null;let rejected=0;
  if(!Array.isArray(raw))return {closedCandles,formingCandle,rejected:1};
  const step=TIMEFRAME_MS[timeframe]||60000;
  for(const k of raw){
    if(!Array.isArray(k)||k.length<7){rejected++;continue;}
    const openMs=Number(k[0]),o=Number(k[1]),h=Number(k[2]),l=Number(k[3]),c=Number(k[4]),volume=Number(k[5]),closeMs=Number(k[6]);
    if(![openMs,o,h,l,c].every(Number.isFinite)||o<=0||h<Math.max(o,c,l)||l>Math.min(o,c,h)){rejected++;continue;}
    const closed=Number.isFinite(closeMs)?closeMs<=nowMs:openMs+step<=nowMs;
    const bar={time:Math.floor(openMs/1000),open:o,high:h,low:l,close:c,volume:Number.isFinite(volume)?volume:null,closed,observedAt:new Date(Number.isFinite(closeMs)?closeMs:openMs+step).toISOString()};
    if(closed)closedCandles.push(bar);else formingCandle={...bar,partial:true};
  }
  closedCandles.sort((a,b)=>a.time-b.time);
  const byTime=new Map(closedCandles.map(x=>[x.time,x]));
  return {closedCandles:[...byTime.values()],formingCandle,rejected};
}
export async function fetchBinanceCandles(internalSymbol,timeframe="15m",limit=300) {
  const route=resolveProviderRoute(internalSymbol),symbol=route?.providerSymbols?.binance,interval=BINANCE_TIMEFRAME_MAP[timeframe];
  if(!symbol||!interval)return {ok:false,provider:"Binance",error:"Unsupported Binance symbol or timeframe."};
  const safeLimit=Math.max(20,Math.min(1000,Number(limit)||300));
  const url=`${BINANCE_VISION_REST}/klines?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${safeLimit}`;
  const response=await fetch(url,{signal:AbortSignal.timeout(10000)});
  if(!response.ok)return {ok:false,provider:"Binance",error:`Binance HTTP ${response.status}`};
  const normalized=normalizeBinanceKlines(await response.json(),timeframe);
  return {ok:normalized.closedCandles.length>0,provider:"Binance",providerSymbol:symbol,quoteBasis:route.quoteBasis,note:route.note,...normalized};
}
export function buildBinanceKlineStreamUrl(internalSymbol,timeframe="1m") {
  const route=resolveProviderRoute(internalSymbol),symbol=route?.providerSymbols?.binance,interval=BINANCE_TIMEFRAME_MAP[timeframe];
  return symbol&&interval?`${BINANCE_VISION_WS}/${symbol.toLowerCase()}@kline_${interval}`:null;
}
