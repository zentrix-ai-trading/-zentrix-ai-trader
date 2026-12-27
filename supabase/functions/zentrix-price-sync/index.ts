import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-zentrix-cron-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

type Frame = { timeframe: string; interval: string; ms: number; size: number };
const frames: Frame[] = [
  { interval: "1m", timeframe: "1m", ms: 60_000, size: 350 },
  { interval: "5m", timeframe: "5m", ms: 300_000, size: 250 },
  { interval: "15m", timeframe: "15m", ms: 900_000, size: 250 },
  { interval: "30m", timeframe: "30m", ms: 1_800_000, size: 250 },
  { interval: "1h", timeframe: "1h", ms: 3_600_000, size: 200 },
  { interval: "1d", timeframe: "1d", ms: 86_400_000, size: 200 },
];
const freshness: Record<string, number> = {
  "1m": 180_000, "5m": 420_000, "15m": 1_020_000,
  "30m": 1_920_000, "1h": 3_720_000, "4h": 15_000_000, "1d": 259_200_000,
};
const symbols: Record<string, { path: string; providerSymbol: string; assetClass: string }> = {};
for (const s of ["EURUSD","GBPUSD"]) symbols[s] = { path: "forex", providerSymbol: s, assetClass: "forex" };
for (const s of ["BTCUSD","ETHUSD"]) symbols[s] = { path: "crypto", providerSymbol: s, assetClass: "crypto" };
for (const s of ["XAUUSD","XAGUSD"]) symbols[s] = { path: "commodities", providerSymbol: s, assetClass: "commodities" };
for (const s of ["NVDA"]) symbols[s] = { path: "stocks", providerSymbol: s, assetClass: "stocks" };
// Index symbols remain intentionally disabled until SiftingIO symbol mapping and entitlement are verified.

function normalizeRows(raw: any[], frame: Frame, now: number, assetClass = "") {
  const byOpen = new Map<number, any>();
  let rejected = 0;
  for (const bar of raw) {
    const openTime = Number(bar?.t);
    const o = Number(bar?.o), h = Number(bar?.h), l = Number(bar?.l), c = Number(bar?.c);
    const v = Number(bar?.v);
    if (![openTime,o,h,l,c].every(Number.isFinite) || openTime <= 0 || o <= 0 ||
        h < Math.max(o,c,l) || l > Math.min(o,c,h)) { rejected++; continue; }
    const closeTime = openTime + frame.ms;
    if (closeTime > now) continue;
    // Provider candles must start on their declared UTC interval boundary.
    if (openTime % frame.ms !== 0) { rejected++; continue; }
    const normalized = { openTime, closeTime, o, h, l, c, volume: Number.isFinite(v) ? v : null };
    const prior = byOpen.get(openTime);
    // Reject conflicting duplicate timestamps instead of silently letting last row win.
    if (prior && (prior.o !== o || prior.h !== h || prior.l !== l || prior.c !== c)) {
      byOpen.delete(openTime); rejected++; continue;
    }
    byOpen.set(openTime, normalized);
  }
  return { candles: [...byOpen.values()].sort((a,b)=>a.openTime-b.openTime), rejected };
}
function aggregate4h(hourBars: any[], now: number, assetClass = "") {
  // US equity hourly bars are session-anchored (e.g. 09:30 ET), not UTC-hour
  // aligned. Group each contiguous regular-session run from its first bar.
  if (assetClass === "stocks") {
    const sorted = [...hourBars].sort((a,b)=>a.openTime-b.openTime);
    const sessions: any[][] = [];
    for (const bar of sorted) {
      const current = sessions[sessions.length-1];
      if (!current || bar.openTime !== current[current.length-1].openTime + 3_600_000) sessions.push([bar]);
      else current.push(bar);
    }
    return sessions.flatMap(session => {
      const output: any[] = [];
      for (let i=0; i+4<=session.length; i+=4) {
        const group = session.slice(i,i+4);
        const openTime = group[0].openTime, closeTime = group[3].closeTime;
        if (closeTime > now) continue;
        output.push({openTime,closeTime,o:group[0].o,h:Math.max(...group.map(x=>x.h)),
          l:Math.min(...group.map(x=>x.l)),c:group[3].c,
          volume:group.reduce((sum,x)=>sum+(Number(x.volume)||0),0)});
      }
      return output;
    });
  }
  const groups = new Map<number, any[]>();
  for (const bar of hourBars) {
    const bucket = Math.floor(bar.openTime / 14_400_000) * 14_400_000;
    if (bucket + 14_400_000 > now) continue;
    const group = groups.get(bucket) ?? [];
    group.push(bar); groups.set(bucket, group);
  }
  return [...groups.entries()].flatMap(([bucket, group]) => {
    group.sort((a,b)=>a.openTime-b.openTime);
    if (group.length !== 4 || group.some((b,i)=>b.openTime !== bucket + i*3_600_000) ||
        group.some(b=>b.closeTime !== b.openTime + 3_600_000)) return [];
    return [{ openTime: bucket, closeTime: bucket+14_400_000, o: group[0].o,
      h: Math.max(...group.map(x=>x.h)), l: Math.min(...group.map(x=>x.l)),
      c: group[3].c, volume: group.reduce((sum,x)=>sum+(Number(x.volume)||0),0) }];
  });
}
let lastSiftingRequestAt = 0;
async function throttleSiftingRequests() {
  const waitMs = Math.max(0, 1_100 - (Date.now() - lastSiftingRequestAt));
  if (waitMs) await new Promise(resolve => setTimeout(resolve, waitMs));
  lastSiftingRequestAt = Date.now();
}
async function fetchBars(key: string, symbol: string, spec: {path:string;providerSymbol:string;assetClass:string}, frame: Frame) {
  const baseUrl = new URL(`https://api.sifting.io/v1/hist/${spec.path}/${encodeURIComponent(spec.providerSymbol)}/bars`);
  baseUrl.searchParams.set("interval", frame.interval);
  // Bound the requested window to recent chart history, then follow SiftingIO's
  // opaque cursor so a capped page can never masquerade as a complete response.
  // Pull enough context to repair multi-month chart gaps, not just a tiny recent page.
  // The page cursor handles intervals whose requested range exceeds one provider page.
  const lookbackByTimeframe: Record<string, number> = {
    "1m": (spec.path === "forex" || spec.path === "commodities" || spec.path === "stocks") ? 5 * 86_400_000 : 6 * 3_600_000,
    "5m": 3 * 86_400_000,
    "15m": 14 * 86_400_000,
    "30m": 30 * 86_400_000,
    "1h": 90 * 86_400_000,
    "4h": 365 * 86_400_000,
    "1d": 730 * 86_400_000,
  };
  const lookbackMs = lookbackByTimeframe[frame.timeframe] ?? 14 * 86_400_000;
  baseUrl.searchParams.set("start", new Date(Date.now() - lookbackMs).toISOString());
  baseUrl.searchParams.set("limit", String(spec.path === "stocks" ? 1000 : 2000));
  const collected: any[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    const url = new URL(baseUrl);
    if (cursor) url.searchParams.set("cursor", cursor);
    let response: Response | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      await throttleSiftingRequests();
      response = await fetch(url, {
        headers: { "X-API-Key": key, "Accept": "application/json", "Accept-Encoding": "gzip" },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status !== 429 || attempt === 2) break;
      await new Promise(resolve => setTimeout(resolve, 2_500 * (attempt + 1)));
    }
    if (!response) throw new Error("SiftingIO request did not produce a response.");
    const text = await response.text();
    let payload: any;
    try { payload = JSON.parse(text); } catch { throw new Error("SiftingIO returned a non-JSON response (HTTP " + response.status + ")."); }
    if (!response.ok || !Array.isArray(payload?.data)) {
      const detail = String(payload?.message ?? payload?.error ?? "No OHLCV data array returned").slice(0,180);
      throw new Error("SiftingIO " + spec.providerSymbol + " " + frame.interval + " failed (HTTP " + response.status + "): " + detail);
    }
    collected.push(...payload.data);
    const next = typeof payload?.meta?.next_cursor === "string" && payload.meta.next_cursor.length
      ? payload.meta.next_cursor : null;
    if (!next) break;
    if (seenCursors.has(next)) throw new Error("SiftingIO returned a repeated pagination cursor for " + spec.providerSymbol + ".");
    seenCursors.add(next);
    cursor = next;
    if (page === 9) throw new Error("SiftingIO history exceeded the safe 10-page sync cap; refusing partial-history success.");
  }
  return normalizeRows(collected, frame, Date.now(), spec.assetClass);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const publishable = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}").default;
    const secret = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}").default;
    if (!url || !publishable || !secret) return reply({ error: "Supabase server configuration is incomplete" }, 503);
    const admin = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: cronAuth } = await admin.from("zentrix_cron_auth").select("secret").eq("id",1).maybeSingle();
    const cronToken = req.headers.get("x-zentrix-cron-token");
    const isCron = Boolean(cronToken && cronAuth?.secret && cronToken === cronAuth.secret);
    if (!isCron) {
      const authHeader = req.headers.get("Authorization");
      if (!authHeader?.startsWith("Bearer ")) return reply({ error: "Authentication required" }, 401);
      const userClient = createClient(url, publishable, {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data, error } = await userClient.auth.getUser();
      if (error || !data.user) return reply({ error: "Invalid or expired session" }, 401);
      const { data: owner, error: ownerError } = await admin.from("zentrix_owner_access").select("user_id").eq("user_id",data.user.id).maybeSingle();
      if (ownerError || !owner) return reply({ error: "Private workspace access denied", code: "PRIVATE_WORKSPACE" }, 403);
    } else {
      const { data: owner, error } = await admin.from("zentrix_owner_access").select("user_id").limit(1).maybeSingle();
      if (error || !owner) return reply({ error: "Private owner configuration is missing." }, 503);
    }

    const body = await req.json();
    const apiKey = String(Deno.env.get("SIFTINGIO_API_KEY") ?? "").trim();
    if (!apiKey) return reply({ error:"SiftingIO is not configured. Add SIFTINGIO_API_KEY to Supabase Edge Function Secrets." },503);
    const { data: source, error: sourceError } = await admin.from("data_sources")
      .select("id").eq("provider","SiftingIO").eq("data_category","price").single();
    if (sourceError || !source) throw new Error("SiftingIO price source record is missing.");

    // Protected scheduled full refresh: all seven confirmed SiftingIO symbols and
    // every UI timeframe. Index aliases are excluded until provider mapping is proven.
    if (isCron && body?.all_active_markets === true) {
      const baseTimeframes = frames.map(x=>x.timeframe);
      const summary: Record<string,Record<string,number>> = {};
      const errors: Record<string,Record<string,string>> = {};
      const batchMarkets = body?.market ? [String(body.market).trim().toUpperCase()] : Object.keys(symbols);
      if (batchMarkets.some(market => !symbols[market])) return reply({error:"Batch market is not enabled for SiftingIO",supported:Object.keys(symbols)},400);
      let totalStored = 0;
      for (const market of batchMarkets) {
        const spec = symbols[market];
        const marketRows: Record<string,any[]> = {};
        summary[market] = {};
        errors[market] = {};
        for (const tf of baseTimeframes) {
          try {
            const frame=frames.find(x=>x.timeframe===tf)!;
            const fetched=await fetchBars(apiKey,market,spec,frame);
            if (!fetched.candles.length) throw new Error("No completed candles returned (market may be closed or provider data unavailable).");
            const rows=fetched.candles.map(row=>({
              instrument_symbol:market,source_id:source.id,timeframe:tf,
              observed_at:new Date(row.closeTime).toISOString(),received_at:new Date().toISOString(),
              open_price:row.o,high_price:row.h,low_price:row.l,close_price:row.c,last_price:row.c,
              tick_volume:row.volume,is_delayed:false,quality_status:"valid",
              raw_metadata:{provider_name:"SiftingIO",provider_symbol:spec.providerSymbol,asset_class:spec.assetClass,
                provider_timezone:"UTC",candle_open:new Date(row.openTime).toISOString(),closed_candle:true,
                price_component:"aggregated_reference",volume_semantics:spec.assetClass==="stocks"?"shares":spec.assetClass==="forex"?"comparable_source_average_or_zero":"comparable_source_average"}
            }));
            const {error}=await admin.from("market_data").upsert(rows,{onConflict:"source_id,instrument_symbol,timeframe,observed_at"});
            if(error) throw new Error("Scheduled write failed: "+error.message);
            marketRows[tf]=rows;summary[market][tf]=rows.length;totalStored+=rows.length;
          } catch (error) {
            errors[market][tf]=String(error instanceof Error?error.message:error).slice(0,220);
          }
        }
        const hourly=marketRows["1h"] ?? [];
        if(hourly.length){
          const normalized=hourly.map(r=>({openTime:Date.parse(r.raw_metadata.candle_open),closeTime:Date.parse(r.observed_at),
            o:Number(r.open_price),h:Number(r.high_price),l:Number(r.low_price),c:Number(r.close_price),volume:r.tick_volume}));
          const four=aggregate4h(normalized,Date.now(),spec.assetClass);
          if(four.length){
            const rows=four.map(row=>({instrument_symbol:market,source_id:source.id,timeframe:"4h",
              observed_at:new Date(row.closeTime).toISOString(),received_at:new Date().toISOString(),
              open_price:row.o,high_price:row.h,low_price:row.l,close_price:row.c,last_price:row.c,
              tick_volume:row.volume,is_delayed:false,quality_status:"valid",
              raw_metadata:{provider_name:"SiftingIO",provider_symbol:spec.providerSymbol,asset_class:spec.assetClass,
                provider_timezone:"UTC",candle_open:new Date(row.openTime).toISOString(),closed_candle:true,
                price_component:"aggregated_reference",derived_from:"SiftingIO 1h OHLCV",constituent_count:4}}));
            const {error}=await admin.from("market_data").upsert(rows,{onConflict:"source_id,instrument_symbol,timeframe,observed_at"});
            if(error) errors[market]["4h"]="Scheduled write failed: "+error.message;
            else {summary[market]["4h"]=rows.length;totalStored+=rows.length;}
          } else errors[market]["4h"]="Not enough completed 1h candles to construct a 4h candle.";
        } else errors[market]["4h"]="Skipped because the 1h refresh did not succeed.";
        if(Object.keys(errors[market]).length===0) delete errors[market];
      }
      const hasErrors=Object.keys(errors).length>0;
      const statusUpdate:any=hasErrors
        ? {status:"degraded",last_error_at:new Date().toISOString(),
            last_error_summary:Object.entries(errors).map(([market,frames])=>market+": "+Object.entries(frames).map(([tf,msg])=>tf+" "+msg).join(", ")).join(" | ").slice(0,900)}
        : {status:"connected",last_success_at:new Date().toISOString(),last_error_at:null,last_error_summary:null};
      if(totalStored>0) statusUpdate.last_success_at=new Date().toISOString();
      await admin.from("data_sources").update(statusUpdate).eq("id",source.id);
      if(totalStored===0) return reply({ok:false,provider:"SiftingIO",scheduled_full_refresh:true,markets:batchMarkets,
        errors,note:"No new candles were stored. Existing cached history was preserved and is not marked fresh."},502);
      return reply({ok:true,partial:hasErrors,provider:"SiftingIO",scheduled_full_refresh:true,markets:batchMarkets,
        timeframes:[...baseTimeframes,"4h"],stored:summary,errors,
        note:hasErrors
          ?"Partial scheduled refresh. Failed timeframes remain stale; cached history was preserved and cannot qualify a trade."
          :"Scheduled SiftingIO reference-data refresh completed. FX/commodity values are not executable broker quotes."});
    }
    if (isCron && body?.batch_market === true) body.symbol = body.market;
    const symbol = String(body?.symbol ?? "").trim().toUpperCase();
    const spec = symbols[symbol];
    if (!spec) return reply({ error: "Symbol not supported by SiftingIO routing.", supported: Object.keys(symbols) }, 400);
    const requested: string[] = Array.isArray(body?.timeframes)
      ? Array.from(new Set<string>((body.timeframes as unknown[]).map((x: unknown) => String(x))))
      : body?.timeframe ? [String(body.timeframe)] : [...frames.map(x=>x.timeframe),"4h"];
    const allowed = [...frames.map(x=>x.timeframe),"4h"];
    const invalid = requested.filter(x=>!allowed.includes(x));
    if (!requested.length || requested.length>7 || invalid.length) return reply({ error:"Invalid timeframe request", unsupported_timeframes:invalid, supported_timeframes:allowed },400);
    const selected = requested;
    const now = Date.now();
    const checks = await Promise.all(selected.map(async tf => {
      const { data, error } = await admin.from("market_data")
        .select("observed_at,quality_status,is_delayed,raw_metadata")
        .eq("source_id",source.id).eq("instrument_symbol",symbol).eq("timeframe",tf)
        .order("observed_at",{ascending:false}).limit(1).maybeSingle();
      if (error) throw new Error("Could not inspect " + tf + " cache: " + error.message);
      const age = data?.observed_at ? now-Date.parse(data.observed_at) : Infinity;
      const fresh = Boolean(data && data.quality_status==="valid" && !data.is_delayed &&
        data.raw_metadata?.closed_candle===true && age>=0 && age<=(freshness[String(tf)]??120000));
      return { timeframe:tf, fresh };
    }));
    if (!isCron && checks.every(x=>x.fresh)) return reply({ ok:true,cached:true,provider:"SiftingIO",symbol,timeframes:selected });

    const stale = isCron ? selected : selected.filter(tf=>!checks.find(x=>x.timeframe===tf)?.fresh);
    const output: Record<string,number> = {};
    const baseFrames = stale.filter(tf=>tf==="4h").length ? [...new Set([...stale.filter(tf=>tf!=="4h"),"1h"])] : stale;
    const settled = await Promise.allSettled(baseFrames.map(async tf=>{
      const frame=frames.find(x=>x.timeframe===tf)!;
      const fetched=await fetchBars(apiKey,symbol,spec,frame);
      const normalized=fetched.candles;
      if (normalized.length < 1) throw new Error("SiftingIO returned no completed " + tf + " candles for " + symbol + ".");
      const rows=normalized.map(row=>({
        instrument_symbol:symbol,source_id:source.id,timeframe:tf,
        observed_at:new Date(row.closeTime).toISOString(),received_at:new Date().toISOString(),
        open_price:row.o,high_price:row.h,low_price:row.l,close_price:row.c,last_price:row.c,
        tick_volume:row.volume,is_delayed:false,quality_status:"valid",
        raw_metadata:{
          provider_name:"SiftingIO",provider_symbol:spec.providerSymbol,asset_class:spec.assetClass,
          provider_timezone:"UTC",candle_open:new Date(row.openTime).toISOString(),closed_candle:true,
          price_component:"aggregated_reference",volume_semantics:spec.assetClass==="stocks"?"shares":spec.assetClass==="forex"?"comparable_source_average_or_zero":"comparable_source_average",
        }
      }));
      const {error}=await admin.from("market_data").upsert(rows,{onConflict:"source_id,instrument_symbol,timeframe,observed_at"});
      if(error) throw new Error("Database write failed for "+tf+": "+error.message);
      output[String(tf)]=rows.length;
      return {tf,rows};
    }));
    const results: Array<{tf:string;rows:any[]}> = [];
    const failures: Record<string,string> = {};
    settled.forEach((result,index)=>{
      if(result.status==="fulfilled") results.push(result.value);
      else failures[baseFrames[index]]=String(result.reason instanceof Error?result.reason.message:result.reason).slice(0,220);
    });
    if(stale.includes("4h")){
      const hourly=results.find(x=>x.tf==="1h")?.rows ?? [];
      if(!hourly.length){
        failures["4h"]="Cannot construct 4h candles because the 1h refresh did not succeed.";
      } else {
        const normalized=hourly.map(r=>({openTime:Date.parse(r.raw_metadata.candle_open),closeTime:Date.parse(r.observed_at),
          o:Number(r.open_price),h:Number(r.high_price),l:Number(r.low_price),c:Number(r.close_price),volume:r.tick_volume}));
        const four=aggregate4h(normalized,Date.now(),spec.assetClass);
        if(four.length<1){
          failures["4h"]="SiftingIO did not return enough contiguous completed 1h candles to construct a 4h candle.";
        } else {
          const rows=four.map(row=>({
            instrument_symbol:symbol,source_id:source.id,timeframe:"4h",
            observed_at:new Date(row.closeTime).toISOString(),received_at:new Date().toISOString(),
            open_price:row.o,high_price:row.h,low_price:row.l,close_price:row.c,last_price:row.c,
            tick_volume:row.volume,is_delayed:false,quality_status:"valid",
            raw_metadata:{provider_name:"SiftingIO",provider_symbol:spec.providerSymbol,asset_class:spec.assetClass,
              provider_timezone:"UTC",candle_open:new Date(row.openTime).toISOString(),closed_candle:true,
              price_component:"aggregated_reference",derived_from:"SiftingIO 1h OHLCV",constituent_count:4}
          }));
          const {error}=await admin.from("market_data").upsert(rows,{onConflict:"source_id,instrument_symbol,timeframe,observed_at"});
          if(error) failures["4h"]="Database write failed for 4h: "+error.message;
          else output["4h"]=rows.length;
        }
      }
    }
    if(Object.keys(failures).length===0){
      await admin.from("data_sources").update({
        status:"connected",last_success_at:new Date().toISOString(),last_error_at:null,last_error_summary:null
      }).eq("id",source.id);
    } else {
      const summary=Object.entries(failures).map(([tf,message])=>tf+": "+message).join(" | ").slice(0,900);
      await admin.from("data_sources").update({
        status:"degraded",last_error_at:new Date().toISOString(),last_error_summary:summary
      }).eq("id",source.id);
    }
    if(results.length===0) return reply({ok:false,provider:"SiftingIO",symbol,errors:failures,
      note:"No requested timeframe refreshed. Existing cached candles were not marked fresh."},502);
    return reply({ok:true,partial:Object.keys(failures).length>0,provider:"SiftingIO",symbol,asset_class:spec.assetClass,
      timeframes:selected,closed_candles_stored:output,errors:failures,
      note:Object.keys(failures).length
        ?"Partial refresh only. Failed timeframes remain stale and cannot qualify a trade."
        :"SiftingIO OHLCV reference bars. FX/commodity prices are aggregated reference data, not executable broker quotes."});
  } catch(error) {
    const detail=String(error instanceof Error?error.message:error).slice(0,300);
    console.error("ZENTRIX SiftingIO price sync failed",detail);
    return reply({error:"SiftingIO price sync failed",detail},502);
  }
});
