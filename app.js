import { createClient } from "https://esm.sh/@supabase/supabase-js@2.121.0";
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from "./config.js";
import {
  TIMEFRAME_ORDER,
  TIMEFRAME_SECONDS,
  TIMEFRAME_MAX_AGE_MS,
  analyzeTimeframe,
  analyzeMultiTimeframe,
  selectBestLiquidityDrawings,
  formatPrice,
} from "./analysis-engine.js?mtf-liquidity-fix-20261227c";
import {
  DEFAULT_ENABLED_LAYERS,
  renderOverlays,
  snapTimestampToBar,
} from "./drawing-engine.js?v=mtf-liquidity-fix-20261227c";
import {
  SETUP_STATUS_META,
  createSetupRecord,
  evaluateSetupAgainstCandle,
  transitionSetup,
  addSetupDeduplicated,
  setupToChartDrawing,
} from "./setup-tracker.js";
import { createMultiChartManager } from "./multi-chart.js?v=direction-colours-20261227f";
import {
  validateClosedCandles,
  buildMarketDataSnapshot,
  assertDataConsistency,
  buildCompactAIContext,
  buildSnapshotAnalysisPayload,
} from "./market-data-contract.js";
import {
  classifyUserIntent,
  executeChartAction,
} from "./chart-actions.js";
import { fetchBiQuoteCandles, connectBiQuoteSignalR, auditBiQuotePortfolio, resolveBiQuoteSymbol, resolveBiQuoteInternalSymbol, BIQUOTE_SYMBOLS } from "./biquote-adapter.js";
import {
  resolveProviderRoute,
  fetchBinanceCandles,
  buildBinanceKlineStreamUrl,
} from "./provider-router.js";

const $ = id => document.getElementById(id);

// ZENTRIX is the only public-facing market-data brand. Provider identities remain
// internal to routing, validation and audit metadata; never rewrite data or symbols.
const ZENTRIX_PROVIDER_BRAND_RULES = [
  /SiftingIO/gi,
  /BiQuote/gi,
  /Binance(?:\s+Public(?:\s+Vision)?)?/gi,
];
function brandZentrixVisibleText(value) {
  let branded = String(value ?? "");
  for (const rule of ZENTRIX_PROVIDER_BRAND_RULES) branded = branded.replace(rule, "ZENTRIX");
  return branded;
}
function applyZentrixProviderBranding(root = document.body) {
  if (!root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    const node = walker.currentNode, parent = node.parentElement;
    if (parent && !/^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|INPUT)$/i.test(parent.tagName) &&
        /SiftingIO|BiQuote|Binance/i.test(node.nodeValue || "")) nodes.push(node);
  }
  for (const node of nodes) node.nodeValue = brandZentrixVisibleText(node.nodeValue);
  const elements = root.nodeType === Node.ELEMENT_NODE ? [root, ...root.querySelectorAll("*")] : [...root.querySelectorAll("*")];
  for (const element of elements) for (const attr of ["title","aria-label","data-tooltip"]) {
    const value=element.getAttribute?.(attr);
    if(value&&/SiftingIO|BiQuote|Binance/i.test(value))element.setAttribute(attr,brandZentrixVisibleText(value));
  }
}
if (typeof document !== "undefined" && document.body) {
  applyZentrixProviderBranding();
  const zentrixBrandObserver = new MutationObserver(records => {
    for (const record of records) {
      if(record.type==="characterData"&&/SiftingIO|BiQuote|Binance/i.test(record.target.nodeValue||"")){
        record.target.nodeValue=brandZentrixVisibleText(record.target.nodeValue);
      }else if(record.type==="attributes"){
        const value=record.target.getAttribute(record.attributeName);
        if(value&&/SiftingIO|BiQuote|Binance/i.test(value))record.target.setAttribute(record.attributeName,brandZentrixVisibleText(value));
      }else{
        for(const node of record.addedNodes||[]){
          if(node.nodeType===Node.TEXT_NODE&&/SiftingIO|BiQuote|Binance/i.test(node.nodeValue||""))node.nodeValue=brandZentrixVisibleText(node.nodeValue);
          else if(node.nodeType===Node.ELEMENT_NODE)applyZentrixProviderBranding(node);
        }
      }
    }
  });
  zentrixBrandObserver.observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:["title","aria-label","data-tooltip"]});
}

const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
});
let authMode="signin", busy=false, chart=null, candleSeries=null, activeTf="1m", currentSession=null, voiceReplyPending=false, activeRecognition=null;
let drawingUndoStack=[],drawingRedoStack=[],drawingHistoryKey="",drawingHistoryLimit=100;
let activeConversationId=null, chatConversations=[], chatSaveTimer=null, chatRestoreInProgress=false;
let aiOverlaySelection=[],aiStructureDrawings=[],aiActionDrawings=[],userDrawings=[],activeDrawTool=null,drawingDraft=null,selectedUserDrawingId=null,dragState=null,drawIdCounter=0;
let chartResizeObserver=null, lastSyncAt=0, lastSyncAttemptAt=0, syncBlockedUntil=0, syncInFlight=null, chartHasData=false, overlayCanvas=null, overlayCtx=null, overlaysEnabled=true, overlayFilter="all", latestAnalysis=null, priceSourceTrusted=false, marketDataChannel=null, realtimeReloadTimer=null, pendingRealtimeRow=null, activeChartProvider="SiftingIO";
let liveMarketSocket=null,liveReconnectTimer=null,liveReconnectAttempt=0,liveStreamSymbol=null,liveStreamBlocked=false,liveLastTickAt=0,liveServerOffsetMs=0,liveCandle=null,liveCandlePartial=true,liveStreamGeneration=0,liveChartContext=null,liveStreamConnectedAtMs=0,biQuoteStreamClose=null;
let enabledLayers=new Set(DEFAULT_ENABLED_LAYERS), currentBars=[], activeSnapshot=null, localMtfAnalysis=null, lastHitBoxes=[], lastRenderedIds=new Set(), hoveredDrawingId=null, chartLoadGeneration=0;
let cursorState=null, pinnedCursor=null, multiChart=null, setupFilter="all", plottedSetupDrawings=[], mtfBarsCache={};
const tfLabels={"1m":"1 minute","5m":"5 minutes","15m":"15 minutes","30m":"30 minutes","1h":"1 hour","4h":"4 hours","1d":"1 day"};
const tfSeconds={...TIMEFRAME_SECONDS};
const tfMaxAgeMs={...TIMEFRAME_MAX_AGE_MS};
const chartSnapshotCache=new Map();
function rememberChartSnapshot(symbol,timeframe,provider,snapshot){
 if(!snapshot?.barCount)return;
 const key=symbol+"|"+timeframe;
 chartSnapshotCache.delete(key);
 chartSnapshotCache.set(key,{provider,snapshot,storedAt:Date.now()});
 while(chartSnapshotCache.size>24)chartSnapshotCache.delete(chartSnapshotCache.keys().next().value);
}
let chartPrewarmGeneration=0;
function prewarmAdjacentChartSnapshots(activeSymbol,timeframe){
 const generation=++chartPrewarmGeneration;
 const select=$("symbol");
 if(!select||!currentSession)return;
 const options=[...select.options].map(o=>o.value).filter(Boolean);
 const index=options.indexOf(activeSymbol);
 const candidates=[options[index+1],options[index-1]].filter((symbol,i,arr)=>symbol&&symbol!==activeSymbol&&arr.indexOf(symbol)===i);
 const warm=async symbol=>{
  if(generation!==chartPrewarmGeneration||chartSnapshotCache.has(symbol+"|"+timeframe))return;
  const route=resolveProviderRoute(symbol);
  if(!route||route.primaryProvider!=="SiftingIO")return;
  try{
   const {data,error}=await supabase.from("market_data")
    .select("observed_at,open_price,high_price,low_price,close_price,last_price,quality_status,is_delayed,received_at,raw_metadata")
    .eq("instrument_symbol",symbol).eq("timeframe",timeframe)
    .filter("raw_metadata->>provider_name","eq","SiftingIO")
    .order("observed_at",{ascending:false}).limit(350);
   if(generation!==chartPrewarmGeneration||error||!data?.length)return;
   const validated=validateClosedCandles(data,timeframe);
   if(!validated.bars.length)return;
   const snapshot=buildMarketDataSnapshot({symbol,timeframe,provider:"SiftingIO",providerSymbol:route.providerSymbols.siftingio,quoteBasis:route.quoteBasis,closedCandles:validated.bars,rejectedCount:validated.rejected.length,duplicatesRemoved:validated.duplicatesRemoved});
   if(snapshot.barCount)rememberChartSnapshot(symbol,timeframe,"SiftingIO",snapshot);
   console.debug("[ZENTRIX chart-prewarm]",{symbol,timeframe,provider:"SiftingIO",bars:snapshot.barCount,cacheReady:Boolean(snapshot.barCount)});
  }catch(error){console.debug("[ZENTRIX chart-prewarm] skipped",symbol,error?.message||error);}
 };
 const schedule=window.requestIdleCallback||((fn)=>setTimeout(fn,250));
 candidates.forEach(symbol=>schedule(()=>{if(generation===chartPrewarmGeneration)void warm(symbol);},{timeout:1800}));
}

function renderCachedChartSnapshot(symbol,timeframe,route){
 const entry=chartSnapshotCache.get(symbol+"|"+timeframe);
 if(!entry?.snapshot?.closedCandles?.length||!candleSeries)return false;
 if(route?.primaryProvider==="Binance"&&entry.provider!=="Binance")return false;
 if(route?.primaryProvider==="BiQuote"&&entry.provider!=="BiQuote")return false;
 if(route?.primaryProvider==="Binance"&&entry.provider!=="Binance")return false;
 if(route?.primaryProvider==="SiftingIO"&&entry.provider!=="SiftingIO")return false;
 const previousHasData=chartHasData,old=entry.snapshot;
 const snapshot=buildMarketDataSnapshot({
  symbol,timeframe,provider:entry.provider,providerSymbol:old.providerSymbol,
  quoteBasis:old.quoteBasis,closedCandles:old.closedCandles,
  formingCandle:entry.provider==="Binance"?old.formingCandle:null
 });
 if(!snapshot.barCount)return false;
 activeChartProvider=entry.provider;activeSnapshot=snapshot;
 const series=snapshot.chartCandles.map(({time,open,high,low,close})=>({time,open,high,low,close}));
 candleSeries.setData(series);barTimes=series.map(b=>b.time);currentBars=snapshot.closedCandles;
 liveCandle=snapshot.formingCandle;mtfBarsCache[symbol+":"+timeframe]=currentBars.slice(-180);
 runLocalAnalysisForActiveChart(false);
 if(!previousHasData)chart.timeScale().fitContent();
 chartHasData=true;liveChartContext=symbol+"|"+timeframe;
 $("chart-symbol").textContent=symbol+" · "+(snapshot.providerSymbol||symbol);
 $("chart-price").textContent=Number(snapshot.latestPrice).toLocaleString("en-US",{maximumFractionDigits:6});
 $("chart-time").textContent="CACHED SNAPSHOT · "+new Date((snapshot.latestCandleTime+(tfSeconds[timeframe]||60))*1000).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
 $("chart-meta").textContent=tfLabels[timeframe]+" · "+entry.provider+" · "+snapshot.barCount+" cached candles · revalidating";
 $("chart-empty").style.display="none";
 $("feed-pill").textContent="CACHE · VERIFYING";$("feed-pill").className="pill warn";
 $("feed-label").textContent="CACHED SNAPSHOT · REVALIDATING";
 $("feed-detail").textContent="Showing previously validated "+entry.provider+" candles immediately while ZENTRIX checks the latest stored/provider data. Cached prices are not represented as a live feed.";
 updateCandleClockProvider();updateCandleClockAnchor();drawChartOverlays();updateAIContextPill();
 return true;
}

function kolkataDate(time,withDate=true){
 const ms=typeof time==="number"?time*1000:time&&typeof time==="object"?Date.UTC(time.year,time.month-1,time.day):NaN;
 if(!Number.isFinite(ms))return "";
 return new Intl.DateTimeFormat("en-IN",{timeZone:"Asia/Kolkata",...(withDate?{day:"2-digit",month:"short"}:{}),hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(ms));
}

function candleOpenTime(row,timeframe=activeTf){const raw=row?.raw_metadata?.candle_open;const parsed=raw?Date.parse(raw):NaN;const observed=Date.parse(row?.observed_at);const ms=Number.isFinite(parsed)?parsed:(Number.isFinite(observed)?observed-(tfSeconds[timeframe]||60)*1000:NaN);return Number.isFinite(ms)?Math.floor(ms/1000):NaN;}
const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function setPill(text,state="muted"){$("connection-pill").textContent=text;$("connection-pill").className="pill "+state;}
function authMessage(text,error=false){$("auth-message").textContent=text;$("auth-message").style.color=error?"var(--red)":"var(--amber)";}
function formatMessageHtml(text){
 const lines=String(text??"").replace(/\\n/g,"\n").replace(/\r/g,"").split("\n");
 const out=[];let list=null,paragraph=[];
 const flush=()=>{if(paragraph.length){out.push("<p>"+paragraph.map(esc).join(" ")+"</p>");paragraph=[];}};
 const close=()=>{if(list){out.push("</"+list+">");list=null;}};
 for(const raw of lines){
  const line=raw.trim().replace(/^#{1,3}\s+/,"").replace(/\*\*(.*?)\*\*/g,"$1");if(!line){flush();close();continue;}
  const bullet=line.match(/^(?:[-•▪]|\*)\s+(.+)$/),numbered=line.match(/^\d+[.)]\s+(.+)$/);
  if(bullet||numbered){flush();const type=numbered?"ol":"ul";if(list!==type){close();out.push("<"+type+">");list=type;}out.push("<li>"+esc((bullet||numbered)[1])+"</li>");continue;}
  const heading=line.match(/^([A-Z][A-Z0-9 /&·()_-]{2,48})\s*:?$/);
  const label=line.match(/^(Decision|Market bias|Market structure|What price is doing|Setup quality|Data quality|Data|Why|Evidence|Entry|Stop[- ]loss|Take[- ]profit|Targets?|Invalidation|What's missing|What is missing|Next safe action|Risk|Timeframe view)\s*(?::|—|–)\s*(.*)$/i);
  if(heading){flush();close();out.push("<h4>"+esc(line.replace(/:$/,""))+"</h4>");continue;}
  if(label){flush();close();out.push("<p class='message-labeled'><strong>"+esc(label[1])+":</strong>"+(label[2]?" "+esc(label[2]):"")+"</p>");continue;}
  paragraph.push(line);
 }
 flush();close();return out.join("")||"<p>No response content was returned.</p>";
}
function setAnalysisStage(text,loading=false){const stage=$("analysis-stage");if(!stage)return;stage.textContent=text;stage.classList.toggle("is-working",loading);stage.setAttribute("aria-live","polite");}
const ZENTRIX_DEFAULT_AI_MODEL="anthropic/claude-fable-5.2";
const ZENTRIX_AI_MODELS={"anthropic/claude-fable-5.2":"Claude Fable 5.2 · OpenRouter · Paid","qwen/qwen3.8-max:free":"Qwen3.8 Max Free · OpenRouter · Backup","moonshotai/kimi-k3.1-pro":"Kimi K3.1 Pro · OpenRouter · Backup"};
function selectedAIChoice(){
 const select=$("ai-choice");const raw=select?.value||"";
 const split=raw.indexOf("|");
 if(split>0)return {provider:raw.slice(0,split),model:raw.slice(split+1)};
 let provider="openrouter",model=ZENTRIX_DEFAULT_AI_MODEL;
 try{model=localStorage.getItem("zentrix_openrouter_model")||model;}catch(_){}
 return {provider,model};
}
function selectedAIProvider(){return "openrouter";}
function selectedAIModel(){return selectedOpenRouterModel();}
function selectedOpenRouterModel(){const c=selectedAIChoice();return c.provider==="openrouter"&&Object.prototype.hasOwnProperty.call(ZENTRIX_AI_MODELS,c.model)?c.model:ZENTRIX_DEFAULT_AI_MODEL;}
function selectedAIModelName(){const model=selectedOpenRouterModel();return ZENTRIX_AI_MODELS[model]||model;}
function syncAIProviderUI(){
 const choice=selectedAIChoice(),select=$("ai-choice");
 if(select){const wanted=choice.provider+"|"+choice.model;if([...select.options].some(o=>o.value===wanted))select.value=wanted;}
 const label=$("model-identity");
 if(label){label.textContent=selectedAIModelName().toUpperCase();label.title="OpenRouter · selected model for the next request";}
}
function syncAIModelIdentity(){syncAIProviderUI();}
function setThinkingStep(step){
 const wrap=$("thinking-steps");if(!wrap)return;
 if(!step){wrap.classList.add("hidden");wrap.querySelectorAll("span").forEach(s=>s.classList.remove("is-active","is-done"));return;}
 wrap.classList.remove("hidden");
 const order=["data","structure","mtf","ai"],idx=order.indexOf(step);
 wrap.querySelectorAll("span").forEach(s=>{
  const k=order.indexOf(s.dataset.step);
  s.classList.toggle("is-done",k>=0&&k<idx);
  s.classList.toggle("is-active",k===idx);
 });
}
function updateAIContextPill(){
 const el=$("ai-context-pill");if(!el)return;
 const snap=multiChart?.isActive()?multiChart.getActiveSnapshot():null;
 const sym=snap?.symbol||selectedSymbol();
 const tf=snap?.timeframe||activeTf;
 const pSym=snap?.snapshot?.providerSymbol||(activeSnapshot?.symbol===sym?activeSnapshot.providerSymbol:null);
 const symLabel=pSym&&pSym!==sym?`${sym} (${pSym})`:sym;
 const px=snap?.formingCandle?.close??snap?.lastPrice??(zentrixVelaRequired?NaN:Number(($("chart-price")?.textContent||"").replace(/,/g,"")));
 const parts=[`${symLabel} · ${tf.toUpperCase()}`];
 if(Number.isFinite(px)&&px>0)parts.push(`Px ${formatPrice(px)}`);
 if(pinnedCursor)parts.push(`PIN ${formatPrice(pinnedCursor.price)}`);
 else if(cursorState&&Number.isFinite(cursorState.price))parts.push(`Cursor ${formatPrice(cursorState.price)}`);
 if(multiChart?.isActive())parts.push(`4-Chart P${(snap?.panelIndex??0)+1}`);
 if(userDrawings.length)parts.push(`${userDrawings.length} draw`);
 el.textContent="AI sees: "+parts.join(" · ");
}
function updateMtfMatrixUI(analysis){
 const wrap=$("mtf-matrix");if(!wrap)return;
 const frames=analysis?.timeframes||{};
 wrap.querySelectorAll("button[data-mtf]").forEach(btn=>{
  const tf=btn.dataset.mtf,f=frames[tf];
  btn.classList.toggle("is-active",tf===activeTf);
  btn.classList.remove("bull","bear","muted","stale","range-bound");
  const span=btn.querySelector("span");
  if(!f||f.status!=="ok"){btn.classList.add("muted");if(span)span.textContent="—";return;}
  const isRange=f.marketCondition?.condition==="range_bound";
  if(isRange)btn.classList.add("range-bound");
  if(f.direction==="buy"){btn.classList.add("bull");if(span)span.textContent="▲ Bull";}
  else if(f.direction==="sell"){btn.classList.add("bear");if(span)span.textContent="▼ Bear";}
  else{btn.classList.add(isRange?"range-bound":"muted");if(span)span.textContent=isRange?"• Range":"• Mix";}
  if(f.isStale)btn.classList.add("stale");
 });
 const cond=$("chart-condition-badge");
 const activeFrame=frames[activeTf];
 if(cond&&activeFrame?.marketCondition?.label){
  cond.classList.remove("hidden","good","warn","bad","muted","range-bound");
  const c=activeFrame.marketCondition.condition;
  if(c==="range_bound")cond.classList.add("range-bound");
  cond.classList.add(c==="trending_bullish"?"good":c==="trending_bearish"?"bad":c==="range_bound"?(activeFrame.direction==="sell"?"bad":activeFrame.direction==="buy"?"good":"warn"):c==="consolidating"?"warn":"muted");
  cond.textContent=activeFrame.marketCondition.label.toUpperCase();
 }else if(cond){cond.classList.add("hidden");}
}
let zentrixVelaPreview = null;
let zentrixVelaPreviewActive = false;
let zentrixVelaRequired = true;
let zentrixVelaBarsCache = new Map();
let zentrixVelaDrawingIds = new Map();
let zentrixVelaCursorState = null;
let zentrixVelaViewportState = null;
let zentrixVelaCrosshairOff = null;
let zentrixVelaViewportOff = null;
const zentrixVelaLiveSubscriptions = new Set();
function emitZentrixVelaLiveBar(providerKey,internalSymbol,interval,bar){
  const providerName=providerKey==="siftingio"?"SiftingIO":providerKey==="biquote"?"BiQuote":"Binance";
  const payload={time:Number(bar.time)*1000,open:Number(bar.open),high:Number(bar.high),low:Number(bar.low),close:Number(bar.close),...(Number.isFinite(Number(bar.volume))?{volume:Number(bar.volume)}:{})};
  if(!Number.isFinite(payload.time)||![payload.open,payload.high,payload.low,payload.close].every(Number.isFinite))return false;
  let delivered=false;
  for(const subscription of [...zentrixVelaLiveSubscriptions]){
    if(subscription.provider!==providerName||subscription.internal!==internalSymbol||subscription.timeframe!==interval)continue;
    try{subscription.onBar(payload);delivered=true;}catch(error){console.warn("[ZENTRIX Vela live subscription]",error);}
  }
  return delivered;
}
let zentrixVelaMarketOff = null;
let zentrixVelaLoadStartOff = null;
let zentrixVelaLoadEndOff = null;
let zentrixVelaSyncQueued = false;

function buildConversationChartContext(symbol){
 const mcSnap=!zentrixVelaRequired&&multiChart?.isActive()?multiChart.getActiveSnapshot():null;
 const targetSymbol=zentrixVelaRequired?selectedSymbol():(mcSnap?.symbol||symbol);
 const targetTf=zentrixVelaRequired?activeTf:(mcSnap?.timeframe||activeTf);
 const targetRoute=resolveProviderRoute(targetSymbol);
 const velaEntryRaw=zentrixVelaPreviewActive?zentrixVelaBarsCache.get(targetSymbol+"|"+targetTf):null;
 const velaEntry=velaEntryRaw?.result?.provider===activeChartProvider?velaEntryRaw:null;
 const velaFresh=Boolean(velaEntry?.result?.ok&&Date.now()-velaEntry.storedAt<=Math.max(120000,tfMaxAgeMs[targetTf]||120000));
 const velaCandidate=resolveZentrixVelaProviderCandidates(targetSymbol).find(item=>item.provider===(velaEntry?.result?.provider||activeChartProvider))||resolveZentrixVelaProviderCandidates(targetSymbol)[0]||null;
 const velaProvider=velaEntry?.result?.provider||velaCandidate?.provider||"unavailable";
 const velaProviderSymbol=velaEntry?.result?.providerSymbol||velaCandidate?.providerSymbol||targetSymbol;
 const velaQuoteBasis=velaEntry?.result?.quoteBasis||(velaProvider==="BiQuote"?resolveBiQuoteSymbol(targetSymbol)?.quoteBasis:targetRoute?.quoteBasis)||"provider quote basis unavailable";
 const velaSnapshot=velaFresh?buildMarketDataSnapshot({
  symbol:targetSymbol,timeframe:targetTf,provider:velaProvider,
  providerSymbol:velaProviderSymbol,quoteBasis:velaQuoteBasis,
  closedCandles:velaEntry.result.closedCandles||[],formingCandle:velaEntry.result.formingCandle||null
 }):null;
 const snap=zentrixVelaRequired
  ?(velaSnapshot||buildMarketDataSnapshot({
    symbol:targetSymbol,timeframe:targetTf,provider:velaProvider,
    providerSymbol:velaProviderSymbol,quoteBasis:velaQuoteBasis,
    closedCandles:[],formingCandle:null
   }))
  :(mcSnap?.snapshot
    ||(zentrixVelaPreviewActive?(velaSnapshot||buildMarketDataSnapshot({
      symbol:targetSymbol,timeframe:targetTf,provider:velaProvider,
      providerSymbol:velaProviderSymbol,quoteBasis:velaQuoteBasis,
      closedCandles:[],formingCandle:null
    })):null)
    ||(activeSnapshot&&activeSnapshot.symbol===targetSymbol&&activeSnapshot.timeframe===targetTf?activeSnapshot:null)
    ||buildMarketDataSnapshot({
      symbol:targetSymbol,timeframe:targetTf,provider:activeChartProvider,
      providerSymbol:targetRoute?.providerSymbols?.[activeChartProvider==="Binance"?"binance":"siftingio"]||targetSymbol,
      quoteBasis:targetRoute?.quoteBasis||null,
      closedCandles:currentBars.filter(b=>b.closed!==false),formingCandle:liveCandle
    }));
 const finite=(v)=>typeof v==="number"&&Number.isFinite(v)?v:null;
 const text=(v,max=120)=>typeof v==="string"?v.slice(0,max):null;
 let viewport=null;
 try{
  const vis=zentrixVelaRequired?(zentrixVelaPreviewActive&&zentrixVelaViewportState?{from:zentrixVelaViewportState.from,to:zentrixVelaViewportState.to}:null):(zentrixVelaPreviewActive&&zentrixVelaViewportState?{from:zentrixVelaViewportState.from,to:zentrixVelaViewportState.to}:mcSnap?.visibleRange||(chart?.timeScale?.().getVisibleRange?.()));
  const visBars=zentrixVelaRequired?(snap.chartCandles||[]):(mcSnap?.bars||snap.chartCandles||[]);
  if(vis&&Array.isArray(visBars)&&visBars.length){
   const inside=visBars.filter(b=>b.time>=Number(vis.from)&&b.time<=Number(vis.to));
   viewport={from:finite(Number(vis.from)),to:finite(Number(vis.to)),visible_bars:inside.length,visible_high:inside.length?Math.max(...inside.map(b=>b.high)):null,visible_low:inside.length?Math.min(...inside.map(b=>b.low)):null};
  }
 }catch(_){}
 const activeCursor=zentrixVelaRequired?(pinnedCursor||zentrixVelaCursorState||null):(zentrixVelaPreviewActive?(pinnedCursor||zentrixVelaCursorState||cursorState||mcSnap?.cursor||null):(pinnedCursor||cursorState||mcSnap?.cursor||null));
 const cursorContext=activeCursor?{pinned:Boolean(pinnedCursor),symbol:text(activeCursor.symbol||targetSymbol,30),timeframe:text(activeCursor.timeframe||targetTf,10),price:finite(activeCursor.price),time:finite(activeCursor.time),time_ist:activeCursor.time?kolkataDate(activeCursor.time,true)+" IST":null,candle:activeCursor.candle?{open:finite(activeCursor.candle.open),high:finite(activeCursor.candle.high),low:finite(activeCursor.candle.low),close:finite(activeCursor.candle.close)}:null}:null;
 return buildCompactAIContext(snap,{
  layoutMode:zentrixVelaRequired?"single_chart":(multiChart?.isActive()?"four_chart":"single_chart"),
  multiChartPanels:zentrixVelaRequired?null:(multiChart?.isActive()?multiChart.getAllSnapshots():null),
  activeAnalysis:localMtfAnalysis?.symbol===targetSymbol?localMtfAnalysis:null,
  serverAnalysis:!zentrixVelaRequired&&latestAnalysis?.symbol===targetSymbol?latestAnalysis:null,
  viewport,
  cursor:cursorContext,
  userDrawings,
  aiActionDrawings:aiActionDrawings.filter(d=>d.symbol===targetSymbol),
 });
}
function buildLocalChartFallback(context,prompt=""){
 const chart=context?.chart||{};
 const tf=String(chart.chart_timeframe||context?.active_timeframe||"unknown");
 const symbol=String(chart.chart_symbol||context?.symbol||"the selected market");
 const rows=Array.isArray(context?.recent_closed_candles_ohlc)?context.recent_closed_candles_ohlc:[];
 const candles=rows.filter(row=>Array.isArray(row)&&row.length>=5&&row.slice(1,5).every(value=>Number.isFinite(Number(value))));
 const last=candles.at(-1)||null,first=candles.at(-Math.min(10,candles.length))||null;
 const highs=candles.map(row=>Number(row[2])),lows=candles.map(row=>Number(row[3]));
 const current=finite(chart.last_displayed_price)?Number(chart.last_displayed_price):last?Number(last[4]):null;
 const change=first&&last&&Number(first[4])!==0?((Number(last[4])-Number(first[4]))/Math.abs(Number(first[4])))*100:null;
 const high=highs.length?Math.max(...highs):null,low=lows.length?Math.min(...lows):null;
 const structure=context?.structure_summary||null;
 const finite=value=>value!==null&&value!==undefined&&value!==""&&Number.isFinite(Number(value));
 const age=finite(chart.candle_age_seconds)?Number(chart.candle_age_seconds):NaN;
 const maxAge=({"1m":180,"5m":420,"15m":1020,"30m":1920,"1h":3720,"4h":15000,"1d":259200})[tf]||null;
 const stale=!candles.length||chart.feed_status==="stale"||chart.feed_status==="invalid_future_timestamp"||
  (Number.isFinite(age)&&maxAge!==null&&age>maxAge)||context?.consistency_check?.consistent===false;
 const fmt=value=>finite(value)?Number(value).toLocaleString("en-US",{maximumFractionDigits:5}):"unavailable";
 const lines=[
  "**ZENTRIX chart analysis — local fallback**",
  "The AI provider has no available credits for this request. I used the chart snapshot and deterministic evidence available in the workspace instead; this is not an LLM-generated opinion.",
  "**Market:** "+symbol+" · **Timeframe:** "+tf,
  "**Displayed price:** "+fmt(current),
  "**Feed:** "+String(chart.feed_status||"unknown")+" · **Last candle age:** "+(Number.isFinite(age)?age+" seconds":"unknown"),
  "**Data status:** "+(stale?"STALE / INCONSISTENT — historical context only; do not qualify a trade.":"The available snapshot checks do not flag stale data; this does not verify executable broker pricing.")
 ];
 if(candles.length){
  lines.push("**Recent price action:** "+candles.length+" validated closed candles are attached. Last close: "+fmt(last[4])+"; supplied candle range: "+fmt(low)+" to "+fmt(high)+".");
  if(change!==null)lines.push("**Recent movement:** "+(change>=0?"+":"")+change.toFixed(3)+"% across the supplied recent candle window.");
 }else lines.push("**Candle evidence:** No validated closed OHLC candles were included in this chat context, so price action cannot be calculated here.");
 if(structure){
  lines.push("**Structure summary:** "+String(structure.direction||"not available")+
   (structure.condition?"; condition "+structure.condition:"")+
   (structure.location?"; price location "+structure.location:"")+".");
  const bits=[];
  if(finite(structure.atr14))bits.push("ATR14 "+fmt(structure.atr14));
  if(finite(structure.rsi14))bits.push("RSI14 "+fmt(structure.rsi14));
  if(finite(structure.ema20))bits.push("EMA20 "+fmt(structure.ema20));
  if(finite(structure.ema50))bits.push("EMA50 "+fmt(structure.ema50));
  if(bits.length)lines.push("**Available indicators:** "+bits.join(" · ")+".");
 }
 const drawings=context?.existing_drawings?.ai_action_items;
 if(Array.isArray(drawings)&&drawings.length)lines.push("**Existing AI drawings:** "+drawings.slice(-6).map(d=>String(d.label||d.type||"drawing")).join(", ")+".");
 lines.push("**Trade qualification:** Not provided. Stale/inconsistent snapshots, unverified provider terms, missing broker quotes or unavailable news must not be treated as a valid setup.");
 lines.push("**Your request:** "+String(prompt||"Review the chart").slice(0,240));
 lines.push("For a full AI interpretation, the OpenRouter account needs sufficient credits. The deterministic chart evidence remains available without inventing missing market facts.");
 return lines.join("\n");
}
async function askOpenRouter(prompt,symbol=selectedSymbol(),onChunk=null){
 const model=selectedOpenRouterModel(),chart_context=buildConversationChartContext(symbol);
 const {data:{session}}=await supabase.auth.getSession();
 if(!session?.access_token)throw new Error("Your session expired. Please sign in again.");
 const response=await fetch(SUPABASE_URL+"/functions/v1/zentrix-analyze",{
  method:"POST",
  headers:{"Content-Type":"application/json","apikey":SUPABASE_PUBLISHABLE_KEY,"Authorization":"Bearer "+session.access_token},
  body:JSON.stringify({symbol,prompt,mode:"conversation_stream",ai_provider:"openrouter",model,chart_context})
 });
 if(!response.ok){
  let detail="OpenRouter request failed.";
  try{const body=await response.json();detail=body?.detail||body?.error||body?.message||detail;}catch(_){}
  if(/\\b402\\b|insufficient credits|exceed your available credits/i.test(String(detail))){
   const fallback=buildLocalChartFallback(chart_context,prompt);
   if(typeof onChunk==="function")onChunk(fallback,fallback);
   return fallback;
  }
  throw new Error(detail);
 }
 if(!response.body)throw new Error("The AI provider did not return a response stream.");
 const reader=response.body.getReader(),decoder=new TextDecoder();
 let buffer="",answer="",finished=false;
 const consume=block=>{
  for(const line of block.split(/\r?\n/)){
   if(!line.startsWith("data:"))continue;
   const payload=line.slice(5).trim();
   if(!payload)continue;
   if(payload==="[DONE]"){finished=true;continue;}
   let packet;try{packet=JSON.parse(payload);}catch(_){continue;}
   const delta=packet?.choices?.[0]?.delta?.content;
   const piece=typeof delta==="string"?delta:Array.isArray(delta)?delta.map(part=>part?.text||"").join(""):"";
   if(piece){answer+=piece;if(typeof onChunk==="function")onChunk(answer,piece);}
   if(packet?.error)throw new Error(packet.error.message||"The AI provider returned an error.");
  }
 };
 while(!finished){
  const {value,done}=await reader.read();
  if(done)break;
  buffer+=decoder.decode(value,{stream:true});
  let separator;
  while((separator=/\r?\n\r?\n/.exec(buffer))){const block=buffer.slice(0,separator.index);buffer=buffer.slice(separator.index+separator[0].length);consume(block);if(finished)break;}
 }
 buffer+=decoder.decode();
 if(buffer.trim()&&!finished)consume(buffer);
 const finalAnswer=answer.trim();
 if(!finalAnswer)throw new Error("The selected AI model returned an empty response.");
 return finalAnswer;
}
function addMessage(role,title,text){
 document.querySelector(".welcome-state")?.remove();
 const el=document.createElement("div");el.className="chat-message "+role;
 el.dataset.clientMessageId=crypto.randomUUID();el.dataset.createdAt=new Date().toISOString();el.dataset.messageTitle=title;
 const b=document.createElement("b");b.textContent=title;
 const body=document.createElement("div");body.className="message-body";body.innerHTML=formatMessageHtml(text);
 el.append(b,body);$("chat-log").appendChild(el);$("chat-log").scrollTop=$("chat-log").scrollHeight;
 scheduleChatSave();return el;
}
function renderStoredMessage(row){
 const el=document.createElement("div");el.className="chat-message "+row.role;
 el.dataset.clientMessageId=row.client_message_id;el.dataset.createdAt=row.created_at;el.dataset.messageTitle=row.title||"ZENTRIX";
 const b=document.createElement("b");b.textContent=row.title||"ZENTRIX";
 const body=document.createElement("div");body.className="message-body";body.innerHTML=formatMessageHtml(row.content||"");
 el.append(b,body);$("chat-log").appendChild(el);return el;
}
function scheduleChatSave(){
 if(!activeConversationId||chatRestoreInProgress)return;
 if(chatSaveTimer)clearTimeout(chatSaveTimer);
 chatSaveTimer=setTimeout(()=>persistCurrentChat().catch(error=>console.warn("Chat history could not be saved",error?.message||error)),450);
}
async function persistCurrentChat(){
 if(!currentSession?.user?.id||!activeConversationId||chatRestoreInProgress)return;
 const conversationId=activeConversationId,userId=currentSession.user.id;
 const messages=[...document.querySelectorAll("#chat-log .chat-message")].map(el=>({
  conversation_id:conversationId,user_id:userId,
  client_message_id:el.dataset.clientMessageId,
  role:el.classList.contains("user")?"user":"assistant",
  title:el.dataset.messageTitle||el.querySelector("b")?.textContent||"ZENTRIX",
  content:el.querySelector(".message-body")?.textContent||"",
  created_at:el.dataset.createdAt||new Date().toISOString()
 })).filter(row=>row.client_message_id&&row.content);
 if(messages.length){
  const {error}=await supabase.from("chat_messages").upsert(messages,{onConflict:"conversation_id,client_message_id"});
  if(error)throw error;
 }
 const firstUser=messages.find(row=>row.role==="user");
 const state={
  version:1,symbol:selectedSymbol(),active_timeframe:activeTf,
  user_drawings:userDrawings,ai_structure_drawings:aiStructureDrawings,ai_action_drawings:aiActionDrawings,
  ai_overlay_selection:aiOverlaySelection,overlays_enabled:overlaysEnabled,
  latest_analysis:latestAnalysis
 };
 const now=new Date().toISOString();
 const {error}=await supabase.from("chat_conversations").update({
  title:firstUser?.content?.trim().slice(0,80)||"New chat",
  symbol:selectedSymbol(),active_timeframe:activeTf,chart_state:state,
  updated_at:now,last_message_at:messages.at(-1)?.created_at||now
 }).eq("id",conversationId).eq("user_id",userId);
 if(error)throw error;
 const conversation=chatConversations.find(item=>item.id===conversationId);
 if(conversation){conversation.title=firstUser?.content?.trim().slice(0,80)||"New chat";conversation.symbol=selectedSymbol();conversation.active_timeframe=activeTf;conversation.chart_state=state;conversation.last_message_at=messages.at(-1)?.created_at||now;}
 refreshConversationSelect(conversationId);
}
function refreshConversationSelect(selectedId=activeConversationId){
 const select=$("conversation-select");if(!select)return;
 select.innerHTML="";
 for(const item of chatConversations){
  const option=document.createElement("option");option.value=item.id;option.textContent=(item.title||"New chat").slice(0,64);select.appendChild(option);
 }
 if(selectedId&&chatConversations.some(item=>item.id===selectedId))select.value=selectedId;
 select.disabled=chatConversations.length===0;

}
async function deleteCurrentConversation(id=activeConversationId){
 if(!id||!currentSession?.user?.id)return false;
 const conversation=chatConversations.find(item=>item.id===id);if(!conversation)return false;
 const title=(conversation.title||"New chat").slice(0,70);
 if(!window.confirm("Permanently delete \""+title+"\" and all its messages and saved chart drawings? This cannot be undone."))return false;
 if(chatSaveTimer){clearTimeout(chatSaveTimer);chatSaveTimer=null;await persistCurrentChat();}
 const {error}=await supabase.from("chat_conversations").delete().eq("id",id).eq("user_id",currentSession.user.id);
 if(error)throw error;
 for(let i=localStorage.length-1;i>=0;i--){const key=localStorage.key(i);if(key?.startsWith("zentrix.drawings.v2."+id+"."))localStorage.removeItem(key);}
 chatConversations=chatConversations.filter(item=>item.id!==id);
 refreshConversationSelect();
 if(id===activeConversationId){activeConversationId=null;userDrawings=[];aiStructureDrawings=[];aiOverlaySelection=[];latestAnalysis=null;selectedUserDrawingId=null;drawingDraft=null;if(chatConversations.length)await loadConversation(chatConversations[0].id);else await createNewConversation();}
 return true;
}
async function loadConversationList(){
 const {data,error}=await supabase.from("chat_conversations")
  .select("id,title,symbol,active_timeframe,chart_state,created_at,updated_at,last_message_at")
  .order("last_message_at",{ascending:false}).limit(50);
 if(error)throw error;
 chatConversations=data||[];refreshConversationSelect();
}
async function loadConversation(conversationId){
 const conversation=chatConversations.find(item=>item.id===conversationId);if(!conversation)return;
 if(chatSaveTimer){clearTimeout(chatSaveTimer);chatSaveTimer=null;await persistCurrentChat();}
 chatRestoreInProgress=true;activeConversationId=conversationId;
 if([...$("symbol").options].some(option=>option.value===conversation.symbol))$("symbol").value=conversation.symbol;
 activeTf=["1m","5m","15m","30m","1h","4h","1d"].includes(conversation.active_timeframe)?conversation.active_timeframe:"1m";
 document.querySelectorAll("#timeframes button").forEach(button=>button.classList.toggle("active",button.dataset.tf===activeTf));
 const state=conversation.chart_state||{};
 if(Array.isArray(state.user_drawings))userDrawings=state.user_drawings;
 else{
  try{
   const legacy=JSON.parse(localStorage.getItem("zentrix.drawings.v1."+selectedSymbol()+"."+activeTf)||"[]");
   userDrawings=Array.isArray(legacy)?legacy.filter(d=>d&&d.id&&Array.isArray(d.points)):[];
   localStorage.setItem("zentrix.drawings.v1.migrated","1");
  }catch(_){userDrawings=[];}
 }
 aiStructureDrawings=Array.isArray(state.ai_structure_drawings)?state.ai_structure_drawings:[];
 aiActionDrawings=Array.isArray(state.ai_action_drawings)?state.ai_action_drawings:[];
 aiOverlaySelection=Array.isArray(state.ai_overlay_selection)?state.ai_overlay_selection:[];
 overlaysEnabled=state.overlays_enabled===true;
 latestAnalysis=state.latest_analysis?{...state.latest_analysis,stale:true}:null;
 const {data:messages,error}=await supabase.from("chat_messages")
  .select("client_message_id,role,title,content,created_at")
  .eq("conversation_id",conversationId).order("created_at",{ascending:true}).limit(500);
 $("chat-log").innerHTML="";
 if(error){
  $("chat-log").innerHTML="<div class='welcome-state'><h3>Chat history unavailable</h3><p>"+esc(error.message)+"</p></div>";
 }else if(messages?.length){messages.forEach(renderStoredMessage);}
 else $("chat-log").innerHTML="<div class='welcome-state'><div class='welcome-icon'>✦</div><h3>What should we analyse?</h3><p>Ask about a market, a setup, or the price structure.</p></div>";
 try{localStorage.setItem(drawingStorageKey(),JSON.stringify(userDrawings));}catch(_){}
 chartHasData=false;calculatePosition();drawChartOverlays();
 await loadChart();await loadFeedStatus();await loadFundamentals(selectedSymbol());subscribeMarketData();
 refreshConversationSelect(conversationId);chatRestoreInProgress=false;
}
async function createNewConversation(){
 if(!currentSession?.user?.id)return;
 const {data,error}=await supabase.from("chat_conversations").insert({
  user_id:currentSession.user.id,title:"New chat",symbol:selectedSymbol(),active_timeframe:activeTf,chart_state:{version:1}
 }).select("id,title,symbol,active_timeframe,chart_state,created_at,updated_at,last_message_at").single();
 if(error)throw error;
 chatConversations.unshift(data);
 await loadConversation(data.id);
}
async function initChatHistory(){
 try{
  await loadConversationList();
  if(chatConversations.length)await loadConversation(chatConversations[0].id);
  else await createNewConversation();
 }catch(error){
  console.error("ZENTRIX chat history initialization failed",error);
  $("analysis-stage").textContent="Chat history could not be loaded. Check your connection and reload.";
 }
}
$("conversation-select")?.addEventListener("change",()=>{const id=$("conversation-select").value;if(id&&id!==activeConversationId)loadConversation(id).catch(error=>console.warn("Could not restore saved chat",error));});
$("new-chat")?.addEventListener("click",()=>createNewConversation().catch(error=>addMessage("assistant","CHAT HISTORY","A new chat could not be created: "+(error?.message||"Unknown error"))));

function setChartMessage(html){$("chart-empty").style.display="grid";$("chart-empty").innerHTML=html;}
function showAuth(){$("auth-view").classList.remove("hidden");$("workspace").classList.add("hidden");$("signout").classList.add("hidden");setPill("SIGNED OUT");}
function subscribeMarketData(){
  if(marketDataChannel){supabase.removeChannel(marketDataChannel);marketDataChannel=null;}
  pendingRealtimeRow=null;
  if(!currentSession)return;
  if(zentrixVelaRequired)return;
  const symbol=selectedSymbol();
  const route=resolveProviderRoute(symbol);
  // Never subscribe a Binance-routed crypto chart to Supabase SiftingIO crypto spot rows.
  if(route?.browserDirectRest&&route.primaryProvider==="Binance")return;
  marketDataChannel=supabase.channel("zentrix-market-"+symbol)
    .on("postgres_changes",{event:"*",schema:"public",table:"market_data",filter:"instrument_symbol=eq."+symbol},payload=>{
      if(payload.new?.timeframe!==activeTf||payload.new?.instrument_symbol!==selectedSymbol())return;
      const incoming=payload.new;
      if(!pendingRealtimeRow||Date.parse(incoming.observed_at)>Date.parse(pendingRealtimeRow.observed_at))pendingRealtimeRow=incoming;
      if(realtimeReloadTimer)clearTimeout(realtimeReloadTimer);
      realtimeReloadTimer=setTimeout(()=>{
        const newest=pendingRealtimeRow;pendingRealtimeRow=null;
        if(latestAnalysis)latestAnalysis.stale=true;
        try{applyRealtimeCandle(newest);chart?.timeScale().scrollToRealTime();}
        catch(_){loadChart();}
        
      },100);
    }).subscribe(status=>{if(status==="CHANNEL_ERROR"||status==="TIMED_OUT"){$("feed-label").textContent="LIVE UPDATES DISCONNECTED";}});
}
function closeLiveMarketStream(manual=false){
  ++liveStreamGeneration;
  if(liveReconnectTimer){clearTimeout(liveReconnectTimer);liveReconnectTimer=null;}
  if(biQuoteStreamClose){try{biQuoteStreamClose();}catch(_){}biQuoteStreamClose=null;}
  const ws=liveMarketSocket;liveMarketSocket=null;
  if(ws){try{ws.onclose=null;ws.close(1000,"workspace stream reset");}catch(_){}}
  liveCandle=null;liveStreamSymbol=null;liveLastTickAt=0;liveServerOffsetMs=0;
  if(manual)liveStreamBlocked=false;
}
function scheduleLiveReconnect(symbol,generation){
  if(!currentSession||liveStreamBlocked||generation!==liveStreamGeneration||symbol!==selectedSymbol())return;
  if(liveReconnectTimer)clearTimeout(liveReconnectTimer);
  // Bounded exponential reconnect avoids hammering provider limits after a real outage.
  // This is stream recovery only; it never blocks chart display or cached history.
  const delay=Math.min(15000,1000*Math.pow(2,Math.min(liveReconnectAttempt++,4)));
  liveReconnectTimer=setTimeout(()=>connectLiveMarketStream(),delay);
}
async function connectLiveMarketStream(){
  if(!currentSession||document.visibilityState==="hidden"||liveStreamBlocked||(zentrixVelaRequired&&(!zentrixVelaPreviewActive||!activeChartProvider)))return;
  const symbol=selectedSymbol();
  const route=resolveProviderRoute(symbol);
  if(symbol==="NASDAQ"&&!route?.biQuoteSymbol){closeLiveMarketStream(false);activeChartProvider="BiQuote";$("feed-pill").textContent="BIQUOTE · UNSUPPORTED";$("feed-pill").className="pill warn";$("feed-label").textContent="NASDAQ COMPOSITE NOT MAPPED";$("feed-detail").textContent="No verified BiQuote Nasdaq Composite symbol. USTEC is Nasdaq-100, not Nasdaq Composite. SiftingIO is not used as a fallback.";return;}
  if(activeChartProvider==="BiQuote"&&resolveBiQuoteSymbol(symbol)){
    // The selected Vela provider may be an explicitly labelled fallback, not only the route's primary.
    const biSpec=resolveBiQuoteSymbol(symbol);
    const biQuoteSymbol=route?.fallbackBiQuoteSymbol||route?.providerSymbols?.biquote||biSpec.symbol;
    const streamKey=symbol+"|BiQuote";
    if(liveStreamSymbol===streamKey&&liveMarketSocket&&[WebSocket.OPEN,WebSocket.CONNECTING].includes(liveMarketSocket.readyState))return;
    closeLiveMarketStream(false);
    const generation=liveStreamGeneration;liveStreamSymbol=streamKey;liveCandle=null;liveStreamConnectedAtMs=Date.now();
    $("feed-label").textContent="CONNECTING BIQUOTE SIGNALR";$("feed-detail").textContent="Negotiating BiQuote SignalR and subscribing to "+biQuoteSymbol+". No API key required for public reads.";
    try{
      const connection=await connectBiQuoteSignalR([biQuoteSymbol],{
        onState:(state,detail)=>{
          if(generation!==liveStreamGeneration)return;
          if(state==="transport_connected"){
            $("feed-label").textContent="BIQUOTE TRANSPORT CONNECTED · VERIFYING SUBSCRIPTIONS";
            $("feed-detail").textContent="SignalR transport is open; ZENTRIX is confirming all requested symbol subscriptions before accepting ticks.";
          }else if(state==="subscribed"){
            liveReconnectAttempt=0;liveStreamConnectedAtMs=Date.now();
            $("feed-label").textContent="BIQUOTE SIGNALR CONNECTED · WAITING FOR TICK";$("feed-pill").textContent="BIQUOTE · CONNECTED";$("feed-pill").className="pill warn";
            $("feed-detail").textContent="SignalR connected for "+route.biQuoteSymbol+". Waiting for first matching tick; connection alone is not proof of live data.";
          }else if(["socket_error","protocol_error","subscription_error","error","disconnected","closed"].includes(state)){
            $("feed-label").textContent="BIQUOTE STREAM "+state.toUpperCase();$("feed-pill").textContent="BIQUOTE · "+state.toUpperCase();$("feed-pill").className="pill warn";
            $("feed-detail").textContent="BiQuote SignalR "+state+": "+String(typeof detail==="string"?detail:JSON.stringify(detail||{})).slice(0,220);
            if(state==="disconnected"||state==="socket_error")scheduleLiveReconnect(symbol,generation);
          }
        },
        onTick:(raw)=>{
          if(generation!==liveStreamGeneration||symbol!==selectedSymbol()||activeChartProvider!=="BiQuote")return;
          if(String(raw?.symbol||"").toUpperCase()!==biQuoteSymbol)return;
          const price=Number(raw?.mid),bid=Number(raw?.bid),ask=Number(raw?.ask),stamp=Date.parse(raw?.timestamp||"");
          if(!Number.isFinite(price)||price<=0||!Number.isFinite(stamp))return;
          applyLiveTick({provider:"BiQuote",symbol,provider_symbol:biQuoteSymbol,price,bid:Number.isFinite(bid)&&bid>0?bid:null,ask:Number.isFinite(ask)&&ask>=bid?ask:null,timestamp:stamp,received_at:new Date().toISOString()});
        }
      });
      if(generation!==liveStreamGeneration){connection.close();return;}
      biQuoteStreamClose=connection.close;liveMarketSocket=connection.socket;
    }catch(error){
      $("feed-label").textContent="BIQUOTE SIGNALR UNAVAILABLE";$("feed-pill").textContent="BIQUOTE · REST ONLY";$("feed-pill").className="pill warn";
      $("feed-detail").textContent="BiQuote REST candles may remain available, but SignalR did not connect: "+String(error?.message||error);
      scheduleLiveReconnect(symbol,generation);
    }
    return;
  }
  if(route?.browserDirectWs&&activeChartProvider==="Binance"){
    const wsTf=activeTf;
    const wsUrl=buildBinanceKlineStreamUrl(symbol,wsTf);
    const streamKey=symbol+"|"+wsTf;
    if(liveMarketSocket&&liveStreamSymbol===streamKey&&[WebSocket.OPEN,WebSocket.CONNECTING].includes(liveMarketSocket.readyState))return;
    closeLiveMarketStream(false);
    const generation=liveStreamGeneration;
    liveStreamSymbol=streamKey;liveCandle=null;liveStreamConnectedAtMs=0;
    try{
      const ws=new WebSocket(wsUrl);liveMarketSocket=ws;
      $("feed-label").textContent="CONNECTING BINANCE PUBLIC STREAM";
      $("feed-detail").textContent="Connecting directly to public Binance Vision kline stream ("+route.providerSymbols.binance+" "+wsTf+"). Zero API keys required; USDT spot proxy.";
      ws.onopen=()=>{
        if(generation!==liveStreamGeneration)return;
        liveReconnectAttempt=0;liveStreamConnectedAtMs=Date.now();
        $("feed-label").textContent="LIVE · BINANCE PUBLIC SPOT";
        $("feed-pill").textContent="LIVE · BINANCE";$("feed-pill").className="pill good";
      };
      ws.onmessage=event=>{
        if(generation!==liveStreamGeneration||streamKey!==selectedSymbol()+"|"+activeTf)return;
        let msg;try{msg=JSON.parse(event.data);}catch(_){return;}
        const k=msg?.k;if(!k)return;
        const barTime=Math.floor(Number(k.t)/1000);
        const o=Number(k.o),h=Number(k.h),l=Number(k.l),c=Number(k.c);
        if(![barTime,o,h,l,c].every(Number.isFinite)||h<Math.max(o,c,l)||l>Math.min(o,c,h))return;
        liveLastTickAt=Date.now();liveServerOffsetMs=0;
        const isClosed=k.x===true;
        const bar={time:barTime,open:o,high:h,low:l,close:c,closed:isClosed};
        if(isClosed){
          if(!currentBars.length||barTime>currentBars[currentBars.length-1].time)currentBars.push(bar);
          else if(currentBars[currentBars.length-1].time===barTime)currentBars[currentBars.length-1]=bar;
          liveCandle=null;
          mtfBarsCache[symbol+":"+wsTf]=currentBars.slice(-180);
          if(latestAnalysis?.symbol===symbol)latestAnalysis.stale=true;
          runLocalAnalysisForActiveChart(false);
        }else{
          liveCandle={...bar,partial:false};
        }
        emitZentrixVelaLiveBar("binance",symbol,wsTf,bar);
        try{
          candleSeries?.update({time:bar.time,open:bar.open,high:bar.high,low:bar.low,close:bar.close});
          if(!barTimes.length||barTime>barTimes[barTimes.length-1])barTimes.push(barTime);
        }catch(_){}
        activeSnapshot=buildMarketDataSnapshot({
          symbol,timeframe:wsTf,provider:"Binance",
          providerSymbol:route.providerSymbols.binance,
          quoteBasis:route.quoteBasis,
          closedCandles:currentBars,formingCandle:liveCandle,
          liveTick:{symbol,price:c,receivedAtMs:liveLastTickAt},
        });
        $("chart-empty").style.display="none";chartHasData=true;
        $("chart-price").textContent=c.toLocaleString("en-US",{maximumFractionDigits:6});
        $("chart-time").textContent=(isClosed?"BINANCE CLOSED CANDLE":"BINANCE LIVE KLINE")+" · "+new Date(Number(msg.E||Date.now())).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
        $("feed-detail").textContent="Binance Public Vision · "+route.providerSymbols.binance+" "+wsTf+" · "+(isClosed?"candle closed":"forming candle")+" · USDT spot proxy (no API key required).";
        evaluateTrackedSetups(symbol,bar,true);
        if(multiChart?.isActive())multiChart.applyTick({symbol,provider:"Binance",price:c,timestamp:msg.E||Date.now()});
        updateCandleClockProvider();updateCandleClockAnchor();updateAIContextPill();drawChartOverlays();
      };
      ws.onerror=()=>{if(generation===liveStreamGeneration)$("feed-label").textContent="BINANCE STREAM ERROR";};
      ws.onclose=()=>{if(generation!==liveStreamGeneration)return;liveMarketSocket=null;liveCandle=null;scheduleLiveReconnect(symbol,generation);};
    }catch(error){
      $("feed-label").textContent="BINANCE STREAM UNAVAILABLE";
      $("feed-detail").textContent=String(error?.message||error);
    }
    return;
  }
  if(liveMarketSocket&&liveStreamSymbol===symbol&&[WebSocket.OPEN,WebSocket.CONNECTING].includes(liveMarketSocket.readyState))return;
  // Refresh JWT before opening/reconnecting WS so expired tokens do not cause 401 loops.
  let accessToken=currentSession.access_token;
  try{
    const {data}=await supabase.auth.getSession();
    if(data?.session?.access_token){currentSession=data.session;accessToken=data.session.access_token;}
  }catch(_){}
  if(!accessToken||symbol!==selectedSymbol()||document.visibilityState==="hidden"||liveStreamBlocked)return;
  closeLiveMarketStream(false);
  const generation=liveStreamGeneration,socketUrl=SUPABASE_URL.replace(/^https:/,"wss:")+"/functions/v1/zentrix-live-stream?symbol="+encodeURIComponent(symbol);
  liveStreamSymbol=symbol;liveCandle=null;liveStreamConnectedAtMs=0;
  try{
    const ws=new WebSocket(socketUrl,["jwt-"+accessToken]);liveMarketSocket=ws;
    $("feed-label").textContent="CONNECTING LIVE PRICE STREAM";
    $("feed-detail").textContent="Authenticating a private SiftingIO stream for "+symbol+". Provider credentials remain server-side.";
    ws.onopen=()=>{if(generation!==liveStreamGeneration)return;liveReconnectAttempt=0;};
    ws.onmessage=event=>{
      if(generation!==liveStreamGeneration)return;
      let message;try{message=JSON.parse(event.data);}catch(_){return;}
      if(message.type==="stream_connected"){
        liveStreamConnectedAtMs=Date.now();
        $("feed-label").textContent="LIVE STREAM CONNECTED";
        $("feed-pill").textContent="LIVE · SIFTINGIO";$("feed-pill").className="pill good";
        $("feed-detail").textContent="SiftingIO live price stream · "+symbol+" · waiting for first tick. Current forming candle is provisional until the next full timeframe boundary.";
        return;
      }
      if(message.type==="tick"){applyLiveTick(message);return;}
      if(message.type==="stream_restarting"||message.type==="stream_disconnected"){
        $("feed-label").textContent="RECONNECTING LIVE STREAM";
        $("feed-detail").textContent="Refreshing the secure market-data connection. Historical candles remain visible.";
        return;
      }
      if(message.type==="stream_error"){
        liveStreamBlocked=message.permanent===true;
        $("feed-label").textContent="LIVE STREAM UNAVAILABLE";
        $("feed-pill").textContent="STREAM UNAVAILABLE";$("feed-pill").className="pill warn";
        $("feed-detail").textContent=String(message.message||"Provider did not permit this live stream.")+" Historical snapshots remain available; verify your SiftingIO WebSocket plan and symbol entitlement.";
        try{ws.close(1011,"provider stream unavailable");}catch(_){}
      }
    };
    ws.onerror=()=>{if(generation===liveStreamGeneration){$("feed-label").textContent="LIVE STREAM CONNECTION ERROR";}};
    ws.onclose=()=>{if(generation!==liveStreamGeneration)return;liveMarketSocket=null;liveCandle=null;scheduleLiveReconnect(symbol,generation);};
  }catch(error){
    $("feed-label").textContent="LIVE STREAM ERROR";
    $("feed-detail").textContent=String(error?.message||error);
    scheduleLiveReconnect(symbol,generation);
  }
}
function applyLiveTick(tick){
  if(multiChart?.isActive())multiChart.applyTick({...tick,provider:tick.provider||"SiftingIO"});
  if(activeChartProvider==="Binance")return;
  if((!candleSeries&&!zentrixVelaPreviewActive)||liveChartContext!==selectedSymbol()+"|"+activeTf||tick.symbol!==selectedSymbol()||!Number.isFinite(Number(tick.price))||Number(tick.price)<=0)return;
  const stamp=Number(tick.timestamp),timeMs=stamp>1e12?stamp:stamp*1000;
  if(!Number.isFinite(timeMs)||timeMs<=0)return;
  const received=Date.parse(tick.received_at||"");
  liveServerOffsetMs=Number.isFinite(received)?received-Date.now():0;
  liveLastTickAt=Date.now();
  const step=tfSeconds[activeTf]||60,bucket=Math.floor(timeMs/1000/step)*step,price=Number(tick.price);
  const lastLoaded=barTimes.length?barTimes[barTimes.length-1]:0;
  if(bucket<lastLoaded)return;
  if(!liveCandle||bucket>liveCandle.time){
    liveCandle={time:bucket,open:price,high:price,low:price,close:price,closed:false};
    liveCandlePartial=liveStreamConnectedAtMs>bucket*1000;
  }else if(bucket===liveCandle.time){
    liveCandle.high=Math.max(liveCandle.high,price);
    liveCandle.low=Math.min(liveCandle.low,price);
    liveCandle.close=price;
  }else return;
  if(candleSeries){
    try{candleSeries.update({time:liveCandle.time,open:liveCandle.open,high:liveCandle.high,low:liveCandle.low,close:liveCandle.close});}
    catch(error){if(!zentrixVelaPreviewActive)return;console.warn("[ZENTRIX live tick] legacy series update skipped while Vela is active",error);}
  }
  emitZentrixVelaLiveBar(String(activeChartProvider||"SiftingIO").toLowerCase(),selectedSymbol(),activeTf,{...liveCandle});
  if(!barTimes.length||bucket>barTimes[barTimes.length-1])barTimes.push(bucket);
  // Keep closed candles strictly separate from the live forming candle in activeSnapshot
  const tickRoute=resolveProviderRoute(selectedSymbol());
  const biTickSpec=resolveBiQuoteSymbol(selectedSymbol());
  const tickProviderKey=String(activeChartProvider||"SiftingIO").toLowerCase();
  const tickProviderSymbol=tick.provider_symbol||tickRoute?.providerSymbols?.[tickProviderKey]||(activeChartProvider==="BiQuote"?(tickRoute?.fallbackBiQuoteSymbol||biTickSpec?.symbol):null)||selectedSymbol();
  const tickQuoteBasis=activeChartProvider==="BiQuote"?(biTickSpec?.quoteBasis||"BiQuote indicative reference"):activeChartProvider==="Binance"?"USDT spot reference":tickRoute?.quoteBasis||null;
  activeSnapshot=buildMarketDataSnapshot({
    symbol:selectedSymbol(),
    timeframe:activeTf,
    provider:activeChartProvider,
    providerSymbol:tickProviderSymbol,
    quoteBasis:tickQuoteBasis,
    closedCandles:currentBars,
    formingCandle:{...liveCandle,partial:liveCandlePartial},
    liveTick:{symbol:tick.symbol,price,receivedAtMs:liveLastTickAt},
  });
  $("chart-empty").style.display="none";chartHasData=true;
  $("chart-price").textContent=price.toLocaleString("en-US",{maximumFractionDigits:6});
  $("chart-time").textContent=(liveCandlePartial?"LIVE CANDLE · PARTIAL SINCE CONNECTION":"LIVE CANDLE · STREAM BUILT")+" · "+new Date(timeMs).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
  const liveProvLabel=String(tick.provider||activeChartProvider||"DATA").toUpperCase();
  $("feed-label").textContent="LIVE · "+liveProvLabel;
  $("feed-pill").textContent="LIVE · "+liveProvLabel;$("feed-pill").className="pill good";
  $("feed-detail").textContent=tick.provider+" · "+tick.symbol+" · last tick "+Math.max(0,Math.round((Date.now()-liveLastTickAt)/1000))+"s ago. Bid "+(tick.bid??"—")+" / Ask "+(tick.ask??"—")+". First candle after connecting is marked partial; live ticks are reference data, not execution prices.";
  if(latestAnalysis)latestAnalysis.stale=true;
  evaluateTrackedSetups(tick.symbol,liveCandle,true);
  updateAIContextPill();
  chart?.timeScale().scrollToRealTime();updateCandleClockProvider();updateCandleClockAnchor();drawChartOverlays();
}
function updateCandleClockProvider(){
 const el=$("candle-clock-price");if(!el)return;
 if(zentrixVelaRequired&&zentrixVelaPreviewActive){el.textContent="";return;}
 const price=Number(candleSeries?.data?.().at(-1)?.close);
 el.textContent=Number.isFinite(price)?price.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:6}):"—";
}
function updateCandleClockAnchor(){
 const line=$("candle-clock-line");if(zentrixVelaRequired&&zentrixVelaPreviewActive){if(line)line.style.display="none";return;}if(!line||!chart||!candleSeries||!barTimes.length){if(line)line.style.display="none";return;}
 const last=candleSeries.data().at(-1),price=Number(last?.close);
 const y=Number.isFinite(price)?candleSeries.priceToCoordinate(price):null;
 const plotWidth=chart.timeScale().width();
 if(y===null||!Number.isFinite(y)||!Number.isFinite(plotWidth)||plotWidth<=0){line.style.display="none";return;}
 line.style.display="block";line.style.left="0px";line.style.width=plotWidth+"px";line.style.top=Math.max(0,Math.min($("chart").clientHeight-1,y))+"px";
 const label=$("candle-clock");if(label){const labelHeight=label.offsetHeight||30;label.style.top=Math.max(0,Math.min($("chart").clientHeight-labelHeight,y-labelHeight/2))+"px";label.style.right="0px";label.style.left="auto";}
}
function updateCandleCountdown(){
 const el=$("candle-countdown");if(!el)return;
 if(zentrixVelaRequired&&zentrixVelaPreviewActive){el.textContent="";return;}
 const step=tfSeconds[activeTf]||60,now=(Date.now()+liveServerOffsetMs)/1000;
 const last=Number(barTimes.at(-1));
 if(!Number.isFinite(last)){el.textContent="--:--";return;}
 // Stored history contains closed candles; a live stream may append the forming candle.
 // Infer the candle state from its feed timestamp so reconnects do not reset the clock.
 const candleIsForming=last+step>now;
 const nextClose=last+(candleIsForming?step:step*2);
 // Never roll a stale or closed-market timestamp forward to an invented future candle.
 if(nextClose<=now){el.textContent="--:--";updateCandleClockProvider();updateCandleClockAnchor();return;}
 const remaining=Math.max(0,Math.ceil(nextClose-now));
 const hh=Math.floor(remaining/3600),mm=Math.floor((remaining%3600)/60),ss=remaining%60;
 el.textContent=step>=3600?String(hh).padStart(2,"0")+":"+String(mm).padStart(2,"0")+":"+String(ss).padStart(2,"0"):String(mm).padStart(2,"0")+":"+String(ss).padStart(2,"0");
 updateCandleClockProvider();updateCandleClockAnchor();
}
setInterval(updateCandleCountdown,1000);

function showWorkspace(session){
  currentSession=session;
  $("auth-view").classList.add("hidden");$("workspace").classList.remove("hidden");$("signout").classList.remove("hidden");setPill("AUTHENTICATED","good");
  const velaStartup=toggleZentrixVelaPreview(true);
  initChatHistory().catch(error=>{
    console.warn("[ZENTRIX chat history]",error);
    addMessage("assistant","CHAT HISTORY","Saved chat history could not be restored. The chart startup will continue independently.");
  }).then(async()=>{
    const result=await velaStartup;
    if(!result?.ok&&!zentrixVelaPreviewActive){
      const status=$("vela-preview-status");
      if(status){status.hidden=false;status.textContent="VELA UNAVAILABLE · "+(result?.reason||"Chart startup failed. Legacy chart is intentionally not shown.");}
      throw new Error(result?.reason||"Vela did not become active.");
    }
    if(zentrixVelaPreviewActive){updateAIContextPill();return result;}
    throw new Error("Vela did not become active; refusing to present the legacy chart as Vela.");
  }).catch(error=>{
    console.error("[ZENTRIX workspace startup]",error);
    const status=$("vela-preview-status");
    if(status){status.hidden=false;status.textContent="VELA STARTUP BLOCKED · "+(error?.message||String(error));}
  });
}


$("auth-form").addEventListener("submit",async e=>{e.preventDefault();if(busy)return;busy=true;$("auth-submit").disabled=true;try{const email=$("email").value.trim(),password=$("password").value;const r=await supabase.auth.signInWithPassword({email,password});if(r.error)throw r.error;showWorkspace(r.data.session);}catch(err){authMessage(err.message||"Authentication failed.",true);}finally{busy=false;$("auth-submit").disabled=false;$("auth-submit").textContent="Sign in";}});
$("signout").addEventListener("click",async()=>{closeLiveMarketStream(true);if(chatSaveTimer){clearTimeout(chatSaveTimer);chatSaveTimer=null;await persistCurrentChat().catch(()=>{});}if(marketDataChannel){await supabase.removeChannel(marketDataChannel);marketDataChannel=null;}await supabase.auth.signOut();currentSession=null;activeConversationId=null;chatConversations=[];showAuth();});
function selectedSymbol(){return $("symbol").value;}

// Searchable instrument picker matching the reference market categories.
const ZENTRIX_SYMBOL_CATALOG=[
 {symbol:"XAUUSD",name:"Gold / US Dollar",category:"commodities",icon:"🟡",provider:"ZENTRIX"},
 {symbol:"XAGUSD",name:"Silver / US Dollar",category:"commodities",icon:"⚪",provider:"ZENTRIX"},
 {symbol:"EURUSD",name:"Euro / US Dollar",category:"forex",icon:"🇪🇺",provider:"ZENTRIX"},
 {symbol:"GBPUSD",name:"British Pound / US Dollar",category:"forex",icon:"🇬🇧",provider:"ZENTRIX"},
 {symbol:"USDJPY",name:"US Dollar / Japanese Yen",category:"forex",icon:"🇯🇵",provider:"NOT MAPPED",disabled:true},
 {symbol:"BTCUSD",name:"Bitcoin / TetherUS · Binance",category:"crypto",icon:"₿",provider:"ZENTRIX"},
 {symbol:"ETHUSD",name:"Ethereum / USD",category:"crypto",icon:"◆",provider:"ZENTRIX"},
 {symbol:"SOLUSD",name:"Solana / USD",category:"crypto",icon:"◎",provider:"NOT MAPPED",disabled:true},
 {symbol:"XRPUSD",name:"XRP / USD",category:"crypto",icon:"✕",provider:"NOT MAPPED",disabled:true},
 {symbol:"BNBUSD",name:"BNB / USD",category:"crypto",icon:"⬡",provider:"NOT MAPPED",disabled:true},
 {symbol:"DOGEUSD",name:"Dogecoin / USD",category:"crypto",icon:"Ð",provider:"NOT MAPPED",disabled:true},
 {symbol:"US100",name:"Nasdaq 100",category:"indices",icon:"100",provider:"ZENTRIX"},
 {symbol:"NASDAQ",name:"Nasdaq Composite",category:"indices",icon:"NQ",provider:"NOT MAPPED",disabled:true},
 {symbol:"NVDA",name:"NVIDIA · US Equity",category:"all",icon:"▣",provider:"ZENTRIX"},
 {symbol:"US30",name:"Dow Jones 30",category:"indices",icon:"30",provider:"NOT MAPPED",disabled:true}
];
(function initSymbolSearch(){
 const modal=$("symbol-search-modal"),open=$("symbol-search-open"),close=$("symbol-search-close"),query=$("symbol-search-query"),results=$("symbol-search-results"),tabs=$("symbol-search-categories"),current=$("symbol-search-current");
 if(!modal||!open||!close||!query||!results||!tabs)return;
 let category="all";
 const render=()=>{
  const q=query.value.trim().toLowerCase();
  const found=ZENTRIX_SYMBOL_CATALOG.filter(item=>(category==="all"||item.category===category)&&(item.symbol+" "+item.name).toLowerCase().includes(q));
  results.replaceChildren();
  if(!found.length){const empty=document.createElement("div");empty.className="symbol-search-empty";empty.textContent="No matching instruments.";results.appendChild(empty);return;}
  for(const item of found){
   const row=document.createElement("button");row.type="button";row.className="symbol-search-row";row.setAttribute("role","option");row.setAttribute("aria-selected",String(item.symbol===selectedSymbol()));row.disabled=Boolean(item.disabled||!$("symbol").querySelector('option[value="'+item.symbol+'"]'));
   const icon=document.createElement("span");icon.className="symbol-search-icon";icon.textContent=item.icon;
   const label=document.createElement("span");const name=document.createElement("span");name.className="symbol-search-name";name.textContent=item.symbol;const desc=document.createElement("span");desc.className="symbol-search-description";desc.textContent=item.name;label.append(name,desc);
   const provider=document.createElement("span");provider.className="symbol-search-provider";provider.textContent=item.provider;
   row.append(icon,label,provider);
   row.addEventListener("click",()=>{const select=$("symbol");if(!select||item.disabled)return;select.value=item.symbol;current.textContent=item.icon+" "+item.symbol+" · "+item.name;modal.classList.add("hidden");query.value="";select.dispatchEvent(new Event("change"));open.focus();});
   results.appendChild(row);
  }
 };
 open.addEventListener("click",()=>{modal.classList.remove("hidden");query.value="";category="all";tabs.querySelectorAll("[data-category]").forEach(tab=>{const active=tab.dataset.category===category;tab.classList.toggle("active",active);tab.setAttribute("aria-selected",String(active));});render();setTimeout(()=>query.focus(),0);});
 close.addEventListener("click",()=>{modal.classList.add("hidden");open.focus();});modal.addEventListener("click",event=>{if(event.target===modal){modal.classList.add("hidden");open.focus();}});query.addEventListener("input",render);
 tabs.addEventListener("click",event=>{const tab=event.target.closest("[data-category]");if(!tab)return;category=tab.dataset.category;tabs.querySelectorAll("[data-category]").forEach(x=>{const active=x===tab;x.classList.toggle("active",active);x.setAttribute("aria-selected",String(active));});render();});
 document.addEventListener("keydown",event=>{if(event.key==="Escape"&&!modal.classList.contains("hidden")){modal.classList.add("hidden");open.focus();}});
 const selected=ZENTRIX_SYMBOL_CATALOG.find(x=>x.symbol===selectedSymbol());if(selected)current.textContent=selected.icon+" "+selected.symbol+" · "+selected.name;render();
})();

const INSTRUMENT_DISPLAY_NAMES=Object.freeze({
 XAUUSD:"Gold Spot / U.S. Dollar",
 XAGUSD:"Silver Spot / U.S. Dollar",
 EURUSD:"Euro / U.S. Dollar",
 GBPUSD:"British Pound / U.S. Dollar",
 BTCUSD:"Bitcoin / U.S. Dollar",
 ETHUSD:"Ethereum / U.S. Dollar",
 NVDA:"NVIDIA Corporation",
 US100:"NASDAQ 100 Index",
 NASDAQ:"Nasdaq Composite Index"
});
function updateChartInstrumentName(symbol=selectedSymbol()){
 const el=$("chart-instrument-name");
 if(el)el.textContent=INSTRUMENT_DISPLAY_NAMES[symbol]||symbol;
}
function drawingStorageKey(){return "zentrix.drawings.v2."+(activeConversationId||"default")+"."+selectedSymbol()+"."+activeTf;}
function loadUserDrawings(){
 try{
  let raw=localStorage.getItem(drawingStorageKey());
  if(raw===null&&activeConversationId&&localStorage.getItem("zentrix.drawings.v1.migrated")!=="1"){
   raw=localStorage.getItem("zentrix.drawings.v1."+selectedSymbol()+"."+activeTf);
   if(raw!==null)localStorage.setItem(drawingStorageKey(),raw);
   localStorage.setItem("zentrix.drawings.v1.migrated","1");
  }
  const v=JSON.parse(raw||"[]");userDrawings=Array.isArray(v)?v.filter(d=>d&&d.id&&Array.isArray(d.points)):[];
 }catch(_){userDrawings=[];}
 selectedUserDrawingId=null;drawingDraft=null;resetDrawingHistory();drawChartOverlays();
}
function drawingSnapshot(){return JSON.stringify(userDrawings);}
function updateDrawingHistoryButtons(){
 const undo=$("drawing-undo"),redo=$("drawing-redo");
 if(undo){undo.disabled=drawingUndoStack.length===0;undo.title=drawingUndoStack.length?"Undo ("+drawingUndoStack.length+")":"Nothing to undo";}
 if(redo){redo.disabled=drawingRedoStack.length===0;redo.title=drawingRedoStack.length?"Redo ("+drawingRedoStack.length+")":"Nothing to redo";}
}
function resetDrawingHistory(){drawingHistoryKey=drawingStorageKey();drawingUndoStack=[];drawingRedoStack=[];updateDrawingHistoryButtons();}
function recordDrawingHistory(before){
 const after=drawingSnapshot();if(before===after)return;
 if(drawingHistoryKey!==drawingStorageKey())resetDrawingHistory();
 drawingUndoStack.push(before);if(drawingUndoStack.length>drawingHistoryLimit)drawingUndoStack.shift();
 drawingRedoStack=[];updateDrawingHistoryButtons();
}
function applyDrawingHistory(snapshot){
 let parsed;try{parsed=JSON.parse(snapshot);}catch(_){return false;}
 userDrawings=Array.isArray(parsed)?parsed.filter(d=>d&&d.id&&Array.isArray(d.points)):[];
 selectedUserDrawingId=null;drawingDraft=null;dragState=null;saveUserDrawings();drawChartOverlays();updateDrawingHistoryButtons();return true;
}
function saveUserDrawings(){
 try{localStorage.setItem(drawingStorageKey(),JSON.stringify(userDrawings));}
 catch(_){addMessage("assistant","DRAWINGS","Local drawing storage is unavailable in this browser.");}
 scheduleChatSave();
}
function setDrawingTool(tool){
 activeDrawTool=tool;drawingDraft=null;dragState=null;
 document.querySelectorAll("[data-draw-tool]").forEach(b=>b.classList.toggle("active",b.dataset.drawTool===tool));
 const drawing=Boolean(tool&&!["pan","crosshair"].includes(tool));
 if(overlayCanvas)overlayCanvas.style.pointerEvents=drawing?"auto":"none";
 const host=$("chart");if(host)host.dataset.activeTool=tool||"pan";
 if(chart)chart.applyOptions({crosshair:{mode:LightweightCharts.CrosshairMode?.Normal??0}});
 drawChartOverlays();
}
function chartPointFromEvent(e){const r=overlayCanvas.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top,t=chart.timeScale().coordinateToTime(x),price=candleSeries.coordinateToPrice(y);if(t==null||!Number.isFinite(Number(price)))return null;return {time:typeof t==="number"?t:Math.floor(Date.UTC(t.year,t.month-1,t.day)/1000),price:Number(price),x,y};}
function nearestDrawingAnchor(p){
 let best=null;
 const consider=(d,index,dist)=>{if(dist<18&&(!best||dist<best.dist))best={id:d.id,index,dist};};
 const ts=chart.timeScale();
 for(const d of userDrawings){
  const pts=d.points||[];
  const coords=pts.map(a=>({x:ts.timeToCoordinate(snapTimestampToBar(a.time,barTimes)),y:candleSeries.priceToCoordinate(a.price)}));
  for(let i=0;i<coords.length;i++){const q=coords[i];if(q.x!=null&&q.y!=null)consider(d,i,Math.hypot(q.x-p.x,q.y-p.y));}
  if(d.type==="horizontal"&&coords[0]?.y!=null)consider(d,0,Math.abs(coords[0].y-p.y));
  if(d.type==="vertical"&&coords[0]?.x!=null)consider(d,0,Math.abs(coords[0].x-p.x));
  if((d.type==="zone"||d.type==="rr_long"||d.type==="rr_short")&&coords.length>1&&coords.every(q=>q.x!=null&&q.y!=null)){
   const a=coords[0],b=coords[1],x1=Math.min(a.x,b.x),x2=Math.max(a.x,b.x),y1=Math.min(a.y,b.y),y2=Math.max(a.y,b.y);
   if(d.type==="rr_long"||d.type==="rr_short"){
    const entry=Number(pts[0].price),stop=Number(pts[1].price),risk=d.type==="rr_long"?entry-stop:stop-entry;
    const ratio=Number.isFinite(Number(d.ratio))&&Number(d.ratio)>0?Number(d.ratio):3;
    const target=d.type==="rr_long"?entry+risk*ratio:entry-risk*ratio;
    const targetY=risk>0?candleSeries.priceToCoordinate(target):null;
    const targetX=(a.x+b.x)/2;
    if(targetY!=null&&Number.isFinite(targetY)){
     // The target handle is a real third control point, even though its price is derived.
     consider(d,2,Math.hypot(targetX-p.x,targetY-p.y));
     const top=Math.min(a.y,b.y,targetY),bottom=Math.max(a.y,b.y,targetY);
     if(p.x>=x1-4&&p.x<=x2+4&&p.y>=top-4&&p.y<=bottom+4)consider(d,3,17);
    }else if(p.x>=x1-4&&p.x<=x2+4&&p.y>=y1-4&&p.y<=y2+4)consider(d,3,17);
   }else if(p.x>=x1-4&&p.x<=x2+4&&p.y>=y1-4&&p.y<=y2+4){
    consider(d,0,Math.hypot(p.x-a.x,p.y-a.y)<Math.hypot(p.x-b.x,p.y-b.y)?0:1);
   }
  }
  if((d.type==="trendline"||d.type==="arrow"||d.type==="measure"||d.type==="fib")&&coords.length>1&&coords.every(q=>q.x!=null&&q.y!=null)){
   const a=coords[0],b=coords[1],dx=b.x-a.x,dy=b.y-a.y,len2=dx*dx+dy*dy,u=len2?Math.max(0,Math.min(1,((p.x-a.x)*dx+(p.y-a.y)*dy)/len2)):0;
   consider(d,u<.5?0:1,Math.hypot(p.x-(a.x+u*dx),p.y-(a.y+u*dy)));
  }
 }
 return best;
}
function finishUserDrawing(){
 if(!drawingDraft)return;
 const type=drawingDraft.type,points=drawingDraft.points.slice(0,2);
 if((type==="rr_long"||type==="rr_short")&&points.length===2){
  const entry=Number(points[0].price),stop=Number(points[1].price);
  const valid=type==="rr_long"?entry>stop&&stop>0:stop>entry&&entry>0;
  if(!valid){drawingDraft=null;drawChartOverlays();addMessage("assistant","DRAWING",type==="rr_long"?"Long Position needs Stop Loss below Entry.":"Short Position needs Stop Loss above Entry.");return;}
 }
 const drawing={id:"ud-"+Date.now()+"-"+(++drawIdCounter),type,points,text:drawingDraft.text,color:"#b8f58a"};
 if(type==="rr_long"||type==="rr_short")drawing.ratio=3;
 const before=drawingSnapshot();userDrawings.push(drawing);recordDrawingHistory(before);selectedUserDrawingId=drawing.id;drawingDraft=null;saveUserDrawings();drawChartOverlays();
}
function onDrawingPointerDown(e){if(!activeDrawTool||["pan","crosshair"].includes(activeDrawTool)||!chartHasData)return;const p=chartPointFromEvent(e);if(!p)return;e.preventDefault();overlayCanvas.setPointerCapture?.(e.pointerId);
 if(activeDrawTool==="cursor"){const hit=nearestDrawingAnchor(p);selectedUserDrawingId=hit?.id||null;dragState=hit?{id:hit.id,index:hit.index,lastPoint:p,before:drawingSnapshot()}:null;drawChartOverlays();return;}
 if(activeDrawTool==="eraser"){const hit=nearestDrawingAnchor(p);if(hit){const before=drawingSnapshot();userDrawings=userDrawings.filter(d=>d.id!==hit.id);recordDrawingHistory(before);saveUserDrawings();}drawChartOverlays();return;}
 if(activeDrawTool==="text"){const text=window.prompt("Chart note:","Note");if(text?.trim()){drawingDraft={type:"text",points:[p],text:text.trim().slice(0,80)};finishUserDrawing();}return;}
 if(activeDrawTool==="horizontal"||activeDrawTool==="vertical"){drawingDraft={type:activeDrawTool,points:[p]};finishUserDrawing();return;}
 if(!drawingDraft){drawingDraft={type:activeDrawTool,points:[p]};drawChartOverlays();}else{drawingDraft.points.push(p);finishUserDrawing();}
}
function onDrawingPointerMove(e){
 if(!activeDrawTool||["pan","crosshair"].includes(activeDrawTool)||!chartHasData)return;
 const p=chartPointFromEvent(e);if(!p)return;
 if(dragState){
  const d=userDrawings.find(x=>x.id===dragState.id);if(!d)return;
  if((d.type==="rr_long"||d.type==="rr_short")&&dragState.index===2&&d.points?.length>=2){
   const entry=Number(d.points[0].price),stop=Number(d.points[1].price),risk=d.type==="rr_long"?entry-stop:stop-entry;
   const ratio=d.type==="rr_long"?(p.price-entry)/risk:(entry-p.price)/risk;
   if(risk>0&&Number.isFinite(ratio)&&ratio>=0.1&&ratio<=100)d.ratio=ratio;
  }else if(dragState.index===3&&d.points?.length>=2){
   const dt=Number(p.time)-Number(dragState.lastPoint.time),dp=Number(p.price)-Number(dragState.lastPoint.price);
   d.points=d.points.map(point=>({time:Number(point.time)+dt,price:Number(point.price)+dp}));
   dragState.lastPoint=p;
  }else if(d.points[dragState.index]){
   d.points[dragState.index]={time:p.time,price:p.price};
  }
  drawChartOverlays();
 }else if(drawingDraft){drawingDraft.preview=p;drawChartOverlays();}
}
function onDrawingPointerUp(){if(dragState){const before=dragState.before;dragState=null;recordDrawingHistory(before);saveUserDrawings();}}
function undoUserDrawing(){if(!drawingUndoStack.length)return;const current=drawingSnapshot(),previous=drawingUndoStack.pop();drawingRedoStack.push(current);applyDrawingHistory(previous);}
function redoUserDrawing(){if(!drawingRedoStack.length)return;const current=drawingSnapshot(),next=drawingRedoStack.pop();drawingUndoStack.push(current);applyDrawingHistory(next);}
function clearUserDrawings(){if(!userDrawings.length||!window.confirm("Delete all manual drawings for "+selectedSymbol()+" "+activeTf+"?"))return;const before=drawingSnapshot();userDrawings=[];recordDrawingHistory(before);selectedUserDrawingId=null;saveUserDrawings();drawChartOverlays();}


let aiCursorNode=null,aiCursorRun=0,aiCursorStartedAt=0,aiCursorTicker=null,aiCursorStatusLabel='AI is working',aiCursorAnchor=null,aiCursorMoving=false,aiDemoDrawings=[];
let aiRevealProgress=null,lastOverlayStats={drawn:0,skipped:0,total:0},barTimes=[],canvasBackingKey="",overlayRenderFrame=0;
function ensureAICursor(){
 const host=$("chart");if(!host)return null;
 if(!aiCursorNode){aiCursorNode=document.createElement("div");aiCursorNode.className="zentrix-ai-cursor";aiCursorNode.innerHTML='<span class="ai-cursor-arrow">➤</span><span class="ai-cursor-label">AI</span><span class="ai-cursor-handle"></span>';aiCursorNode.setAttribute("aria-hidden","true");host.appendChild(aiCursorNode);}
 return aiCursorNode;
}
// Lightweight Charts 4.2.2 timeToCoordinate() only matches a time that is exactly a bar's
// open time (otherwise null). Snap any stored timestamp to the bar that contains it.
function snapToBarTime(t){
 t=Number(t);if(!Number.isFinite(t)||!barTimes.length)return t;
 if(t<barTimes[0]||t>barTimes[barTimes.length-1])return t;
 let lo=0,hi=barTimes.length-1;
 while(lo<hi){const mid=(lo+hi+1)>>1;if(barTimes[mid]<=t)lo=mid;else hi=mid-1;}
 return barTimes[lo];
}
function cursorPoint(time,price){
 if(!chart||!candleSeries)return null;
 const ts=chart.timeScale(),w=ts.width(),h=$("chart").clientHeight,visible=ts.getVisibleRange();
 let x=ts.timeToCoordinate(snapToBarTime(time)),y=candleSeries.priceToCoordinate(Number(price));
 // Keep the operator cursor visible when a structure anchor sits just outside
 // the current viewport; clamp to the nearest chart edge instead of aborting.
 if(x==null||!Number.isFinite(x)){
  if(visible&&Number(time)<Number(visible.from))x=8;
  else if(visible&&Number(time)>Number(visible.to))x=Math.max(8,w-8);
  else x=Math.max(8,Math.min(w-8,w*.5));
 }
 if(y==null||!Number.isFinite(y))y=Math.max(18,Math.min(h-18,h*.5));
 return {x,y};
}
function pointAtScreen(x,y){
 const time=chart?.timeScale().coordinateToTime(x),price=candleSeries?.coordinateToPrice(y);
 if(time==null||!Number.isFinite(Number(price)))return null;
 return {time:typeof time==="number"?time:Math.floor(Date.UTC(time.year,time.month-1,time.day)/1000),price:Number(price)};
}
function setAICursorStatus(label,started=aiCursorStartedAt){
 aiCursorStatusLabel=label;const el=$("ai-cursor-status");if(!el)return;
 const elapsed=Math.max(0,(performance.now()-started)/1000);
 el.textContent=label+" · "+elapsed.toFixed(1)+"s";
 if(!aiCursorMoving&&aiCursorAnchor&&aiCursorNode){const p=cursorPoint(aiCursorAnchor.time,aiCursorAnchor.price);if(p){aiCursorNode.style.transform="translate("+p.x+"px,"+p.y+"px)";aiCursorNode._zentrixPoint=p;}}
}
function showAICursor(label="AI is working"){
 const node=ensureAICursor();if(!node)return;
 aiCursorStartedAt=performance.now();node.classList.add("is-active");node.style.opacity="1";setAICursorStatus(label);
 if(aiCursorTicker)clearInterval(aiCursorTicker);aiCursorTicker=setInterval(()=>setAICursorStatus(aiCursorStatusLabel),100);
}
function hideAICursor(){
 ++aiCursorRun;aiCursorAnchor=null;aiCursorMoving=false;if(aiCursorTicker){clearInterval(aiCursorTicker);aiCursorTicker=null;}
 if(aiCursorNode){aiCursorNode.classList.remove("is-active","is-drawing");aiCursorNode.style.opacity="0";}
 const status=$("ai-cursor-status");if(status)status.textContent="";
 if(aiRevealProgress){aiRevealProgress=null;drawChartOverlays();}
}
function animateCursorTo(anchor,label="Marking chart",duration=500,onFrame=null){
 return new Promise(resolve=>{
  const node=ensureAICursor(),run=aiCursorRun;if(!node||!chart||!candleSeries){resolve(false);return;}
  aiCursorAnchor={time:Number(anchor.time),price:Number(anchor.price)};aiCursorMoving=true;
  const start=performance.now(),from=node._zentrixPoint||{x:Math.max(20,chart.timeScale().width()*.5),y:$("chart").clientHeight*.5};
  node.querySelector(".ai-cursor-label").textContent="AI";
  node.classList.add("is-active");node.style.opacity="1";setAICursorStatus(label);
  const frame=now=>{
   if(run!==aiCursorRun){resolve(false);return;}
   const raw=Math.min(1,(now-start)/duration),ease=raw<.5?4*raw*raw*raw:1-Math.pow(-2*raw+2,3)/2;
   const target=cursorPoint(anchor.time,anchor.price);
   if(!target){resolve(false);return;}
   const x=from.x+(target.x-from.x)*ease,y=from.y+(target.y-from.y)*ease;
   node.style.transform="translate("+x+"px,"+y+"px)";
   node._zentrixPoint={x,y};
   if(onFrame)onFrame(x,y,ease);
   setAICursorStatus(label);
   if(raw<1)requestAnimationFrame(frame);else{aiCursorMoving=false;resolve(true);}
  };
  requestAnimationFrame(frame);
 });
}
async function animateVelaAIDrawings(prompt="") {
 const p=String(prompt||"").toLowerCase();
 const explicitDraw=/\b(show|draw|mark|plot|annotate|display)\b/.test(p);
 const last=latestAnalysis?.analysis?.ohlc_candles?.[activeTf]?.at(-1);
 if(!explicitDraw){
  const time=Number(barTimes.at(-1)),price=Number(last?.[4]??String($("chart-price")?.textContent||"").replace(/,/g,""));
  if(Number.isFinite(time)&&Number.isFinite(price))moveZentrixAICrosshair({time,price},"ZENTRIX reviewing latest candle");
  return;
 }
 const plan=[];
 for(const d of currentTimeframeDrawings().slice(0,24)){
  const pts=Array.isArray(d.points)?d.points:[];
  if(pts.length)plan.push({label:d.label||d.type,point:pts[0]});
  else if(Number.isFinite(Number(d.time))&&Number.isFinite(Number(d.price)))plan.push({label:d.label||d.type,point:{time:Number(d.time),price:Number(d.price)}});
 }
 for(const d of aiStructureDrawings){
  if(Array.isArray(d.points)&&d.points.length)plan.push({label:d.label||d.type,point:d.points[0]});
 }
 if(!plan.length){const t=Number(barTimes.at(-1)),v=Number(last?.[4]);if(Number.isFinite(t)&&Number.isFinite(v))plan.push({label:"latest candle",point:{time:t,price:v}});}
 const status=$("vela-preview-status");
 for(let i=0;i<plan.length;i++){
  const item=plan[i];
  if(!moveZentrixAICrosshair(item.point,"ZENTRIX · "+String(item.label).slice(0,54)))continue;
  if(status)status.textContent="ZENTRIX AI cursor · "+item.label+" · "+(i+1)+"/"+plan.length;
  await new Promise(resolve=>setTimeout(resolve,260));
 }
 if(status)status.textContent="ZENTRIX AI cursor review complete · "+plan.length+" chart points inspected.";
}
async function animateAIDrawings(prompt=""){
 if(zentrixVelaPreviewActive){void animateVelaAIDrawings(prompt);return;}
 const p=String(prompt||"").toLowerCase();
 const allStructures=/\b(structure|structures|important levels|chart levels|all)\b/.test(p);
 const wantsLiquidity=allStructures||/\b(bsl|ssl|liquidity|buy[- ]side|sell[- ]side|swing high|swing low)\b/.test(p);
 const wantsRange=allStructures||/\b(equilibrium|\beq\b|premium|discount|dealing range)\b/.test(p);
 const wantsFvg=allStructures||/\b(fvg|fair value gap|imbalance)\b/.test(p);
 const wantsOB=allStructures||/\b(order block|\bob\b)\b/.test(p);
 const wantsStructure=allStructures||/\b(bos|choch|ch\s*o\s*ch|mss|market structure shift|break of structure)\b/.test(p);
 const explicitDraw=/\b(show|draw|mark|plot|annotate|display)\b/.test(p);
 if(!chart||!candleSeries||!chartHasData)return;
 const run=++aiCursorRun;
 if(!explicitDraw){
  const lastTime=barTimes.at(-1),row=latestAnalysis?.analysis?.ohlc_candles?.[activeTf]?.at(-1);
  const lastPrice=Number(row?.[4]??String($("chart-price")?.textContent||"").replace(/,/g,""));
  if(Number.isFinite(Number(lastTime))&&Number.isFinite(lastPrice)){
   showAICursor("Reviewing "+selectedSymbol()+" chart");
   await animateCursorTo({time:Number(lastTime),price:lastPrice},"Inspecting latest candle",520);
   await new Promise(resolve=>setTimeout(resolve,420));if(run===aiCursorRun)hideAICursor();
  }
  return;
 }
 // "Analyse ... and draw the important structure" uses the locally built swing drawings,
 // not the stored engine drawings, so animate exactly what is on screen.
 const aiOnly=aiOverlaySelection.includes("__ai_structure_only__");
 const stored=aiOnly?[]:currentTimeframeDrawings().filter(d=>
  (wantsLiquidity&&(d.type==="liquidity"||d.type==="liquidity_zone"))||
  (wantsRange&&(["range","premium_zone","discount_zone"].includes(d.type)))||
  (wantsFvg&&d.type==="fvg")||(wantsOB&&d.type==="order_block")||
  (wantsStructure&&d.type==="event")
 ).slice(0,18);
 const ok=(t,pr)=>Number.isFinite(Number(t))&&Number.isFinite(Number(pr));
 const lastBar=barTimes.length?barTimes[barTimes.length-1]:NaN;
 const endOf=d=>Number.isFinite(Number(d.endTime))?Number(d.endTime):lastBar;
 const plan=[];
 for(const d of stored){
  const label=d.label||d.event||d.type;
  if(d.type==="liquidity"||d.type==="range"){
   if(ok(d.startTime,d.price)&&ok(endOf(d),d.price))plan.push({d,label,points:[{time:Number(d.startTime),price:Number(d.price)},{time:endOf(d),price:Number(d.price)}]});
  }else if(["liquidity_zone","fvg","order_block","premium_zone","discount_zone"].includes(d.type)){
   if(ok(d.startTime,d.priceHigh)&&ok(endOf(d),d.priceLow))plan.push({d,label,points:[{time:Number(d.startTime),price:Number(d.priceHigh)},{time:endOf(d),price:Number(d.priceLow)}]});
  }else if(d.type==="event"){
   // Only trace events that drawChartOverlays() can actually place on the loaded candles.
   if(ok(d.time,d.price)&&chart.timeScale().timeToCoordinate(snapToBarTime(d.time))!=null)plan.push({d,label,points:[{time:Number(d.time),price:Number(d.price)}]});
  }
 }
 if(aiOnly)for(const d of aiStructureDrawings){
  if((d.type==="trendline"||d.type==="horizontal")&&Array.isArray(d.points)&&d.points.length&&d.points.every(pt=>ok(pt.time,pt.price)))
   plan.push({d,label:d.label||(d.type==="trendline"?"Swing sequence":"Swing level"),points:d.points.map(pt=>({time:Number(pt.time),price:Number(pt.price)}))});
 }
 if(!plan.length){hideAICursor();return;}
 const node=ensureAICursor();if(!node)return;
 // Progressive reveal: a drawing only appears when the cursor reaches it, and
 // lines/zones grow while the cursor traces them (see drawChartOverlays).
 const reveal=new Map();aiRevealProgress=reveal;
 showAICursor("Zentrix is drawing "+plan.length+" chart structures");
 drawChartOverlays();
 const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 try{
  for(let i=0;i<plan.length;i++){
   if(run!==aiCursorRun)return;
   const s=plan[i],first=s.points[0],last=s.points[s.points.length-1];
   node.classList.add("is-drawing");
   const moved=await animateCursorTo(first,"Marking "+s.label,380);
   if(run!==aiCursorRun)return;
   if(!moved)continue;
   reveal.set(s.d,.0001);drawChartOverlays();
   if(s.points.length>1){
    const traced=await animateCursorTo(last,"Tracing "+s.label,560,(x,y,e)=>{reveal.set(s.d,Math.max(.0001,e));drawChartOverlays();});
    if(run!==aiCursorRun)return;
    if(!traced)continue;
   }
   reveal.set(s.d,1);drawChartOverlays();
   setAICursorStatus("Marked "+s.label);
   await pause(i<plan.length-1?110:180);
  }
  if(run===aiCursorRun){
   aiRevealProgress=null;drawChartOverlays();
   node.classList.remove("is-drawing");
   setAICursorStatus("Chart structures marked · "+plan.length+" structures");
   await pause(1100);
   if(run===aiCursorRun)hideAICursor();
  }
 }finally{
  // Never leave drawings hidden if the run was cancelled or failed.
  if(aiRevealProgress===reveal){aiRevealProgress=null;drawChartOverlays();}
 }
}
async function runAICursorTest(){
 if(!chart||!candleSeries||!chartHasData){setAnalysisStage("Load chart candles before testing the cursor",false);return;}
 const run=++aiCursorRun;aiDemoDrawings=[];const w=chart.timeScale().width(),h=$("chart").clientHeight;
 const anchor=(x,y)=>pointAtScreen(x,y);
 const p1=anchor(Math.max(20,w*.36),h*.38),p2=anchor(Math.max(40,w*.57),h*.55),p3=anchor(Math.max(60,w*.62),h*.32),p4=anchor(Math.max(80,w*.78),h*.62),p5=anchor(Math.max(30,w*.48),h*.25);
 if(!p1||!p2||!p3||!p4||!p5){setAnalysisStage("Cursor test needs visible candles and price scale",false);return;}
 overlaysEnabled=true;
 aiDemoDrawings=[{id:"ai-test-line",type:"trendline",points:[p1,p1],color:"#c8ff9b"}];drawChartOverlays();
 showAICursor("Drawing sample line");
 await animateCursorTo(p1,"Moving to line start",500);
 await animateCursorTo(p2,"Drawing sample line",520,(x,y)=>{const q=pointAtScreen(x,y);if(q){aiDemoDrawings[0].points[1]=q;drawChartOverlays();}});
 if(run!==aiCursorRun)return;
 aiDemoDrawings.push({id:"ai-test-zone",type:"zone",points:[p3,p3],color:"#80d7ff"});drawChartOverlays();
 await animateCursorTo(p3,"Moving to zone corner",500);
 await animateCursorTo(p4,"Drawing sample zone",520,(x,y)=>{const q=pointAtScreen(x,y);if(q){aiDemoDrawings[1].points[1]=q;drawChartOverlays();}});
 if(run!==aiCursorRun)return;
 aiDemoDrawings.push({id:"ai-test-label",type:"text",points:[p5],text:"BOS",color:"#ffd58a"});drawChartOverlays();
 await animateCursorTo(p5,"Marking BOS",500);await new Promise(resolve=>setTimeout(resolve,200));
 aiDemoDrawings=[];drawChartOverlays();hideAICursor();setAnalysisStage("Cursor test complete",false);
}
function scheduleChartOverlayRender(){
 if(overlayRenderFrame)return;
 overlayRenderFrame=requestAnimationFrame(()=>{
  overlayRenderFrame=0;
  drawChartOverlays();
 });
}
function initChart(){
  if(chart)return;
  if(!window.LightweightCharts){setChartMessage("Chart engine did not load.<br><small>Check your connection and reload Zentrix.</small>");return;}
  const host=$("chart");if(!host||host.clientWidth<10)return;
  chart=LightweightCharts.createChart(host,{width:host.clientWidth,height:host.clientHeight,layout:{background:{type:"solid",color:"#080d12"},textColor:"#8794a6",fontFamily:"DM Mono, monospace",fontSize:10},grid:{vertLines:{color:"#111b26",style:1},horzLines:{color:"#111b26",style:1}},rightPriceScale:{borderColor:"#263342",autoScale:true,scaleMargins:{top:.08,bottom:.12}},timeScale:{borderColor:"#263342",timeVisible:true,secondsVisible:false,rightOffset:8,barSpacing:8,minBarSpacing:3,tickMarkFormatter:(time)=>kolkataDate(time,activeTf==="4h"||activeTf==="1d")},localization:{timeFormatter:(time)=>kolkataDate(time,true)},crosshair:{mode:0,vertLine:{color:"#6fc285aa",width:1,style:2,labelBackgroundColor:"#162b1c"},horzLine:{color:"#6fc285aa",width:1,style:2,labelBackgroundColor:"#162b1c"}},handleScroll:{mouseWheel:true,pressedMouseMove:true,horzTouchDrag:true,vertTouchDrag:true},handleScale:{axisPressedMouseMove:true,mouseWheel:true,pinch:true}});
  candleSeries=chart.addCandlestickSeries({upColor:"#22c55e",downColor:"#ef4444",borderUpColor:"#22c55e",borderDownColor:"#ef4444",wickUpColor:"#22c55e",wickDownColor:"#ef4444",lastValueVisible:false,priceLineVisible:false});
  overlayCanvas=document.createElement("canvas");overlayCanvas.style.cssText="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:20";host.appendChild(overlayCanvas);overlayCtx=overlayCanvas.getContext("2d");overlayCanvas.style.pointerEvents="none";overlayCanvas.style.touchAction="none";
  ["pointerdown","pointermove","pointerup","pointercancel"].forEach(type=>overlayCanvas.addEventListener(type,({pointerdown:onDrawingPointerDown,pointermove:onDrawingPointerMove,pointerup:onDrawingPointerUp,pointercancel:onDrawingPointerUp})[type]));
  chart.timeScale().subscribeVisibleLogicalRangeChange(scheduleChartOverlayRender);
  // Lightweight Charts exposes horizontal visible-range notifications. Redraw
  // on the same animation frame as pointer/wheel gestures too, so the canvas
  // follows vertical price-scale zoom/drag and touch pinch without lagging.
  ["pointermove","pointerup","pointercancel","wheel","touchmove","touchend"].forEach(type=>{
   host.addEventListener(type,scheduleChartOverlayRender,{passive:true});
  });
  chart.subscribeCrosshairMove(param=>{
    const hud=$("cursor-readout"),tip=$("drawing-tooltip");
    if(!param||!param.point||param.point.x<0||param.point.y<0){
      cursorState=null;
      if(hoveredDrawingId){hoveredDrawingId=null;drawChartOverlays();}
      if(tip)tip.classList.add("hidden");
      if(hud&&!pinnedCursor)hud.textContent="Move cursor over chart for exact price, candle OHLC & time.";
      updateAIContextPill();
      return;
    }
    const px=candleSeries.coordinateToPrice(param.point.y);
    const t=typeof param.time==="number"?param.time:null;
    const bar=param.seriesData?.get(candleSeries)||null;
    if(Number.isFinite(px)){
      const lastClose=currentBars.at(-1)?.close;
      const distPct=Number.isFinite(lastClose)&&lastClose>0?((px-lastClose)/lastClose)*100:null;
      cursorState={symbol:selectedSymbol(),timeframe:activeTf,price:Number(px),time:t,candle:bar?{open:bar.open,high:bar.high,low:bar.low,close:bar.close}:null};
      if(hud&&!pinnedCursor){
        const pieces=[];
        if(bar)pieces.push(`O ${formatPrice(bar.open)}`,`H ${formatPrice(bar.high)}`,`L ${formatPrice(bar.low)}`,`C ${formatPrice(bar.close)}`);
        pieces.push(`Cursor ${formatPrice(px)}${distPct!==null?` (${distPct>=0?"+":""}${distPct.toFixed(2)}%)`:""}`);
        if(t)pieces.push(kolkataDate(t,true)+" IST");
        hud.textContent=pieces.join(" · ");
      }
      updateAIContextPill();
    }
    // Interactive hover tooltip explaining why an AI drawing was placed
    const hit=lastHitBoxes.find(b=>param.point.x>=b.x&&param.point.x<=b.x+b.w&&param.point.y>=b.y&&param.point.y<=b.y+b.h);
    if(hit&&tip){
      if(hoveredDrawingId!==hit.id){hoveredDrawingId=hit.id;drawChartOverlays();}
      const d=hit.drawing||{};
      tip.innerHTML=`<b>${esc(d.label||d.type||"AI MARK")}</b>${esc(d.evidence||"Derived from validated OHLC structure.")}${d.status?`<br><small style="color:#8fd4a0">Status: ${esc(d.status)}</small>`:""}`;
      tip.style.left=Math.min(host.clientWidth-270,Math.max(8,param.point.x+14))+"px";
      tip.style.top=Math.min(host.clientHeight-90,Math.max(8,param.point.y+12))+"px";
      tip.classList.remove("hidden");
    }else if(tip){
      if(hoveredDrawingId){hoveredDrawingId=null;drawChartOverlays();}
      tip.classList.add("hidden");
    }
  });
  if("ResizeObserver" in window){chartResizeObserver=new ResizeObserver(()=>{if(chart&&host.clientWidth>0){chart.applyOptions({width:host.clientWidth,height:host.clientHeight});drawChartOverlays();}});chartResizeObserver.observe(host);}
  window.addEventListener("resize",()=>{if(chart&&host.clientWidth>0){chart.applyOptions({width:host.clientWidth,height:host.clientHeight});drawChartOverlays();}});
}
function applyRealtimeCandle(row){
  if(zentrixVelaRequired||!row||!candleSeries||row.instrument_symbol!==selectedSymbol()||row.timeframe!==activeTf)return;
  const time=candleOpenTime(row,row.timeframe);
  const values=[row.open_price,row.high_price,row.low_price,row.close_price].map(Number);
  if(!Number.isFinite(time)||values.some(v=>!Number.isFinite(v))||row.quality_status!=="valid"||row.is_delayed||row.raw_metadata?.closed_candle!==true)return;
  if(values[1]<Math.max(values[0],values[3],values[2])||values[2]>Math.min(values[0],values[3],values[1]))return;
  const bar={time,open:values[0],high:values[1],low:values[2],close:values[3]};
  candleSeries.update(bar);
  if(!barTimes.length||time>barTimes[barTimes.length-1])barTimes.push(time);
  if(!currentBars.length||time>currentBars[currentBars.length-1].time)currentBars.push(bar);
  else if(currentBars[currentBars.length-1].time===time)currentBars[currentBars.length-1]=bar;
  $("chart-price").textContent=values[3].toLocaleString("en-US",{maximumFractionDigits:6});
  $("chart-time").textContent="CANDLE: "+new Date(row.observed_at).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
  updateCandleClockProvider();updateCandleClockAnchor();if(latestAnalysis)latestAnalysis.stale=true;
  const overlayStatus=$("chart-overlay-status");
  if(overlayStatus)overlayStatus.textContent="New candle received · overlays refreshed";
  if(currentBars.length>=15){
    mtfBarsCache[selectedSymbol()+":"+activeTf]=currentBars.slice(-180);
    runLocalAnalysisForActiveChart(false);
  }
  evaluateTrackedSetups(row.instrument_symbol,bar,true);
  updateAIContextPill();
  drawChartOverlays();
}
function runLocalAnalysisForActiveChart(announce=false){
  const sym=selectedSymbol();
  if(currentBars.length<15)return null;
  const framesInput={};
  for(const tf of TIMEFRAME_ORDER){
    const cached=mtfBarsCache[sym+":"+tf];
    if(Array.isArray(cached)&&cached.length)framesInput[tf]=cached;
  }
  framesInput[activeTf]=currentBars;
  localMtfAnalysis=analyzeMultiTimeframe(sym,framesInput,{activeTimeframe:activeTf,skipFreshness:false});
  updateMtfMatrixUI(localMtfAnalysis);
  const saveBtn=$("journal-save");if(saveBtn)saveBtn.disabled=false;
  if(announce){
    addMessage("assistant","ZENTRIX · ENGINE",localMtfAnalysis.narrative);
    overlaysEnabled=true;
    drawChartOverlays();
    setAnalysisStage("Instant chart scan complete · "+localMtfAnalysis.timeframes[activeTf]?.drawings?.length+" markers",false);
  }
  return localMtfAnalysis;
}
async function loadChart(){
  if(!currentSession)return;
  if(zentrixVelaRequired){
    if(zentrixVelaPreviewActive){const result=await syncZentrixVelaMarket();if(!result?.ok)throw new Error(result?.reason||"Vela chart refresh failed.");return;}
    const started=await toggleZentrixVelaPreview(true);
    if(!started?.ok)throw new Error(started?.reason||"Vela chart startup failed; legacy chart fallback is disabled.");
    return;
  }
  const reqGen=++chartLoadGeneration;
  const chartSwitchStartedAt=performance.now();
  const symbol=selectedSymbol(),tf=activeTf;
  updateChartInstrumentName(symbol);
  const route=resolveProviderRoute(symbol);
  if(symbol==="NASDAQ"&&!route?.biQuoteSymbol){
    activeChartProvider="BiQuote";closeLiveMarketStream(false);candleSeries?.setData([]);barTimes=[];currentBars=[];liveCandle=null;activeSnapshot=null;chartHasData=false;liveChartContext=null;
    $("chart-price").textContent="—";$("chart-time").textContent="NASDAQ COMPOSITE · NOT MAPPED";$("chart-meta").textContent=tfLabels[tf]+" · BiQuote symbol not verified";$("chart-empty").style.display="block";
    $("feed-pill").textContent="BIQUOTE · UNSUPPORTED";$("feed-pill").className="pill warn";$("feed-label").textContent="NASDAQ COMPOSITE NOT MAPPED";$("feed-detail").textContent="No verified BiQuote Nasdaq Composite symbol. USTEC is Nasdaq-100, not Nasdaq Composite. SiftingIO legacy data is not substituted.";
    setChartMessage("No verified BiQuote symbol for Nasdaq Composite.<br><small>Other supported instruments remain on BiQuote. No index proxy will be silently substituted.</small>");return;
  }
  // Do not open the legacy SiftingIO socket before provider selection. The selected chart route starts its own stream after candles are resolved.
  const logChartSwitchStage=(stage,detail={})=>{const elapsed=Math.round(performance.now()-chartSwitchStartedAt);console.debug("[ZENTRIX chart-switch]",{symbol,timeframe:tf,stage,elapsedMs:elapsed,...detail});if(stage==="rendered")$("chart-meta").dataset.switchRenderMs=String(elapsed);};
  liveChartContext=null;
  if(!chart)initChart();
  if(!candleSeries){setChartMessage("Chart engine unavailable.<br><small>Reload the page after checking your internet connection.</small>");return;}
  const hadCachedSnapshot=route?.primaryProvider==="BiQuote"&&route?.biQuoteSymbol ? (chartSnapshotCache.get(symbol+"|"+tf)?.provider==="BiQuote" ? renderCachedChartSnapshot(symbol,tf,route) : false) : renderCachedChartSnapshot(symbol,tf,route);
  if(hadCachedSnapshot)logChartSwitchStage("cache-rendered",{cacheHit:true,provider:route?.primaryProvider});
  // BiQuote is never the primary feed. Only a future explicit fallback path may use it.
  if(route?.primaryProvider==="BiQuote"&&route?.biQuoteSymbol){
    activeChartProvider="BiQuote";
    $("chart-meta").textContent=tfLabels[tf]+" · BiQuote (checking candles…)";
    let biRes=null,biErr=null;
    try{biRes=await fetchBiQuoteCandles(symbol,tf,350);}catch(err){biErr=err?.message||"network error";}
    if(reqGen!==chartLoadGeneration||symbol!==selectedSymbol()||tf!==activeTf)return;
    if(biRes?.ok){
      activeSnapshot=buildMarketDataSnapshot({symbol,timeframe:tf,provider:"BiQuote",providerSymbol:biRes.providerSymbol,quoteBasis:biRes.quoteBasis,closedCandles:biRes.closedCandles,formingCandle:biRes.formingCandle,rejectedCount:biRes.rejected||0});
      rememberChartSnapshot(symbol,tf,"BiQuote",activeSnapshot);
      const biSeries=activeSnapshot.chartCandles.map(({time,open,high,low,close})=>({time,open,high,low,close}));
      candleSeries.setData(biSeries);barTimes=biSeries.map(b=>b.time);currentBars=activeSnapshot.closedCandles;liveCandle=activeSnapshot.formingCandle;
      mtfBarsCache[symbol+":"+tf]=currentBars.slice(-180);runLocalAnalysisForActiveChart(false);
      if(!chartHasData||$("chart-symbol").dataset.loadedSymbol!==symbol||$("chart-symbol").dataset.loadedTf!==tf)chart.timeScale().fitContent();
      chartHasData=true;liveChartContext=symbol+"|"+tf;$("chart-symbol").dataset.loadedSymbol=symbol;$("chart-symbol").dataset.loadedTf=tf;
      $("chart-symbol").textContent=symbol+" · "+biRes.providerSymbol;
      $("chart-price").textContent=Number(activeSnapshot.latestPrice).toLocaleString("en-US",{maximumFractionDigits:6});
      $("chart-time").textContent="BIQUOTE "+(activeSnapshot.formingCandle?"FORMING CANDLE":"CLOSED CANDLE")+" · "+new Date((activeSnapshot.latestCandleTime+(tfSeconds[tf]||60))*1000).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
      $("chart-empty").style.display="none";$("chart-meta").textContent=tfLabels[tf]+" · BiQuote · "+activeSnapshot.barCount+" closed candles · "+activeSnapshot.sourceStatus.toUpperCase();
      $("feed-pill").textContent="BIQUOTE · REST";$("feed-pill").className="pill warn";
      $("feed-label").textContent="BIQUOTE REST · LIVE STREAM CONNECTING";
      $("feed-detail").textContent=biRes.quoteBasis+". Historical OHLC loaded from BiQuote; live SignalR ticks are a separate verification step. FX/CFD volume is not exchange volume.";
      updateCandleClockProvider();updateCandleClockAnchor();drawChartOverlays();evaluateTrackedSetups(symbol,activeSnapshot.lastClosedCandle,activeSnapshot.isFresh);
      updateAIContextPill();connectLiveMarketStream();logChartSwitchStage("rendered",{cacheHit:hadCachedSnapshot,provider:"BiQuote",bars:activeSnapshot.barCount});
      return;
    }
    const reason=biErr||biRes?.error||"BiQuote returned no valid candles";
    console.warn("[ZENTRIX BiQuote] Candle request failed; refusing silent SiftingIO substitution.",reason);
    activeChartProvider="BiQuote";
    candleSeries.setData([]);barTimes=[];currentBars=[];liveCandle=null;activeSnapshot=null;chartHasData=false;liveChartContext=null;
    $("chart-price").textContent="—";$("chart-time").textContent="BIQUOTE DATA UNAVAILABLE";
    $("chart-meta").textContent=tfLabels[tf]+" · BiQuote unavailable";
    $("feed-pill").textContent="BIQUOTE · ERROR";$("feed-pill").className="pill bad";
    $("feed-label").textContent="BIQUOTE CANDLES UNAVAILABLE";
    $("feed-detail").textContent="BiQuote could not provide validated "+route.biQuoteSymbol+" candles for "+tf+": "+String(reason).slice(0,240)+". SiftingIO has not been substituted. Check this instrument/timeframe or run the BiQuote portfolio audit.";
    setChartMessage("BiQuote candles unavailable for "+esc(symbol)+" "+esc(tf)+".<br><small>"+esc(reason)+"</small>");
    return;
  }
  if(route?.browserDirectRest&&route.primaryProvider==="Binance"){
    activeChartProvider="Binance";
    connectLiveMarketStream();
    $("chart-symbol").textContent=symbol+" · "+route.providerSymbols.binance;
    $("chart-meta").textContent=tfLabels[tf]+" · Binance Public Spot (loading…)";
    if(!chartHasData)setChartMessage("Loading "+esc(route.providerSymbols.binance)+" "+esc(tf)+" from Binance Public Vision…");
    let binRes=null,binErr=null;
    try{
      binRes=await fetchBinanceCandles(symbol,tf,350);
    }catch(err){
      binErr=err?.message||"network error";
    }
    if(reqGen!==chartLoadGeneration||symbol!==selectedSymbol()||tf!==activeTf)return;
    if(!binRes?.ok){
      const reason=binErr||binRes?.error||"no valid candles returned";
      if(hadCachedSnapshot&&activeChartProvider==="Binance"){$("chart-meta").textContent=tfLabels[tf]+" · Binance · cached candles retained; refresh unavailable";$("feed-pill").textContent="BINANCE · CACHED";$("feed-pill").className="pill warn";$("feed-label").textContent="BINANCE UNAVAILABLE · CACHED HISTORY";$("feed-detail").textContent="The latest Binance request failed ("+reason+"). Previously validated Binance candles remain visible with their original timestamps; no live price is claimed.";return;}
      // Explicit SiftingIO aggregated USD fallback only after Binance fails.
      if(route?.fallbackProvider==="SiftingIO"){
        try{
          const {data:fallbackData,error:fallbackError}=await supabase.functions.invoke("zentrix-price-sync",{body:{symbol,timeframe:tf,force_provider:"SiftingIO"}});
          if(!fallbackError&&fallbackData?.ok===true){
            const {data:fallbackRows,error:fallbackRowsError}=await supabase.from("market_data")
              .select("observed_at,open_price,high_price,low_price,close_price,last_price,quality_status,is_delayed,received_at,raw_metadata")
              .eq("instrument_symbol",symbol).eq("timeframe",tf)
              .filter("raw_metadata->>provider_name","eq","SiftingIO")
              .order("observed_at",{ascending:false}).limit(1000);
            if(!fallbackRowsError&&fallbackRows?.length){
              const validated=validateClosedCandles(fallbackRows,tf);
              if(validated.bars.length){
                activeChartProvider="SiftingIO";
                activeSnapshot=buildMarketDataSnapshot({symbol,timeframe:tf,provider:"SiftingIO",providerSymbol:route.providerSymbols.siftingio,quoteBasis:"aggregated USD crypto reference (SiftingIO fallback)",closedCandles:validated.bars,rejectedCount:validated.rejected.length,duplicatesRemoved:validated.duplicatesRemoved});
                rememberChartSnapshot(symbol,tf,"SiftingIO",activeSnapshot);
                if(!activeSnapshot.isFresh)throw new Error("SiftingIO crypto fallback candles are stale; refusing to present them as current market data.");
                const fallbackSeries=activeSnapshot.chartCandles.map(({time,open,high,low,close})=>({time,open,high,low,close}));
                candleSeries.setData(fallbackSeries);barTimes=fallbackSeries.map(b=>b.time);currentBars=activeSnapshot.closedCandles;
                liveCandle=null;mtfBarsCache[symbol+":"+tf]=currentBars.slice(-180);runLocalAnalysisForActiveChart(false);
                chartHasData=true;liveChartContext=symbol+"|"+tf;chart.timeScale().fitContent();
                $("chart-symbol").textContent=symbol+" · "+route.providerSymbols.siftingio;
                $("chart-price").textContent=Number(activeSnapshot.latestPrice).toLocaleString("en-US",{maximumFractionDigits:6});
                $("chart-time").textContent="SIFTINGIO AGGREGATED FALLBACK · "+new Date((activeSnapshot.latestCandleTime+(tfSeconds[tf]||60))*1000).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
                $("chart-meta").textContent=tfLabels[tf]+" · SiftingIO aggregated USD fallback · "+activeSnapshot.barCount+" closed candles";
                $("feed-pill").textContent="SIFTINGIO · CRYPTO FALLBACK";$("feed-pill").className="pill warn";
                $("feed-label").textContent="BINANCE UNAVAILABLE · SIFTINGIO FALLBACK";
                $("feed-detail").textContent="Binance could not provide this market. Showing explicitly labelled SiftingIO aggregated USD reference data; this is not Binance venue pricing.";
                $("chart-empty").style.display="none";updateCandleClockProvider();updateCandleClockAnchor();drawChartOverlays();updateAIContextPill();connectLiveMarketStream();
                return;
              }
            }
          }
        }catch(fallbackError){console.warn("SiftingIO crypto fallback unavailable",fallbackError);}
      }
      candleSeries.setData([]);barTimes=[];currentBars=[];liveCandle=null;activeSnapshot=null;localMtfAnalysis=null;updateMtfMatrixUI(null);
      const line=$("candle-clock-line");if(line)line.style.display="none";if($("candle-clock-price"))$("candle-clock-price").textContent="—";
      chartHasData=false;liveChartContext=symbol+"|"+tf;$("chart-price").textContent="—";$("chart-time").textContent="BINANCE UNAVAILABLE";
      $("chart-meta").textContent=tfLabels[tf]+" · Binance Public Spot · Unavailable";
      $("feed-pill").textContent="BINANCE · ERROR";$("feed-pill").className="pill bad";
      $("feed-label").textContent="BINANCE PUBLIC VISION UNAVAILABLE";
      $("feed-detail").textContent="Failed to load "+route.providerSymbols.binance+" "+tf+" from Binance Public Vision ("+reason+"). ZENTRIX will NOT silently substitute SiftingIO crypto spot because quote basis and candle history differ.";
      setChartMessage("Binance "+esc(route.providerSymbols.binance)+" "+esc(tf)+" could not be loaded ("+esc(reason)+").<br><small>Refusing to silently substitute SiftingIO crypto spot. Click Refresh to retry.</small>");
      drawChartOverlays();updateAIContextPill();
      return;
    }
    activeSnapshot=buildMarketDataSnapshot({
      symbol,timeframe:tf,provider:"Binance",
      providerSymbol:binRes.providerSymbol,
      quoteBasis:binRes.quoteBasis,
      closedCandles:binRes.closedCandles,
      formingCandle:binRes.formingCandle,
      liveTick:null,
      rejectedCount:binRes.rejected,
    });
    rememberChartSnapshot(symbol,tf,"Binance",activeSnapshot);
    const series=activeSnapshot.chartCandles.map(({time,open,high,low,close})=>({time,open,high,low,close}));
    candleSeries.setData(series);
    barTimes=series.map(b=>b.time);
    currentBars=activeSnapshot.closedCandles;
    liveCandle=activeSnapshot.formingCandle;
    mtfBarsCache[symbol+":"+tf]=currentBars.slice(-180);
    runLocalAnalysisForActiveChart(false);
    if(!chartHasData||$("chart-symbol").dataset.loadedSymbol!==symbol||$("chart-symbol").dataset.loadedTf!==tf)chart.timeScale().fitContent();
    chartHasData=true;liveChartContext=symbol+"|"+tf;$("chart-symbol").dataset.loadedSymbol=symbol;$("chart-symbol").dataset.loadedTf=tf;
    $("chart-symbol").textContent=symbol+" · "+binRes.providerSymbol;
    $("chart-price").textContent=Number(activeSnapshot.latestPrice).toLocaleString("en-US",{maximumFractionDigits:6});
    $("chart-time").textContent="BINANCE "+(activeSnapshot.formingCandle?"FORMING CANDLE (REST)":"CLOSED CANDLE")+" · "+new Date((activeSnapshot.latestCandleTime+(tfSeconds[tf]||60))*1000).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
    $("chart-empty").style.display="none";
    $("chart-meta").textContent=tfLabels[tf]+" · Binance Public Spot · "+activeSnapshot.barCount+" closed candles · USDT proxy";
    $("feed-pill").textContent="BINANCE · PUBLIC SPOT";$("feed-pill").className="pill good";
    $("feed-label").textContent="BINANCE PUBLIC VISION · NO KEY";
    $("feed-detail").textContent=route.note+" Historical candles, AI analysis, drawings, and live kline WebSocket all use Binance Public Vision (zero SiftingIO credits used).";
    updateCandleClockProvider();updateCandleClockAnchor();drawChartOverlays();
    evaluateTrackedSetups(symbol,activeSnapshot.lastClosedCandle,activeSnapshot.isFresh);
    updateAIContextPill();
    connectLiveMarketStream();
    logChartSwitchStage("rendered",{cacheHit:hadCachedSnapshot,provider:"Binance",bars:activeSnapshot.barCount});
    return;
  }
  if(symbol==="NASDAQ"){
    activeChartProvider="BiQuote";candleSeries.setData([]);barTimes=[];currentBars=[];liveCandle=null;activeSnapshot=null;chartHasData=false;liveChartContext=null;
    $("chart-symbol").textContent="NASDAQ · Nasdaq Composite";$("chart-meta").textContent=tfLabels[tf]+" · no verified BiQuote symbol mapping";
    $("chart-price").textContent="—";$("chart-time").textContent="UNSUPPORTED PROVIDER SYMBOL";
    $("feed-pill").textContent="BIQUOTE · UNSUPPORTED";$("feed-pill").className="pill warn";
    $("feed-label").textContent="NASDAQ COMPOSITE MAPPING NOT VERIFIED";
    $("feed-detail").textContent="BiQuote has no verified Nasdaq Composite mapping in this integration. USTEC is Nasdaq-100, not Nasdaq Composite; ZENTRIX will not substitute SiftingIO or relabel another instrument as NASDAQ.";
    setChartMessage("No verified BiQuote symbol for Nasdaq Composite.<br><small>US100 is mapped separately to USTEC (Nasdaq-100 CFD), which is a different index.</small>");return;
  }
  $("chart-symbol").textContent=symbol;$("chart-meta").textContent=tfLabels[tf]+" · "+"SiftingIO history + live ticks";
  if(!chartHasData)setChartMessage("Loading stored candles…");
  const {data,error}=await supabase.from("market_data")
    .select("observed_at,open_price,high_price,low_price,close_price,last_price,quality_status,is_delayed,received_at,raw_metadata")
    .eq("instrument_symbol",symbol).eq("timeframe",tf)
    .order("observed_at",{ascending:false}).limit(1000);
  // Ignore stale async response if user switched symbol or timeframe mid-flight
  if(reqGen!==chartLoadGeneration||symbol!==selectedSymbol()||tf!==activeTf)return;
  if(error){setChartMessage("Unable to read market candles.<br><small>"+esc(error.message)+"</small>");restoreLiveStreamStatus();return;}
  const storedRows=data||[];
  // SiftingIO is authoritative for FX and metals. Ignore legacy OANDA rows
  // so a cached historical provider cannot silently override the selected feed.
  activeChartProvider="SiftingIO";
  const providerRows=storedRows.filter(r=>r.raw_metadata?.provider_name==="SiftingIO");
  $("chart-symbol").textContent=symbol;
  updateCandleClockProvider();
  const {bars:validBars,rejected,duplicatesRemoved}=validateClosedCandles(providerRows,tf);
  if(!validBars.length&&hadCachedSnapshot){$("chart-meta").textContent=tfLabels[tf]+" · "+activeChartProvider+" · cached candles retained; no newer stored candles";$("feed-label").textContent="CACHED DATA · PROVIDER REFRESH PENDING";$("feed-detail").textContent="No newer stored candles were returned. The previously validated chart remains visible with its original timestamps; it is not being described as live.";restoreLiveStreamStatus();return;}
  activeSnapshot=buildMarketDataSnapshot({
    symbol,
    timeframe:tf,
    provider:activeChartProvider,
    providerSymbol:route?.providerSymbols?.siftingio||symbol,
    quoteBasis:route?.quoteBasis||null,
    closedCandles:validBars,
    formingCandle:liveStreamSymbol===symbol?liveCandle:null,
    liveTick:liveStreamSymbol===symbol&&liveLastTickAt?{symbol,price:liveCandle?.close,receivedAtMs:liveLastTickAt}:null,
    rejectedCount:rejected.length,
    duplicatesRemoved,
  });
  rememberChartSnapshot(symbol,tf,"SiftingIO",activeSnapshot);
  if(!activeSnapshot.barCount){
    candleSeries.setData([]);barTimes=[];currentBars=[];localMtfAnalysis=null;updateMtfMatrixUI(null);
    const line=$("candle-clock-line");if(line)line.style.display="none";$("candle-clock-price").textContent="—";
    drawChartOverlays();chartHasData=false;liveChartContext=symbol+"|"+tf;$("chart-price").textContent="—";$("chart-time").textContent="LAST CANDLE: —";
    setChartMessage("No "+esc(activeChartProvider)+" candles are stored for "+esc(symbol)+" on "+esc(tf)+".<br><small>Tap Refresh to request this exact market and timeframe from the selected provider.</small>");
    $("feed-label").textContent="WAITING FOR DATA";restoreLiveStreamStatus();updateAIContextPill();return;
  }
  const series=activeSnapshot.chartCandles.map(({time,open,high,low,close})=>({time,open,high,low,close}));
  candleSeries.setData(series);
  barTimes=series.map(b=>b.time);
  currentBars=activeSnapshot.closedCandles;
  mtfBarsCache[symbol+":"+tf]=currentBars.slice(-180);
  runLocalAnalysisForActiveChart(false);
  updateCandleClockProvider();updateCandleClockAnchor();drawChartOverlays();
  if(!chartHasData||$("chart-symbol").dataset.loadedSymbol!==symbol||$("chart-symbol").dataset.loadedTf!==tf)chart.timeScale().fitContent();
  chartHasData=true;liveChartContext=symbol+"|"+tf;$("chart-symbol").dataset.loadedSymbol=symbol;$("chart-symbol").dataset.loadedTf=tf;drawChartOverlays();
  const last=activeSnapshot.lastClosedCandle;
  const freshness=activeSnapshot.sourceStatus.toUpperCase();
  const ageSec=activeSnapshot.candleAgeSeconds??0;
  $("chart-price").textContent=Number(activeSnapshot.latestPrice).toLocaleString("en-US",{maximumFractionDigits:6});
  $("chart-time").textContent="CANDLE: "+new Date((last.time+(tfSeconds[tf]||60))*1000).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST";
  $("chart-empty").style.display="none";
  $("chart-meta").textContent=tfLabels[tf]+" · "+activeChartProvider+" · "+activeSnapshot.barCount+" closed candles · "+freshness+(rejected.length?` (${rejected.length} invalid skipped)`:"");
  $("feed-label").textContent=priceSourceTrusted?"DATA LINK CONNECTED · PERSONAL USE":"DATA LINK · REFERENCE ONLY";
  $("feed-detail").textContent=activeChartProvider+" · "+freshness.toLowerCase()+" candle ("+ageSec+"s old). Validated "+activeSnapshot.barCount+" closed candles"+(duplicatesRemoved?`, ${duplicatesRemoved} duplicates removed`:"")+(rejected.length?`, ${rejected.length} rejected`:"")+". Historical REST candles; live tick stream is separate.";
  evaluateTrackedSetups(symbol,last,activeSnapshot.isFresh);
  updateAIContextPill();
  restoreLiveStreamStatus();
  logChartSwitchStage("rendered",{cacheHit:hadCachedSnapshot,provider:"SiftingIO",bars:activeSnapshot.barCount});
  prewarmAdjacentChartSnapshots(symbol,tf);
}
async function syncMarket(symbol,reason="manual",timeframe=null){
  if(!currentSession)return;
  const route=resolveProviderRoute(symbol);
  if(zentrixVelaRequired){
    if(!zentrixVelaPreviewActive){
      const started=await toggleZentrixVelaPreview(true);
      if(!started?.ok)return null;
      lastSyncAt=Date.now();
      return {ok:true,symbol,timeframe:activeTf,provider:started.provider,timeframes:[activeTf],vela:true};
    }
    if(symbol!==selectedSymbol())return {ok:false,error:"Selected symbol changed before Vela refresh."};
    if(syncInFlight){
      const completed=await syncInFlight;
      if(!completed?.ok)return null;
      const wanted=Array.isArray(timeframe)?timeframe:timeframe?[timeframe]:[activeTf];
      const done=Array.isArray(completed.timeframes)?completed.timeframes:completed.timeframe?[completed.timeframe]:[];
      if(completed.vela&&completed.symbol===symbol&&wanted.every(tf=>done.includes(tf)))return completed;
      return syncMarket(symbol,reason,timeframe);
    }
    const now=Date.now();
    if(reason==="auto"&&now-lastSyncAttemptAt<60000)return {ok:true,cached:true,vela:true};
    lastSyncAttemptAt=now;
    const btn=$("chart-refresh"),old=btn?.textContent||"Refresh";
    if(btn){btn.disabled=true;btn.textContent="Refreshing Vela…";}
    syncInFlight=(async()=>{
      try{
        const result=await syncZentrixVelaMarket();
        if(!result?.ok)throw new Error(result?.reason||"Vela did not confirm a validated market refresh.");
        lastSyncAt=Date.now();
        const completed={ok:true,symbol,timeframe:result.timeframe,provider:result.provider,timeframes:[result.timeframe],vela:true};
        if(reason==="manual")addMessage("assistant","MARKET DATA","Refreshed "+symbol+" "+result.timeframe+" through Vela's configured "+result.provider+" route ("+result.role+"). Provider and quote basis remain consistent with the chart.");
        return completed;
      }catch(error){
        if(reason==="manual")addMessage("assistant","MARKET DATA","Vela refresh failed without replacing the current chart data: "+(error?.message||String(error)));
        return null;
      }finally{
        if(btn){btn.disabled=false;btn.textContent=old;}
        syncInFlight=null;
      }
    })();
    return syncInFlight;
  }
  if(route?.primaryProvider==="BiQuote"&&route?.biQuoteSymbol){
    activeChartProvider="BiQuote";
    if(reason!=="analysis"){await loadChart();connectLiveMarketStream();}
    return {ok:true,provider:"BiQuote",providerSymbol:route.biQuoteSymbol,direct:true};
  }
  if(symbol==="NASDAQ"){if(reason!=="analysis")await loadChart();return {ok:false,provider:"BiQuote",error:"No verified Nasdaq Composite mapping."};}
  if(route?.browserDirectRest&&route.primaryProvider==="Binance"&&activeChartProvider!=="SiftingIO"){
    // Never call SiftingIO zentrix-price-sync for Binance-routed crypto.
    if(reason!=="analysis"){
      await loadChart();
      connectLiveMarketStream();
      if(reason==="manual")addMessage("assistant","MARKET DATA","Refreshed "+symbol+" ("+route.providerSymbols.binance+") directly from Binance Public Vision ("+route.quoteBasis+"). Zero SiftingIO credits used.");
    }
    return {ok:true,provider:"Binance",providerSymbol:route.providerSymbols.binance,direct:true};
  }
  if(syncInFlight){
    const activeRequest=syncInFlight;
    const completed=await activeRequest;
    if(!completed?.ok)return null;
    const wanted=Array.isArray(timeframe)?timeframe:timeframe?[timeframe]:["1m","5m","1h"];
    const done=Array.isArray(completed.timeframes)?completed.timeframes:completed.timeframe?[completed.timeframe]:[];
    if(completed.symbol===symbol&&wanted.every(tf=>done.includes(tf)))return completed;
    return syncMarket(symbol,reason,timeframe);
  }
  const now=Date.now();
  if(now<syncBlockedUntil){
    $("feed-label").textContent="SYNC PAUSED";
    $("feed-detail").textContent="SiftingIO returned a provider error recently. Zentrix is pausing refresh attempts for 3 minutes; existing candles remain available with their original timestamps.";
    return null;
  }
  if(reason==="auto"&&now-lastSyncAttemptAt<60000){
    $("feed-label").textContent="USING STORED CANDLES";
    return {ok:true,cached:true};
  }
  lastSyncAttemptAt=now;
  const btn=$("chart-refresh"),old=btn.textContent;btn.disabled=true;btn.textContent="Syncing…";
  $("feed-label").textContent="UPDATING MARKET DATA";
  syncInFlight=(async()=>{
    try{
      const requestBody=Array.isArray(timeframe)?{symbol,timeframes:timeframe}:timeframe?{symbol,timeframe}:{symbol};
      if(route?.assetClass==="crypto"&&activeChartProvider==="SiftingIO")requestBody.force_provider="SiftingIO";
      const {data,error}=await supabase.functions.invoke("zentrix-price-sync",{body:requestBody});
      if(error)throw new Error(error.message||"Market-data request failed");
      if(!data||data.error||data.ok!==true)throw new Error(data?.detail||data?.error||data?.note||"SiftingIO did not confirm a successful sync");
      lastSyncAt=Date.now();syncBlockedUntil=0;
      if(reason!=="analysis"){await loadChart();await loadFeedStatus();}
      if(reason==="manual")addMessage("assistant","MARKET DATA","Latest available "+symbol+" candles refreshed from "+(data.provider||"the configured provider")+". "+(data.note||""));
      return data;
    }catch(err){
      const message=err.message||"Unknown error";
      syncBlockedUntil=Date.now()+180000;
      $("feed-label").textContent="SIFTINGIO SYNC PAUSED";
      $("feed-detail").textContent="SiftingIO could not refresh this market. Refresh attempts are paused for 3 minutes to protect provider limits: "+message+". Existing candles remain unchanged.";
      if(reason==="manual")addMessage("assistant","SIFTINGIO DATA FEED","SiftingIO could not refresh this market. Zentrix has paused further requests for 3 minutes to protect provider limits. Existing candles are unchanged.");
      await loadChart();return null;
    }finally{btn.disabled=false;btn.textContent=old;syncInFlight=null;}
  })();
  return syncInFlight;
}
async function loadLatestAnalysis(symbol=selectedSymbol()){
  if(!currentSession)return;
  const {data:rows,error}=await supabase.from("analysis_runs")
    .select("instrument_symbol,decision,grade,health_score,data_quality,analysis,created_at")
    .eq("instrument_symbol",symbol).order("created_at",{ascending:false}).limit(20);
  if(error){console.warn("Saved chart analysis could not be restored",error.message);return;}
  const data=(rows||[]).find(row=>row.analysis?.timeframes&&Object.keys(row.analysis.timeframes).length>0);
  if(!data){latestAnalysis=null;drawChartOverlays();return;}
  latestAnalysis={
    symbol:data.instrument_symbol,decision:data.decision,grade:data.grade,score:data.health_score,
    data_quality:data.data_quality,analysis:data.analysis,created_at:data.created_at,stale:true
  };
  drawChartOverlays();
}
function restoreLiveStreamStatus(){
 if(!liveMarketSocket||liveMarketSocket.readyState!==WebSocket.OPEN||!liveStreamConnectedAtMs)return false;
 const route=resolveProviderRoute(selectedSymbol());
 const isBinance=activeChartProvider==="Binance";
 const age=liveLastTickAt?Math.max(0,Math.round((Date.now()-liveLastTickAt)/1000)):null;
 if(isBinance){
  const binSym=route?.providerSymbols?.binance||selectedSymbol();
  if(age===null||age<=30){
   $("feed-label").textContent="LIVE · BINANCE PUBLIC SPOT";
   $("feed-pill").textContent="LIVE · BINANCE";$("feed-pill").className="pill good";
   $("feed-detail").textContent="Binance Public Vision stream · "+binSym+" "+activeTf+(age!==null?" · last update "+age+"s ago":" · connected")+". USDT spot proxy (no API key required).";
  }else{
   $("feed-label").textContent="BINANCE STREAM · NO RECENT KLINE";
   $("feed-pill").textContent="BINANCE · IDLE";$("feed-pill").className="pill warn";
   $("feed-detail").textContent="The Binance WebSocket remains open, but no kline update arrived for "+age+"s. REST candles remain displayed.";
  }
  return true;
 }
 if(age===null){
  $("feed-label").textContent="SIFTINGIO STREAM · WAITING FOR FIRST TICK";
  $("feed-pill").textContent="SIFTINGIO · WAIT";$("feed-pill").className="pill good";
  $("feed-detail").textContent="The secure SiftingIO stream is connected for "+selectedSymbol()+", but no tick has arrived yet. Historical candles remain the reference until the first tick.";
 }else if(age<=30){
  $("feed-label").textContent="LIVE · SIFTINGIO";
  $("feed-pill").textContent="LIVE · SIFTINGIO";$("feed-pill").className="pill good";
  $("feed-detail").textContent="SiftingIO live stream · "+selectedSymbol()+" · last tick "+age+"s ago. Live bid/ask and ticks are reference data, not broker execution prices.";
 }else{
  $("feed-label").textContent="SIFTINGIO STREAM · NO RECENT TICK";
  $("feed-pill").textContent="SIFTINGIO · IDLE";$("feed-pill").className="pill warn";
  $("feed-detail").textContent="The SiftingIO WebSocket remains connected, but its last tick was "+age+"s ago. The chart is not being described as currently ticking; REST snapshots remain the fallback.";
 }
 return true;
}
async function loadFeedStatus(){
  const route=resolveProviderRoute(selectedSymbol());
  if(zentrixVelaRequired&&!zentrixVelaPreviewActive){
    $("feed-pill").textContent="MARKET DATA UNAVAILABLE";$("feed-pill").className="pill bad";
    $("feed-label").textContent="VELA STARTUP REQUIRED";
    $("feed-detail").textContent="The Vela chart has not completed verified startup. Legacy provider status is not shown as the active chart feed.";
    return;
  }
  if(!activeChartProvider){
    $("feed-pill").textContent="MARKET DATA UNAVAILABLE";$("feed-pill").className="pill bad";
    $("feed-label").textContent="NO VERIFIED PROVIDER DATA";
    $("feed-detail").textContent="No provider snapshot is active for the selected chart. The previous chart has been hidden until a verified provider response is loaded.";
    return;
  }
  if(activeChartProvider==="BiQuote"&&resolveBiQuoteSymbol(selectedSymbol())){
    const biSpec=resolveBiQuoteSymbol(selectedSymbol());
    const biQuoteSymbol=route?.fallbackBiQuoteSymbol||route?.providerSymbols?.biquote||biSpec.symbol;
    const snap=activeSnapshot?.symbol===selectedSymbol()&&activeSnapshot?.timeframe===activeTf?activeSnapshot:null;
    const liveAge=liveLastTickAt?Math.max(0,Math.round((Date.now()-liveLastTickAt)/1000)):null;
    if(liveAge!==null&&liveAge<=30){$("feed-pill").textContent="LIVE · BIQUOTE";$("feed-pill").className="pill good";$("feed-label").textContent="BIQUOTE SIGNALR · LIVE TICKS";$("feed-detail").textContent="BiQuote "+biQuoteSymbol+" · last verified tick "+liveAge+"s ago. Indicative reference pricing, not broker execution pricing.";return;}
    const fresh=Boolean(snap?.isFresh);
    $("feed-pill").textContent=snap?.barCount?(fresh?"BIQUOTE · FRESH OHLC":"BIQUOTE · STALE OHLC"):"BIQUOTE · NO DATA";
    $("feed-pill").className="pill "+(fresh?"good":snap?.barCount?"warn":"bad");
    $("feed-label").textContent=snap?.barCount?"BIQUOTE REST · "+(fresh?"CANDLES FRESH":"CANDLES STALE"):"BIQUOTE · DATA UNAVAILABLE";
    $("feed-detail").textContent=snap?.barCount?biSpec.quoteBasis+". "+snap.barCount+" validated candles; no recent SignalR tick has been verified. "+(route?.primaryProvider==="BiQuote"?"Primary provider.":"Explicit fallback; quote basis differs from the primary route."):"BiQuote is the selected provider, but no validated candle snapshot is loaded. SiftingIO status is intentionally not shown as the active feed.";
    return;
  }
  if(selectedSymbol()==="NASDAQ"&&activeChartProvider==="BiQuote"){$("feed-pill").textContent="BIQUOTE · UNSUPPORTED";$("feed-pill").className="pill warn";$("feed-label").textContent="NASDAQ COMPOSITE NOT MAPPED";$("feed-detail").textContent="No verified BiQuote Nasdaq Composite symbol. USTEC is Nasdaq-100 and is not an equivalent substitute.";return;}
  if(activeChartProvider==="Binance"){
    if(restoreLiveStreamStatus())return;
    const snap=activeSnapshot?.symbol===selectedSymbol()&&activeSnapshot?.timeframe===activeTf?activeSnapshot:null;
    const ok=Boolean(snap?.barCount);
    const fresh=Boolean(snap?.isFresh);
    $("feed-pill").textContent=fresh?"BINANCE · PUBLIC SPOT":ok?"BINANCE · "+snap.sourceStatus.toUpperCase():"BINANCE · ERROR";
    $("feed-pill").className="pill "+(fresh?"good":ok?"warn":"bad");
    $("feed-label").textContent=ok?"BINANCE PUBLIC VISION · NO KEY":"BINANCE PUBLIC VISION UNAVAILABLE";
    $("feed-detail").textContent=ok
      ?(route?.note||"Binance Public Vision")+" Active snapshot: "+snap.barCount+" closed candles ("+snap.sourceStatus+"). Zero SiftingIO credits used."
      :"Binance Public Vision data is not currently loaded for "+(route?.providerSymbols?.binance||selectedSymbol())+" "+activeTf+". No SiftingIO crypto spot fallback is silently substituted.";
    drawChartOverlays();
    return;
  }
  const providerName="SiftingIO";
  const candleQuery=supabase.from("market_data").select("observed_at,quality_status,is_delayed,raw_metadata")
    .eq("instrument_symbol",selectedSymbol()).eq("timeframe",activeTf)
    .filter("raw_metadata->>provider_name","eq","SiftingIO");
  const [{data,error},{data:candle,error:candleError}]=await Promise.all([
    supabase.functions.invoke("zentrix-status",{method:"GET"}),
    candleQuery.order("observed_at",{ascending:false}).limit(1).maybeSingle()
  ]);
  if(error){
    priceSourceTrusted=false;
    if(restoreLiveStreamStatus())return;
    $("feed-label").textContent="STATUS CHECK FAILED";
    $("feed-pill").textContent="STATUS UNAVAILABLE";$("feed-pill").className="pill warn";
    $("feed-detail").textContent="ZENTRIX could not retrieve provider status. Existing chart data is not automatically considered fresh.";
    return;
  }
  const providers=data?.providers||[];
  const source=providers.find(p=>p.data_category==="price"&&p.provider===providerName);
  const successAt=source?.last_success_at?Date.parse(source.last_success_at):NaN;
  const successAge=Number.isFinite(successAt)?Date.now()-successAt:Infinity;
  const recent=source?.status==="connected"&&successAge>=0&&successAge<=10*60*1000;
  const candleAge=candle?.observed_at?Date.now()-Date.parse(candle.observed_at):Infinity;
  const candleFresh=Boolean(!candleError&&candle&&candle.quality_status==="valid"&&!candle.is_delayed&&candle.raw_metadata?.closed_candle===true&&candleAge>=0&&candleAge<=(tfMaxAgeMs[activeTf]||120000));
  const providerReady=Boolean(recent&&source?.terms_verified===true);
  priceSourceTrusted=Boolean(providerReady&&candleFresh);
  const ready=priceSourceTrusted;
  $("feed-pill").textContent=ready?"CONNECTED · VERIFIED CANDLE":providerReady?"PROVIDER UP · CANDLE STALE":source?.status==="connected"&&!source?.terms_verified?"PROVIDER TERMS PENDING":source?.status==="connected"?"CONNECTED · SYNC AGED":"NOT CONNECTED";
  $("feed-pill").className="pill "+(ready?"good":providerReady?"warn":source?.status==="connected"?"warn":"bad");
  $("feed-label").textContent=ready?"DATA LINK READY · PERSONAL USE":providerReady?"PROVIDER CONNECTED · SELECTED CANDLE NOT FRESH":source?.status==="connected"&&!source?.terms_verified?"PROVIDER TERMS NOT VERIFIED":source?.status==="connected"?"DATA LINK CONNECTED · SYNC AGED":"DATA LINK NOT CONNECTED";
  $("feed-detail").textContent=ready
    ?providerName+" · "+selectedSymbol()+" "+activeTf+" has a verified closed candle. Personal/internal use only; periodic REST snapshots, not necessarily tick-by-tick streaming."
    :providerReady
      ?"SiftingIO is reachable, but "+selectedSymbol()+" "+activeTf+" has no fresh, verified, closed candle. No trade decision can use this snapshot. Last candle: "+(candle?.observed_at||"not available")+"."
      :source?.status==="connected"
        ?"Provider is connected, but its last successful sync is older than 10 minutes. Stored candles remain reference data until refreshed."
        :providerName+" is not currently confirming a connected price feed. No synthetic prices or candles will be shown.";
  if(restoreLiveStreamStatus())return;
  drawChartOverlays();
}

const SIFTINGIO_FUNDAMENTALS_SYMBOLS=new Set(["AAPL","MSFT","NVDA","AMZN","GOOGL","META","TSLA","AMD"]);
async function loadFundamentals(symbol=selectedSymbol(),force=false){
  const panel=$("fundamentals-panel");
  if(!panel)return;
  const route=resolveProviderRoute(symbol);
  if(route?.assetClass!=="stocks"||!SIFTINGIO_FUNDAMENTALS_SYMBOLS.has(symbol)){panel.classList.add("hidden");return;}
  panel.classList.remove("hidden");
  const status=$("fundamentals-status"),content=$("fundamentals-content");
  status.textContent="LOADING";status.className="pill warn";
  content.innerHTML="<p class='muted-copy'>Loading company profile, reported ratios and recent SEC filings…</p>";
  try{
    const {data,error}=await supabase.functions.invoke("zentrix-fundamentals",{body:{symbol,force}});
    if(error||!data?.ok)throw new Error(data?.detail||data?.error||error?.message||"Fundamentals unavailable");
    if(selectedSymbol()!==symbol)return;
    const sections=[["Company profile",data.profile],["Reported financial ratios",data.ratios],["Recent SEC filings",data.filings]];
    content.innerHTML=sections.map(([title,value])=>{
      const encoded=esc(JSON.stringify(value??{},null,2).slice(0,7000));
      return "<details class='fundamental-section' open><summary>"+esc(title)+"</summary><pre>"+encoded+"</pre></details>";
    }).join("")+"<p class='fundamentals-footnote'>Retrieved "+esc(new Date(data.retrieved_at).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"}))+" IST · Source: SiftingIO · P/E, P/B and EV/EBITDA are not supplied by this ratios endpoint.</p>";
    status.textContent="SIFTINGIO · "+symbol;status.className="pill good";
  }catch(error){
    if(selectedSymbol()!==symbol)return;
    status.textContent="UNAVAILABLE";status.className="pill warn";
    content.innerHTML="<p class='muted-copy'>"+esc(error?.message||"Could not load company fundamentals.")+"</p>";
  }
}


/* One visible market picker only: searchable symbol picker above. */
/* Native top-layer archive chooser; hidden select remains source of truth for existing history logic. */
(function initChatArchivePicker(){
 const native=$("conversation-select");if(!native||native.dataset.archivePicker==="1")return;
 native.dataset.archivePicker="1";
 const trigger=document.createElement("button");trigger.type="button";trigger.className="archive-trigger";trigger.setAttribute("aria-haspopup","dialog");trigger.setAttribute("aria-expanded","false");
 const dialog=document.createElement("dialog");dialog.className="chat-archive-dialog";dialog.setAttribute("aria-label","Select saved conversation");
 const head=document.createElement("header");head.className="archive-head";head.innerHTML='<div><small>CHAT ARCHIVE</small><h3>Choose conversation</h3></div><button type="button" class="archive-close" aria-label="Close archive">×</button>';
 const list=document.createElement("div");list.className="archive-list";list.setAttribute("role","listbox");list.setAttribute("aria-label","Saved conversations");
 const close=()=>{dialog.classList.remove("open");if(dialog.open)dialog.close();trigger.setAttribute("aria-expanded","false");};
 const sync=()=>{const opt=native.selectedOptions[0];trigger.innerHTML='<small>CHAT ARCHIVE</small><strong>'+esc(opt?.textContent||"Select saved chat")+'</strong>';list.querySelectorAll(".archive-chat-choice").forEach(b=>{const active=b.dataset.value===native.value;b.classList.toggle("selected",active);b.setAttribute("aria-selected",String(active));});trigger.disabled=native.disabled;};
 const rebuild=()=>{list.replaceChildren();[...native.options].forEach(opt=>{const row=document.createElement("div");row.className="archive-row";row.setAttribute("role","option");row.dataset.value=opt.value;row.setAttribute("aria-selected",String(opt.value===native.value));const choose=document.createElement("button");choose.type="button";choose.className="archive-chat-choice";choose.dataset.value=opt.value;choose.setAttribute("aria-selected",String(opt.value===native.value));choose.textContent=opt.textContent||"Saved conversation";choose.addEventListener("click",()=>{native.value=opt.value;native.dispatchEvent(new Event("change",{bubbles:true}));sync();close();});const trash=document.createElement("button");trash.type="button";trash.className="archive-trash";trash.setAttribute("aria-label","Delete conversation "+(opt.textContent||"Saved conversation"));trash.title="Delete this conversation";trash.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2m3 0-1 14H6L5 6m4 4v6m6-6v6"/></svg>';trash.addEventListener("click",async e=>{e.stopPropagation();try{const deleted=await deleteCurrentConversation(opt.value);if(deleted)rebuild();}catch(error){addMessage("assistant","CHAT HISTORY","The conversation could not be deleted: "+(error?.message||"Unknown error"));}});row.append(choose,trash);list.append(row);});sync();};
 trigger.addEventListener("click",()=>{if(native.disabled)return;rebuild();dialog.showModal();dialog.classList.add("open");trigger.setAttribute("aria-expanded","true");});
 dialog.addEventListener("click",e=>{if(e.target===dialog)close();});
 dialog.addEventListener("close",()=>{dialog.classList.remove("open");trigger.setAttribute("aria-expanded","false");});
 head.querySelector(".archive-close").addEventListener("click",close);
 native.addEventListener("change",sync);
 native.classList.add("archive-native");native.insertAdjacentElement("beforebegin",trigger);document.body.append(dialog);dialog.append(head,list);sync();
 const observer=new MutationObserver(rebuild);observer.observe(native,{childList:true,subtree:true,attributes:true});
})();

function updateSymbolPickerLabel(){const current=$("symbol-search-current");if(!current)return;const item=ZENTRIX_SYMBOL_CATALOG.find(x=>x.symbol===selectedSymbol());current.textContent=item?item.icon+" "+item.symbol+" · "+item.name:selectedSymbol();}
$("symbol").addEventListener("change",async()=>{const symbol=selectedSymbol(),route=resolveProviderRoute(symbol);updateSymbolPickerLabel();updateChartInstrumentName();closeLiveMarketStream(true);chartHasData=false;latestAnalysis=null;localMtfAnalysis=null;activeSnapshot=null;pinnedCursor=null;$("cursor-hud")?.classList.remove("is-pinned");$("cursor-ask-btn")?.classList.add("hidden");if($("cursor-pin-btn"))$("cursor-pin-btn").textContent="Pin cursor";loadUserDrawings();calculatePosition();subscribeMarketData();if(multiChart?.isActive())multiChart.setAllSymbols(symbol);loadFundamentals(symbol);updateAIContextPill();scheduleChatSave();if(zentrixVelaRequired){const status=$("vela-preview-status");if(status){status.hidden=false;status.textContent="Switching chart and AI context to "+symbol+" · "+activeTf+"…";}const result=zentrixVelaPreviewActive?await syncZentrixVelaMarket():await toggleZentrixVelaPreview(true);if(!result?.ok){if(status)status.textContent="PAIR SWITCH FAILED · "+symbol+" · "+(result?.reason||"No verified provider data. Legacy chart fallback is disabled.");return result;}connectLiveMarketStream();return result;}const initialLoad=await loadChart();connectLiveMarketStream();if(!(route?.browserDirectRest&&route.primaryProvider==="Binance"))await syncMarket(symbol,"symbol-change",activeTf);return initialLoad;});
$("chart-refresh").addEventListener("click",()=>{liveStreamBlocked=false;connectLiveMarketStream();if(multiChart?.isActive())multiChart.refreshAll();syncMarket(selectedSymbol(),"manual",activeTf);});
$("biquote-audit")?.addEventListener("click",async()=>{
 const button=$("biquote-audit");if(!button||button.disabled||!currentSession)return;
 const old=button.textContent;button.disabled=true;button.textContent="Testing all 9…";
 $("feed-label").textContent="BIQUOTE · AUDITING 9 INSTRUMENTS";
 $("feed-detail").textContent="Testing strict quotes, seven OHLC intervals and live SignalR tick delivery for all nine configured instruments. This can take around 10–20 seconds.";
 try{
  const audit=await auditBiQuotePortfolio({tickWindowMs:12000,onProgress:({symbol})=>{$("feed-detail").textContent="BiQuote audit · completed REST checks for "+symbol+"…";}});
  const lines=Object.entries(audit.instruments).map(([symbol,item])=>{
   const frames=Object.entries(item.timeframes||{}).filter(([,v])=>v.ok).map(([tf])=>tf).join(",")||"none";
   const live=item.signalr?.tickCount>0?"LIVE TICKS "+item.signalr.tickCount:item.signalr?.connected?"SignalR connected; no tick observed":"SignalR not verified";
   return symbol+" → "+(item.providerSymbol||"no verified symbol")+" | "+item.status+" | quote "+item.quote?.status+" | candles "+frames+" | "+live;
  });
  const verified=Object.values(audit.instruments).filter(x=>x.status==="live_tick_verified").length;
  const restOnly=Object.values(audit.instruments).filter(x=>x.status==="rest_only_or_waiting_for_live_tick").length;
  $("feed-label").textContent="BIQUOTE AUDIT COMPLETE · "+verified+"/9 LIVE VERIFIED";
  $("feed-pill").textContent=verified===9?"BIQUOTE · ALL 9 LIVE":"BIQUOTE · "+verified+" LIVE";$("feed-pill").className=verified===9?"pill good":"pill warn";
  $("feed-detail").textContent="BiQuote audit completed "+audit.checkedAt+". "+verified+" instruments had fresh quotes and observed SignalR ticks; "+restOnly+" had some REST data but did not pass full live verification. See audit report in chat.";
  addMessage("assistant","BIQUOTE · ALL-NINE INSTRUMENT AUDIT",lines.join("\n")+"\n\nTimeframes tested: "+audit.timeframeOrder.join(", ")+"\nSignalR tick observation window: "+Math.round(audit.tickWindowMs/1000)+" seconds. NASDAQ Composite is kept separate from USTEC; unsupported mappings are not substituted.");
 }catch(error){
  $("feed-label").textContent="BIQUOTE AUDIT FAILED";$("feed-pill").textContent="BIQUOTE · AUDIT ERROR";$("feed-pill").className="pill warn";
  $("feed-detail").textContent="The all-nine BiQuote audit could not complete: "+String(error?.message||error);
  addMessage("assistant","BIQUOTE AUDIT ERROR",String(error?.message||error));
 }finally{button.disabled=false;button.textContent=old;}
});
$("fundamentals-refresh")?.addEventListener("click",()=>loadFundamentals(selectedSymbol(),true));
const AUTO_SYNC_MS=6*60*1000;
setInterval(()=>{
  if(!currentSession||document.visibilityState!=="visible")return;
  const route=resolveProviderRoute(selectedSymbol());
  if(route?.browserDirectRest&&route.primaryProvider==="Binance"&&activeChartProvider!=="SiftingIO"){
    if(!liveMarketSocket||liveMarketSocket.readyState!==WebSocket.OPEN)connectLiveMarketStream();
    return;
  }
  if(liveMarketSocket&&liveMarketSocket.readyState===WebSocket.OPEN)return;
  if(Date.now()-lastSyncAt>=AUTO_SYNC_MS)syncMarket(selectedSymbol(),"auto",activeTf);
},15000);
document.addEventListener("visibilitychange",()=>{
  if(!currentSession)return;
  if(document.visibilityState==="hidden"){closeLiveMarketStream(false);return;}
  connectLiveMarketStream();
  if(Date.now()-lastSyncAt>=AUTO_SYNC_MS)syncMarket(selectedSymbol(),"auto",activeTf);
  else loadChart();
});
$("timeframes").addEventListener("click",async e=>{const b=e.target.closest("button[data-tf]");if(!b)return;activeTf=b.dataset.tf;liveCandle=null;document.querySelectorAll("#timeframes button").forEach(x=>x.classList.toggle("active",x===b));loadUserDrawings();chartHasData=false;const symbol=selectedSymbol(),route=resolveProviderRoute(symbol);if(zentrixVelaRequired){const status=$("vela-preview-status");if(status){status.hidden=false;status.textContent="Switching timeframe to "+activeTf+" · "+symbol+"…";}const result=zentrixVelaPreviewActive?await syncZentrixVelaMarket():await toggleZentrixVelaPreview(true);if(!result?.ok){if(status)status.textContent="TIMEFRAME SWITCH FAILED · "+(result?.reason||"Fresh candles not confirmed. Legacy chart fallback is disabled.");return;}connectLiveMarketStream();scheduleChatSave();return;}const initialLoad=await loadChart();if(route?.browserDirectRest&&route.primaryProvider==="Binance")connectLiveMarketStream();else await syncMarket(symbol,"timeframe-change",activeTf);scheduleChatSave();});

function currentTimeframeDrawings(){
 const sym=selectedSymbol();
 const localFrame=localMtfAnalysis?.symbol===sym?localMtfAnalysis.timeframes?.[activeTf]:null;
 const localDrawings=localFrame?.drawings||[];
 const scenarioDrawings=localMtfAnalysis?.symbol===sym&&localMtfAnalysis.active_timeframe===activeTf?(localMtfAnalysis.scenario_drawings||[]):[];
 const serverDrawings=latestAnalysis&&latestAnalysis.symbol===sym?(latestAnalysis.analysis?.timeframes?.[activeTf]?.drawings||[]):[];
 const actionDrawings=aiActionDrawings.filter(d=>d.symbol===sym&&(!d.timeframe||d.timeframe===activeTf));
 // For an explicit liquidity request, plot the strongest fresh BSL and SSL
 // independently selected across all available timeframes, not just activeTf.
 const liquidityRequested=aiOverlaySelection.includes("liquidity")||overlayFilter==="liquidity";
 const baseRaw=localDrawings.length?localDrawings:serverDrawings;
 // Do not fall back to a stale active-frame liquidity zone when the cross-TF
 // selector found no fresh candidate for that side.
 const base=liquidityRequested?baseRaw.filter(d=>d.type!=="liquidity_zone"):baseRaw;
 const allFrames=localMtfAnalysis?.symbol===sym
   ? localMtfAnalysis.timeframes
   : latestAnalysis?.symbol===sym ? latestAnalysis.analysis?.timeframes : null;
 const selectedLiquidity=liquidityRequested
   ? Object.values(localMtfAnalysis?.symbol===sym&&localMtfAnalysis.liquidity_selection
       ? localMtfAnalysis.liquidity_selection
       : selectBestLiquidityDrawings(allFrames||{})).filter(Boolean).map(d=>{
         const firstChartTime=barTimes[0],lastChartTime=barTimes.at(-1);
         const sourceStart=Number(d.startTime),sourceEnd=Number(d.endTime);
         return {
           ...d,
           // Clamp an older higher-timeframe anchor to the visible chart's
           // first candle; keep the original source timeframe for inspection.
           startTime:Number.isFinite(firstChartTime)&&Number.isFinite(sourceStart)
             ? Math.max(sourceStart,firstChartTime) : d.startTime,
           endTime:Number.isFinite(lastChartTime)
             ? Math.max(Number.isFinite(sourceEnd)?sourceEnd:lastChartTime,lastChartTime+(tfSeconds[activeTf]||60)*2)
             : d.endTime,
         };
       })
   : [];
 const merged=new Map();
 [...base,...selectedLiquidity].forEach(d=>{if(d?.id)merged.set(d.id,d);});
 return [...merged.values(),...scenarioDrawings,...plottedSetupDrawings.filter(d=>!d.timeframe||d.timeframe===activeTf),...actionDrawings];
}
function buildAIStructureDrawings(){
 aiStructureDrawings=[];
 const rows=latestAnalysis?.analysis?.ohlc_candles?.[activeTf];
 if(!Array.isArray(rows)||rows.length<12)return {ok:false,reason:"No validated OHLC candle history was returned for "+activeTf+"."};
 const bars=rows.map(r=>({time:Number(r?.[0]),open:Number(r?.[1]),high:Number(r?.[2]),low:Number(r?.[3]),close:Number(r?.[4])})).filter(b=>Number.isFinite(b.time)&&Number.isFinite(b.high)&&Number.isFinite(b.low)&&b.high>=b.low);
 if(bars.length<12)return {ok:false,reason:"Not enough valid candles to confirm swing structure on "+activeTf+"."};
 const highs=[],lows=[];
 for(let i=2;i<bars.length-2;i++){
  const b=bars[i],left=bars.slice(i-2,i),right=bars.slice(i+1,i+3);
  if(left.every(x=>b.high>x.high)&&right.every(x=>b.high>=x.high))highs.push({index:i,time:bars[i].time,price:b.high});
  if(left.every(x=>b.low<x.low)&&right.every(x=>b.low<=x.low))lows.push({index:i,time:bars[i].time,price:b.low});
 }
 const recentHighs=highs.slice(-2),recentLows=lows.slice(-2),last=bars[bars.length-1];
 if(recentHighs.length<2||recentLows.length<2)return {ok:false,reason:"The available candles do not contain two confirmed swing highs and lows. No structure was drawn."};
 const classify=(arr,high)=>{const a=arr[0],b=arr[1];return b.price>a.price?(high?"HH":"HL"):(high?"LH":"LL");};
 const add=(id,type,points,label,color)=>aiStructureDrawings.push({id:"ai-structure-"+activeTf+"-"+id,type,points,label,color});
 const h1=recentHighs[0],h2=recentHighs[1],l1=recentLows[0],l2=recentLows[1];
 add("high-level","horizontal",[{time:h2.time,price:h2.price}],"Swing "+classify(recentHighs,true),"#e7a36c");
 add("low-level","horizontal",[{time:l2.time,price:l2.price}],"Swing "+classify(recentLows,false),"#75cda0");
 add("high-sequence","trendline",[{time:h1.time,price:h1.price},{time:h2.time,price:h2.price}],"","#e7a36c");
 add("low-sequence","trendline",[{time:l1.time,price:l1.price},{time:l2.time,price:l2.price}],"","#75cda0");
 add("high-tag","text",[{time:h2.time,price:h2.price}]," "+classify(recentHighs,true),"#e7a36c");
 add("low-tag","text",[{time:l2.time,price:l2.price}]," "+classify(recentLows,false),"#75cda0");
 return {ok:true,highs:recentHighs,lows:recentLows,last};
}
function drawChartOverlays(){
 if(zentrixVelaPreviewActive)scheduleZentrixVelaDrawingSync();
 if(!overlayCanvas||!overlayCtx)return;
 lastOverlayStats={drawn:0,skipped:0,total:0};
 lastHitBoxes=[];
 const aiList=overlaysEnabled?currentTimeframeDrawings():[];
 const hasAnything=aiList.length||userDrawings.length||aiStructureDrawings.length||plottedSetupDrawings.length||drawingDraft||activeDrawTool||aiDemoDrawings.length;
 if(!hasAnything){
  overlayCanvas.style.display="none";
  overlayCtx.setTransform(1,0,0,1,0,0);
  overlayCtx.clearRect(0,0,overlayCanvas.width,overlayCanvas.height);
  const st=$("chart-overlay-status");if(st)st.textContent="AI LAYERS: OFF";
  return;
 }
 overlayCanvas.style.display="block";
 if(!chart||!candleSeries||!chartHasData)return;
 const host=$("chart"),w=host.clientWidth,h=host.clientHeight,dpr=window.devicePixelRatio||1;if(w<10||h<10)return;
 const backingKey=w+"x"+h+"@"+dpr;
 if(canvasBackingKey!==backingKey){
  overlayCanvas.width=Math.round(w*dpr);overlayCanvas.height=Math.round(h*dpr);
  overlayCanvas.style.width=w+"px";overlayCanvas.style.height=h+"px";canvasBackingKey=backingKey;
 }
 const res=renderOverlays({
  ctx:overlayCtx,
  width:w,
  height:h,
  dpr,
  chart,
  series:candleSeries,
  barTimes,
  stepSeconds:tfSeconds[activeTf]||60,
  aiDrawings:aiList,
  userDrawings,
  extraDrawings:[...aiStructureDrawings,...aiDemoDrawings],
  drawingDraft,
  selectedUserDrawingId,
  enabledLayers,
  overlaysEnabled,
  overlayFilter,
  aiOverlaySelection,
  revealProgress:aiRevealProgress,
  hoveredDrawingId,
 });
 lastOverlayStats={drawn:res.drawn,skipped:res.skipped,total:res.total};
 lastHitBoxes=res.hitBoxes||[];
 lastRenderedIds=res.renderedIds||new Set();
 const st=$("chart-overlay-status");
 if(st)st.textContent=overlaysEnabled?`AI LAYERS: ${res.drawn} DRAWN${res.skipped?` · ${res.skipped} OFF-VIEW`:""}`:"AI LAYERS: HIDDEN";
}
function overlayFollowup(prompt){
 const raw=String(prompt||"").trim(),p=raw.toLowerCase();
 // Chart-display requests are local UI actions; do not send them to Kimi.
 // Longer analytical requests still go through the verified market-data engine.
 if(raw.length>110||/\b(analy[sz]e|analysis|scan|trade|setup|signal|multi[- ]?timeframe|ict|smc|scenario|entry|target|stop loss|market data|ohlc)\b/i.test(raw))return false;
 const show=/\b(show|draw|mark|display)\b/.test(p),why=/\b(why|explain|what does|what is the reason)\b/.test(p),hide=/\b(hide|remove|clear|turn off)\b/.test(p);
 const structures=/\b(structure|structures|important levels|chart levels)\b/.test(p);
 const ob=/\b(order block|ob)\b/.test(p),fvg=/\b(fvg|fair value gap)\b/.test(p),liq=/\b(liquidity|swing high|swing low|eqh|eql|equal high|equal low)\b/.test(p),ind=/\binducement\b/.test(p),pd=/\b(premium|discount|equilibrium)\b/.test(p),ev=/\b(bos|choch|mss|sweep)\b/.test(p),sr=/\b(support|resistance|s\/r|trendline|trend line)\b/.test(p),bear=/\b(bearish|sell)\b/.test(p),bull=/\b(bullish|buy)\b/.test(p);
 // Liquidity requires multi-timeframe selection; do not let this local
 // display-only shortcut silently restrict analysis to the open chart frame.
 if(liq&&show)return false;
 if(!(show||why||hide)||!(structures||ob||fvg||liq||ind||pd||ev||sr||/\ball\b/.test(p)))return false;
 if(hide){
  const nextFilter=ob?"not_order_block":fvg?"not_fvg":liq?"not_liquidity":"all";
  const erase=()=>{overlayFilter=nextFilter;if(!ob&&!fvg&&!liq)overlaysEnabled=false;drawChartOverlays();};
  erase();
  addMessage("assistant","ZENTRIX",ob?"Order blocks hidden.":fvg?"FVGs hidden.":liq?"Liquidity lines hidden.":"All AI overlays hidden. Your manual drawings were preserved.");return true;
 }
 overlaysEnabled=true;aiRevealProgress=null;
 aiOverlaySelection=structures?["liquidity","range","fvg","order_block","event","bos_line","sr_zone","trendline","inducement","premium_zone","discount_zone"]:[];
 overlayFilter=structures||/\ball\b/.test(p)?"all":sr?"sr":ob?(bear?"bearish_order_block":bull?"bullish_order_block":"order_block"):fvg?"fvg":liq?"liquidity":ind?"inducement":pd?"premium_discount":"events";
 drawChartOverlays();const shown={...lastOverlayStats};
 const matches=currentTimeframeDrawings().filter(d=>overlayFilter==="all"?true:overlayFilter==="sr"?(d.type==="sr_zone"||d.type==="trendline"):overlayFilter==="bearish_order_block"?d.type==="order_block"&&d.direction==="sell":overlayFilter==="bullish_order_block"?d.type==="order_block"&&d.direction==="buy":overlayFilter==="events"?(d.type==="event"||d.type==="bos_line"):overlayFilter==="premium_discount"?(d.type==="premium_zone"||d.type==="discount_zone"||d.type==="range"):(overlayFilter==="liquidity"?(d.type==="liquidity"||d.type==="liquidity_zone"):d.type===overlayFilter));
 if(!why&&matches.length&&chartHasData){
  drawChartOverlays();
  animateAIDrawings(raw).catch(err=>console.warn("ZENTRIX chart drawing animation failed",err));
 }
 if(why){const lines=matches.slice(0,5).map(d=>(d.label||d.type)+(Number.isFinite(Number(d.priceLow))?" "+d.priceLow+"–"+d.priceHigh:Number.isFinite(Number(d.price))?" at "+d.price:"")+": "+(d.evidence||"No stored evidence.")+" Status: "+(d.status||"unknown")+".");addMessage("assistant","ZENTRIX",lines.length?lines.join("\n\n"):"No matching active structure was marked on "+activeTf+". I will not invent one.");}
 else{
  const savedAt=latestAnalysis?.created_at?" Saved analysis from "+new Date(latestAnalysis.created_at).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST.":"";
  addMessage("assistant","ZENTRIX",!matches.length?"No matching active drawing was detected on "+activeTf+".":shown.drawn>0?"Drew "+shown.drawn+" of "+matches.length+" structure(s) on "+activeTf+(shown.skipped?" · "+shown.skipped+" outside the current view.":".")+savedAt:"Found "+matches.length+" structure(s) but none could be placed on the loaded "+activeTf+" candles, so nothing was drawn."+savedAt);
 }
 return true;
}

function formatAnalystResponse(raw,symbol,prompt=""){
  const value=String(raw||"").replace(/\\n/g,"\n").replace(/\r/g,"").replace(/\*\*/g,"").replace(/\`/g,"").trim();
  return value||"NO TRADE\n\n- No reliable analyst explanation was returned.\n- Wait for a verified assessment.";
}
function renderMarketEvidence(d){
 const a=d.analysis||{},frames=a.timeframes||{},indicators=a.technical_indicators||{};
 const prov=a.source_validation?.provider||d.provider||"unknown";
 const pSym=a.source_validation?.provider_symbol||d.provider_symbol||d.symbol||selectedSymbol();
 const basis=a.source_validation?.quote_basis||d.quote_basis||null;
 const symLabel=pSym&&pSym!==(d.symbol||selectedSymbol())?`${d.symbol||selectedSymbol()} (${pSym}${basis?" · "+basis:""})`:(d.symbol||selectedSymbol());
 const lines=[symLabel+" — MARKET EVIDENCE","Source: "+prov+" · Data quality: "+(d.data_quality||"unknown")+". This is analysis context, not an automatic trade recommendation."];
 for(const tf of ["1d","4h","1h","30m","15m","5m","1m"]){
  const frame=frames[tf],tech=indicators[tf];if(!frame&&!tech)continue;
  const bias=frame?(frame.direction==="buy"?"bullish":frame.direction==="sell"?"bearish":frame.priorTrend||"mixed"):"unavailable";
  let line=tf.toUpperCase()+": "+bias;
  if(frame?.lastClose!==undefined)line+="; close "+frame.lastClose;
  if(frame?.rangeHigh!==undefined&&frame?.rangeLow!==undefined)line+="; recent range "+frame.rangeLow+"–"+frame.rangeHigh;
  if(tech?.ema){line+="; EMA20/50 "+(tech.ema.ema20??"—")+"/"+(tech.ema.ema50??"—");}
  if(tech?.momentum?.rsi14!==null&&tech?.momentum?.rsi14!==undefined)line+="; RSI14 "+tech.momentum.rsi14;
  if(tech?.momentum?.rsi14_divergence?.status&&tech.momentum.rsi14_divergence.status!=="no_confirmed_divergence")line+="; "+tech.momentum.rsi14_divergence.status;
  if(tech?.momentum?.macd)line+="; MACD histogram "+tech.momentum.macd.histogram;
  if(tech?.volatility?.atr14!==null&&tech?.volatility?.atr14!==undefined)line+="; ATR14 "+tech.volatility.atr14;
  if(tech?.volatility?.adx14!==null&&tech?.volatility?.adx14!==undefined)line+="; ADX14 "+tech.volatility.adx14;
  if(tech?.volatility?.bollinger20_2)line+="; Bollinger range "+tech.volatility.bollinger20_2.lower+"–"+tech.volatility.bollinger20_2.upper;
  if(tech?.breakout_reference?.status)line+="; Donchian "+tech.breakout_reference.status;
  if(tech?.fibonacci_retracement)line+="; rolling Fib 50% "+(tech.fibonacci_retracement.retracement_after_up_move?.["0.5"]??"—");
  if(frame?.bullishMss)line+="; bullish MSS";
  if(frame?.bearishMss)line+="; bearish MSS";
  if(frame?.sweepLow)line+="; low sweep";
  if(frame?.sweepHigh)line+="; high sweep";
  lines.push(line+".");
 }
 lines.push(prov==="Binance"?"Exchange spot volume is present on Binance klines, but CVD, footprint, and order-book flow are not inferred from OHLC candles.":"Volume-derived metrics such as VWAP, OBV and volume profile are not available from the current OHLC-only feed.");
 lines.push("No trade verdict has been forced. Ask for a trade plan or entry assessment if you want that separate evaluation.");
 return lines.join("\n");
}
function renderAnalysis(d){
  const a=d.analysis||{}, t=a.timeframes||{}, c=a.confirmations||{};
  const decision=String(d.decision||a.decision||"NO_TRADE").toUpperCase();
  const grade=d.grade||a.grade||"—";
  const quality=d.data_quality||"unknown";
  const label=decision==="WATCH"?"POTENTIAL SETUP":decision==="INSUFFICIENT_DATA"?"ANALYSIS UNAVAILABLE":"NO TRADE";
  const lines=[label+" · "+(d.symbol||selectedSymbol())];
  if(decision==="WATCH")lines.push("A setup candidate has passed structural checks, but it is not an instruction to enter.");
  else if(decision==="INSUFFICIENT_DATA")lines.push("I can't make a reliable decision because the required market history or data quality is insufficient.");
  else lines.push("I don't see enough confirmed evidence to justify an entry. Staying out is the safer decision.");
  lines.push("");
  lines.push("SETUP QUALITY: "+grade+(Number.isFinite(Number(d.score))?" · "+d.score+"/100":""));
  lines.push("DATA: "+(quality==="verified"?"Verified candle records":quality==="stale"?"Stale candles":"Data not sufficiently verified"));
  if(a.reason)lines.push("Why: "+a.reason);
  const checks=[];
  if(Object.keys(c).length){
    if(c.higher_timeframe_alignment!==undefined)checks.push("1H directional bias / 4H context "+(c.higher_timeframe_alignment?"agrees":"is not aligned"));
    if(c.setup_15m_alignment!==undefined)checks.push("15M setup "+(c.setup_15m_alignment?"aligns":"does not align"));
    if(c.entry_5m_alignment!==undefined)checks.push("5M entry "+(c.entry_5m_alignment?"aligns":"does not align"));
    if(c.refinement_1m_alignment!==undefined)checks.push("1M refinement "+(c.refinement_1m_alignment?"aligns":"does not align"));
    if(c.daily_context_conflict)checks.push("1D context conflicts with the 1H directional bias");
    if(c.liquidity_sweep!==undefined)checks.push(c.liquidity_sweep?"A liquidity sweep is present":"No confirmed liquidity sweep");
    if(c.market_structure_shift!==undefined)checks.push(c.market_structure_shift?"A market structure shift is present":"No confirmed market structure shift");
    if(c.fair_value_gap!==undefined)checks.push(c.fair_value_gap?"A fair value gap is present":"No confirmed fair value gap");
    if(c.premium_discount_alignment!==undefined)checks.push(c.premium_discount_alignment?"Price location supports the direction":"Price location does not support the direction");
    if(c.news_calendar_fresh!==undefined&&!c.news_calendar_fresh)checks.push("Economic calendar freshness could not be confirmed");
    if(c.high_impact_news_clear!==undefined&&!c.high_impact_news_clear)checks.push("High-impact news risk is not cleared");
  }
  if(checks.length){lines.push("");lines.push("WHAT I CHECKED");checks.forEach(x=>lines.push("• "+x+"."));}
  if(Object.keys(t).length){
    lines.push("");lines.push("TIMEFRAME VIEW");
    for(const tf of ["1h","4h","1d","30m","15m","5m","1m"]){const s=t[tf];if(!s)continue;
      lines.push(tf.toUpperCase()+": "+(s.direction==="none"?"No clear direction":s.direction.toUpperCase()+" structure")+
        "; price is in "+(s.premiumDiscount||"unknown")+"; last candle "+(s.lastClose??"unavailable")+".");
    }
  } else if(a.available_bars){
    lines.push("");lines.push("Available candles: 1m "+(a.available_bars["1m"]??0)+", 5m "+(a.available_bars["5m"]??0)+", 1h "+(a.available_bars["1h"]??0)+".");
  }
  if(a.nearby_news?.length){lines.push("");lines.push("Nearby calendar events: "+a.nearby_news.map(n=>n.title+" ("+n.impact+")").join("; ")+".");}
  lines.push("");
  lines.push(decision==="WATCH"?"Next: broker-price, spread and risk checks are still required before considering a manual entry.":"My decision: wait. I'll only flag a setup when the required evidence is present.");
  return lines.join("\n");
}
function isMarketAnalysisPrompt(prompt){
  return /\b(?:analy[sz]e|analysis|scan|read (?:the )?(?:chart|market)|full (?:market )?analysis|do (?:a )?(?:full )?analysis|chart analysis|scalp(?:ing)? setup|market structure|current structure|current market|market update|market outlook|trade setup|setup candidate|buy signal|sell signal|trading signal|give me a trade|find a trade|entry now|current price|live price|what is xauusd doing|what is btc doing)\b/i.test(prompt)
    || /\b(?:show|draw|mark|plot|display)\b.{0,70}\b(?:liquidity|bsl|ssl|buy[- ]side|sell[- ]side)\b/i.test(prompt)
    || /\b(?:draw|mark|plot)\b.{0,35}\b(?:important\s+)?structure\b/i.test(prompt)
    || /\b(?:what(?:'s| is)?\s+(?:going on|happening|developing)\s+(?:in|with|to)\s+(?:the\s+)?(?:gold|silver|forex|crypto|nasdaq|dow|oil|bitcoin|ethereum|xauusd|xau\/usd|eurusd|gbpusd|usdjpy))\b/i.test(prompt)
    || /\b(?:how(?:'s| is)\s+(?:gold|silver|xauusd|bitcoin|nasdaq|the market)\s+(?:doing|moving|looking))\b/i.test(prompt)
    || /\b(?:gold|silver|xauusd|xau\/usd|nasdaq|bitcoin|ethereum)\s+(?:market\s+)?(?:now|today|right now|update|outlook)\b/i.test(prompt)
    || /\b(buy|sell)\s+(candidate|setup|signal)\b/i.test(prompt)
    || /\b(?:should\s+i\s+)?(?:go|enter|take)\s+(?:for\s+)?(?:long|short|buy|sell)\b/i.test(prompt)
    || /\b(?:where|what|which)\s+(?:is\s+)?(?:the\s+)?(?:long|short)\s+(?:entry|entry\s+point|setup)\b/i.test(prompt)
    || /\b(?:at\s+)?(?:what\s+)?point\b.{0,30}\b(?:should\s+i\s+)?(?:i\s+)?(?:go|enter|take)\b.{0,12}\b(?:for\s+)?(?:long|short)\b/i.test(prompt)
    || /\bshould\s+i\b.{0,20}\b(?:go|enter|take)\b.{0,12}\b(?:for\s+)?(?:long|short)\b/i.test(prompt)
    || /\b(?:long|short)\s+(?:now|entry|setup|position)\b/i.test(prompt);
}
function isChartActionFollowup(prompt,priorMessages,symbol){
  const action=/\b(?:do it for me|you do it|handle it|draw it|mark it|put it on the chart|draw (?:the )?(?:chart|levels|analysis)|mark (?:the )?(?:chart|levels|analysis)|show (?:the )?(?:analysis|levels|drawings))\b/i.test(prompt);
  if(!action)return false;
  const hasRecentChartContext=priorMessages.some(message=>
    isMarketAnalysisPrompt(message) ||
    /\b(?:chart|candles?|xauusd|xau\/usd|gold|silver|forex|nasdaq|ict|smc|liquidity|order block|fvg|bsl|ssl|equilibrium)\b/i.test(message)
  );
  return hasRecentChartContext || Boolean(latestAnalysis&&latestAnalysis.symbol===symbol);
}
function isLiveChartQuestion(prompt){
  return /\b(?:can|could|do|does)\s+(?:you|zentrix)\s+(?:read|see|view|access|check)\b/i.test(prompt)
    && /\b(?:live|current|real[- ]time)\b/i.test(prompt)
    && /\b(?:chart|market|xauusd|xau\/usd|btcusd|ethusd|btc|eth)\b/i.test(prompt);
}
async function getChartAccessAnswer(symbol){
  const route=resolveProviderRoute(symbol);
  if(route?.browserDirectRest&&route.primaryProvider==="Binance"&&activeChartProvider!=="SiftingIO"){
    const snap=activeSnapshot?.symbol===symbol&&activeSnapshot?.timeframe===activeTf?activeSnapshot:null;
    if(!snap?.barCount)return "Binance Public Vision data for "+route.providerSymbols.binance+" ("+activeTf+") is not loaded yet. Click Refresh to load it; I will not substitute SiftingIO crypto spot.";
    const lastTime=snap.latestCandleTime?new Date(snap.latestCandleTime*1000).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST":"not recorded";
    return "Yes. I am reading "+symbol+" via Binance Public Vision "+route.providerSymbols.binance+" ("+route.quoteBasis+") on "+activeTf.toUpperCase()+". Status: "+snap.sourceStatus.toUpperCase()+". Latest price: "+formatPrice(snap.latestPrice)+" ("+snap.latestPriceKind.replace(/_/g," ")+"), "+snap.barCount+" closed candles, latest timestamp "+lastTime+". Note: quote basis is USDT spot proxy, not USD spot.";
  }
  const [{data:status,error:statusError},{data:candle,error:candleError}]=await Promise.all([
    supabase.functions.invoke("zentrix-status",{method:"GET"}),
    supabase.from("market_data").select("observed_at,quality_status,is_delayed,close_price,raw_metadata")
      .eq("instrument_symbol",symbol).eq("timeframe",activeTf)
      .filter("raw_metadata->>provider_name","eq","SiftingIO")
      .order("observed_at",{ascending:false}).limit(1).maybeSingle()
  ]);
  if(statusError||!status)return "I can’t confirm live chart access right now because the feed status could not be verified. I won’t guess from old prices.";
  const source=(status.providers||[]).find(p=>p.provider==="SiftingIO"&&p.data_category==="price");
  const lastSuccess=source?.last_success_at?new Date(source.last_success_at):null;
  const lastCandle=candle?.observed_at?new Date(candle.observed_at):null;
  const ageMs=lastCandle?Date.now()-lastCandle.getTime():Infinity;
  const maxAge=tfMaxAgeMs[activeTf]||120000;
  const recentSync=lastSuccess&&Number.isFinite(lastSuccess.getTime())&&Date.now()-lastSuccess.getTime()>=0&&Date.now()-lastSuccess.getTime()<=10*60*1000;
  const fresh=!candleError&&source?.status==="connected"&&source?.terms_verified===true&&recentSync&&lastCandle&&Number.isFinite(ageMs)&&ageMs>=0&&ageMs<=maxAge&&candle.quality_status==="valid"&&!candle.is_delayed;
  const time=d=>d&&!isNaN(d)?d.toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST":"not recorded";
  if(fresh)return "Yes. I can read the latest verified "+symbol+" "+activeTf+" candle, timestamped "+time(lastCandle)+". The feed uses periodic SiftingIO snapshots, not tick-by-tick streaming.";
  const reason=source?.terms_verified!==true
    ?"The source terms are not approved for trade decisions in this app's current distribution."
    :String(source?.last_error_summary||"").toLowerCase().includes("credit")||String(source?.last_error_summary||"").toLowerCase().includes("limit")
    ?"SiftingIO has rate-limited the free API allowance."
    :"The provider is not currently confirming a healthy live feed.";
  return "Not reliably right now. "+reason+" Last successful provider sync: "+time(lastSuccess)+". Latest stored "+symbol+" "+activeTf+" candle: "+time(lastCandle)+". I can explain chart concepts, but I won’t describe these stored candles as live market conditions.";
}
function isFeedProbePrompt(prompt){
  return /\b(?:test|check|probe)\b/i.test(prompt) && /\b(?:biquote|alternate feed|alternative feed|other feed)\b/i.test(prompt);
}
async function runAnalysis(prompt){
  if(busy)return;busy=true;$("send-analysis").disabled=true;
  const symbol=selectedSymbol(),requestedTimeframe=activeTf;
  const priorUserMessages=[...document.querySelectorAll(".chat-message.user .message-body")].map(el=>el.textContent.trim()).filter(Boolean);
  const priorMessages=priorUserMessages;
  const previousTradingIntent=[...priorMessages].reverse().find(text=>/\b(?:long|short)\b/i.test(text)&&/\b(?:go|enter|take|should|point|entry|position)\b/i.test(text));
  const isBareSymbol=/^[A-Z0-9._/-]{3,24}$/i.test(prompt.trim())&&Array.from($("symbol").options).some(option=>option.value.toUpperCase()===prompt.trim().toUpperCase());
  const effectivePrompt=isBareSymbol&&previousTradingIntent?previousTradingIntent+" Asset: "+symbol:prompt;
  const chartAccessQuestion=isLiveChartQuestion(prompt);
  const feedProbeQuestion=isFeedProbePrompt(prompt);
  const chartActionFollowup=isChartActionFollowup(prompt,priorMessages,symbol);
  const marketMode=!chartAccessQuestion&&!feedProbeQuestion&&(isMarketAnalysisPrompt(prompt)||isMarketAnalysisPrompt(effectivePrompt)||chartActionFollowup);
  const analysisRequestPrompt=chartActionFollowup?"Continue the previous chart analysis for "+symbol+". Reassess the current evidence and respond to this follow-up without adding unrelated chart annotations. User request: "+prompt:effectivePrompt;
 const wantsExplicitSMC=/\b(ict|smc|smart money|inner circle trader|liquidity sweep|order block|fvg|fair value gap|bos|mss|premium discount)\b/i.test(effectivePrompt);
 const methodology=/\b(fibonacci|fib retracement|elliott|harmonic|wyckoff|volume profile|vwap|moving average|ema|rsi|macd|adx|atr|bollinger|donchian|breakout|mean reversion|momentum|trend following|price action|trendline|trend analysis|scalping|swing trading)\b/i.test(effectivePrompt);
 const wantsChartDraw=/\b(draw|mark|plot|annotate|show on (?:the )?chart|put on (?:the )?chart)\b/i.test(effectivePrompt)
   || /\b(?:show|draw|mark|plot|display)\b.{0,70}\b(?:liquidity|bsl|ssl|buy[- ]side|sell[- ]side)\b/i.test(effectivePrompt);
 const explicitTradeDecision=/\b(?:should i (?:buy|sell|enter|trade)|trade plan|trade setup|setup candidate|buy signal|sell signal|buy candidate|sell candidate|entry (?:plan|level|price)|stop loss|take profit|long or short|go long|go short|enter (?:long|short)|is this a good trade|find (?:me )?a trade|trade opportunity|where (?:should|would) i enter)\b/i.test(effectivePrompt);
 const useStructuralTradeGate=wantsExplicitSMC;
 const analysisMethod=wantsExplicitSMC?"ICT/SMC (explicitly requested)":methodology?"User-requested method (use only evidence available)": "Adaptive price-action analysis (choose relevant evidence; do not force ICT/SMC)";
  addMessage("user","YOU",prompt);
  // 1. Direct verified chart-action execution (draw 1:3 setup, annotations, TF/symbol switch, clear, candle read)
  const classified=classifyUserIntent(prompt,{bias:localMtfAnalysis?.direction||latestAnalysis?.analysis?.direction||"none"});
  if(["draw_trade_setup","add_annotation","remove_drawing","change_timeframe","switch_symbol","read_candle_data"].includes(classified.intent)){
    const actionResult=executeChartAction(classified,{
      getSnapshot:()=>{
        const mcSnap=multiChart?.isActive()?multiChart.getActiveSnapshot():null;
        if(mcSnap?.snapshot)return mcSnap.snapshot;
        if(activeSnapshot&&activeSnapshot.symbol===symbol&&activeSnapshot.timeframe===activeTf)return activeSnapshot;
        const r=resolveProviderRoute(symbol);
        return currentBars.length?buildMarketDataSnapshot({
          symbol,timeframe:activeTf,provider:activeChartProvider,
          providerSymbol:r?.providerSymbols?.[activeChartProvider==="Binance"?"binance":"siftingio"]||symbol,
          quoteBasis:r?.quoteBasis||null,
          closedCandles:currentBars,formingCandle:liveCandle
        }):null;
      },
      getActiveAnalysis:()=>localMtfAnalysis?.symbol===symbol?localMtfAnalysis:null,
      getPinnedCursor:()=>pinnedCursor,
      changeTimeframe:(tf)=>{
        const btn=document.querySelector(`#timeframes button[data-tf="${tf}"]`);
        if(!btn)return false;
        btn.click();
        return activeTf===tf;
      },
      switchSymbol:(sym)=>{
        const sel=$("symbol");
        if(!sel||![...sel.options].some(o=>o.value===sym))return false;
        sel.value=sym;
        sel.dispatchEvent(new Event("change"));
        return sel.value===sym;
      },
      clearDrawings:(target)=>{
        let removed=0;
        if(target==="manual"){removed=userDrawings.length;if(removed){const before=drawingSnapshot();userDrawings=[];recordDrawingHistory(before);}saveUserDrawings();drawChartOverlays();return {removed,preservedManual:false};}
        if(target==="setups"){removed=aiActionDrawings.filter(d=>d.type==="rr_box").length+plottedSetupDrawings.length;aiActionDrawings=aiActionDrawings.filter(d=>d.type!=="rr_box");plottedSetupDrawings=[];drawChartOverlays();scheduleChatSave();return {removed,preservedManual:true};}
        removed=aiActionDrawings.length+aiStructureDrawings.length+plottedSetupDrawings.length;
        aiActionDrawings=[];aiStructureDrawings=[];plottedSetupDrawings=[];aiOverlaySelection=[];
        if(target==="all_ai"){overlaysEnabled=false;const btn=$("ai-layers-toggle");if(btn){btn.textContent="OFF";btn.classList.remove("active");}}
        drawChartOverlays();multiChart?.redrawOverlays();scheduleChatSave();
        return {removed,preservedManual:true};
      },
      addAIDrawing:(drawing)=>{
        if(!drawing?.id)return {verifiedInState:false,renderedOnCanvas:false};
        if(drawing.type==="rr_box"){
          aiActionDrawings=aiActionDrawings.filter(d=>!(d.symbol===drawing.symbol&&d.timeframe===drawing.timeframe&&d.type==="rr_box"&&d.source==="ai_action"));
        }
        aiActionDrawings.push(drawing);
        overlaysEnabled=true;
        const toggleBtn=$("ai-layers-toggle");if(toggleBtn){toggleBtn.textContent="ON";toggleBtn.classList.add("active");}
        if(drawing.layer&&!enabledLayers.has(drawing.layer)){
          enabledLayers.add(drawing.layer);
          document.querySelector(`[data-ai-layer="${drawing.layer}"]`)?.classList.add("active");
        }
        drawChartOverlays();
        const verifiedInState=aiActionDrawings.some(d=>d.id===drawing.id);
        const renderedOnCanvas=lastRenderedIds.has(drawing.id);
        scheduleChatSave();
        return {verifiedInState,renderedOnCanvas};
      },
    });
    if(actionResult){
      const el=addMessage("assistant",actionResult.title||"ZENTRIX ACTION",actionResult.message);
      el.classList.add(actionResult.ok?"action-receipt-ok":"action-receipt-fail");
      setAnalysisStage(actionResult.ok?"Chart action verified":"Chart action rejected",false);
      busy=false;$("send-analysis").disabled=false;
      return;
    }
  }
  if(!chartActionFollowup&&overlayFollowup(prompt)){busy=false;$("send-analysis").disabled=false;return;}
  const wait=addMessage("assistant","ZENTRIX",marketMode?"Checking market data and preparing analysis…":feedProbeQuestion?"Checking the alternate market-data feed…":"Preparing a response…");wait.classList.add("is-loading");setAnalysisStage(marketMode?"Checking market data…":"Preparing response…",true);if(marketMode)setThinkingStep("data");
  try{
    if(marketMode&&!zentrixVelaPreviewActive){throw new Error("Market analysis is blocked because Vela has not loaded a verified snapshot from the configured provider route. Refresh the chart and confirm its data status before asking for analysis. No unverified or mismatched provider data will be used.");}
    if(chartAccessQuestion){wait.querySelector(".message-body").textContent=await getChartAccessAnswer(symbol);return;}
    if(feedProbeQuestion){
      const {data,error}=await supabase.functions.invoke("zentrix-biquote-test",{body:{}});
      if(error||data?.error){wait.querySelector(".message-body").textContent="BiQuote diagnostic could not complete: "+(data?.detail||data?.error||error?.message||"Unknown error");return;}
      const q=data.quote||{}, h=data.health||{}, c=data.candles||{};
      const stamp=q.timestamp?new Date(q.timestamp).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST":"not supplied";
      const price=q.mid!==null&&q.mid!==undefined?String(q.mid):"unavailable";
      wait.querySelector(".message-body").textContent="BIQUOTE TEST — "+(q.live_check==="fresh_quote"?"FRESH QUOTE CONFIRMED":"NO FRESH QUOTE — STALE OR UNAVAILABLE")+"\nHealth service: "+(h.status||"unknown")+"; checked "+(h.timestamp||"timestamp unavailable")+"\nXAUUSD mid: "+price+"; bid: "+(q.bid??"—")+"; ask: "+(q.ask??"—")+"; spread: "+(q.spread??"—")+"\nQuote timestamp: "+stamp+"; age: "+(q.age_seconds===null?"unknown":q.age_seconds+" seconds")+"; source: "+(q.source||"not identified")+"\nMarket state: "+(q.market_state||"not supplied")+"\n1m candles returned: "+(c.returned??0)+"; latest: "+(c.latest_open_time||"unavailable")+"\n\nRead-only diagnostic only. A healthy service does not mean a live market quote. BiQuote prices are indicative, may differ from OANDA:XAUUSD, and are not approved for trading decisions.";
      return;
    }
    const activeRoute=resolveProviderRoute(symbol);
    const useDirectBinance=Boolean(marketMode&&!zentrixVelaPreviewActive&&activeRoute?.browserDirectRest&&activeRoute.primaryProvider==="Binance"&&activeChartProvider!=="SiftingIO");
    let data=null;
    if(marketMode){
       aiStructureDrawings=[];
       aiOverlaySelection=[];
       overlaysEnabled=false;
       drawChartOverlays();
       const requiredFrames=["1m","5m","15m","30m","1h","4h","1d"];
       if(useDirectBinance){
         setAnalysisStage("Loading all seven "+activeRoute.providerSymbols.binance+" timeframes from Binance Public Vision…",true);
         wait.querySelector(".message-body").textContent="Fetching unified 7-timeframe Binance Public Vision snapshot ("+activeRoute.providerSymbols.binance+", "+activeRoute.quoteBasis+")…";
         const results=await Promise.all(requiredFrames.map(async tf=>{
           try{
             const res=await fetchBinanceCandles(symbol,tf,250);
             return {tf,res};
           }catch(err){
             return {tf,res:{ok:false,error:err?.message||"network error"}};
           }
         }));
         const tfBars={};
         let activeFetch=null;
         const failedTfs=[];
         for(const {tf,res} of results){
           if(res?.ok&&res.closedCandles?.length){
             tfBars[tf]=res.closedCandles;
             mtfBarsCache[symbol+":"+tf]=res.closedCandles.slice(-180);
             if(tf===activeTf)activeFetch=res;
           }else{
             failedTfs.push(tf+" ("+(res?.error||"unavailable")+")");
           }
         }
         if(!activeFetch?.ok||!activeFetch.closedCandles?.length){
           wait.querySelector(".message-body").textContent="Binance Public Vision failed for active timeframe "+activeTf+" ("+(activeFetch?.error||"no valid candles")+"). Analysis aborted — ZENTRIX will NOT substitute SiftingIO crypto spot because quote basis and candle history differ.";
           return;
         }
         // Sync active chart series + activeSnapshot with the exact same Binance fetch fed into MTF & AI
         activeChartProvider="Binance";
         const liveTickFresh=liveStreamSymbol===symbol+"|"+activeTf&&liveLastTickAt&&(Date.now()-liveLastTickAt<=30_000)&&Number.isFinite(liveCandle?.close);
         activeSnapshot=buildMarketDataSnapshot({
           symbol,timeframe:activeTf,provider:"Binance",
           providerSymbol:activeFetch.providerSymbol,
           quoteBasis:activeFetch.quoteBasis,
           closedCandles:activeFetch.closedCandles,
           formingCandle:liveCandle&&liveCandle.time>=activeFetch.closedCandles.at(-1).time?liveCandle:activeFetch.formingCandle,
           liveTick:liveTickFresh?{symbol,price:liveCandle.close,receivedAtMs:liveLastTickAt}:null,
           rejectedCount:activeFetch.rejected,
         });
         const series=activeSnapshot.chartCandles.map(({time,open,high,low,close})=>({time,open,high,low,close}));
         candleSeries?.setData(series);
         barTimes=series.map(b=>b.time);
         currentBars=activeSnapshot.closedCandles;
         chartHasData=true;liveChartContext=symbol+"|"+activeTf;
         $("chart-symbol").textContent=symbol+" · "+activeFetch.providerSymbol;
         $("chart-symbol").dataset.loadedSymbol=symbol;$("chart-symbol").dataset.loadedTf=activeTf;
         $("chart-price").textContent=Number(activeSnapshot.latestPrice).toLocaleString("en-US",{maximumFractionDigits:6});
         $("chart-meta").textContent=tfLabels[activeTf]+" · Binance Public Spot · "+activeSnapshot.barCount+" closed candles · USDT proxy";
         $("chart-empty").style.display="none";
         updateCandleClockProvider();updateCandleClockAnchor();updateAIContextPill();
         setThinkingStep("structure");
         localMtfAnalysis=analyzeMultiTimeframe(symbol,tfBars,{activeTimeframe:requestedTimeframe,skipFreshness:false});
         if(failedTfs.length){
           localMtfAnalysis.missing_timeframes=[...new Set([...(localMtfAnalysis.missing_timeframes||[]),...failedTfs])];
         }
         data=buildSnapshotAnalysisPayload(activeSnapshot,localMtfAnalysis,tfBars);
         wait.querySelector(".message-body").textContent=failedTfs.length
           ?"Binance snapshot loaded with missing timeframe(s): "+failedTfs.join(", ")+". Running transparent analysis on verified Binance candles only…"
           :"All seven "+activeRoute.providerSymbols.binance+" timeframes loaded from Binance Public Vision. Zero SiftingIO / Supabase BTC/USD mixed.";
       }else if(zentrixVelaPreviewActive){
         // Analysis must use the exact provider and quote basis currently displayed by Vela.
         const activeKey=symbol+"|"+requestedTimeframe;
         const activeEntry=zentrixVelaBarsCache.get(activeKey);
         const maxAge=Math.max(120000,tfMaxAgeMs[requestedTimeframe]||120000);
         const selectedProvider=activeEntry?.result?.provider||activeChartProvider;
         if(!activeEntry?.result?.ok||(activeEntry.result.closedCandles?.length||0)<20||activeChartProvider!==selectedProvider||activeSnapshot?.symbol!==symbol||activeSnapshot?.timeframe!==requestedTimeframe||(activeSnapshot?.barCount||0)<20||Date.now()-activeEntry.storedAt>maxAge){
           wait.querySelector(".message-body").textContent=selectedProvider+" chart snapshot is missing or stale for "+symbol+" "+requestedTimeframe+". Refresh the Vela chart first; no alternate provider will be substituted.";
           return;
         }
         setAnalysisStage("Loading "+selectedProvider+" multi-timeframe evidence for "+symbol+"…",true);
         wait.querySelector(".message-body").textContent="Using the exact validated "+selectedProvider+" candles already loaded by Vela, then checking the other timeframes from the same provider only…";
         const results=[];
         for(const tf of requiredFrames.filter(frame=>frame!==requestedTimeframe)){
           try{
             const res=await fetchZentrixProviderHistory(selectedProvider,symbol,tf,250);
             if(res.provider!==selectedProvider)throw new Error("Provider mismatch: requested "+selectedProvider+", received "+res.provider);
             results.push({tf,res});
           }catch(error){results.push({tf,res:{ok:false,error:error?.message||"provider request failed"}});}
         }
         if(selectedSymbol()!==symbol||activeTf!==requestedTimeframe){
           wait.querySelector(".message-body").textContent="Market or timeframe changed while analysis was loading. The result was discarded; analyse the newly selected chart again.";
           return;
         }
         const tfBars={[requestedTimeframe]:activeEntry.result.closedCandles};
         const failedTfs=[];
         for(const {tf,res} of results){
           if(res?.ok&&res.provider===selectedProvider&&res.closedCandles?.length)tfBars[tf]=res.closedCandles;
           else failedTfs.push(tf+" ("+(res?.error||"no validated "+selectedProvider+" closed candles")+")");
         }
         // Never fill missing timeframes with another provider or quote basis.
         activeChartProvider=selectedProvider;
         activeSnapshot=buildMarketDataSnapshot({
           symbol,timeframe:requestedTimeframe,provider:selectedProvider,
           providerSymbol:activeEntry.result.providerSymbol,
           quoteBasis:activeEntry.result.quoteBasis,
           closedCandles:activeEntry.result.closedCandles,
           formingCandle:activeEntry.result.formingCandle,
           rejectedCount:activeEntry.result.rejected||0,
         });
         if(!activeSnapshot.barCount){
           wait.querySelector(".message-body").textContent=selectedProvider+" returned no validated closed candles for the active chart. Analysis aborted.";
           return;
         }
         currentBars=activeSnapshot.closedCandles;
         liveCandle=activeSnapshot.formingCandle;
         mtfBarsCache[symbol+":"+requestedTimeframe]=currentBars.slice(-180);
         for(const tf of Object.keys(tfBars))mtfBarsCache[symbol+":"+tf]=tfBars[tf].slice(-180);
         localMtfAnalysis=analyzeMultiTimeframe(symbol,tfBars,{activeTimeframe:requestedTimeframe,skipFreshness:false});
         if(failedTfs.length)localMtfAnalysis.missing_timeframes=[...new Set([...(localMtfAnalysis.missing_timeframes||[]),...failedTfs])];
         data=buildSnapshotAnalysisPayload(activeSnapshot,localMtfAnalysis,tfBars);
         if(selectedProvider==="BiQuote"){
           data.analysis.source_validation.trusted_for_trade_analysis=false;
           data.analysis.source_validation.note="BiQuote indicative reference data. It is not an executable broker quote and is not approved for trade qualification.";
         }
         wait.querySelector(".message-body").textContent=failedTfs.length
           ?selectedProvider+" active chart snapshot verified. Missing timeframe(s): "+failedTfs.join(", ")+". Analysis is partial; no other provider was mixed."
           : "All required timeframes loaded from "+selectedProvider+". The active chart and analysis share the same provider and quote basis."+(selectedProvider==="BiQuote"?" Trade qualification remains blocked because this is indicative reference data.":"");

       }else{
         setAnalysisStage("Refreshing all seven timeframes for "+symbol+"…",true);
         wait.querySelector(".message-body").textContent="Checking and refreshing the required timeframe set…";
         // Refresh one timeframe at a time. A seven-timeframe batch can overload
         // free-tier providers and fail as a whole even when most candle sets are valid.
         const syncResults=[];
         for(const tf of requiredFrames){
           setAnalysisStage("Refreshing "+tf+" candles for "+symbol+"…",true);
           const result=await syncMarket(symbol,"analysis",[tf]);
           if(!result){
             wait.querySelector(".message-body").textContent="Market data refresh failed at "+tf+". No stale candle data was used and no trade decision was generated. Check the provider status above, then refresh this timeframe and retry.";
             return;
           }
           syncResults.push(result);
         }
         wait.querySelector(".message-body").textContent=syncResults.every(x=>x.cached)?"All required timeframe candles were already fresh.":"All seven timeframe refreshes completed successfully.";
         await loadChart();await loadFeedStatus();
       }
     }
    setAnalysisStage(marketMode?"Building the market narrative and checking timeframe evidence…":"Generating the answer…",true);wait.classList.add("is-loading");if(marketMode&&!useDirectBinance)setThinkingStep("structure");
    if(!marketMode){
      const recent=[...document.querySelectorAll(".chat-message:not(.is-loading)")].slice(-13,-1).map(node=>{
        const role=node.classList.contains("user")?"USER":"ZENTRIX";
        return role+": "+(node.querySelector(".message-body")?.textContent||"").trim();
      }).filter(line=>line.length>6&&!/could not respond|request failed safely|couldn.t reply just now|Preparing a response/i.test(line)).join("\n");
      const conversationPrompt="You are ZENTRIX, a clear and careful AI assistant inside a private trading workspace. Answer the user's exact question naturally and directly. Use the conversation context below. Do not invent live prices, market data, news, broker information or trading signals. If the user asks for current market analysis, tell them to request Analyse so the verified market-data engine can run. Never claim to place trades or monitor continuously.\n\nRECENT CONVERSATION:\n"+recent+"\n\nUSER QUESTION:\n"+effectivePrompt;
      const answer=await askOpenRouter(conversationPrompt,symbol,partial=>{
        const body=wait.querySelector(".message-body");body.textContent=partial;$("chat-log").scrollTop=$("chat-log").scrollHeight;
      });
      wait.querySelector(".message-body").innerHTML=formatMessageHtml(answer);
      return;
    }
    if(!useDirectBinance&&!zentrixVelaPreviewActive){
      const invoked=await supabase.functions.invoke("zentrix-analyze",{body:{symbol,prompt:analysisRequestPrompt,mode:"market",skip_ai:true}});
      data=invoked.data;
      const error=invoked.error;
      if(error||data?.error){
        let message=data?.detail||data?.error||error?.message||"Unknown error";
        if(error?.context&&typeof error.context.json==="function"){
          try{const body=await error.context.json();message=body?.instruction||body?.error||body?.message||message;}catch(_){}
        }
        wait.querySelector(".message-body").textContent=marketMode ? ("I couldn’t complete the market analysis: "+message) : ("I couldn’t reply just now: "+message+". Please try again.");
        return;
      }
    }
    if(marketMode){
      setThinkingStep("mtf");
      const consistency=activeSnapshot?assertDataConsistency(activeSnapshot,data):{consistent:true,reasons:[]};
      if(!consistency.consistent){
        wait.querySelector(".message-body").textContent="ANALYSIS REJECTED — CHART & ANALYSIS DATA MISMATCH\n\n- "+consistency.reasons.join("\n- ")+"\n\nNo mixed-provider analysis, drawings, or AI explanation were produced. Refresh the chart and retry once both use the exact same provider, symbol, quote basis, and candle series.";
        setAnalysisStage("Analysis rejected (data mismatch)",false);
        return;
      }
      latestAnalysis={...data,stale:false};
      const srvCandles=data?.analysis?.ohlc_candles||{};
      if(Object.keys(srvCandles).length){
        for(const tf of TIMEFRAME_ORDER){
          if(Array.isArray(srvCandles[tf])&&srvCandles[tf].length){
            mtfBarsCache[symbol+":"+tf]=srvCandles[tf].map(r=>Array.isArray(r)?{time:Number(r[0]),open:Number(r[1]),high:Number(r[2]),low:Number(r[3]),close:Number(r[4])}:r);
          }
        }
        if(!useDirectBinance){
          localMtfAnalysis=analyzeMultiTimeframe(symbol,srvCandles,{activeTimeframe:activeTf,skipFreshness:false});
        }
        updateMtfMatrixUI(localMtfAnalysis);
        renderJournal();
      }
      overlaysEnabled=wantsChartDraw||overlaysEnabled;
      aiOverlaySelection=[];
      if(wantsChartDraw){
        if(/\b(bsl|ssl|liquidity|buy[- ]side|sell[- ]side)\b/i.test(effectivePrompt))aiOverlaySelection.push("liquidity");
        if(/\b(equilibrium|\beq\b|premium|discount|dealing range)\b/i.test(effectivePrompt))aiOverlaySelection.push("range","premium_zone","discount_zone");
        if(/\b(fvg|fair value gap|imbalance)\b/i.test(effectivePrompt))aiOverlaySelection.push("fvg");
        if(/\b(order block|\bob\b)\b/i.test(effectivePrompt))aiOverlaySelection.push("order_block");
        if(/\b(bos|choch|mss|market structure shift|break of structure)\b/i.test(effectivePrompt))aiOverlaySelection.push("event");
      }
      overlayFilter="all";
      drawChartOverlays();
      // The AI cursor is an operator: it moves only when the user explicitly asks for chart markings.
      if(wantsChartDraw){
        const genericStructure=/\b(?:draw|mark|plot)\b.{0,35}\b(?:important\s+)?structure\b/i.test(effectivePrompt);
        if(genericStructure){
          aiOverlaySelection=["__ai_structure_only__"];
          const built=buildAIStructureDrawings();
          if(built.ok){
            drawChartOverlays();
            animateAIDrawings(effectivePrompt).catch(err=>console.warn("ZENTRIX chart drawing animation failed",err));
          }else{
            drawChartOverlays();
            addMessage("assistant","CHART DRAWING","I couldn't draw a reliable structure on "+activeTf+": "+built.reason);
          }
        }else{drawChartOverlays();animateAIDrawings(effectivePrompt).catch(err=>console.warn("ZENTRIX chart drawing animation failed",err));}
      }
    }
    let aiText=String(data.analyst_response||"").trim();
    const confirmations=data.analysis?.confirmations||{};
    const dataGateFailed=data.data_quality!=="verified";
    const newsGateFailed=confirmations.news_calendar_fresh!==true||confirmations.high_impact_news_clear!==true;
    if(explicitTradeDecision&&(dataGateFailed||newsGateFailed)){
      data.ai_status="trade_gated";
    }else try{
      setThinkingStep("ai");
      setAnalysisStage(selectedAIModelName()+" is explaining the verified market structure…",true);
      const compactTimeframes=Object.fromEntries(Object.entries(data.analysis?.timeframes||{}).map(([k,v])=>{
        if(!v||typeof v!=="object")return [k,v];
        const {drawings:_omitDrawings,...rest}=v;
        return [k,rest];
      }));
      const promptEvidence={...data,analysis:{...(data.analysis||{}),timeframes:compactTimeframes}};
      const analystPrompt="You are ZENTRIX, a professional, chart-aware multi-methodology market analyst. The deterministic engine output is the factual evidence available to you, not a mandate to use ICT/SMC in every answer. Unless ICT/SMC was explicitly requested, the engine's top-level decision, grade and score describe only its separately reported ICT/SMC structural filter; they are not universal trade verdicts or confidence scores for other methods. Selected analysis approach: "+analysisMethod+". If the user explicitly requested a methodology, use that methodology; otherwise choose the most relevant approach from the supplied evidence and clearly state limitations. Never invent prices, candles, volume, order flow, news, indicators, entries, stops, targets or broker specifications. Separate broad market context from trade qualification. Use 1H for directional context, 4H/1D for broader context, 15M for setup, 5M for entry context and 1M for refinement when the question concerns intraday trading; do not force all timeframes into unrelated questions. Do not dump every calculated level. Mention only levels that materially affect the current narrative. BSL, SSL, equilibrium, premium/discount, FVG and order blocks are optional concepts: include them only when relevant to the request and supported by the data. A market analysis must explain trend/condition, what price is doing, key evidence, bullish and bearish scenarios, invalidation and what would change the view. If asked to draw important structure without naming a method, identify confirmed swing highs and lows and their HH/HL/LH/LL sequence from supplied OHLC; do not default to BSL/SSL, equilibrium, premium/discount or every ICT label. Chart annotations must be few, directly supported by candle timestamps and prices, and limited to the active chart timeframe. For general market analysis, do not force a BUY/SELL/NO TRADE verdict; explain market condition, evidence, scenarios and invalidation naturally. Only provide a trade qualification when the user explicitly asks for an entry, setup or trade decision. For an explicit ICT/SMC trade request, respect the deterministic ICT/SMC structural filter: never upgrade its NO_TRADE or INSUFFICIENT_DATA result; WATCH is only a candidate, never an entry instruction. For an adaptive or non-ICT methodology, the ICT/SMC filter is only one evidence family and is not a universal veto: assess the requested or best-fit method using the actual supplied indicators and OHLC evidence. Regardless of method, never describe an actionable candidate unless data_quality is verified, the news calendar is fresh, and the high-impact news window is clear. If those data/news gates fail, provide market context only and explicitly withhold a trade candidate. No broker-accurate lot size is available unless a verified broker specification is supplied. Use supplied technical_indicators when relevant; never invent indicator values. Never invent trade prices. Identify exact missing or stale timeframes. Always state the exact data source and quote basis when provider_symbol differs from symbol (e.g. BTCUSDT USDT spot proxy). Never output raw JSON or internal variable names.";
      const fullAnalysisPrompt=analystPrompt+"\n\nAUTHORITATIVE DETERMINISTIC ENGINE OUTPUT (JSON; use only these facts):\n"+JSON.stringify(promptEvidence);
      aiText=await askOpenRouter(fullAnalysisPrompt,symbol,partial=>{
        const body=wait.querySelector(".message-body");body.textContent=partial;$("chat-log").scrollTop=$("chat-log").scrollHeight;
      });
      data.ai_status="available";
    }catch(providerError){
      data.ai_status="openrouter_unavailable";
      console.warn("OpenRouter explanation failed; retaining deterministic engine explanation",providerError);
    }
    const engineVerdict=String(data.decision||"NO_TRADE").toUpperCase()==="WATCH"?"ICT/SMC FILTER — WATCH / POTENTIAL STRUCTURAL SETUP; NOT AN ENTRY INSTRUCTION.":String(data.decision||"NO_TRADE").toUpperCase()==="INSUFFICIENT_DATA"?"ICT/SMC FILTER — INSUFFICIENT DATA.":"ICT/SMC FILTER — NO STRUCTURAL CANDIDATE.";
    const methodGateMessage=dataGateFailed
      ?"NO ACTIONABLE TRADE — validated market data is not fully verified across the required timeframes."
      :newsGateFailed
        ?"NO ACTIONABLE TRADE — the economic calendar is not confirmed fresh and clear of high-impact events."
        :data.ai_status==="openrouter_unavailable"
          ?"AI METHOD REVIEW UNAVAILABLE — the selected model did not complete an assessment, so no actionable recommendation is available."
          :"METHOD-SPECIFIC REVIEW — the AI may assess the requested or best-fit method from supplied evidence. No broker-verified position size is available.";
    const responseText=aiText
      ? (marketMode
        ? (explicitTradeDecision
          ? (useStructuralTradeGate
            ? engineVerdict+"\n\n"+formatAnalystResponse(aiText,symbol,prompt)+"\n\nThe ICT/SMC structural filter applies because you explicitly requested ICT/SMC."
            : (dataGateFailed||newsGateFailed?methodGateMessage+"\n\n"+renderMarketEvidence(data):methodGateMessage+"\n\n"+formatAnalystResponse(aiText,symbol,prompt)))
          : formatAnalystResponse(aiText,symbol,prompt))
        : aiText)
      : (marketMode&&!explicitTradeDecision?renderMarketEvidence(data):useStructuralTradeGate?renderAnalysis(data):methodGateMessage+"\n\n"+renderMarketEvidence(data));
    wait.querySelector(".message-body").innerHTML=formatMessageHtml(responseText);
    if(marketMode&&data.ai_status==="openrouter_unavailable")wait.querySelector(".message-body").innerHTML+="<p class=\"message-note\">AI explanation service: "+esc(selectedAIModelName()+" is unavailable; deterministic chart analysis is shown.")+"</p>";
  }catch(err){wait.querySelector(".message-body").textContent=(marketMode?"NO TRADE — request failed safely: ":"The selected AI model could not respond: ")+(err.message||"Unknown error");}
  finally{
    if(voiceReplyPending){
      const spoken=wait.querySelector(".message-body")?.textContent?.trim();
      if(spoken&&"speechSynthesis" in window){window.speechSynthesis.cancel();const utterance=new SpeechSynthesisUtterance(spoken);utterance.lang="en-IN";window.speechSynthesis.speak(utterance);}
      voiceReplyPending=false;
    }
    aiDemoDrawings=[];drawChartOverlays();scheduleChatSave();busy=false;$("send-analysis").disabled=false;wait.classList.remove("is-loading");setThinkingStep(null);setAnalysisStage("Ready for the next request",false);
  }
}
$("chat-form").addEventListener("submit",e=>{e.preventDefault();const p=$("prompt").value.trim();if(!p)return;activeRecognition?.stop();$("prompt").value="";runAnalysis(p);});
$("prompt").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();$("chat-form").requestSubmit();}});

const calcDefaults={
 XAUUSD:{contract:100,pip:0.01,step:0.01,min:0.01,quote:"USD",note:"Gold · 100 oz standard-lot illustration"},
 XAGUSD:{contract:5000,pip:0.001,step:0.01,min:0.01,quote:"USD",note:"Silver · illustrative 5,000 oz contract"},
 EURUSD:{contract:100000,pip:0.0001,step:0.01,min:0.01,quote:"USD",note:"FX · 100,000 base units per standard lot"},
 GBPUSD:{contract:100000,pip:0.0001,step:0.01,min:0.01,quote:"USD",note:"FX · 100,000 base units per standard lot"},
 AUDUSD:{contract:100000,pip:0.0001,step:0.01,min:0.01,quote:"USD",note:"FX · 100,000 base units per standard lot"},
 NZDUSD:{contract:100000,pip:0.0001,step:0.01,min:0.01,quote:"USD",note:"FX · 100,000 base units per standard lot"},
 USDJPY:{contract:100000,pip:0.01,step:0.01,min:0.01,quote:"JPY",note:"USDJPY · pip value converted using latest chart price"},
 BTCUSD:{contract:1,pip:1,step:0.001,min:0.001,quote:"USD",note:"Crypto · illustrative 1-unit contract"},
 ETHUSD:{contract:1,pip:0.1,step:0.001,min:0.001,quote:"USD",note:"Crypto · illustrative 1-unit contract"}
};
const calcVal=id=>$("calc-"+id)?.value??"";
const calcNum=id=>Number(calcVal(id));
const fmt=(v,n=2)=>Number.isFinite(v)?v.toLocaleString("en-IN",{maximumFractionDigits:n}):"—";
function calcChartPrice(){if(zentrixVelaRequired&&(!zentrixVelaPreviewActive||!activeSnapshot||activeSnapshot.symbol!==selectedSymbol()||activeSnapshot.timeframe!==activeTf||activeChartProvider!==activeSnapshot.provider))return NaN;const v=Number(($("chart-price")?.textContent||"").replace(/,/g,""));return Number.isFinite(v)&&v>0?v:NaN;}
function calculatePosition(){
 const symbol=selectedSymbol(),spec=calcDefaults[symbol],balance=calcNum("balance"),riskPct=calcNum("risk"),distance=calcNum("stop-distance");
 $("calc-market-name").textContent=symbol;
 $("calc-market-spec").textContent=spec?spec.note+" · Illustrative only; not verified against your broker.":"No configured contract preset for this market.";
 $("calc-risk-amount").textContent=balance>0&&riskPct>0?"$"+fmt(balance*riskPct/100,2):"—";
 if(!spec||balance<=0||riskPct<=0||riskPct>5||distance<=0){
  $("calc-lots").textContent="—";$("calc-risk-actual").textContent="—";$("calc-pip-value").textContent="—";
  $("calc-lot-detail").textContent=!spec?"Lot calculation unavailable: contract specification not configured.":"Enter a valid stop distance and account balance.";
  return;
 }
 let conversion=1;
 if(spec.quote==="JPY"){const px=calcChartPrice();if(!Number.isFinite(px)){ $("calc-lots").textContent="—";$("calc-lot-detail").textContent="Waiting for a fresh USDJPY price for pip-value conversion.";return;}conversion=1/px;}
 const pipValue=spec.contract*spec.pip*conversion,cashRisk=balance*riskPct/100,rawLots=cashRisk/(distance*pipValue);
 const lots=Math.floor(rawLots/spec.step+1e-9)*spec.step,rounded=Number(lots.toFixed(6)),actual=rounded*distance*pipValue;
 $("calc-lots").textContent=rounded>=spec.min?fmt(rounded,3):"NO VALID LOT";
 $("calc-risk-actual").textContent="$"+fmt(actual,2);$("calc-pip-value").textContent="$"+fmt(pipValue,4);
 $("calc-lot-detail").textContent=rounded>=spec.min?"Illustrative estimate only · assumed risk "+fmt(riskPct,2)+"% · "+fmt(rounded*spec.contract,2)+" assumed units/contracts. No broker is connected; do not use this as a live order size.":"Illustrative size is below the assumed minimum lot of "+spec.min+" lot. Broker settings are not verified.";
}
const calcProfileKey="zentrix_calc_profile_v1";
try{
 const saved=JSON.parse(localStorage.getItem(calcProfileKey)||"{}");
 if(Number.isFinite(Number(saved.balance))&&Number(saved.balance)>0)$("calc-balance").value=String(saved.balance);
 if(Number.isFinite(Number(saved.risk))&&Number(saved.risk)>0&&Number(saved.risk)<=5)$("calc-risk").value=String(saved.risk);
}catch(_){}
function saveCalcProfile(){
 try{localStorage.setItem(calcProfileKey,JSON.stringify({balance:calcNum("balance"),risk:calcNum("risk")}));}catch(_){}
}
["balance","risk"].forEach(id=>$("calc-"+id)?.addEventListener("input",()=>{saveCalcProfile();calculatePosition();}));
$("calc-stop-distance")?.addEventListener("input",calculatePosition);
$("symbol").addEventListener("change",calculatePosition);
calculatePosition();
document.querySelectorAll("[data-draw-tool]").forEach(b=>b.addEventListener("click",()=>setDrawingTool(b.dataset.drawTool)));
setDrawingTool("pan");
$("drawing-undo")?.addEventListener("click",undoUserDrawing);$("drawing-redo")?.addEventListener("click",redoUserDrawing);$("drawing-clear")?.addEventListener("click",clearUserDrawings);loadUserDrawings();

supabase.auth.onAuthStateChange((_event,session)=>{if(session&&!currentSession)showWorkspace(session);else if(!session&&currentSession){currentSession=null;activeConversationId=null;chatConversations=[];if(chatSaveTimer){clearTimeout(chatSaveTimer);chatSaveTimer=null;}showAuth();}});
let savedRouterModel=null,modelPickerV3=false;try{savedRouterModel=localStorage.getItem("zentrix_openrouter_model");modelPickerV3=localStorage.getItem("zentrix_model_picker_v3")==="1";}catch(_){}
if(!modelPickerV3){
 if(!Object.prototype.hasOwnProperty.call(ZENTRIX_AI_MODELS,savedRouterModel)) savedRouterModel=ZENTRIX_DEFAULT_AI_MODEL;
 try{localStorage.setItem("zentrix_openrouter_model",savedRouterModel);localStorage.setItem("zentrix_model_picker_v3","1");}catch(_){}
}
const aiChoice=$("ai-choice");
if(aiChoice){
 const initialModel=Object.prototype.hasOwnProperty.call(ZENTRIX_AI_MODELS,savedRouterModel)?savedRouterModel:ZENTRIX_DEFAULT_AI_MODEL;
 const initialChoice="openrouter|"+initialModel;
 if([...aiChoice.options].some(o=>o.value===initialChoice))aiChoice.value=initialChoice;
 aiChoice.addEventListener("change",()=>{
  const choice=selectedAIChoice();
  try{localStorage.setItem("zentrix_openrouter_model",choice.model);}catch(_){}
  syncAIProviderUI();setAnalysisStage(selectedAIModelName()+" selected",false);
 });
}
syncAIProviderUI();

const {data:{session}}=await supabase.auth.getSession();if(session)showWorkspace(session);else showAuth();

// Suggested prompts are shortcuts into the same verified analysis workflow.
document.querySelectorAll("[data-prompt]").forEach(button=>button.addEventListener("click",()=>{ $("prompt").value=button.dataset.prompt.replaceAll("{symbol}",selectedSymbol()); $("chat-form").requestSubmit(); }));

// Voice input is browser-native; provider credentials remain on the server.
const setMicLabel=(text)=>{const span=$("mic")?.querySelector("span");if(span)span.textContent=text;};
$("mic")?.addEventListener("click",()=>{
  const SpeechRecognition=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!SpeechRecognition){addMessage("assistant","VOICE","Voice input is not supported in this browser. You can still type your question.");return;}
  if(activeRecognition){activeRecognition.stop();return;}
  const recognition=new SpeechRecognition();activeRecognition=recognition;recognition.lang="en-IN";recognition.interimResults=false;recognition.maxAlternatives=1;
  $("mic").classList.add("listening");setMicLabel("Listening…");setAnalysisStage("Listening for your question…",true);
  recognition.onresult=event=>{
    const transcript=String(event.results?.[0]?.[0]?.transcript||"").trim();
    if(busy){addMessage("assistant","VOICE","The analyst is already working. Please send your voice question again when it is ready.");return;}
    if(!transcript){addMessage("assistant","VOICE","I did not catch that. Please try again.");return;}
    $("prompt").value=transcript;voiceReplyPending=true;$("chat-form").requestSubmit();
  };
  recognition.onerror=()=>{voiceReplyPending=false;addMessage("assistant","VOICE","I couldn't hear that. Check microphone permission and try again.");};
  recognition.onend=()=>{activeRecognition=null;$("mic").classList.remove("listening");setMicLabel("Voice");if(!busy)setAnalysisStage("Ready for the next request",false);};
  try{recognition.start();}catch(_){activeRecognition=null;$("mic").classList.remove("listening");setMicLabel("Voice");addMessage("assistant","VOICE","Microphone could not start. Check browser permission.");}
});
$("speak-last")?.addEventListener("click",()=>{
  if(!("speechSynthesis" in window)){addMessage("assistant","VOICE","Speech playback is not supported in this browser.");return;}
  const answers=[...document.querySelectorAll(".chat-message.assistant .message-body")];const answer=answers.at(-1)?.textContent?.trim();
  if(!answer){addMessage("assistant","VOICE","There is no answer to read yet.");return;}
  window.speechSynthesis.cancel();const utterance=new SpeechSynthesisUtterance(answer);utterance.lang="en-IN";window.speechSynthesis.speak(utterance);
});

// =========================================================================
// Signal & Setup Lifecycle Tracker (persisted locally; never places orders)
// =========================================================================
const JOURNAL_KEY="zentrix_analysis_journal_v1";
function readJournal(){try{const rows=JSON.parse(localStorage.getItem(JOURNAL_KEY)||"[]");return Array.isArray(rows)?rows:[];}catch(_){return[];}}
function writeJournal(rows){try{localStorage.setItem(JOURNAL_KEY,JSON.stringify(rows));}catch(_){addMessage("assistant","JOURNAL","Could not save locally. Your browser storage may be full or unavailable.");}}
function journalDecision(item){return String(item?.decision||item?.status||item?.analysis?.decision||"POTENTIAL").toUpperCase();}
function updateMonitorBanner(liveFresh){
 const pill=$("setup-monitor-pill"),note=$("setup-monitor-note");
 if(!pill)return;
 if(liveFresh){
  pill.textContent="MONITOR: LIVE FEED";pill.className="pill good";
  if(note)note.textContent="Active setups for the open symbol are checked against fresh market candles. Manual execution only — no orders are placed.";
 }else{
  pill.textContent="MONITOR: PAUSED (STALE/IDLE)";pill.className="pill warn";
  if(note)note.textContent="Underlying feed is not streaming fresh candles right now. Setups are saved safely but are NOT claimed to be live-monitored.";
 }
}
function evaluateTrackedSetups(symbol,candle,feedFresh){
 updateMonitorBanner(feedFresh);
 const rows=readJournal();if(!rows.length)return;
 let mutated=false;
 const next=rows.map(item=>{
  if(!item?.entry_mid||item.symbol!==symbol)return item;
  const res=evaluateSetupAgainstCandle(item,candle,{feedFresh});
  if(res.changed)mutated=true;
  return res.setup;
 });
 if(mutated){writeJournal(next);renderJournal();}
}
function renderJournal(){
 const all=readJournal(),list=$("journal-list");if(!list)return;
 $("journal-count").textContent=all.length+" SAVED";
 $("journal-save").disabled=!latestAnalysis?.symbol&&!localMtfAnalysis?.symbol;
 const closedSet=new Set(["invalidated","target_reached","stop_loss_reached","expired","completed"]);
 const rows=all.filter(item=>{
  const st=item.status||"potential";
  if(setupFilter==="open")return !closedSet.has(st);
  if(setupFilter==="closed")return closedSet.has(st);
  return true;
 });
 list.innerHTML="";
 if(!rows.length){
  list.innerHTML="<p class='muted-copy'>"+(all.length?"No setups match this filter.":"No saved setups yet. Run an analysis or click ✦ Scan Chart, then save it here.")+"</p>";
  return;
 }
 rows.forEach(item=>{
  const card=document.createElement("article");card.className="journal-item";
  const st=item.status||"potential",meta=SETUP_STATUS_META[st]||{label:journalDecision(item),tone:"muted"};
  const head=document.createElement("div");head.className="journal-item-head";
  const title=document.createElement("strong");
  title.textContent=`${item.symbol||"—"} · ${(item.timeframe||"").toUpperCase()} · ${String(item.direction||journalDecision(item)).toUpperCase()}`;
  const badge=document.createElement("span");badge.className="pill "+meta.tone;badge.textContent=meta.label.toUpperCase();
  head.append(title,badge);
  const metaRow=document.createElement("div");metaRow.className="setup-meta-row";
  const savedTime=document.createElement("small");
  savedTime.textContent=new Date(item.created_at||item.saved_at||Date.now()).toLocaleString("en-IN",{dateStyle:"medium",timeStyle:"short"});
  const monBadge=document.createElement("span");
  monBadge.className="mc-badge "+(item.monitoring_state==="live_monitored"?"good":"muted");
  monBadge.textContent=item.monitoring_state==="live_monitored"?"LIVE CHECK":"MANUAL";
  metaRow.append(savedTime,monBadge);
  if(item.grade){const gb=document.createElement("span");gb.className="mc-badge muted";gb.textContent="GRADE "+item.grade+(item.score!=null?" · "+item.score:"");metaRow.append(gb);}
  if(item.risk_reward){const rr=document.createElement("span");rr.className="mc-badge good";rr.textContent="R:R 1:"+item.risk_reward;metaRow.append(rr);}
  card.append(head,metaRow);
  if(Number.isFinite(Number(item.entry_mid))){
   const lv=document.createElement("div");lv.className="setup-levels";
   const tp1=item.targets?.[0]?.price;
   lv.innerHTML=`<span>ENTRY<b>${esc(formatPrice(item.entry_mid))}</b></span><span>SL<b>${esc(formatPrice(item.stop_loss))}</b></span><span>TP1<b>${esc(formatPrice(tp1))}</b></span>`;
   card.append(lv);
  }
  const desc=document.createElement("p");
  desc.textContent=item.summary||"Analysis snapshot saved; reopen the related chat for full reasoning.";
  card.append(desc);
  const actions=document.createElement("div");actions.className="setup-card-actions";
  const plotObj=setupToChartDrawing(item);
  if(plotObj){
   const plotBtn=document.createElement("button");plotBtn.type="button";plotBtn.className="button secondary";plotBtn.textContent="Plot on chart";
   plotBtn.addEventListener("click",()=>{
    plottedSetupDrawings=[plotObj];
    overlaysEnabled=true;
    if($("symbol").value!==item.symbol){$("symbol").value=item.symbol;}
    if(item.timeframe&&activeTf!==item.timeframe){activeTf=item.timeframe;document.querySelectorAll("#timeframes button").forEach(x=>x.classList.toggle("active",x.dataset.tf===activeTf));}
    drawChartOverlays();
    setAnalysisStage("Plotted setup "+item.symbol+" "+item.timeframe+" on chart",false);
   });
   actions.append(plotBtn);
  }
  if(!closedSet.has(st)&&item.entry_mid){
   const confirmBtn=document.createElement("button");confirmBtn.type="button";confirmBtn.className="button secondary";
   confirmBtn.textContent=st==="confirmed"?"Mark active":"Mark confirmed";
   confirmBtn.addEventListener("click",()=>{
    const nextStatus=st==="confirmed"?"active":"confirmed";
    writeJournal(readJournal().map(r=>r.id===item.id?transitionSetup(r,nextStatus,"Updated manually by trader."):r));
    renderJournal();
   });
   const doneBtn=document.createElement("button");doneBtn.type="button";doneBtn.className="button secondary";doneBtn.textContent="Complete";
   doneBtn.addEventListener("click",()=>{
    writeJournal(readJournal().map(r=>r.id===item.id?transitionSetup(r,"completed","Completed manually by trader."):r));
    renderJournal();
   });
   actions.append(confirmBtn,doneBtn);
  }
  const remove=document.createElement("button");remove.type="button";remove.className="button danger journal-remove";remove.textContent="Remove";
  remove.addEventListener("click",()=>{
   plottedSetupDrawings=plottedSetupDrawings.filter(d=>d.id!==`setup-plot-${item.id}`);
   writeJournal(readJournal().filter(row=>row.id!==item.id));renderJournal();drawChartOverlays();
  });
  actions.append(remove);card.append(actions);list.appendChild(card);
 });
}
$("journal-save")?.addEventListener("click",()=>{
 const src=localMtfAnalysis?.symbol===selectedSymbol()?localMtfAnalysis:null;
 const srv=latestAnalysis?.symbol===selectedSymbol()?latestAnalysis:null;
 if(!src&&!srv)return;
 const cand=src?.setup_candidate||null;
 const summary=[...document.querySelectorAll("#chat-log .chat-message.assistant .message-body")].at(-1)?.textContent?.trim().slice(0,500)||src?.market_condition?.label||"Analysis snapshot saved.";
 let rec;
 if(cand){
  rec=createSetupRecord({
   symbol:src.symbol,timeframe:cand.timeframe,direction:cand.direction,
   entryZone:cand.entryZone,stopLoss:cand.stopLoss,targets:cand.targets,
   riskReward:cand.riskReward,status:cand.status,
   confirmationConditions:cand.confirmationConditions,
   invalidationConditions:cand.invalidationConditions,
   summary,grade:src.grade,score:src.score,dataQuality:src.data_quality,
   snapshot:{bias:src.market_bias,condition:src.market_condition?.label,confidence:src.confidence},
  });
 }else{
  rec={
   id:crypto.randomUUID(),saved_at:new Date().toISOString(),created_at:new Date().toISOString(),
   symbol:srv?.symbol||src?.symbol||selectedSymbol(),timeframe:activeTf,
   direction:src?.market_bias||"neutral",status:"completed",monitoring_state:"manual_review",
   decision:srv?.decision||src?.decision||"NO_TRADE",
   grade:srv?.grade||src?.grade||null,score:srv?.score??src?.score??null,
   data_quality:srv?.data_quality||src?.data_quality||null,summary,
  };
 }
 const {list,duplicate}=addSetupDeduplicated(readJournal(),rec);
 if(duplicate){setAnalysisStage("Matching open setup already exists (deduplicated)",false);return;}
 writeJournal(list);renderJournal();
 setAnalysisStage(cand?"Setup saved to lifecycle tracker ("+cand.direction.toUpperCase()+" 1:"+cand.riskReward+")":"Analysis snapshot saved to journal",false);
});
$("journal-clear")?.addEventListener("click",()=>{if(!readJournal().length)return;if(!confirm("Delete all saved setups and journal entries from this device?"))return;plottedSetupDrawings=[];writeJournal([]);renderJournal();drawChartOverlays();});
$("journal-export")?.addEventListener("click",()=>{const rows=readJournal();if(!rows.length){setAnalysisStage("Journal is empty; save an analysis first",false);return;}const fields=["created_at","symbol","timeframe","direction","status","entry_mid","stop_loss","risk_reward","grade","score","summary"];const quote=v=>'"'+String(v??"").replace(/"/g,'""')+'"';const csv=[fields.join(","),...rows.map(row=>fields.map(key=>quote(row[key]??row.saved_at)).join(","))].join("\n");const url=URL.createObjectURL(new Blob([csv],{type:"text/csv;charset=utf-8"}));const link=document.createElement("a");link.href=url;link.download="zentrix-setup-tracker.csv";link.click();URL.revokeObjectURL(url);});
document.querySelectorAll("[data-setup-filter]").forEach(btn=>btn.addEventListener("click",()=>{
 setupFilter=btn.dataset.setupFilter||"all";
 document.querySelectorAll("[data-setup-filter]").forEach(b=>b.classList.toggle("active",b===btn));
 renderJournal();
}));
renderJournal();

// =========================================================================
// v2 Controls: Four-Chart Layout, AI Layer Strip, MTF Matrix, Cursor Pin
// =========================================================================
function initMultiChart(){
 if(multiChart)return multiChart;
 const grid=$("multi-chart-grid");if(!grid)return null;
 multiChart=createMultiChartManager({
  container:grid,
  supabase,
  getSymbolOptions:()=>[...$("symbol").options].map(o=>({value:o.value,label:o.textContent})),
  getInitialSymbol:selectedSymbol,
  getEnabledLayers:()=>enabledLayers,
  onActiveChange:snap=>{
   if(!snap)return;
   updateAIContextPill();
   const saveBtn=$("journal-save");if(saveBtn&&snap.analysis)saveBtn.disabled=false;
  },
  onCursorUpdate:c=>{
   const hud=$("cursor-readout");
   if(c&&hud&&!pinnedCursor){
    hud.textContent=`[Panel ${(multiChart?.getActiveSnapshot()?.panelIndex??0)+1} · ${c.symbol} ${c.timeframe}] Cursor ${formatPrice(c.price)}${c.time?" · "+kolkataDate(c.time,true)+" IST":""}`;
   }
   updateAIContextPill();
  },
  onFocusSingle:({symbol,timeframe})=>{
   switchLayout("single");
   if($("symbol").value!==symbol)$("symbol").value=symbol;
   activeTf=timeframe;
   document.querySelectorAll("#timeframes button").forEach(b=>b.classList.toggle("active",b.dataset.tf===activeTf));
   loadUserDrawings();loadChart();
  },
 });
 return multiChart;
}
function switchLayout(mode){
 const isQuad=mode==="quad";
 $("layout-single")?.classList.toggle("active",!isQuad);
 $("layout-quad")?.classList.toggle("active",isQuad);
 $("mc-controls")?.classList.toggle("hidden",!isQuad);
 $("chart")?.classList.toggle("hidden",isQuad);
 $("multi-chart-grid")?.classList.toggle("hidden",!isQuad);
 if(isQuad){
  const mc=initMultiChart();
  mc?.setSyncSymbol($("mc-sync-symbol")?.checked!==false);
  mc?.setSyncCrosshair($("mc-sync-crosshair")?.checked!==false);
  mc?.show(selectedSymbol());
 }else{
  multiChart?.hide();
  if(chart&&$("chart")?.clientWidth>10){chart.applyOptions({width:$("chart").clientWidth,height:$("chart").clientHeight});drawChartOverlays();}
 }
 updateAIContextPill();
}
$("layout-single")?.addEventListener("click",()=>switchLayout("single"));
$("layout-quad")?.addEventListener("click",()=>switchLayout("quad"));
$("mc-sync-symbol")?.addEventListener("change",e=>multiChart?.setSyncSymbol(e.target.checked));
$("mc-sync-crosshair")?.addEventListener("change",e=>multiChart?.setSyncCrosshair(e.target.checked));

// AI Overlay Layer Controls
$("ai-layers-toggle")?.addEventListener("click",()=>{
 overlaysEnabled=!overlaysEnabled;
 const btn=$("ai-layers-toggle");
 if(btn){btn.textContent=overlaysEnabled?"ON":"OFF";btn.classList.toggle("active",overlaysEnabled);}
 drawChartOverlays();multiChart?.setOverlaysVisible(overlaysEnabled);
});
document.querySelectorAll("[data-ai-layer]").forEach(btn=>btn.addEventListener("click",()=>{
 const key=btn.dataset.aiLayer;if(!key)return;
 if(enabledLayers.has(key))enabledLayers.delete(key);else enabledLayers.add(key);
 btn.classList.toggle("active",enabledLayers.has(key));
 drawChartOverlays();multiChart?.redrawOverlays();
}));
$("ai-scan-chart")?.addEventListener("click",()=>{
 if(multiChart?.isActive()){
  const snap=multiChart.getActiveSnapshot();
  if(snap?.bars?.length>=15){
   const res=analyzeMultiTimeframe(snap.symbol,{[snap.timeframe]:snap.bars},{activeTimeframe:snap.timeframe,skipFreshness:false});
   addMessage("assistant","ZENTRIX · ENGINE",res.narrative);
   overlaysEnabled=true;multiChart.setOverlaysVisible(true);
  }else setAnalysisStage("Active panel needs at least 15 candles to scan",false);
  return;
 }
 if(!runLocalAnalysisForActiveChart(true))setAnalysisStage("Load at least 15 chart candles to run instant scan",false);
});
$("ai-layers-clear")?.addEventListener("click",()=>{
 // Strictly preserves userDrawings!
 aiStructureDrawings=[];aiActionDrawings=[];aiOverlaySelection=[];plottedSetupDrawings=[];overlaysEnabled=false;
 const btn=$("ai-layers-toggle");if(btn){btn.textContent="OFF";btn.classList.remove("active");}
 drawChartOverlays();multiChart?.setOverlaysVisible(false);scheduleChatSave();
 setAnalysisStage("AI overlays & AI setups cleared · your manual drawings are preserved",false);
});

// MTF Matrix quick switcher
$("mtf-matrix")?.addEventListener("click",e=>{
 const btn=e.target.closest("button[data-mtf]");if(!btn)return;
 const tf=btn.dataset.mtf;if(!tf)return;
 const tfBtn=document.querySelector(`#timeframes button[data-tf="${tf}"]`);
 if(tfBtn)tfBtn.click();
});

// Pin / Ask Cursor Intelligence
$("cursor-pin-btn")?.addEventListener("click",()=>{
 const hud=$("cursor-hud"),pinBtn=$("cursor-pin-btn"),askBtn=$("cursor-ask-btn"),readout=$("cursor-readout");
 if(pinnedCursor){
  pinnedCursor=null;
  hud?.classList.remove("is-pinned");
  if(pinBtn)pinBtn.textContent="Pin cursor";
  askBtn?.classList.add("hidden");
  if(readout)readout.textContent="Cursor unpinned. Hover chart for live price & OHLC.";
  updateAIContextPill();
  return;
 }
 const candidate=cursorState||(currentBars.length?{symbol:selectedSymbol(),timeframe:activeTf,price:currentBars.at(-1).close,time:currentBars.at(-1).time,candle:currentBars.at(-1)}:null);
 if(!candidate){setAnalysisStage("Load chart data before pinning a cursor level",false);return;}
 pinnedCursor={...candidate};
 hud?.classList.add("is-pinned");
 if(pinBtn)pinBtn.textContent="Unpin";
 askBtn?.classList.remove("hidden");
 if(readout)readout.textContent=`PINNED · ${candidate.symbol} ${candidate.timeframe.toUpperCase()} · ${formatPrice(candidate.price)}${candidate.time?" · "+kolkataDate(candidate.time,true)+" IST":""}`;
 updateAIContextPill();
});
$("cursor-ask-btn")?.addEventListener("click",()=>{
 if(!pinnedCursor)return;
 $("prompt").value=`What market structure, liquidity, order block, or FVG sits near my pinned cursor level of ${formatPrice(pinnedCursor.price)} on ${pinnedCursor.symbol} ${pinnedCursor.timeframe.toUpperCase()}? Explain if it is a meaningful support, resistance, or trap.`;
 $("chat-form").requestSubmit();
});
updateAIContextPill();

 
// Universal glass reflection feedback for pointer and keyboard activation.
// Delegated handling includes buttons created dynamically after initial render.
function triggerGlassReflection(target){
 const button=target?.closest?.("button:not(:disabled),input[type='button']:not(:disabled),input[type='submit']:not(:disabled),[role='button']:not([aria-disabled='true'])");
 if(!button||button.closest("[data-no-glass-reflection]"))return;
 button.classList.add("zt-glass-tap-target");
 button.querySelector(":scope > .zt-tap-reflection")?.remove();
 const sweep=document.createElement("span");
 sweep.className="zt-tap-reflection";
 sweep.setAttribute("aria-hidden","true");
 sweep.addEventListener("animationend",()=>sweep.remove(),{once:true});
 button.append(sweep);
}
document.addEventListener("pointerdown",event=>triggerGlassReflection(event.target),true);
document.addEventListener("keydown",event=>{
 if(event.key!=="Enter"&&event.key!==" ")return;
 if(event.repeat)return;
 triggerGlassReflection(event.target);
},true);


// Experimental Vela preview: the original Lightweight Charts instance and all
// ZENTRIX analysis/drawing state remain mounted for instant rollback. AI-owned
// drawings and the chart context cursor/viewport are bridged into Vela; the AI
// cursor is currently an external crosshair, not the full animated legacy cursor.









function zentrixVelaChart() { return zentrixVelaPreview?.chart || null; }
function zentrixVelaDrawingRecords() {
  const symbol = selectedSymbol();
  const records = [
    ...(overlaysEnabled ? currentTimeframeDrawings() : []),
    ...userDrawings,
    ...aiStructureDrawings,
    ...plottedSetupDrawings.filter(d => !d.timeframe || d.timeframe === activeTf),
  ];
  const unique = new Map();
  for (const d of records) {
    if (!d || !d.id) continue;
    if (d.symbol && d.symbol !== symbol) continue;
    if (d.timeframe && d.timeframe !== activeTf) continue;
    unique.set(String(d.id), d);
  }
  return [...unique.values()];
}
function zentrixVelaNormalizeDrawing(d) {
  const points = Array.isArray(d.points) ? d.points : [];
  const asAnchor = p => ({time:Number(p.time) * 1000, price:Number(p.price)});
  const valid = p => Number.isFinite(Number(p?.time)) && Number.isFinite(Number(p?.price));
  let type = null, anchors = [];
  if (d.type === "horizontal" || d.type === "liquidity") {
    const p = points[0] || {time:d.startTime,price:d.price};
    if (!valid(p)) return null;
    type = "hline"; anchors = [asAnchor(p)];
  } else if (d.type === "trendline" || d.type === "arrow") {
    if (points.length < 2 || !valid(points[0]) || !valid(points[1])) return null;
    type = d.type === "arrow" ? "arrow" : "trendline";
    anchors = points.slice(0,2).map(asAnchor);
  } else if (d.type === "zone" || d.type === "fvg" || d.type === "order_block" ||
             d.type === "liquidity_zone" || d.type === "sr_zone" ||
             d.type === "premium_zone" || d.type === "discount_zone") {
    const a = points[0] || {time:d.startTime,price:d.priceHigh};
    const b = points[1] || {time:d.endTime,price:d.priceLow};
    const startTime = Number(d.startTime ?? a?.time);
    const endTime = Number(d.endTime ?? b?.time);
    const high = Number(d.priceHigh ?? a?.price);
    const low = Number(d.priceLow ?? b?.price);
    if (![startTime,endTime,high,low].every(Number.isFinite)) return null;
    type = "box";
    anchors = [{time:startTime*1000,price:high},{time:endTime*1000,price:low}];
  } else if (d.type === "text" || d.type === "event") {
    const p = points[0] || {time:d.time,price:d.price};
    if (!valid(p)) return null;
    type = "text"; anchors = [asAnchor(p)];
  } else return null;
  if (anchors.some(a => !Number.isFinite(a.time) || !Number.isFinite(a.price))) return null;
  const color = String(d.color || (d.direction === "sell" ? "#ef4444" : "#22c55e"));
  const label = String(d.label || d.event || d.text || d.type || "ZENTRIX").slice(0,80);
  const style = {lineColor:color, fillColor:color, lineWidth:1.5, fillOpacity:0.13};
  return {type, init:{paneId:"price",anchors,style,...(type==="text"?{text:label}:{}),...(type!=="text"&&label?{label}:{})}};
}
function syncZentrixDrawingsToVela() {
  const chart = zentrixVelaChart();
  if (!zentrixVelaPreviewActive || !chart?.drawings?.supported) return {ok:false,reason:"Vela drawing renderer is not ready."};
  const desired = new Map();
  for (const d of zentrixVelaDrawingRecords()) {
    const mapped = zentrixVelaNormalizeDrawing(d);
    if (mapped) desired.set("zentrix:"+String(d.id),mapped);
  }
  let added=0,updated=0,removed=0,skipped=0;
  for (const [id,mapped] of desired) {
    const velaId = zentrixVelaDrawingIds.get(id);
    const existing = velaId ? chart.drawings.all().find(d => d.id === velaId) : null;
    if (existing) {
      chart.drawings.update(velaId,{anchors:mapped.init.anchors,style:mapped.init.style,
        ...(mapped.init.text!==undefined?{text:mapped.init.text}:{label:mapped.init.label||""})});
      updated++;
    } else {
      const created = chart.drawings.add(mapped.type,mapped.init);
      if (created) { zentrixVelaDrawingIds.set(id,created.id); added++; } else skipped++;
    }
  }
  for (const [sourceId,velaId] of [...zentrixVelaDrawingIds.entries()]) {
    if (!desired.has(sourceId)) {
      chart.drawings.remove(velaId);
      zentrixVelaDrawingIds.delete(sourceId);
      removed++;
    }
  }
  return {ok:true,added,updated,removed,skipped};
}
function scheduleZentrixVelaDrawingSync() {
  if (!zentrixVelaPreviewActive || zentrixVelaSyncQueued) return;
  zentrixVelaSyncQueued = true;
  requestAnimationFrame(() => {
    zentrixVelaSyncQueued = false;
    const result = syncZentrixDrawingsToVela();
    if (result.ok && result.skipped) console.warn("[ZENTRIX Vela drawing bridge] Unsupported drawing records:",result.skipped);
  });
}
function connectZentrixVelaContextBridge() {
  const chart = zentrixVelaChart();
  if (!chart) return;
  zentrixVelaCrosshairOff?.();
  zentrixVelaViewportOff?.();
  zentrixVelaCrosshairOff = chart.renderer?.onCrosshairMove?.(point => {
    if (!point || point.time == null || point.price == null || point.paneKind === "study") {
      zentrixVelaCursorState = null; return;
    }
    zentrixVelaCursorState = {symbol:selectedSymbol(),timeframe:activeTf,
      time:Number(point.time)/1000,price:Number(point.price),
      candle:point.ohlc?{open:Number(point.ohlc.open),high:Number(point.ohlc.high),low:Number(point.ohlc.low),close:Number(point.ohlc.close)}:null};
  }) || null;
  zentrixVelaViewportOff = chart.on?.("viewport:changed",range => {
    zentrixVelaViewportState = range ? {from:Number(range.from)/1000,to:Number(range.to)/1000} : null;
  }) || null;
  const range=chart.getVisibleRange?.();
  zentrixVelaViewportState=range?{from:Number(range.from)/1000,to:Number(range.to)/1000}:null;
}
function moveZentrixAICrosshair(anchor,label="ZENTRIX AI") {
  const chart=zentrixVelaChart();
  if (!zentrixVelaPreviewActive || !chart?.renderer?.setExternalCrosshair) return false;
  const time=Number(anchor?.time),price=Number(anchor?.price);
  if (!Number.isFinite(time)||!Number.isFinite(price)) return false;
  chart.renderer.setExternalCrosshair(time*1000,price);
  const status=$("vela-preview-status");
  if(status) status.textContent=label+" · "+selectedSymbol()+" · "+activeTf+" · Vela AI crosshair";
  return true;
}
let zentrixVelaMarketChangeGeneration = 0;
function setZentrixVelaPreviewControls(disabled) {
  // Keep market and timeframe selectors usable; they are bridged to Vela.
  const selectors = ["#chart-refresh", ".drawing-toolbar button", "#ai-scan-chart", ".ai-layer-strip button"];
  for (const selector of selectors) document.querySelectorAll(selector).forEach(control => { control.disabled = disabled; });
}
async function fetchZentrixProviderHistory(provider,symbol,timeframe,limit=350) {
  if(provider==="BiQuote"){
    const result=await fetchBiQuoteCandles(symbol,timeframe,limit);
    if(!result?.ok)throw new Error(result?.error||"BiQuote returned no validated candles.");
    return {...result,provider:"BiQuote",providerSymbol:result.providerSymbol||resolveBiQuoteSymbol(symbol)?.symbol,quoteBasis:result.quoteBasis||resolveBiQuoteSymbol(symbol)?.quoteBasis};
  }
  if(provider==="Binance"){
    const result=await fetchBinanceCandles(symbol,timeframe,limit);
    if(!result?.ok)throw new Error(result?.error||"Binance returned no validated candles.");
    const route=resolveProviderRoute(symbol);
    return {...result,provider:"Binance",providerSymbol:result.providerSymbol||route?.providerSymbols?.binance,quoteBasis:result.quoteBasis||route?.quoteBasis||"Binance public spot reference"};
  }
  if(provider!=="SiftingIO")throw new Error("Unsupported ZENTRIX provider: "+provider);
  const query=()=>supabase.from("market_data")
    .select("observed_at,open_price,high_price,low_price,close_price,last_price,quality_status,is_delayed,received_at,raw_metadata")
    .eq("instrument_symbol",symbol).eq("timeframe",timeframe)
    .filter("raw_metadata->>provider_name","eq","SiftingIO")
    .order("observed_at",{ascending:false}).limit(limit);
  let {data,error}=await query();
  if(error)throw new Error("SiftingIO history query failed: "+error.message);
  let validated=validateClosedCandles(data||[],timeframe);
  if(!validated.bars.length){
    const sync=await supabase.functions.invoke("zentrix-price-sync",{body:{symbol,timeframe,force_provider:"SiftingIO"}});
    if(sync.error||sync.data?.ok!==true)throw new Error(sync.error?.message||sync.data?.error||"SiftingIO sync did not confirm success.");
    const retry=await query();
    if(retry.error)throw new Error("SiftingIO history retry failed: "+retry.error.message);
    data=retry.data||[];
    validated=validateClosedCandles(data,timeframe);
  }
  if(!validated.bars.length)throw new Error("SiftingIO returned no validated "+symbol+" "+timeframe+" candles.");
  const route=resolveProviderRoute(symbol);
  return {ok:true,provider:"SiftingIO",providerSymbol:route?.providerSymbols?.siftingio||symbol,quoteBasis:route?.quoteBasis||"SiftingIO aggregated reference",closedCandles:validated.bars,formingCandle:null,rejected:validated.rejected.length,duplicatesRemoved:validated.duplicatesRemoved};
}
function resolveZentrixVelaProviderCandidates(symbol) {
  const route=resolveProviderRoute(symbol);
  if(!route||(route.unsupported&&!(route.fallbackProvider==="BiQuote"&&route.fallbackBiQuoteSymbol)))return [];
  const candidates=[];
  const add=(provider,providerSymbol,role)=>{
    if(!provider||!providerSymbol)return;
    const key=String(provider).toLowerCase();
    if(!candidates.some(x=>x.key===key))candidates.push({key,provider,providerSymbol,role});
  };
  const primary=route.primaryProvider;
  if(primary==="SiftingIO")add("SiftingIO",route.providerSymbols?.siftingio||symbol,"primary");
  else if(primary==="Binance")add("Binance",route.providerSymbols?.binance,"primary");
  else if(primary==="BiQuote")add("BiQuote",route.providerSymbols?.biquote||route.biQuoteSymbol||resolveBiQuoteSymbol(symbol)?.symbol,"primary");
  const fallback=route.fallbackProvider;
  if(fallback==="BiQuote"){
    const bi=resolveBiQuoteSymbol(symbol);
    add("BiQuote",route.fallbackBiQuoteSymbol||route.providerSymbols?.biquote||bi?.symbol,"explicit fallback");
  }else if(fallback==="SiftingIO")add("SiftingIO",route.providerSymbols?.siftingio||symbol,"explicit fallback");
  else if(fallback==="Binance")add("Binance",route.providerSymbols?.binance,"explicit fallback");
  return candidates;
}
function createZentrixVelaProviders() {
  const symbolsByProvider={siftingio:new Map(),biquote:new Map(),binance:new Map()};
  for(const option of [...document.querySelectorAll("#symbol option")]){
    const internal=String(option.value||"").toUpperCase();
    if(!internal)continue;
    for(const candidate of resolveZentrixVelaProviderCandidates(internal)){
      symbolsByProvider[candidate.key].set(candidate.providerSymbol,{internal,providerSymbol:candidate.providerSymbol,role:candidate.role});
    }
  }
  const intervalMap={"1":"1m","5":"5m","15":"15m","30":"30m","30m":"30m","60":"1h","240":"4h","D":"1d","1D":"1d","1m":"1m","5m":"5m","15m":"15m","1h":"1h","4h":"4h","1d":"1d"};
  const makeProvider=key=>({
    async listSymbols(){
      return [...symbolsByProvider[key].values()].map(item=>({
        ticker:item.providerSymbol,
        prefix:"ZENTRIX",
        description:item.internal+" · "+(item.role==="primary"?"primary":"explicit fallback")
      }));
    },
    subscribe(ticker,velaTimeframe,onBar){
      const providerSymbol=String(ticker||"").toUpperCase();
      const mapped=symbolsByProvider[key].get(providerSymbol);
      const interval=intervalMap[String(velaTimeframe)];
      if(!mapped||!interval||typeof onBar!=="function")return ()=>{};
      const subscription={provider:key==="siftingio"?"SiftingIO":key==="biquote"?"BiQuote":"Binance",internal:mapped.internal,timeframe:interval,onBar};
      zentrixVelaLiveSubscriptions.add(subscription);
      return ()=>zentrixVelaLiveSubscriptions.delete(subscription);
    },
    async getBars(ticker,velaTimeframe,range={}){
      const raw=String(ticker||"").trim();
      const parts=raw.split(":");
      const providerKey=parts.length>1?(parts.shift()||"").toLowerCase():key;
      const providerSymbol=(parts.join(":")||"").toUpperCase();
      if(providerKey!==key)throw new Error("Vela provider namespace mismatch: expected "+key+", received "+providerKey);
      const mapped=symbolsByProvider[key].get(providerSymbol);
      if(!mapped)throw new Error("No verified "+key+" mapping for Vela ticker "+raw);
      const interval=intervalMap[String(velaTimeframe)];
      if(!interval)throw new Error("Unsupported Vela timeframe: "+String(velaTimeframe));
      const limit=Math.max(20,Math.min(1000,Number(range.limit)||500));
      let result;
      if(key==="biquote"){
        result=await fetchBiQuoteCandles(mapped.internal,interval,limit);
        if(result?.ok)result={...result,provider:"BiQuote",providerSymbol:result.providerSymbol||providerSymbol,quoteBasis:result.quoteBasis||resolveBiQuoteSymbol(mapped.internal)?.quoteBasis};
      }else if(key==="binance"){
        result=await fetchBinanceCandles(mapped.internal,interval,limit);
        if(result?.ok)result={...result,provider:"Binance",providerSymbol:result.providerSymbol||providerSymbol,quoteBasis:result.quoteBasis||"Binance public spot USDT reference"};
      }else{
        let {data,error}=await supabase.from("market_data")
          .select("observed_at,open_price,high_price,low_price,close_price,last_price,quality_status,is_delayed,received_at,raw_metadata")
          .eq("instrument_symbol",mapped.internal).eq("timeframe",interval)
          .filter("raw_metadata->>provider_name","eq","SiftingIO")
          .order("observed_at",{ascending:false}).limit(limit);
        if(error)throw new Error("SiftingIO history query failed: "+error.message);
        let validated=validateClosedCandles(data||[],interval);
        if(!validated.bars.length){
          const sync=await supabase.functions.invoke("zentrix-price-sync",{body:{symbol:mapped.internal,timeframe:interval,force_provider:"SiftingIO"}});
          if(sync.error||sync.data?.ok!==true)throw new Error(sync.error?.message||sync.data?.error||"SiftingIO sync did not confirm success.");
          const retry=await supabase.from("market_data")
            .select("observed_at,open_price,high_price,low_price,close_price,last_price,quality_status,is_delayed,received_at,raw_metadata")
            .eq("instrument_symbol",mapped.internal).eq("timeframe",interval)
            .filter("raw_metadata->>provider_name","eq","SiftingIO")
            .order("observed_at",{ascending:false}).limit(limit);
          if(retry.error)throw new Error("SiftingIO history retry failed: "+retry.error.message);
          data=retry.data||[];
          validated=validateClosedCandles(data,interval);
        }
        if(!validated.bars.length)throw new Error("SiftingIO returned no validated "+mapped.internal+" "+interval+" candles.");
        const route=resolveProviderRoute(mapped.internal);
        result={ok:true,provider:"SiftingIO",providerSymbol,quoteBasis:route?.quoteBasis||"SiftingIO aggregated reference",closedCandles:validated.bars,formingCandle:null,rejected:validated.rejected.length,duplicatesRemoved:validated.duplicatesRemoved};
      }
      if(!result?.ok)throw new Error(result?.error||key+" returned no validated candle history.");
      const rows=[...(result.closedCandles||[]),...(result.formingCandle?[result.formingCandle]:[])];
      const unique=new Map();
      for(const bar of rows){
        const time=Number(bar.time)*1000;
        const row={time,open:Number(bar.open),high:Number(bar.high),low:Number(bar.low),close:Number(bar.close),
          ...(Number.isFinite(Number(bar.volume))?{volume:Number(bar.volume)}:{})};
        if(!Number.isFinite(time)||![row.open,row.high,row.low,row.close].every(Number.isFinite))continue;
        if(Number.isFinite(range.from)&&time<range.from)continue;
        if(Number.isFinite(range.to)&&time>range.to)continue;
        unique.set(time,row);
      }
      const bars=[...unique.values()].sort((a,b)=>a.time-b.time);
      if(!bars.length)throw new Error(key+" returned no candles inside Vela's requested history range.");
      const providerLabel=key==="biquote"?"BiQuote":key==="binance"?"Binance":"SiftingIO";
      const liveMatches=zentrixVelaPreviewActive&&mapped.internal===selectedSymbol()&&interval===activeTf&&activeChartProvider===providerLabel&&liveCandle&&liveCandle.time>=((result.closedCandles||[]).at(-1)?.time||0);
      const cachedResult={...result,provider:providerLabel,providerSymbol,closedCandles:result.closedCandles||[],formingCandle:liveMatches?{...liveCandle,partial:liveCandlePartial}:result.formingCandle||null};
      zentrixVelaBarsCache.set(mapped.internal+"|"+interval,{result:cachedResult,storedAt:Date.now()});
      if(zentrixVelaPreviewActive&&activeChartProvider===cachedResult.provider&&mapped.internal===selectedSymbol()&&interval===activeTf){
        activeChartProvider=cachedResult.provider;
        activeSnapshot=buildMarketDataSnapshot({symbol:mapped.internal,timeframe:interval,provider:cachedResult.provider,providerSymbol,quoteBasis:cachedResult.quoteBasis,closedCandles:cachedResult.closedCandles,formingCandle:cachedResult.formingCandle,rejectedCount:cachedResult.rejected||0});
        currentBars=activeSnapshot.closedCandles;liveCandle=activeSnapshot.formingCandle;
        mtfBarsCache[mapped.internal+":"+interval]=currentBars.slice(-180);
        runLocalAnalysisForActiveChart(false);
        const price=activeSnapshot.formingCandle?.close??activeSnapshot.latestPrice;
        if(Number.isFinite(Number(price))) $("chart-price").textContent=Number(price).toLocaleString("en-US",{maximumFractionDigits:6});
        $("chart-symbol").textContent=mapped.internal;
        $("chart-meta").textContent="ZENTRIX · "+tfLabels[interval]+" · "+activeSnapshot.barCount+" validated candles";
        $("feed-pill").textContent="ZENTRIX · VELA POLLING";
        $("feed-pill").className="pill "+(activeSnapshot.isFresh?"good":"warn");
        $("feed-label").textContent="ZENTRIX VERIFIED MARKET DATA · LIVE POLLING";
        $("feed-detail").textContent="ZENTRIX refreshes the selected market from its configured source and accepts only newly validated rows.";
        updateAIContextPill();
      }
      return bars;
    }
  });
  return {siftingio:()=>makeProvider("siftingio"),biquote:()=>makeProvider("biquote"),binance:()=>makeProvider("binance")};
}
async function loadZentrixVelaMarket(chart,symbol,timeframe,preferredProvider=null){
  let candidates=resolveZentrixVelaProviderCandidates(symbol);
  if(preferredProvider){
    const pinned=candidates.find(candidate=>candidate.provider===preferredProvider);
    if(!pinned)throw new Error("The active ZENTRIX market source "+preferredProvider+" has no verified route for "+symbol+"; refusing to switch price sources during a timeframe change or refresh.");
    candidates=[pinned];
  }
  if(!candidates.length)throw new Error(symbol+" has no verified Vela provider mapping.");
  const failures=[];
  const velaTimeframes={"1m":"1","5m":"5","15m":"15","30m":"30m","1h":"60","4h":"240","1d":"D"};
  const velaTimeframe=velaTimeframes[timeframe];
  if(!velaTimeframe)throw new Error("Unsupported Vela timeframe: "+timeframe);
  for(const candidate of candidates){
    let candidateError=null;
    // BiQuote performs its own bounded REST retry; avoid multiplying its timeout.
    for(let attempt=0;attempt<2;attempt++){
      if(candidate.key==="biquote"&&attempt>0)break;
      try{
        await chart.setMarket({symbol:candidate.key+":"+candidate.providerSymbol,timeframe:velaTimeframe});
        await chart.historyComplete();
        const cached=zentrixVelaBarsCache.get(symbol+"|"+timeframe);
        if(cached?.result?.provider!==candidate.provider||cached?.result?.providerSymbol!==candidate.providerSymbol)throw new Error(candidate.provider+" history completed but the cached snapshot belongs to a different provider or symbol.");
        if((cached?.result?.closedCandles?.length||0)<20)throw new Error(candidate.provider+" history completed with only "+(cached?.result?.closedCandles?.length||0)+" validated candles; at least 20 are required.");
        return {...candidate,cached,failures:[...failures]};
      }catch(error){
        candidateError=error;
        const message=error?.message||String(error);
        const transient=/network|timeout|temporar|408|429|500|502|503|504|fetch failed|connection reset|socket|ECONNRESET|ETIMEDOUT/i.test(message);
        if(attempt===0&&transient){await new Promise(resolve=>setTimeout(resolve,300));continue;}
        break;
      }
    }
    failures.push(candidate.provider+" ("+candidate.role+"): "+(candidateError?.message||String(candidateError)));
    console.warn("[ZENTRIX Vela provider route]",symbol,timeframe,candidate.provider,"failed",candidateError);
  }
  throw new Error("No configured provider returned validated "+symbol+" "+timeframe+" candles. "+failures.join(" | "));
}
async function syncZentrixVelaMarket() {
  if(!zentrixVelaPreviewActive)return {ok:true,skipped:true};
  const chart=zentrixVelaChart(),symbol=selectedSymbol(),timeframe=activeTf,velaHost=$("vela-chart-host");
  const previousSymbol=activeSnapshot?.symbol||String(liveChartContext||"").split("|")[0];
  const preferredProvider=previousSymbol===symbol?activeChartProvider:null;
  activeChartProvider=null;activeSnapshot=null;currentBars=[];liveCandle=null;barTimes=[];liveChartContext=null;chartHasData=false;localMtfAnalysis=null;mtfBarsCache={};pinnedCursor=null;cursorState=null;zentrixVelaCursorState=null;zentrixVelaViewportState=null;updateMtfMatrixUI(null);
  $("chart-symbol").textContent=symbol;$("chart-price").textContent="—";$("chart-time").textContent="VELA · VERIFYING MARKET DATA";
  zentrixVelaBarsCache.delete(symbol+"|"+timeframe);
  subscribeMarketData();
  updateAIContextPill();
  if(velaHost){velaHost.hidden=false;velaHost.setAttribute("data-zentrix-loading","true");}
  if(!chart?.setMarket){const reason="Vela chart is not ready for a market switch.";const status=$("vela-preview-status");if(status)status.textContent=reason;return {ok:false,reason};}
  const generation=++zentrixVelaMarketChangeGeneration,status=$("vela-preview-status");
  liveCandle=null;liveLastTickAt=0;
  if(status)status.textContent="ZENTRIX · "+symbol+" · "+timeframe+" · resolving configured provider";
  try{
    const selected=await loadZentrixVelaMarket(chart,symbol,timeframe,preferredProvider);
    if(generation!==zentrixVelaMarketChangeGeneration)return {ok:false,reason:"Vela refresh was superseded by a newer market or timeframe selection."};
    const result=selected.cached.result;
    activeChartProvider=result.provider;
    activeSnapshot=buildMarketDataSnapshot({symbol,timeframe,provider:result.provider,providerSymbol:result.providerSymbol,quoteBasis:result.quoteBasis,closedCandles:result.closedCandles,formingCandle:result.formingCandle,rejectedCount:result.rejected||0});
    currentBars=activeSnapshot.closedCandles;liveCandle=activeSnapshot.formingCandle;barTimes=currentBars.map(bar=>bar.time);chartHasData=Boolean(currentBars.length);liveChartContext=symbol+"|"+timeframe;
    mtfBarsCache[symbol+":"+timeframe]=currentBars.slice(-180);
    runLocalAnalysisForActiveChart(false);
    zentrixVelaCursorState=null;zentrixVelaViewportState=null;connectZentrixVelaContextBridge();
    const drawings=syncZentrixDrawingsToVela();
    if(!drawings.ok)throw new Error(drawings.reason||"Drawing sync failed after market switch.");
    if(velaHost)velaHost.removeAttribute("data-zentrix-loading");
    $("chart-symbol").textContent=symbol;
    $("chart-price").textContent=Number(activeSnapshot.formingCandle?.close??activeSnapshot.latestPrice).toLocaleString("en-US",{maximumFractionDigits:6});
    $("chart-meta").textContent="ZENTRIX · "+tfLabels[timeframe]+" · "+activeSnapshot.barCount+" validated candles";
    $("chart-time").textContent="ZENTRIX · "+symbol+" · "+timeframe;
    $("feed-pill").textContent="ZENTRIX · "+(activeSnapshot.isFresh?"FRESH":"STALE");
    $("feed-pill").className="pill "+(activeSnapshot.isFresh?"good":"warn");
    $("feed-label").textContent="ZENTRIX VERIFIED MARKET DATA";
    $("feed-detail").textContent="Validated market reference. Vela live polling is active; freshness and source integrity are checked internally."+(selected.failures?.length?" Provider fallback diagnostics are available in the internal audit.":"");
    updateAIContextPill();
    void connectLiveMarketStream();
    const routeDiagnostics=selected.failures?.length?" · Primary provider diagnostics: "+selected.failures.join(" | "):"";
    if(status)status.textContent="VELA · "+symbol+" · "+timeframe+" · "+result.provider+" ("+selected.role+") · "+activeSnapshot.barCount+" validated candles."+routeDiagnostics;
    return {ok:true,symbol,timeframe,provider:result.provider,role:selected.role,bars:activeSnapshot.barCount,drawings};
  }catch(error){
    if(generation===zentrixVelaMarketChangeGeneration){
      closeLiveMarketStream(false);
      activeChartProvider=null;activeSnapshot=null;currentBars=[];liveCandle=null;barTimes=[];liveChartContext=null;chartHasData=false;
      if(velaHost){velaHost.hidden=true;velaHost.removeAttribute("data-zentrix-loading");}
      const message=error?.message||String(error);
      $("chart-symbol").textContent=symbol;$("chart-price").textContent="—";
      $("chart-meta").textContent=tfLabels[timeframe]+" · no verified provider data";
      $("chart-time").textContent="VELA · NO VERIFIED MARKET DATA";
      $("feed-pill").textContent="MARKET DATA UNAVAILABLE";$("feed-pill").className="pill bad";
      $("feed-label").textContent="NO VERIFIED PROVIDER DATA";
      $("feed-detail").textContent="Vela could not load "+symbol+" "+timeframe+" from its configured primary or explicitly mapped fallback. No old chart, alternate instrument or different quote basis is being presented as current data. "+message;
      if(status)status.textContent="Vela market switch failed: "+message;
      updateAIContextPill();
    }
    return {ok:false,reason:String(error?.message||error)};
  }
}
function bindZentrixVelaNativeMarketEvents(){
  zentrixVelaMarketOff?.();zentrixVelaLoadStartOff?.();zentrixVelaLoadEndOff?.();
  const chart=zentrixVelaChart();
  if(!chart?.on)return;
  const timeframeMap={"1":"1m","5":"5m","15":"15m","30":"30m","30m":"30m","60":"1h","240":"4h","D":"1d","1D":"1d","1m":"1m","5m":"5m","15m":"15m","1h":"1h","4h":"4h","1d":"1d"};
  const providerNames={siftingio:"SiftingIO",biquote:"BiQuote",binance:"Binance"};
  zentrixVelaLoadStartOff=chart.on("load:start",event=>{
    const requested=timeframeMap[String(event?.timeframe||"")];
    if(!requested||requested===activeTf)return;
    $("vela-chart-host")?.setAttribute("data-zentrix-loading","true");
    activeSnapshot=null;activeChartProvider=null;currentBars=[];liveCandle=null;barTimes=[];chartHasData=false;liveChartContext=null;
    $("chart-price").textContent="—";$("chart-meta").textContent="ZENTRIX · Loading "+requested+" history…";
    $("feed-pill").textContent="ZENTRIX · LOADING";$("feed-pill").className="pill warn";
    $("feed-detail").textContent="The selected timeframe is loading. Previous timeframe prices are not being reused.";
    updateAIContextPill();
  });
  zentrixVelaLoadEndOff=chart.on("load:end",event=>{
    const requested=timeframeMap[String(event?.timeframe||"")];
    if(!requested||Number(event?.bars)>0||requested===activeTf)return;
    activeTf=requested;activeSnapshot=null;activeChartProvider=null;currentBars=[];liveCandle=null;barTimes=[];chartHasData=false;liveChartContext=null;
    $("chart-price").textContent="—";$("chart-meta").textContent="ZENTRIX · No validated "+requested+" candles";
    $("chart-time").textContent="ZENTRIX · DATA UNAVAILABLE";
    $("feed-pill").textContent="ZENTRIX · DATA UNAVAILABLE";$("feed-pill").className="pill bad";
    $("feed-label").textContent="ZENTRIX MARKET DATA UNAVAILABLE";
    $("feed-detail").textContent="No validated candles were returned for "+selectedSymbol()+" "+requested+". No stale or substitute prices are displayed.";
    const status=$("vela-preview-status");if(status)status.textContent="ZENTRIX · No validated candles for "+selectedSymbol()+" "+requested+".";
    updateAIContextPill();
  });
  zentrixVelaMarketOff=chart.on("market:changed",event=>{
    const nextTf=timeframeMap[String(event?.timeframe||"")];
    if(!nextTf||nextTf===activeTf)return;
    const symbol=selectedSymbol(),prefix=String(event?.symbol||"").split(":")[0].toLowerCase();
    const provider=providerNames[prefix],result=zentrixVelaBarsCache.get(symbol+"|"+nextTf)?.result;
    if(!provider||!result?.ok||result.provider!==provider||!Array.isArray(result.closedCandles)||result.closedCandles.length<20){
      activeTf=nextTf;activeSnapshot=null;activeChartProvider=null;currentBars=[];liveCandle=null;barTimes=[];chartHasData=false;liveChartContext=null;
      $("chart-price").textContent="—";$("chart-meta").textContent="ZENTRIX · "+tfLabels[nextTf]+" · verified candles unavailable";
      $("chart-time").textContent="ZENTRIX · DATA UNAVAILABLE";
      $("feed-pill").textContent="ZENTRIX · DATA UNAVAILABLE";$("feed-pill").className="pill bad";
      $("feed-label").textContent="ZENTRIX MARKET DATA UNAVAILABLE";
      $("feed-detail").textContent="No matching, validated "+symbol+" "+nextTf+" snapshot was available. No previous timeframe price or substitute source is displayed.";
      $("vela-chart-host")?.removeAttribute("data-zentrix-loading");
      const status=$("vela-preview-status");if(status)status.textContent="ZENTRIX · TIMEFRAME DATA NOT VERIFIED · "+symbol+" · "+nextTf;
      updateAIContextPill();closeLiveMarketStream(false);
      console.error("[ZENTRIX native timeframe] Matching validated snapshot unavailable",{symbol,timeframe:nextTf,provider,event});
      return;
    }
    $("vela-chart-host")?.removeAttribute("data-zentrix-loading");
    activeTf=nextTf;activeChartProvider=result.provider;
    activeSnapshot=buildMarketDataSnapshot({symbol,timeframe:nextTf,provider:result.provider,providerSymbol:result.providerSymbol,quoteBasis:result.quoteBasis,closedCandles:result.closedCandles,formingCandle:result.formingCandle,rejectedCount:result.rejected||0});
    currentBars=activeSnapshot.closedCandles;liveCandle=activeSnapshot.formingCandle;barTimes=currentBars.map(bar=>bar.time);
    chartHasData=currentBars.length>0;liveChartContext=symbol+"|"+nextTf;mtfBarsCache[symbol+":"+nextTf]=currentBars.slice(-180);
    loadUserDrawings();runLocalAnalysisForActiveChart(false);connectZentrixVelaContextBridge();
    const drawings=syncZentrixDrawingsToVela();if(!drawings.ok)console.warn("[ZENTRIX native timeframe] Drawing sync pending:",drawings.reason);
    const price=activeSnapshot.formingCandle?.close??activeSnapshot.latestPrice;
    $("chart-symbol").textContent=symbol;
    $("chart-price").textContent=Number.isFinite(Number(price))?Number(price).toLocaleString("en-US",{maximumFractionDigits:6}):"—";
    $("chart-meta").textContent=tfLabels[nextTf]+" · "+activeSnapshot.barCount+" validated candles";
    $("chart-time").textContent="ZENTRIX · "+symbol+" · "+nextTf;
    $("feed-pill").textContent="ZENTRIX · "+(activeSnapshot.isFresh?"FRESH":"STALE");$("feed-pill").className="pill "+(activeSnapshot.isFresh?"good":"warn");
    $("feed-label").textContent="ZENTRIX VERIFIED MARKET DATA";
    $("feed-detail").textContent="Validated "+symbol+" reference data · "+activeSnapshot.barCount+" closed candles · freshness checked.";
    const status=$("vela-preview-status");if(status)status.textContent="ZENTRIX · "+symbol+" · "+nextTf+" · "+activeSnapshot.barCount+" validated candles.";
    updateAIContextPill();void connectLiveMarketStream();scheduleChatSave();
  });
}
let zentrixVelaStartupPromise=null;
async function toggleZentrixVelaPreview(force=null){
  if(zentrixVelaPreviewActive)return {ok:true,alreadyActive:true};
  if(zentrixVelaStartupPromise)return zentrixVelaStartupPromise;
  const pending=performZentrixVelaPreviewStartup(force);
  zentrixVelaStartupPromise=pending;
  try{return await pending;}
  finally{if(zentrixVelaStartupPromise===pending)zentrixVelaStartupPromise=null;}
}
async function performZentrixVelaPreviewStartup(force = null) {
  const button=$("vela-preview-toggle"),legacyHost=$("chart"),velaHost=$("vela-chart-host"),status=$("vela-preview-status");
  const enable=force===null?!zentrixVelaPreviewActive:Boolean(force);
  if(!button||!legacyHost||!velaHost||!currentSession)return {ok:false,reason:"Authenticated chart workspace is not ready."};
  if(!enable)return {ok:false,reason:"Vela is the only active chart engine; legacy rendering remains disabled."};
  if(zentrixVelaPreviewActive)return {ok:true,alreadyActive:true};
  let symbol=selectedSymbol(),startupTimeframe=activeTf;
  activeChartProvider=null;activeSnapshot=null;currentBars=[];liveCandle=null;barTimes=[];liveChartContext=null;chartHasData=false;localMtfAnalysis=null;mtfBarsCache={};pinnedCursor=null;cursorState=null;zentrixVelaCursorState=null;zentrixVelaViewportState=null;updateMtfMatrixUI(null);
  $("chart-symbol").textContent=symbol;$("chart-price").textContent="—";$("chart-time").textContent="VELA · VERIFYING MARKET DATA";
  const candidates=resolveZentrixVelaProviderCandidates(symbol);
  if(!candidates.length){
    const reason=symbol+" has no verified primary or explicitly mapped fallback provider.";
    closeLiveMarketStream(false);activeChartProvider=null;activeSnapshot=null;currentBars=[];liveCandle=null;barTimes=[];liveChartContext=null;chartHasData=false;
    legacyHost.hidden=true;velaHost.hidden=true;
    $("chart-symbol").textContent=symbol;$("chart-price").textContent="—";$("chart-meta").textContent="No verified provider mapping";
    $("chart-time").textContent="VELA · NO VERIFIED MARKET DATA";
    $("feed-pill").textContent="MARKET DATA UNAVAILABLE";$("feed-pill").className="pill bad";
    $("feed-label").textContent="NO VERIFIED PROVIDER DATA";$("feed-detail").textContent=reason;
    if(status){status.hidden=false;status.textContent=reason;}
    updateAIContextPill();
    return {ok:false,reason};
  }
  const tfMap={"1m":"1","5m":"5","15m":"15","30m":"30m","1h":"60","4h":"240","1d":"D"};
  const timeframe=tfMap[activeTf];
  if(!timeframe){const reason="Unsupported Vela timeframe: "+activeTf;if(status)status.textContent=reason;return {ok:false,reason};}
  button.disabled=true;button.textContent="Loading Vela…";if(status)status.hidden=true;
  if(marketDataChannel){supabase.removeChannel(marketDataChannel);marketDataChannel=null;}
  pendingRealtimeRow=null;
  try{
    const {VelaWorkspace}=await import("https://esm.sh/@luxalgo/vela@0.11.7/workspace?bundle");
    velaHost.replaceChildren();velaHost.hidden=false;
    zentrixVelaPreview=new VelaWorkspace("#vela-chart-host",{
      layout:false,symbol:candidates[0].key+":"+candidates[0].providerSymbol,timeframe,bars:500,live:true,
      theme:"dark",timezone:"Asia/Kolkata",timeframes:["1m","5m","15m","30m","1h","4h","1d"],
      topbar:{left:["timeframes","style","undo-redo"]},symbolMenuFromKey:false,
      persist:false,providers:createZentrixVelaProviders()
    });
    await zentrixVelaPreview.chart.ready();
    try{
      const renderer=zentrixVelaPreview.chart.renderer;
      if(renderer?.supports?.("countdown"))renderer.set("countdown",true);
      if(renderer?.supports?.("priceLabel"))renderer.set("priceLabel",true);
      // Vela's own corrected clock drives its price-axis countdown. Do not run
      // the legacy chart timer against a hidden, unrelated candle series.
      // Keep Vela's required chart-library attribution visible; provider labels are branded separately.
    }catch(error){console.warn("[ZENTRIX Vela native chart settings]",error);}
    bindZentrixVelaNativeMarketEvents();
    // A user can change the market/timeframe while Vela is still starting.
    // The change handler intentionally joins the in-flight startup promise; therefore
    // startup itself must recover from a failed stale request and retry the latest
    // selection instead of leaving the selector and chart on different instruments.
    let selected=null,lastStartupError=null;
    for(let attempt=0;attempt<6;attempt++){
      const requestedSymbol=symbol,requestedTimeframe=startupTimeframe;
      try{
        selected=await loadZentrixVelaMarket(zentrixVelaPreview.chart,requestedSymbol,requestedTimeframe);
        lastStartupError=null;
      }catch(error){
        lastStartupError=error;
        const latestSymbol=selectedSymbol(),latestTimeframe=activeTf;
        if(latestSymbol===requestedSymbol&&latestTimeframe===requestedTimeframe)throw error;
        symbol=latestSymbol;startupTimeframe=latestTimeframe;
        console.warn("[ZENTRIX Vela startup] Retrying latest user selection after superseded request failed.",{
          failedSymbol:requestedSymbol,failedTimeframe:requestedTimeframe,
          selectedSymbol:symbol,selectedTimeframe:startupTimeframe,
          error:error?.message||String(error)
        });
        continue;
      }
      const latestSymbol=selectedSymbol(),latestTimeframe=activeTf;
      if(latestSymbol===requestedSymbol&&latestTimeframe===requestedTimeframe)break;
      symbol=latestSymbol;startupTimeframe=latestTimeframe;selected=null;
    }
    if(!selected)throw lastStartupError||new Error("Market or timeframe kept changing during Vela startup; the chart was not marked ready.");
    if(symbol!==selectedSymbol()||startupTimeframe!==activeTf)throw new Error("Market or timeframe kept changing during Vela startup; the chart was not marked ready.");
    const result=selected.cached.result;
    activeChartProvider=result.provider;
    activeSnapshot=buildMarketDataSnapshot({symbol,timeframe:activeTf,provider:result.provider,providerSymbol:result.providerSymbol,quoteBasis:result.quoteBasis,closedCandles:result.closedCandles,formingCandle:result.formingCandle,rejectedCount:result.rejected||0});
    currentBars=activeSnapshot.closedCandles;liveCandle=activeSnapshot.formingCandle;barTimes=currentBars.map(bar=>bar.time);chartHasData=Boolean(currentBars.length);liveChartContext=symbol+"|"+activeTf;
    mtfBarsCache[symbol+":"+activeTf]=currentBars.slice(-180);
    zentrixVelaPreviewActive=true;
    subscribeMarketData();
    runLocalAnalysisForActiveChart(false);
    connectZentrixVelaContextBridge();
    const drawings=syncZentrixDrawingsToVela();
    if(!drawings.ok)throw new Error(drawings.reason||"ZENTRIX drawing bridge did not initialize.");
    legacyHost.hidden=true;$("multi-chart-grid")?.classList.add("hidden");
    document.querySelector(".chart-panel")?.classList.add("vela-active");
    $("workspace")?.classList.add("vela-active");
    $("chart-symbol").textContent=symbol;
    $("chart-price").textContent=Number(activeSnapshot.formingCandle?.close??activeSnapshot.latestPrice).toLocaleString("en-US",{maximumFractionDigits:6});
    $("chart-meta").textContent="ZENTRIX · "+tfLabels[activeTf]+" · "+activeSnapshot.barCount+" validated candles";
    $("chart-time").textContent="ZENTRIX · "+symbol+" · "+activeTf;
    $("feed-pill").textContent="ZENTRIX · "+(activeSnapshot.isFresh?"FRESH":"STALE");
    $("feed-pill").className="pill "+(activeSnapshot.isFresh?"good":"warn");
    $("feed-label").textContent="ZENTRIX VERIFIED MARKET DATA";
    $("feed-detail").textContent="Validated market reference. Freshness and source integrity are checked internally."+(selected.failures?.length?" Provider fallback diagnostics are available in the internal audit.":"");
    setZentrixVelaPreviewControls(false);
    button.setAttribute("aria-pressed","true");button.textContent="Vela active";button.hidden=true;
    const routeDiagnostics=selected.failures?.length?" · Primary provider diagnostics: "+selected.failures.join(" | "):"";
    if(status){status.hidden=false;status.textContent="ZENTRIX · "+symbol+" · "+activeTf+" · "+activeSnapshot.barCount+" validated candles."+ (selected.failures?.length?" · internal source fallback was used":"");}
    updateAIContextPill();
    void connectLiveMarketStream();
    return {ok:true,symbol,timeframe:activeTf,provider:result.provider,role:selected.role,bars:activeSnapshot.barCount};
  }catch(error){
    zentrixVelaPreviewActive=false;closeLiveMarketStream(false);activeChartProvider=null;activeSnapshot=null;currentBars=[];liveCandle=null;barTimes=[];liveChartContext=null;chartHasData=false;zentrixVelaCrosshairOff?.();zentrixVelaCrosshairOff=null;zentrixVelaViewportOff?.();zentrixVelaViewportOff=null;
    try{zentrixVelaPreview?.destroy?.();}catch(_){}
    zentrixVelaPreview=null;velaHost.hidden=true;legacyHost.hidden=true;
    document.querySelector(".chart-panel")?.classList.remove("vela-active");
    $("chart-price").textContent="—";$("chart-time").textContent="VELA STARTUP BLOCKED · NO VERIFIED CANDLES";
    $("feed-pill").textContent="MARKET DATA UNAVAILABLE";$("feed-pill").className="pill bad";
    $("feed-label").textContent="CHART DATA NOT CONNECTED";
    $("feed-detail").textContent="No configured provider returned validated candles. No alternate instrument, quote basis or stale snapshot was silently substituted.";
    if(status){status.hidden=false;status.textContent="VELA STARTUP BLOCKED · "+(error?.message||String(error));}
    console.error("[ZENTRIX Vela startup failed]",error);
    return {ok:false,reason:error?.message||String(error)};
  }finally{button.disabled=false;if(!zentrixVelaPreviewActive)button.textContent="Vela active";}
}
$("vela-preview-toggle")?.addEventListener("click", () => void toggleZentrixVelaPreview());
