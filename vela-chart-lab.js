import { createClient } from "https://esm.sh/@supabase/supabase-js@2.121.0";
import { VelaWorkspace } from "https://esm.sh/@luxalgo/vela@0.11.7/workspace?bundle";
import { fetchBiQuoteCandles, resolveBiQuoteSymbol } from "./biquote-adapter.js";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "./config.js";

const statusEl=document.getElementById("status");
const setStatus=(message)=>{statusEl.textContent=message;};
const supabase=createClient(SUPABASE_URL,SUPABASE_PUBLISHABLE_KEY,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
const tfMap={"1":"1m","5":"5m","15":"15m","30":"30m","60":"1h","240":"4h","D":"1d"};
const symbols=["XAUUSD","XAGUSD","EURUSD","GBPUSD","BTCUSD","ETHUSD","NVDA","US100"];
let workspace=null;
function makeBiQuoteProvider(){
 return {
  async listSymbols(){return symbols.map(ticker=>({ticker,description:"BiQuote indicative reference"}));},
  async getBars(ticker,timeframe,range={}){
   const symbol=String(ticker||"").toUpperCase();
   const tf=tfMap[String(timeframe)];
   if(!tf||!resolveBiQuoteSymbol(symbol))return [];
   const result=await fetchBiQuoteCandles(symbol,tf,Math.min(Math.max(Number(range.limit)||500,20),1000));
   if(!result.ok)throw new Error(result.error||"BiQuote history unavailable for "+symbol+" "+tf);
   // Vela's provider contract treats the newest returned bar as the forming candle.
   // Keep the forming BiQuote candle so live polling can update it without
   // falsely marking it as a completed candle in ZENTRIX's analysis pipeline.
   const sourceBars=[...result.closedCandles,...(result.formingCandle?[result.formingCandle]:[])];
   const byTime=new Map();
   for(const bar of sourceBars){
    const row={
     time:bar.time*1000,open:bar.open,high:bar.high,low:bar.low,close:bar.close,
     ...(Number.isFinite(bar.volume)?{volume:bar.volume}:{})
    };
    if((!Number.isFinite(range.from)||row.time>=range.from)&&(!Number.isFinite(range.to)||row.time<=range.to))byTime.set(row.time,row);
   }
   return [...byTime.values()].sort((a,b)=>a.time-b.time);
  }
 };
}
async function mount(){
 const {data:{session},error}=await supabase.auth.getSession();
 if(error||!session){setStatus("Sign in to ZENTRIX first, then open this lab in the same browser.");return;}
 const market=document.getElementById("market").value;
 const timeframe=document.getElementById("tf").value;
 const spec=resolveBiQuoteSymbol(market);
 if(!spec){setStatus("No verified BiQuote mapping for "+market+". No substitute will be used.");return;}
 if(workspace){workspace.destroy?.();workspace=null;}
 document.getElementById("chart").replaceChildren();
 setStatus("Loading BiQuote "+market+" ("+spec.symbol+") "+timeframe+" history…");
 try{
  workspace=new VelaWorkspace("#chart",{layout:false,symbol:"biquote:"+spec.symbol,timeframe,bars:500,live:true,theme:"dark",persist:false,providers:{biquote:()=>makeBiQuoteProvider()}});
  await workspace.chart.ready();
  await workspace.chart.historyComplete();
  setStatus("Chart ready · "+market+" / "+spec.symbol+" · "+spec.quoteBasis+" · live refresh uses Vela provider polling; SignalR tick streaming is not connected.");
 }catch(error){
  setStatus("Chart could not load: "+(error?.message||String(error)));
  console.error("[ZENTRIX Vela BiQuote Lab]",error);
 }
}
document.getElementById("load").addEventListener("click",()=>void mount());
void mount();
