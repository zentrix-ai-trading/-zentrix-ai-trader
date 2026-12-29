/**
 * ZENTRIX BiQuote adapter.
 * Public REST + SignalR feed. No API key is required for documented read endpoints.
 * Never maps NASDAQ Composite to US Tech 100; those are different indices.
 */
export const BIQUOTE_BASE = "https://biquote.io";
export const BIQUOTE_TIMEFRAMES = Object.freeze(["1m","5m","15m","30m","1h","4h","1d"]);
export const BIQUOTE_SYMBOLS = Object.freeze({
  XAUUSD: { symbol: "XAUUSD", assetClass: "commodities", quoteBasis: "BiQuote indicative broker CFD reference" },
  XAGUSD: { symbol: "XAGUSD", assetClass: "commodities", quoteBasis: "BiQuote indicative broker CFD reference" },
  EURUSD: { symbol: "EURUSD", assetClass: "forex", quoteBasis: "BiQuote indicative broker FX reference" },
  GBPUSD: { symbol: "GBPUSD", assetClass: "forex", quoteBasis: "BiQuote indicative broker FX reference" },
  BTCUSD: { symbol: "BTCUSD", assetClass: "crypto", quoteBasis: "BiQuote BTC/USD reference" },
  ETHUSD: { symbol: "ETHUSD", assetClass: "crypto", quoteBasis: "BiQuote ETH/USD reference" },
  NVDA: { symbol: "NVDA", assetClass: "stocks", quoteBasis: "BiQuote NVDA equity CFD/reference" },
  US100: { symbol: "USTEC", assetClass: "indices", quoteBasis: "BiQuote US Tech 100 CFD; Nasdaq-100 proxy, not Nasdaq Composite" },
  // NASDAQ is deliberately excluded: Nasdaq Composite (COMP) is not US Tech 100 (USTEC).
});
const TF_MS = Object.freeze({ "1m":60000,"5m":300000,"15m":900000,"30m":1800000,"1h":3600000,"4h":14400000,"1d":86400000 });
const finitePositive = v => Number.isFinite(Number(v)) && Number(v) > 0;

export function resolveBiQuoteSymbol(internalSymbol) {
  return BIQUOTE_SYMBOLS[String(internalSymbol || "").trim().toUpperCase()] || null;
}
export function resolveBiQuoteInternalSymbol(providerSymbol) {
  const value=String(providerSymbol || "").trim().toUpperCase();
  return Object.entries(BIQUOTE_SYMBOLS).find(([key,spec]) =>
    key === value || String(spec.symbol).toUpperCase() === value
  )?.[0] || null;
}

export function normalizeBiQuoteBars(payload, timeframe, nowMs = Date.now()) {
  const bars = Array.isArray(payload?.bars) ? payload.bars : Array.isArray(payload) ? payload : [];
  const step = TF_MS[timeframe];
  if (!step) return { closedCandles: [], formingCandle: null, rejected: bars.length, error: "Unsupported BiQuote timeframe." };
  const byTime = new Map();
  let formingCandle = null, rejected = 0;
  for (const raw of bars) {
    const timeMs = Date.parse(raw?.openTime);
    const o = Number(raw?.open), h = Number(raw?.high), l = Number(raw?.low), c = Number(raw?.close);
    if (!Number.isFinite(timeMs) || ![o,h,l,c].every(finitePositive) || h < Math.max(o,c,l) || l > Math.min(o,c,h)) { rejected++; continue; }
    const time = Math.floor(timeMs / 1000);
    const isOpen = raw?.isOpen === true;
    const bar = { time, open:o, high:h, low:l, close:c, closed:!isOpen,
      ...(Number.isFinite(Number(raw?.volume)) && Number(raw.volume) > 0 ? { volume:Number(raw.volume) } : {}),
      ...(Number.isFinite(Number(raw?.tickVolume)) && Number(raw.tickVolume) >= 0 ? { tickVolume:Number(raw.tickVolume) } : {}),
      observedAt: new Date(timeMs + (isOpen ? 0 : step)).toISOString() };
    if (isOpen) {
      if (timeMs <= nowMs && nowMs < timeMs + step) formingCandle = { ...bar, partial:true };
      else rejected++;
    } else if (timeMs + step <= nowMs + 5000) {
      const prior = byTime.get(time);
      if (prior && (prior.open!==o || prior.high!==h || prior.low!==l || prior.close!==c)) { byTime.delete(time); rejected++; }
      else byTime.set(time,bar);
    } else rejected++;
  }
  return { closedCandles:[...byTime.values()].sort((a,b)=>a.time-b.time), formingCandle, rejected };
}

export async function fetchBiQuoteCandles(internalSymbol, timeframe = "1m", limit = 350) {
  const spec = resolveBiQuoteSymbol(internalSymbol);
  if (!spec) return { ok:false, provider:"BiQuote", error:"No verified BiQuote symbol mapping for " + internalSymbol };
  if (!BIQUOTE_TIMEFRAMES.includes(timeframe)) return { ok:false, provider:"BiQuote", error:"Unsupported BiQuote timeframe " + timeframe };
  const safeLimit = Math.max(20, Math.min(1000, Number(limit) || 350));
  const url = BIQUOTE_BASE + "/api/" + encodeURIComponent(spec.symbol) + "/ohlc?interval=" + encodeURIComponent(timeframe) + "&limit=" + safeLimit;
  let response = null, payload = null, lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      response = await fetch(url, { signal:AbortSignal.timeout(12000), headers:{ Accept:"application/json" } });
      if (response.status === 429 || [500,502,503,504].includes(response.status)) {
        const detail = await response.clone().json().catch(()=>null);
        lastError = String(detail?.message || detail?.error || "BiQuote temporary HTTP "+response.status);
        if (attempt < 2) { await new Promise(resolve=>setTimeout(resolve,250*(attempt+1))); continue; }
      }
      payload = await response.json().catch(()=>null);
      break;
    } catch (error) {
      lastError = String(error?.message || error).slice(0,180);
      if (attempt < 2) { await new Promise(resolve=>setTimeout(resolve,250*(attempt+1))); continue; }
    }
  }
  if (!response) return { ok:false, provider:"BiQuote", providerSymbol:spec.symbol,
    error:"BiQuote candle request failed after 3 attempts: "+(lastError||"network error") };
  if (!response.ok) return { ok:false, provider:"BiQuote", providerSymbol:spec.symbol, httpStatus:response.status,
    error:String(payload?.message || payload?.error || "BiQuote OHLC HTTP " + response.status).slice(0,220) };
  const normalized = normalizeBiQuoteBars(payload,timeframe);
  if (!normalized.closedCandles.length && !normalized.formingCandle) return { ok:false, provider:"BiQuote", providerSymbol:spec.symbol,
    error:"BiQuote returned no valid candles for " + spec.symbol + " " + timeframe, ...normalized };
  return { ok:true, provider:"BiQuote", providerSymbol:spec.symbol, quoteBasis:spec.quoteBasis, ...normalized };
}

/**
 * SignalR JSON hub transport. Negotiates a WebSocket connection, performs the
 * SignalR JSON handshake, invokes Subscribe([symbols]), and emits ReceiveTick.
 * Callbacks: onTick(tick), onState(state,detail). Returns { close }.
 */
export async function connectBiQuoteSignalR(symbols, { onTick = () => {}, onState = () => {} } = {}) {
  const requested = [...new Set((Array.isArray(symbols) ? symbols : [symbols]).map(s=>String(s).toUpperCase()).filter(Boolean))];
  if (!requested.length) throw new Error("At least one BiQuote symbol is required.");
  onState("negotiating");
  const negotiate = await fetch(BIQUOTE_BASE + "/hubs/tick/negotiate?negotiateVersion=1", {
    method:"POST", headers:{ "Content-Type":"text/plain;charset=UTF-8" }, body:"", signal:AbortSignal.timeout(10000)
  });
  if (!negotiate.ok) throw new Error("BiQuote SignalR negotiate failed (HTTP " + negotiate.status + ").");
  const info = await negotiate.json();
  if (!info?.connectionToken) throw new Error("BiQuote SignalR did not return a connection token.");
  const url = "wss://biquote.io/hubs/tick?id=" + encodeURIComponent(info.connectionToken);
  const socket = new WebSocket(url);
  let buffer = "", ready = false, closed = false, pingTimer = null, subscriptionsVerified = false;
  const close = () => { closed=true; if(pingTimer)clearInterval(pingTimer); try{socket.close(1000,"ZENTRIX stream closed");}catch(_){} };
  socket.onopen = () => {
    socket.send(JSON.stringify({ protocol:"json", version:1 }) + "\u001e");
  };
  socket.onmessage = event => {
    buffer += String(event.data);
    const chunks = buffer.split("\u001e"); buffer = chunks.pop() || "";
    for (const chunk of chunks) {
      if (!chunk) continue;
      let message; try { message=JSON.parse(chunk); } catch (_) { onState("protocol_error","Invalid SignalR JSON frame."); continue; }
      if (!ready) {
        if (message.error) { onState("error",String(message.error)); close(); return; }
        ready=true;
        socket.send(JSON.stringify({ type:1, invocationId:"zentrix-subscribe", target:"Subscribe", arguments:[requested] }) + "\u001e");
        pingTimer=setInterval(()=>{if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type:6})+"\u001e");},25000);
        onState("transport_connected",{symbols:requested});
        continue;
      }
      if (message.type===1 && message.target==="ReceiveTick" && message.arguments?.[0]) {
        const tick=message.arguments[0];
        if (subscriptionsVerified && requested.includes(String(tick.symbol||"").toUpperCase())) onTick(tick);
      } else if (message.type===3 && message.invocationId==="zentrix-subscribe") {
        if(message.error){onState("subscription_error",String(message.error));close();return;}
        socket.send(JSON.stringify({type:1,invocationId:"zentrix-subscriptions-check",target:"GetSubscriptions",arguments:[]})+"\u001e");
      } else if (message.type===3 && message.invocationId==="zentrix-subscriptions-check") {
        if(message.error){onState("subscription_error",String(message.error));close();return;}
        const actual=Array.isArray(message.result)?message.result.map(s=>String(s).toUpperCase()):[];
        const missing=requested.filter(s=>!actual.includes(s));
        if(missing.length){onState("subscription_error","BiQuote did not confirm subscriptions for: "+missing.join(", "));close();return;}
        subscriptionsVerified=true;
        onState("subscribed",{symbols:requested,confirmedSubscriptions:actual});
      } else if (message.type===7) { onState("closed",message); close(); }
    }
  };
  socket.onerror = () => onState("socket_error","BiQuote SignalR WebSocket error.");
  socket.onclose = event => { if(pingTimer)clearInterval(pingTimer); if(!closed)onState("disconnected",{code:event.code,reason:event.reason}); };
  await new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>{close();reject(new Error("BiQuote SignalR connection/subscription verification timed out."));},20000);
    const prior=onState;
    onState=(state,detail)=>{prior(state,detail);if(state==="subscribed"){clearTimeout(timeout);resolve();}if(state==="error"||state==="subscription_error"){clearTimeout(timeout);reject(new Error(String(detail)));}};
    socket.addEventListener("error",()=>{clearTimeout(timeout);reject(new Error("BiQuote WebSocket failed to connect."));},{once:true});
  });
  return { close, socket, symbols:requested };
}

/** Full nine-instrument audit: strict quotes, every documented OHLC interval,
 * and one shared SignalR subscription window. No database writes are performed. */
export async function auditBiQuotePortfolio({ tickWindowMs = 10000, onProgress = () => {} } = {}) {
  const portfolio = ["XAUUSD","XAGUSD","EURUSD","GBPUSD","BTCUSD","ETHUSD","NVDA","US100","NASDAQ"];
  const supported = portfolio.filter(symbol => resolveBiQuoteSymbol(symbol));
  const report = {};
  for (const symbol of portfolio) {
    const spec = resolveBiQuoteSymbol(symbol);
    report[symbol] = { providerSymbol:spec?.symbol || null, mapping:spec ? "mapped" : "unsupported_mapping",
      quote:{status:"not_tested"}, timeframes:{}, signalr:{connected:false,tickCount:0,lastTickAt:null} };
  }
  for (let offset=0; offset<supported.length; offset+=2) {
    const batch=supported.slice(offset,offset+2);
    await Promise.all(batch.map(async internal => {
    const spec = resolveBiQuoteSymbol(internal);
    const quoteJob = (async()=>{
      try {
        const response=await fetch(BIQUOTE_BASE+"/api/"+encodeURIComponent(spec.symbol)+"?allowStale=false",{signal:AbortSignal.timeout(10000),headers:{Accept:"application/json"}});
        const data=await response.json().catch(()=>null);
        const timestamp=Date.parse(data?.timestamp||"");
        const age=Number.isFinite(timestamp)?Math.round((Date.now()-timestamp)/1000):null;
        const bid=Number(data?.bid),ask=Number(data?.ask),mid=Number(data?.mid);
        const valid=[bid,ask,mid].every(finitePositive)&&ask>=bid;
        report[internal].quote={status:response.ok&&valid&&age!==null&&age>=0&&age<=300?"fresh":"not_fresh_or_invalid",
          httpStatus:response.status,timestamp:data?.timestamp||null,ageSeconds:age,bid:valid?bid:null,ask:valid?ask:null,mid:valid?mid:null,
          marketState:data?.marketState||null,source:data?.source||null};
      } catch(error) { report[internal].quote={status:"request_error",error:String(error?.message||error).slice(0,180)}; }
    })();
    const candleJobs=BIQUOTE_TIMEFRAMES.map(async tf=>{
      try {
        const result=await fetchBiQuoteCandles(internal,tf,250);
        report[internal].timeframes[tf]={ok:result.ok===true,closedBars:result.closedCandles?.length||0,
          hasForming:!!result.formingCandle,httpStatus:result.httpStatus||200,error:result.ok?null:result.error||"no valid bars"};
      } catch(error) { report[internal].timeframes[tf]={ok:false,closedBars:0,hasForming:false,error:String(error?.message||error).slice(0,180)}; }
    });
    await Promise.all([quoteJob,...candleJobs]);
    onProgress({symbol:internal,done:true});
    }));
  }
  let connection=null, connectionError=null;
  try {
    connection=await connectBiQuoteSignalR(supported.map(s=>resolveBiQuoteSymbol(s).symbol),{
      onState:(state,detail)=>{ if(state==="subscribed")for(const s of supported)report[s].signalr.connected=true;
        if(["error","socket_error","subscription_error"].includes(state))connectionError=String(typeof detail==="string"?detail:JSON.stringify(detail||{})); },
      onTick:(tick)=>{
        const symbol=String(tick?.symbol||"").toUpperCase();
        const internal=supported.find(s=>resolveBiQuoteSymbol(s).symbol===symbol);
        if(!internal)return;
        report[internal].signalr.tickCount++;
        report[internal].signalr.lastTickAt=tick.timestamp||new Date().toISOString();
        report[internal].signalr.lastMid=Number(tick.mid)||null;
      }
    });
    await new Promise(resolve=>setTimeout(resolve,Math.max(3000,Math.min(20000,tickWindowMs))));
  } catch(error) { connectionError=String(error?.message||error).slice(0,180); }
  finally { try{connection?.close();}catch(_){} }
  for(const symbol of supported){
    report[symbol].signalr.error=connectionError;
    report[symbol].status=report[symbol].signalr.tickCount>0&&report[symbol].quote.status==="fresh"?"live_tick_verified":
      Object.values(report[symbol].timeframes).some(x=>x.ok)?"rest_only_or_waiting_for_live_tick":"no_verified_data";
  }
  report.NASDAQ.status="unsupported_mapping";
  return {provider:"BiQuote",checkedAt:new Date().toISOString(),tickWindowMs:Math.max(3000,Math.min(20000,tickWindowMs)),
    timeframeOrder:BIQUOTE_TIMEFRAMES,instruments:report};
}
