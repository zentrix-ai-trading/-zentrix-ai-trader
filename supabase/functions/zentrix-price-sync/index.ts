import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-zentrix-cron-token",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{...cors,"Content-Type":"application/json","Cache-Control":"no-store"}});
const FX=new Set(["EURUSD","GBPUSD","USDJPY","USDCHF","USDCAD","AUDUSD","NZDUSD","EURJPY","GBPJPY","EURGBP","EURCHF","EURCAD","EURAUD","EURNZD","GBPCHF","GBPCAD","GBPAUD","GBPNZD","AUDJPY","AUDCAD","AUDCHF","AUDNZD","NZDJPY","NZDCAD","NZDCHF","CADJPY","CADCHF","CHFJPY"]);
const METALS=new Set(["XAUUSD","XAGUSD"]);
const STOCKS=new Set(["QQQ","SPY","DIA","AAPL","MSFT","NVDA","AMZN","GOOGL","META","TSLA","AMD"]);
const CRYPTO=new Set(["BTCUSD","ETHUSD"]);
const FRAMES=[
 {timeframe:"1m",interval:"1m",ms:60000,days:3,limit:1000},
 {timeframe:"5m",interval:"5m",ms:300000,days:10,limit:1000},
 {timeframe:"15m",interval:"15m",ms:900000,days:35,limit:1000},
 {timeframe:"30m",interval:"30m",ms:1800000,days:70,limit:1000},
 {timeframe:"1h",interval:"1h",ms:3600000,days:180,limit:1000},
 {timeframe:"4h",interval:"1h",ms:14400000,days:500,limit:2000},
 {timeframe:"1d",interval:"1d",ms:86400000,days:1800,limit:1000},
];
function productFor(symbol:string){
 if(CRYPTO.has(symbol))return "crypto";
 if(METALS.has(symbol))return "commodities";
 if(STOCKS.has(symbol))return "stocks";
 if(FX.has(symbol))return "forex";
 return null;
}
function aggregate4h(rows:any[],now:number,venue:string){
 const groups=new Map<string,any[]>();
 const nyDate=(t:number)=>new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date(t));
 for(const r of rows){
  const t=Number(r.t);
  if(!Number.isFinite(t)||t+3600000>now)continue;
  const key=venue==="stocks"?nyDate(t):String(Math.floor(t/14400000)*14400000);
  const a=groups.get(key)||[];a.push(r);groups.set(key,a);
 }
 const out=[];
 for(const [key,a] of groups){
  a.sort((x,y)=>Number(x.t)-Number(y.t));
  if(venue==="stocks"){
   for(let i=0;i+3<a.length;i+=4){
    const chunk=a.slice(i,i+4),start=Number(chunk[0].t);
    if(chunk.some((r,j)=>j>0&&Number(r.t)!==Number(chunk[j-1].t)+3600000))continue;
    out.push({t:start,o:Number(chunk[0].o),h:Math.max(...chunk.map(x=>Number(x.h))),l:Math.min(...chunk.map(x=>Number(x.l))),c:Number(chunk[3].c),v:chunk.reduce((s,x)=>s+(Number(x.v)||0),0)});
   }
  }else{
   const bucket=Number(key);
   if(a.length!==4||a.some((r,i)=>Number(r.t)!==bucket+i*3600000))continue;
   out.push({t:bucket,o:Number(a[0].o),h:Math.max(...a.map(x=>Number(x.h))),l:Math.min(...a.map(x=>Number(x.l))),c:Number(a[3].c),v:a.reduce((s,x)=>s+(Number(x.v)||0),0)});
  }
 }
 return out.sort((a,b)=>a.t-b.t);
}
async function fetchBars(key:string,venue:string,symbol:string,frame:any){
 const now=Date.now(),start=new Date(now-frame.days*86400000).toISOString(),end=new Date(now).toISOString();
 const path=venue==="forex"?`forex/${symbol}`:venue==="stocks"?`stocks/${symbol}`:venue==="commodities"?`commodities/${symbol}`:`crypto/${symbol}`;
 const q=new URLSearchParams({start,end,interval:frame.interval,order:"desc",limit:String(frame.limit)});
 const res=await fetch(`https://api.sifting.io/v1/hist/${path}/bars?${q}`,{
  headers:{"X-API-Key":key,"Accept":"application/json","Accept-Encoding":"gzip"},
  signal:AbortSignal.timeout(20000),
 });
 const raw=await res.text();let payload:any;
 try{payload=JSON.parse(raw);}catch{throw new Error(`SiftingIO ${venue}/${symbol} returned non-JSON (HTTP ${res.status}).`);}
 if(!res.ok||!Array.isArray(payload?.data)){
  const detail=String(payload?.message||payload?.error||"No OHLCV data returned").slice(0,180);
  throw new Error(`SiftingIO ${venue}/${symbol} ${frame.timeframe} HTTP ${res.status}: ${detail}`);
 }
 return payload.data.filter((r:any)=>{
  const t=Number(r.t),o=Number(r.o),h=Number(r.h),l=Number(r.l),c=Number(r.c);
  return [t,o,h,l,c].every(Number.isFinite)&&o>0&&h>=Math.max(o,c,l)&&l<=Math.min(o,c,h)&&t+frame.ms<=now;
 }).sort((a:any,b:any)=>Number(a.t)-Number(b.t));
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return reply({error:"Method not allowed"},405);
 try{
  const url=Deno.env.get("SUPABASE_URL");
  const publishable=JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS")||"{}").default;
  const secret=JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS")||"{}").default;
  const apiKey=String(Deno.env.get("SIFTINGIO_API_KEY")||"").trim();
  if(!url||!publishable||!secret)return reply({error:"Supabase server configuration is incomplete."},503);
  if(!apiKey)return reply({error:"SIFTINGIO_API_KEY is missing from Supabase Edge Function Secrets."},503);
  const admin=createClient(url,secret,{auth:{persistSession:false,autoRefreshToken:false}});
  const cronToken=req.headers.get("x-zentrix-cron-token");
  const {data:cronAuth}=await admin.from("zentrix_cron_auth").select("secret").eq("id",1).maybeSingle();
  const isCron=Boolean(cronToken&&cronAuth?.secret&&cronToken===cronAuth.secret);
  if(!isCron){
   const auth=req.headers.get("Authorization")||"";
   if(!auth.startsWith("Bearer "))return reply({error:"Authentication required"},401);
   const userClient=createClient(url,publishable,{global:{headers:{Authorization:auth}},auth:{persistSession:false,autoRefreshToken:false}});
   const {data:userData,error:userError}=await userClient.auth.getUser();
   if(userError||!userData.user)return reply({error:"Invalid or expired session"},401);
   const {data:owner,error:ownerError}=await admin.from("zentrix_owner_access").select("user_id").eq("user_id",userData.user.id).maybeSingle();
   if(ownerError||!owner)return reply({error:"Private workspace access denied."},403);
  }else{
   const {data:owner}=await admin.from("zentrix_owner_access").select("user_id").limit(1).maybeSingle();
   if(!owner)return reply({error:"Private owner configuration is missing."},503);
  }
  const body=await req.json();
  const symbol=String(body?.symbol||"").trim().toUpperCase();
  const venue=productFor(symbol);
  if(!venue)return reply({error:"Unsupported symbol",supported:[...FX,...METALS,...STOCKS,...CRYPTO]},400);
  const forceSifting=String(body?.force_provider||"").toLowerCase()==="siftingio";
  if(venue==="crypto"&&!forceSifting)return reply({error:"Binance is primary for crypto. SiftingIO is available only as an explicit fallback."},409);
  const requested=Array.isArray(body?.timeframes)?[...new Set(body.timeframes.map((x:any)=>String(x)))]:
    body?.timeframe?[String(body.timeframe)]:["1m","5m","1h"];
  const unsupported=requested.filter((tf:string)=>!FRAMES.some(f=>f.timeframe===tf));
  if(!requested.length||unsupported.length||requested.length>FRAMES.length)return reply({error:"Invalid timeframe request",unsupported,supported_timeframes:FRAMES.map(f=>f.timeframe)},400);
  const selected=FRAMES.filter(f=>requested.includes(f.timeframe));
  const {data:source,error:sourceError}=await admin.from("data_sources").select("id").eq("provider","SiftingIO").eq("data_category","price").single();
  if(sourceError||!source)return reply({error:"SiftingIO price source record is missing; existing market_data rows were not changed."},503);
  const stored:Record<string,number>={};
  const now=Date.now();
  for(const frame of selected){
    const fetchFrame=frame.timeframe==="4h"?FRAMES.find(f=>f.timeframe==="1h")!:frame;
   let rows=await fetchBars(apiKey,venue,symbol,fetchFrame);
   if(frame.timeframe==="4h")rows=aggregate4h(rows,now,venue);
   if(!rows.length)throw new Error(`SiftingIO returned no complete ${frame.timeframe} candles for ${symbol}; no synthetic candles were written.`);
   const dbRows=rows.map((r:any)=>({
    instrument_symbol:symbol,source_id:source.id,timeframe:frame.timeframe,
    observed_at:new Date(Number(r.t)+frame.ms).toISOString(),received_at:new Date().toISOString(),
    open_price:Number(r.o),high_price:Number(r.h),low_price:Number(r.l),close_price:Number(r.c),last_price:Number(r.c),
    tick_volume:Number.isFinite(Number(r.v))?Number(r.v):null,is_delayed:false,quality_status:"valid",
    raw_metadata:{provider_name:"SiftingIO",provider_symbol:symbol,provider_venue:venue,provider_timezone:"UTC",candle_open:new Date(Number(r.t)).toISOString(),closed_candle:true,price_basis:venue==="forex"?"aggregated multi-source FX reference":venue==="commodities"?"aggregated USD commodity reference":venue==="stocks"?"US regular-session OHLCV":"aggregated USD crypto reference",volume_semantics:venue==="stocks"?"share volume":venue==="crypto"?"base-asset volume":venue==="forex"?"average comparable source volume; not consolidated":"average comparable source volume; not consolidated"}
   }));
   const {error:writeError}=await admin.from("market_data").upsert(dbRows,{onConflict:"source_id,instrument_symbol,timeframe,observed_at"});
   if(writeError)throw new Error("Database write failed: "+writeError.message);
   stored[frame.timeframe]=dbRows.length;
  }
  const {error:updateError}=await admin.from("data_sources").update({status:"connected",last_success_at:new Date().toISOString(),last_error_at:null,last_error_summary:null}).eq("id",source.id);
  if(updateError)throw new Error("SiftingIO status update failed: "+updateError.message);
  return reply({ok:true,provider:"SiftingIO",symbol,venue,timeframes:requested,closed_candles_stored:stored,note:venue==="forex"?"Aggregated FX reference bars; provider volume is not consolidated exchange volume.":venue==="stocks"?"US equities bars cover regular US sessions only.":venue==="commodities"?"USD commodity reference bars; not broker execution quotes.":"Aggregated USD crypto fallback only; Binance remains primary."});
 }catch(error){
  const detail=String(error instanceof Error?error.message:error).slice(0,300);
  console.error("ZENTRIX SiftingIO sync failed",detail);
  try{
   const url=Deno.env.get("SUPABASE_URL"),secret=JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS")||"{}").default;
   if(url&&secret){const admin=createClient(url,secret,{auth:{persistSession:false,autoRefreshToken:false}});await admin.from("data_sources").update({status:"error",last_error_at:new Date().toISOString(),last_error_summary:detail}).eq("provider","SiftingIO").eq("data_category","price");}
  }catch(_){}
  return reply({error:"SiftingIO price sync failed",detail},502);
 }
});
