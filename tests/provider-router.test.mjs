import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveProviderRoute,
  normalizeBinanceKlines,
  buildBinanceKlineStreamUrl,
  siftingIoProductForSymbol,
} from "../provider-router.js";

test("routes crypto to Binance first and uses SiftingIO as explicit fallback", () => {
  const btc=resolveProviderRoute("BTCUSD");
  assert.equal(btc.assetClass,"crypto");
  assert.equal(btc.primaryProvider,"Binance");
  assert.equal(btc.fallbackProvider,"BiQuote");
  assert.equal(btc.biQuoteSymbol,"BTCUSD");
  assert.equal(btc.providerSymbols.binance,"BTCUSDT");
  assert.equal(btc.providerSymbols.siftingio,"BTCUSD");
  assert.equal(btc.browserDirectRest,true);
  assert.equal(btc.browserDirectWs,true);

  const eth=resolveProviderRoute("ETHUSD");
  assert.equal(eth.providerSymbols.binance,"ETHUSDT");
  assert.equal(siftingIoProductForSymbol("BTCUSD"),"cex");

  const xau=resolveProviderRoute("XAUUSD");
  assert.equal(xau.assetClass,"commodities");
  assert.equal(xau.primaryProvider,"SiftingIO");
  assert.equal(xau.fallbackProvider,"BiQuote");
  assert.equal(xau.biQuoteSymbol,"XAUUSD");
  assert.equal(xau.providerSymbols.siftingio,"XAUUSD");
  assert.equal(xau.providerSymbols.binance,undefined);
  assert.equal(siftingIoProductForSymbol("XAUUSD"),"com");

  const eur=resolveProviderRoute("EURUSD");
  assert.equal(eur.assetClass,"forex");
  assert.equal(eur.primaryProvider,"SiftingIO");
  assert.equal(eur.fallbackProvider,"BiQuote");
  assert.equal(eur.biQuoteSymbol,"EURUSD");
  assert.equal(eur.providerSymbols.siftingio,"EURUSD");
  assert.equal(siftingIoProductForSymbol("EURUSD"),"fx");

  const nvda=resolveProviderRoute("NVDA");
  assert.equal(nvda.assetClass,"stocks");
  assert.equal(nvda.primaryProvider,"SiftingIO");
  assert.equal(nvda.fallbackProvider,"BiQuote");
  assert.equal(nvda.biQuoteSymbol,null);
  assert.equal(nvda.fallbackBiQuoteSymbol,"NVDA");
  assert.equal(siftingIoProductForSymbol("NVDA"),"us");
  assert.equal(resolveProviderRoute("US100").assetClass,"indices");
  assert.equal(resolveProviderRoute("US100").primaryProvider,null);
  assert.equal(resolveProviderRoute("US100").fallbackProvider,"BiQuote");
  assert.equal(resolveProviderRoute("US100").fallbackBiQuoteSymbol,"USTEC");
  assert.equal(resolveProviderRoute("NASDAQ").assetClass,"indices");
  assert.equal(resolveProviderRoute("NASDAQ").primaryProvider,null);
  assert.equal(resolveProviderRoute("NASDAQ").fallbackProvider,"BiQuote");
  assert.equal(resolveProviderRoute("NASDAQ").biQuoteSymbol,null);
  assert.equal(resolveProviderRoute("NASDAQ").unsupported,true);
  for (const removed of ["USDJPY","AAPL","QQQ","SPY","DIA"]) assert.equal(resolveProviderRoute(removed),null);
  assert.equal(resolveProviderRoute("UNKNOWN"),null);
});

test("normalizeBinanceKlines separates closed vs forming candles and rejects bad OHLC", () => {
  const nowMs=1_766_800_120_000;
  const raw=[
    [1_766_800_000_000,"95000","95100","94900","95050","12.5",1_766_800_059_999],
    [1_766_800_060_000,"95050","95200","95040","95180","3.2",1_766_800_119_999],
    [1_766_800_120_000,"95180","95250","95150","95220","0.9",1_766_800_179_999],
    [1_766_799_940_000,"95000","94000","94900","94950","1.0",1_766_799_999_999],
  ];
  const res=normalizeBinanceKlines(raw,"1m",nowMs);
  assert.equal(res.closedCandles.length,2);
  assert.equal(res.formingCandle.closed,false);
  assert.equal(res.formingCandle.close,95220);
  assert.equal(res.rejected,1);
  assert.equal(res.closedCandles[0].volume,12.5);
});

test("buildBinanceKlineStreamUrl returns valid public WS stream URL for crypto only", () => {
  assert.equal(buildBinanceKlineStreamUrl("BTCUSD","15m"),"wss://data-stream.binance.vision/ws/btcusdt@kline_15m");
  assert.equal(buildBinanceKlineStreamUrl("XAUUSD","15m"),null);
  assert.equal(buildBinanceKlineStreamUrl("EURUSD","1h"),null);
});
