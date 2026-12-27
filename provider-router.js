/**
 * ZENTRIX provider router.
 * Binance is the primary direct feed for BTC/ETH spot. SiftingIO is the
 * server-side reference feed for FX, commodities, US equities and crypto fallback.
 * No provider credentials are shipped to the browser.
 */
export const BINANCE_VISION_REST = "https://data-api.binance.vision/api/v3";
export const BINANCE_VISION_WS = "wss://data-stream.binance.vision/ws";
export const PROVIDER_ADAPTER_STATUS = Object.freeze({
  binance: { live: true, role: "primary_crypto", requiresApiKey: false },
  siftingio: { live: true, role: "multi_asset_reference_and_crypto_fallback", requiresApiKey: true },
});
export const BINANCE_TIMEFRAME_MAP = Object.freeze({
  "1m":"1m","5m":"5m","15m":"15m","30m":"30m","1h":"1h","4h":"4h","1d":"1d"
});
export const TIMEFRAME_MS = Object.freeze({
  "1m":60000,"5m":300000,"15m":900000,"30m":1800000,"1h":3600000,"4h":14400000,"1d":86400000
});
const CRYPTO = Object.freeze({
  BTCUSD:{binance:"BTCUSDT",siftingio:"BTCUSD"},
  ETHUSD:{binance:"ETHUSDT",siftingio:"ETHUSD"}
});
const METALS = new Set(["XAUUSD","XAGUSD"]);
const FX = new Set(["EURUSD","GBPUSD","USDJPY","USDCHF","USDCAD","AUDUSD","NZDUSD","EURJPY","GBPJPY","EURGBP","EURCHF","EURCAD","EURAUD","EURNZD","GBPCHF","GBPCAD","GBPAUD","GBPNZD","AUDJPY","AUDCAD","AUDCHF","AUDNZD","NZDJPY","NZDCAD","NZDCHF","CADJPY","CADCHF","CHFJPY"]);
const STOCKS = new Set(["NVDA","US100","NASDAQ"]);
export function resolveProviderRoute(input) {
  const symbol=String(input||"").trim().toUpperCase();
  if(CRYPTO[symbol]) return {
    symbol,assetClass:"crypto",primaryProvider:"Binance",fallbackProvider:"SiftingIO",
    browserDirectRest:true,browserDirectWs:true,volumeSupported:true,
    providerSymbols:{binance:CRYPTO[symbol].binance,siftingio:CRYPTO[symbol].siftingio},
    quoteBasis:"USDT spot proxy",
    note:"Binance USDT spot is primary. SiftingIO aggregated USD reference is used only as an explicitly labelled fallback."
  };
  if(METALS.has(symbol)) return {
    symbol,assetClass:"commodities",primaryProvider:"SiftingIO",browserDirectRest:false,browserDirectWs:false,
    volumeSupported:false,providerSymbols:{siftingio:symbol},quoteBasis:"aggregated USD commodity reference",
    note:"SiftingIO aggregated spot commodity reference; not a broker execution quote."
  };
  if(FX.has(symbol)) return {
    symbol,assetClass:"forex",primaryProvider:"SiftingIO",browserDirectRest:false,browserDirectWs:false,
    volumeSupported:false,providerSymbols:{siftingio:symbol},quoteBasis:"aggregated FX reference",
    note:"SiftingIO aggregated forex reference; price basis may differ across liquidity sources."
  };
  if(STOCKS.has(symbol)) return {
    symbol,assetClass:symbol==="NVDA"?"stocks":"indices",primaryProvider:"SiftingIO",browserDirectRest:false,browserDirectWs:false,
    volumeSupported:symbol==="NVDA",providerSymbols:{siftingio:symbol},quoteBasis:symbol==="NVDA"?"US listed equity reference":"aggregated US index reference",
    note:symbol==="NVDA"?"SiftingIO NVIDIA reference bars; regular US market sessions only.":"SiftingIO index reference bars; provider symbol entitlement and naming must be confirmed before live trading use."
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
