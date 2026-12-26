import { createClient } from "npm:@supabase/supabase-js@2";
declare const EdgeRuntime:{waitUntil(promise:Promise<unknown>):void};
const FX=new Set(["EURUSD","GBPUSD","USDJPY","USDCHF","USDCAD","AUDUSD","NZDUSD","EURJPY","GBPJPY","EURGBP","EURCHF","EURCAD","EURAUD","EURNZD","GBPCHF","GBPCAD","GBPAUD","GBPNZD","AUDJPY","AUDCAD","AUDCHF","AUDNZD","NZDJPY","NZDCAD","NZDCHF","CADJPY","CADCHF","CHFJPY"]);
const METALS=new Set(["XAUUSD","XAGUSD"]),STOCKS=new Set(["QQQ","SPY","DIA"]),CRYPTO=new Set(["BTCUSD","ETHUSD"]);
function product(symbol:string){if(CRYPTO.has(symbol))return "cex";if(METALS.has(symbol))return "com";if(STOCKS.has(symbol))return "us";if(FX.has(symbol))return "fx";return null;}
function json(body:unknown,status=200){return new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});}
Deno.serve(async(req:Request)=>{
 if((req.headers.get("upgrade")||"").toLowerCase()!=="websocket")return json({error:"WebSocket upgrade required"},426);
 const url=new URL(req.url),symbol=(url.searchParams.get("symbol")||"").trim().toUpperCase(),market=product(symbol);
 if(!market)return json({error:"Unsupported symbol"},400);
 const offered=(req.headers.get("sec-websocket-protocol")||"").split(",").map(x=>x.trim());
 const jwtProtocol=offered.find(x=>x.startsWith("jwt-"))||"",token=jwtProtocol?jwtProtocol.slice(4):"";
 if(!token||token.length>4096)return json({error:"Authenticated session token required"},401);
 const supabaseUrl=Deno.env.get("SUPABASE_URL"),publishable=JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS")||"{}").default,secret=JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS")||"{}").default,key=String(Deno.env.get("SIFTINGIO_API_KEY")||"").trim();
 if(!supabaseUrl||!publishable||!secret||!key)return json({error:"SiftingIO or Supabase server configuration unavailable"},503);
 const userClient=createClient(supabaseUrl,publishable,{global:{headers:{Authorization:"Bearer "+token}},auth:{persistSession:false,autoRefreshToken:false}});
 const {data:userData,error:authError}=await userClient.auth.getUser();
 if(authError||!userData.user)return json({error:"Invalid or expired session"},401);
 const admin=createClient(supabaseUrl,secret,{auth:{persistSession:false,autoRefreshToken:false}});
 const {data:owner,error:ownerError}=await admin.from("zentrix_owner_access").select("user_id").eq("user_id",userData.user.id).maybeSingle();
 if(ownerError||!owner)return json({error:"Private workspace access denied"},403);
 const {socket,response}=Deno.upgradeWebSocket(req,jwtProtocol?{protocol:jwtProtocol}:{});
 let upstream:WebSocket|null=null,rotation:ReturnType<typeof setTimeout>|null=null,heartbeat:ReturnType<typeof setInterval>|null=null,closed=false,subscribed=false;
 const send=(v:unknown)=>{if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify(v));};
 const closeAll=(code=1000,reason="closed")=>{if(closed)return;closed=true;if(rotation)clearTimeout(rotation);if(heartbeat)clearInterval(heartbeat);try{if(upstream&&upstream.readyState<WebSocket.CLOSING)upstream.close(code,reason);}catch(_){}try{if(socket.readyState<WebSocket.OPEN)socket.close(code,reason);}catch(_){}};
 socket.onopen=()=>{
  send({type:"stream_connecting",provider:"SiftingIO",symbol,provider_symbol:symbol});
  try{
   upstream=new WebSocket("wss://stream.sifting.io/ws/v1");
   upstream.onopen=()=>{if(!closed)upstream?.send(JSON.stringify({op:"auth",key}));};
   upstream.onmessage=(event)=>{
    if(closed)return;
    try{
     const frame=JSON.parse(String(event.data));
     if(frame.f==="ack"&&frame.op==="auth"){
      upstream?.send(JSON.stringify({op:"subscribe",product:market,symbols:[symbol]}));
     }else if(frame.f==="ack"&&frame.op==="subscribe"){
      subscribed=true;send({type:"stream_connected",provider:"SiftingIO",symbol,provider_symbol:symbol,server_time:new Date().toISOString(),tier:frame.tier||null,max_subs:frame.max_subs||null});
     }else if(frame.f==="tick"&&String(frame.s||"").toUpperCase()===symbol){
      const bid=Number(frame.b),ask=Number(frame.a),last=Number(frame.p),timestamp=Number(frame.t);
      if(!Number.isFinite(timestamp)||timestamp<=0)return;
      const price=Number.isFinite(last)&&last>0?last:Number.isFinite(bid)&&Number.isFinite(ask)&&bid>0&&ask>=bid?(bid+ask)/2:NaN;
      if(!Number.isFinite(price)||price<=0)return;
      send({type:"tick",provider:"SiftingIO",symbol,provider_symbol:frame.s,price,bid:Number.isFinite(bid)&&bid>0?bid:null,ask:Number.isFinite(ask)&&ask>=bid?ask:null,timestamp,received_at:new Date().toISOString(),market_class:frame.class});
     }else if(frame.f==="error"){
      send({type:"stream_error",permanent:["unauthorized","invalid_api_key","market_not_enabled","max_connections","max_subscriptions"].includes(String(frame.code)),message:String(frame.message||frame.code||"SiftingIO stream error").slice(0,240)});
      if(["unauthorized","invalid_api_key","market_not_enabled","max_connections","max_subscriptions"].includes(String(frame.code)))closeAll(1008,"SiftingIO subscription rejected");
     }
    }catch(_){send({type:"stream_error",permanent:false,message:"Unrecognised SiftingIO stream frame."});}
   };
   upstream.onerror=()=>send({type:"stream_error",permanent:false,message:"SiftingIO upstream WebSocket error."});
   upstream.onclose=()=>{if(!closed){send({type:"stream_disconnected",provider:"SiftingIO",server_time:new Date().toISOString()});closeAll(1012,"SiftingIO upstream closed");}};
   heartbeat=setInterval(()=>{if(upstream?.readyState===WebSocket.OPEN)upstream.send(JSON.stringify({op:"ping"}));},20000);
   rotation=setTimeout(()=>{send({type:"stream_restarting",reason:"scheduled_connection_rotation"});closeAll(1012,"scheduled reconnect");},110000);
  }catch(error){send({type:"stream_error",permanent:false,message:String(error).slice(0,240)});closeAll(1011,"upstream connection failed");}
 };
 socket.onmessage=event=>{try{if(JSON.parse(String(event.data))?.type==="close")closeAll(1000,"client requested close");}catch(_){}};
 socket.onerror=()=>closeAll(1011,"client socket error");
 const lifetime=new Promise<void>(resolve=>{socket.onclose=()=>{closeAll(1000,"client disconnected");resolve();};});
 EdgeRuntime.waitUntil(lifetime);
 return response;
});
