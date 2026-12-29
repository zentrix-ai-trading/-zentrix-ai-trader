import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { resolveProviderRoute } from "../provider-router.js";
import { resolveBiQuoteSymbol } from "../biquote-adapter.js";

const app=readFileSync(new URL("../app.js",import.meta.url),"utf8");

test("Vela registers the configured primary and explicitly permitted fallback providers",()=>{
  assert.match(app,/providers:createZentrixVelaProviders\(\)/);
  assert.match(app,/return \{siftingio:\(\)=>makeProvider\("siftingio"\),biquote:\(\)=>makeProvider\("biquote"\),binance:\(\)=>makeProvider\("binance"\)\}/);
  assert.match(app,/async listSymbols\(\)[\s\S]{0,500}ticker:item\.providerSymbol/,"each Vela provider must publish bare provider tickers");
  assert.match(app,/async getBars\(ticker,velaTimeframe,range=\{\}\)/);
});

test("SiftingIO remains the primary FX/metals/equities reference route and is read from its own stored rows",()=>{
  assert.match(app,/if\(primary==="SiftingIO"\)add\("SiftingIO"/);
  assert.match(app,/filter\("raw_metadata->>provider_name","eq","SiftingIO"\)/);
  assert.match(app,/force_provider:"SiftingIO"/);
  assert.match(app,/provider:"SiftingIO",providerSymbol,quoteBasis/);
});

test("BiQuote and Binance are only selected according to the route or an explicit fallback",()=>{
  assert.match(app,/if\(primary==="Binance"\)add\("Binance"/);
  assert.match(app,/if\(fallback==="BiQuote"\)/);
  assert.match(app,/"explicit fallback"/);
  assert.match(app,/if\(providerKey!==key\)throw new Error\("Vela provider namespace mismatch/);
  assert.match(app,/no verified primary or explicitly mapped fallback provider/i);
});

test("Vela startup and market switches wait for history and require validated bars",()=>{
  assert.match(app,/await zentrixVelaPreview\.chart\.ready\(\)/);
  assert.match(app,/await chart\.historyComplete\(\)/);
  assert.match(app,/await chart\.setMarket\(\{symbol:candidate\.key\+":"\+candidate\.providerSymbol,timeframe:velaTimeframe\}\)/);
  assert.match(app,/"30m":"30m"/);
  assert.match(app,/history completed with only .* validated candles; at least 20 are required/);
  assert.match(app,/for\(let attempt=0;attempt<2;attempt\+\+\)/);
  assert.match(app,/attempt===0&&transient/);
  assert.match(app,/return \{\.\.\.candidate,cached,failures:\[\.\.\.failures\]\}/);
  assert.match(app,/Primary provider diagnostics/);
  assert.match(app,/if\(syncInFlight\)\{[\s\S]{0,160}await syncInFlight/);
  assert.match(app,/Vela refresh was superseded by a newer market or timeframe selection/);
  assert.match(app,/setAttribute\("data-zentrix-loading","true"\)/);
  assert.match(app,/activeChartProvider===cachedResult\.provider&&mapped\.internal===selectedSymbol\(\)/);
  assert.match(app,/zentrixVelaBarsCache\.delete\(symbol\+"\|"\+timeframe\)/);
  assert.match(app,/localMtfAnalysis=null;mtfBarsCache=\{\};pinnedCursor=null/);
  assert.match(app,/chart-price/);
  assert.match(app,/cached\?\.result\?\.provider!==candidate\.provider\|\|cached\?\.result\?\.providerSymbol!==candidate\.providerSymbol/);
  assert.match(app,/velaEntryRaw\?\.result\?\.provider===activeChartProvider/);
  assert.match(app,/const targetSymbol=zentrixVelaRequired\?selectedSymbol\(\)/);
  assert.match(app,/const snap=zentrixVelaRequired/);
  assert.match(app,/zentrixVelaRequired\?NaN:Number/);
  assert.match(app,/function calcChartPrice\(\)\{if\(zentrixVelaRequired&&\(!zentrixVelaPreviewActive/);

  assert.match(app,/NO VERIFIED PROVIDER DATA/);
  assert.match(app,/let zentrixVelaRequired = true/);
  assert.match(app,/if\(zentrixVelaRequired\)\{/);
  assert.match(app,/if\(zentrixVelaRequired\)return/);
  assert.match(app,/zentrixVelaRequired\|\|!row/);
  assert.match(app,/zentrixVelaRequired&&\(!zentrixVelaPreviewActive\|\|!activeChartProvider\)/);
  assert.match(app,/let zentrixVelaStartupPromise=null/);
  assert.match(app,/Retrying latest user selection after superseded request failed/);
  assert.match(app,/for\(let attempt=0;attempt<6;attempt\+\+\)/);
  assert.match(app,/if\(latestSymbol===requestedSymbol&&latestTimeframe===requestedTimeframe\)throw error/);
  assert.match(app,/if\(!selected\)throw lastStartupError/);
  assert.match(app,/const velaStartup=toggleZentrixVelaPreview\(true\);\s*initChatHistory\(\)\.catch/);
  assert.match(app,/legacy chart fallback is disabled/);


});

test("live ticks can be ingested while Vela is active without requiring the hidden legacy series",()=>{
  assert.match(app,/\(!candleSeries&&!zentrixVelaPreviewActive\)/);
  assert.match(app,/activeChartProvider==="BiQuote"&&resolveBiQuoteSymbol\(symbol\)/);
  assert.match(app,/route\?\.browserDirectWs&&activeChartProvider==="Binance"/);
  assert.match(app,/liveMatches=zentrixVelaPreviewActive&&mapped\.internal===selectedSymbol\(\)/);
  assert.match(app,/void connectLiveMarketStream\(\)/);
});


test("AI multi-timeframe analysis uses only the Vela-selected provider",()=>{
  assert.match(app,/fetchZentrixProviderHistory\(selectedProvider,symbol,tf,250\)/);
  assert.match(app,/res\.provider!==selectedProvider/);
  assert.match(app,/provider:selectedProvider/);
  assert.match(app,/if\(selectedProvider==="BiQuote"\)/);
});

test("market analysis stays blocked until Vela has a verified provider-routed snapshot",()=>{
  assert.match(app,/if\(marketMode&&!zentrixVelaPreviewActive\)\{throw new Error\("Market analysis is blocked because Vela has not loaded a verified snapshot from the configured provider route/);
});



function makeVelaAdapterHarness({siftingRows=[]}={}) {
  const sourceStart=app.indexOf("function resolveZentrixVelaProviderCandidates(symbol) {");
  const sourceEnd=app.indexOf("async function syncZentrixVelaMarket()",sourceStart);
  assert.ok(sourceStart>=0&&sourceEnd>sourceStart,"Vela adapter source block must exist");
  const filters=[];
  const query=()=>{
    const builder={
      select(){return this;},
      eq(){return this;},
      filter(...args){filters.push(args);return this;},
      order(){return this;},
      limit(){return Promise.resolve({data:siftingRows,error:null});}
    };
    return builder;
  };
  const makeBars=()=>Array.from({length:25},(_,index)=>({
    time:Math.floor(Date.now()/1000)-(25-index)*60,
    open:100,high:102,low:99,close:101,closed:true
  }));
  const context={
    resolveProviderRoute,
    resolveBiQuoteSymbol,
    document:{querySelectorAll:()=>["XAUUSD","BTCUSD","US100","NASDAQ"].map(value=>({value}))},
    supabase:{
      from:()=>query(),
      functions:{invoke:async()=>({data:{ok:false,error:"SiftingIO sync unavailable in test"},error:null})}
    },
    validateClosedCandles:(rows)=>({
      bars:rows.map(row=>({
        time:Math.floor(new Date(row.observed_at).getTime()/1000),
        open:Number(row.open_price),high:Number(row.high_price),
        low:Number(row.low_price),close:Number(row.close_price),closed:true
      })),
      rejected:[],duplicatesRemoved:0
    }),
    fetchBiQuoteCandles:async symbol=>({
      ok:true,provider:"BiQuote",providerSymbol:resolveBiQuoteSymbol(symbol)?.symbol||symbol,
      quoteBasis:resolveBiQuoteSymbol(symbol)?.quoteBasis||"BiQuote test reference",
      closedCandles:makeBars(),formingCandle:null,rejected:0
    }),
    fetchBinanceCandles:async symbol=>({
      ok:true,provider:"Binance",providerSymbol:symbol==="BTCUSD"?"BTCUSDT":symbol,
      quoteBasis:"Binance USDT spot reference",closedCandles:makeBars(),formingCandle:null,rejected:0
    }),
    zentrixVelaBarsCache:new Map(),
    zentrixVelaPreviewActive:false,
    selectedSymbol:()=>"XAUUSD",
    activeTf:"1m",
    activeChartProvider:"SiftingIO",
    setTimeout:(callback)=>{callback();return 1;},
    console:{warn(){},error(){},log(){}}
  };
  runInNewContext(app.slice(sourceStart,sourceEnd),context);
  return {context,filters};
}

test("actual Vela adapters expose bare tickers and preserve provider-specific history",async()=>{
  const rows=Array.from({length:25},(_,index)=>({
    observed_at:new Date(Date.now()-(25-index)*60000).toISOString(),
    open_price:100,high_price:102,low_price:99,close_price:101
  }));
  const row=rows[0];
  const {context,filters}=makeVelaAdapterHarness({siftingRows:rows});
  const providers=context.createZentrixVelaProviders();
  const siftingSymbols=Array.from(await providers.siftingio().listSymbols(),item=>item.ticker);
  const biQuoteSymbols=Array.from(await providers.biquote().listSymbols(),item=>item.ticker);
  const binanceSymbols=Array.from(await providers.binance().listSymbols(),item=>item.ticker);
  assert.ok(siftingSymbols.includes("XAUUSD"));
  assert.ok(biQuoteSymbols.includes("USTEC"));
  assert.ok(binanceSymbols.includes("BTCUSDT"));
  const bars=await providers.siftingio().getBars("XAUUSD","1",{});
  assert.equal(bars.length,25);
  assert.equal(bars[0].time,Math.floor(new Date(row.observed_at).getTime()/1000)*1000);
  assert.deepEqual(Array.from(filters[0]),["raw_metadata->>provider_name","eq","SiftingIO"]);
  assert.equal(context.zentrixVelaBarsCache.get("XAUUSD|1m").result.provider,"SiftingIO");
  const binanceBars=await providers.binance().getBars("BTCUSDT","1",{});
  assert.equal(binanceBars.length,25);
  assert.equal(context.zentrixVelaBarsCache.get("BTCUSD|1m").result.provider,"Binance");
  assert.equal(context.zentrixVelaBarsCache.get("BTCUSD|1m").result.providerSymbol,"BTCUSDT");
  const biQuoteBars=await providers.biquote().getBars("USTEC","1",{});
  assert.equal(biQuoteBars.length,25);
  assert.equal(context.zentrixVelaBarsCache.get("US100|1m").result.provider,"BiQuote");
  assert.equal(context.zentrixVelaBarsCache.get("US100|1m").result.providerSymbol,"USTEC");
  const setMarketCalls=[];
  let failOnce=true;
  const chart={async setMarket(args){setMarketCalls.push(args);if(failOnce){failOnce=false;throw new Error("network timeout");}const [provider,ticker]=args.symbol.split(":");await providers[provider]().getBars(ticker,args.timeframe,{});},async historyComplete(){}};
  const selected=await context.loadZentrixVelaMarket(chart,"XAUUSD","1m");
  assert.equal(selected.provider,"SiftingIO");
  assert.equal(selected.role,"primary");
  assert.equal(setMarketCalls[0].timeframe,"1");
  assert.equal(setMarketCalls[1].timeframe,"1");
  const timeframeMap=[["5m","5"],["15m","15"],["30m","30m"],["1h","60"],["4h","240"],["1d","D"]];
  for(const [appTf] of timeframeMap)await context.loadZentrixVelaMarket(chart,"XAUUSD",appTf);
  assert.deepEqual(setMarketCalls.slice(2).map(call=>call.timeframe),timeframeMap.map(([,velaTf])=>velaTf));
  const pinned=await context.loadZentrixVelaMarket(chart,"XAUUSD","5m","BiQuote");
  assert.equal(pinned.provider,"BiQuote");
  assert.equal(setMarketCalls.at(-1).symbol,"biquote:XAUUSD");
  await assert.rejects(()=>context.loadZentrixVelaMarket(chart,"XAUUSD","5m","Binance"),/active ZENTRIX market source Binance has no verified route/);
  await assert.rejects(()=>providers.siftingio().getBars("biquote:XAUUSD","1",{}),/provider namespace mismatch/);
});

test("Vela explicitly falls back to BiQuote only after SiftingIO history fails",async()=>{
  const {context}=makeVelaAdapterHarness({siftingRows:[]});
  const providers=context.createZentrixVelaProviders();
  const calls=[];
  const chart={
    async setMarket({symbol,timeframe}){
      calls.push({symbol,timeframe});
      const [provider,ticker]=symbol.split(":");
      await providers[provider]().getBars(ticker,timeframe,{});
    },
    async historyComplete(){}
  };
  const selected=await context.loadZentrixVelaMarket(chart,"XAUUSD","1m");
  assert.equal(selected.provider,"BiQuote");
  assert.equal(selected.role,"explicit fallback");
  assert.deepEqual(calls.map(call=>call.symbol),["siftingio:XAUUSD","biquote:XAUUSD"]);
  assert.deepEqual(calls.map(call=>call.timeframe),["1","1"]);
  assert.equal(selected.cached.result.quoteBasis,resolveBiQuoteSymbol("XAUUSD").quoteBasis);
});

test("Vela keeps crypto on Binance first and never invents a Nasdaq Composite mapping",()=>{
  const {context}=makeVelaAdapterHarness();
  const supported=["XAUUSD","XAGUSD","EURUSD","GBPUSD","BTCUSD","ETHUSD","NVDA","US100"];
  for(const symbol of supported)assert.ok(context.resolveZentrixVelaProviderCandidates(symbol).length>0,symbol+" must have a verified Vela provider route");
  const crypto=Array.from(context.resolveZentrixVelaProviderCandidates("BTCUSD"),item=>[item.provider,item.providerSymbol,item.role]);
  assert.deepEqual(crypto,[["Binance","BTCUSDT","primary"],["BiQuote","BTCUSD","explicit fallback"]]);
  assert.deepEqual(Array.from(context.resolveZentrixVelaProviderCandidates("US100"),item=>[item.provider,item.providerSymbol,item.role]),[["BiQuote","USTEC","explicit fallback"]]);
  assert.equal(context.resolveZentrixVelaProviderCandidates("NASDAQ").length,0);
});
