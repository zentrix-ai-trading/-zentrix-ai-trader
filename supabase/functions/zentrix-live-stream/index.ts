import { createClient } from "npm:@supabase/supabase-js@2";
declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void };

const symbols: Record<string,{providerSymbol:string;product:string}> = {};
for (const s of ["EURUSD","GBPUSD","USDJPY","USDCHF","USDCAD","AUDUSD","NZDUSD","EURJPY","GBPJPY","EURGBP","EURCHF","EURCAD","EURAUD","EURNZD","GBPCHF","GBPCAD","GBPAUD","GBPNZD","AUDJPY","AUDCAD","AUDCHF","AUDNZD","NZDJPY","NZDCAD","NZDCHF","CADJPY","CADCHF","CHFJPY"]) symbols[s]={providerSymbol:s,product:"fx"};
for (const s of ["XAUUSD","XAGUSD"]) symbols[s]={providerSymbol:s,product:"com"};
for (const s of ["BTCUSD","ETHUSD"]) symbols[s]={providerSymbol:s,product:"cex"};
for (const s of ["QQQ","SPY","DIA","AAPL","MSFT","NVDA","AMZN","GOOGL","META","TSLA","AMD"]) symbols[s]={providerSymbol:s,product:"us"};

function json(data:unknown,status=200){return new Response(JSON.stringify(data),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});}
Deno.serve(async(req:Request)=>{
  if((req.headers.get("upgrade")||"").toLowerCase()!=="websocket") return json({error:"WebSocket upgrade required"},426);
  const url=new URL(req.url);
  const protocols=(req.headers.get("sec-websocket-protocol")||"").split(",").map(x=>x.trim());
  const jwtProtocol=protocols.find(x=>x.startsWith("jwt-"))||"";
  const token=jwtProtocol?jwtProtocol.slice(4):(url.searchParams.get("token")||"");
  const symbol=(url.searchParams.get("symbol")||"").toUpperCase();
  const spec=symbols[symbol];
  if(!token||token.length>4096)return json({error:"Authenticated session token required"},401);
  if(!spec)return json({error:"Unsupported SiftingIO stream symbol"},400);
  const supabaseUrl=Deno.env.get("SUPABASE_URL");
  const publishable=JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS")||"{}").default;
  const secret=JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS")||"{}").default;
  if(!supabaseUrl||!publishable||!secret)return json({error:"Server configuration unavailable"},503);
  const userClient=createClient(supabaseUrl,publishable,{global:{headers:{Authorization:"Bearer "+token}},auth:{persistSession:false,autoRefreshToken:false}});
  const {data:userData,error:authError}=await userClient.auth.getUser();
  if(authError||!userData.user)return json({error:"Invalid or expired session"},401);
  const admin=createClient(supabaseUrl,secret,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:owner,error:ownerError}=await admin.from("zentrix_owner_access").select("user_id").eq("user_id",userData.user.id).maybeSingle();
  if(ownerError||!owner)return json({error:"Private workspace access denied"},403);
  const apiKey=String(Deno.env.get("SIFTINGIO_API_KEY")||"").trim();
  if(!apiKey)return json({error:"SiftingIO live feed is not configured. Add SIFTINGIO_API_KEY to Edge Function Secrets."},503);

  const {socket,response}=Deno.upgradeWebSocket(req,jwtProtocol?{protocol:jwtProtocol}:{});
  let upstream:WebSocket|null=null;
  let rotation:ReturnType<typeof setTimeout>|null=null;
  let keepalive:ReturnType<typeof setInterval>|null=null;
  let closed=false,authenticated=false,subscribed=false;
  const send=(payload:unknown)=>{if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify(payload));};
  const closeAll=(code=1000,reason="closed")=>{
    if(closed)return;closed=true;
    if(rotation!==null)clearTimeout(rotation);
    if(keepalive!==null)clearInterval(keepalive);
    try{if(upstream&&upstream.readyState<WebSocket.CLOSING)upstream.close(code,reason);}catch(_){}
    try{if(socket.readyState<WebSocket.OPEN)socket.close(code,reason);}catch(_){}
  };
  socket.onopen=()=>{
    send({type:"stream_connecting",provider:"SiftingIO",symbol,provider_symbol:spec.providerSymbol});
    try{
      // Authenticate in the first frame so the API key never appears in a URL or browser.
      upstream=new WebSocket("wss://stream.sifting.io/ws/v1");
      upstream.onopen=()=>{
        if(closed)return;
        upstream?.send(JSON.stringify({op:"auth",key:apiKey}));
      };
      upstream.onmessage=(event)=>{
        if(closed)return;
        let msg:any;try{msg=JSON.parse(String(event.data));}catch(_){send({type:"stream_error",message:"Invalid SiftingIO message."});return;}
        if(msg.f==="error"){
          send({type:"stream_error",permanent:msg.code==="auth_failed"||msg.code==="unknown_product"||msg.code==="max_connections"||msg.code==="max_subscriptions",message:"SiftingIO stream error: "+String(msg.code||"provider_error")+" "+String(msg.message||"").slice(0,180)});
          if(msg.code==="auth_failed"||msg.code==="unknown_product"||msg.code==="max_connections"||msg.code==="max_subscriptions")closeAll(1008,"SiftingIO rejected stream");
          return;
        }
        if(msg.f==="ack"&&msg.op==="auth"&&!authenticated){
          authenticated=true;
          upstream?.send(JSON.stringify({op:"subscribe",product:spec.product,symbols:[spec.providerSymbol]}));
          keepalive=setInterval(()=>{if(upstream?.readyState===WebSocket.OPEN)upstream.send(JSON.stringify({op:"ping"}));},30_000);
          return;
        }
        if(msg.f==="ack"&&msg.op==="subscribe"&&!subscribed){
          subscribed=true;
          send({type:"stream_connected",provider:"SiftingIO",symbol,provider_symbol:spec.providerSymbol,product:spec.product,tier:msg.tier||undefined,server_time:new Date().toISOString()});
          return;
        }
        if(msg.f==="tick"&&msg.s===spec.providerSymbol){
          const bid=Number(msg.b),ask=Number(msg.a),last=Number(msg.p),timestamp=Number(msg.t);
          const price=Number.isFinite(last)&&last>0?last:(Number.isFinite(bid)&&Number.isFinite(ask)&&bid>0&&ask>=bid?(bid+ask)/2:bid);
          if(!Number.isFinite(price)||price<=0||!Number.isFinite(timestamp))return;
          send({type:"tick",provider:"SiftingIO",symbol,provider_symbol:msg.s,timestamp,price,
            bid:Number.isFinite(bid)&&bid>0?bid:null,ask:Number.isFinite(ask)&&ask>=bid?ask:null,
            volume:Number.isFinite(Number(msg.P))?Number(msg.P):null,received_at:new Date().toISOString()});
        }
      };
      upstream.onerror=()=>send({type:"stream_error",permanent:false,message:"SiftingIO upstream stream connection failed; reconnecting."});
      upstream.onclose=()=>{
        if(!closed){send({type:"stream_disconnected",provider:"SiftingIO",server_time:new Date().toISOString()});closeAll(1012,"SiftingIO upstream closed");}
      };
      // The Free account allows one connection and five symbols; this function subscribes to one symbol per socket.
      rotation=setTimeout(()=>{send({type:"stream_restarting",reason:"scheduled_connection_rotation"});closeAll(1012,"scheduled reconnect");},110_000);
    }catch(error){send({type:"stream_error",message:String(error).slice(0,250)});closeAll(1011,"upstream connection failed");}
  };
  socket.onmessage=(event)=>{try{const msg=JSON.parse(String(event.data));if(msg?.type==="close")closeAll(1000,"client requested close");}catch(_){}};
  socket.onerror=()=>closeAll(1011,"client socket error");
  const lifetime=new Promise<void>(resolve=>{
    socket.onclose=()=>{closeAll(1000,"client disconnected");resolve();};
  });
  EdgeRuntime.waitUntil(lifetime);
  return response;
});
