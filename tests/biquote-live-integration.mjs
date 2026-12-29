import { auditBiQuotePortfolio, BIQUOTE_TIMEFRAMES, BIQUOTE_SYMBOLS } from "../biquote-adapter.js";

const report = await auditBiQuotePortfolio({
  tickWindowMs: 12000,
  onProgress: ({symbol}) => console.log("[BiQuote live audit] completed REST checks:", symbol)
});
const supported = Object.keys(BIQUOTE_SYMBOLS);
const failures = [];
for (const symbol of supported) {
  const item = report.instruments[symbol];
  for (const timeframe of BIQUOTE_TIMEFRAMES) {
    const result = item?.timeframes?.[timeframe];
    if (!result?.ok || (!result.closedBars && !result.hasForming)) {
      failures.push(symbol+" "+timeframe+": "+(result?.error||"no valid candles"));
    }
  }
  if (item?.quote?.status !== "fresh") failures.push(symbol+" quote: "+(item?.quote?.status||"missing"));
  if (["XAUUSD","US100"].includes(symbol) && !(item?.signalr?.tickCount > 0)) failures.push(symbol+" live stream: no verified tick ("+(item?.signalr?.error||"no tick observed")+")");
}
console.log(JSON.stringify({checkedAt:report.checkedAt,tickWindowMs:report.tickWindowMs,instruments:report.instruments,failures},null,2));
if (failures.length) {
  console.error("BiQuote live integration audit failed:", failures.join(" | "));
  process.exitCode = 1;
} else {
  console.log("PASS: all mapped instruments have fresh quotes and valid candles on all seven intervals; XAUUSD and US100 also have verified SignalR ticks.");
}
