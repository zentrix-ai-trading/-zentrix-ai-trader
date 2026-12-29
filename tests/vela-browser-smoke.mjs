import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
const html=await readFile(resolve("tests/vela-browser-fixture.html"));
const server=createServer((req,res)=>{res.writeHead(200,{"content-type":"text/html; charset=utf-8"});res.end(html);});
await new Promise(resolve=>server.listen(4173,"127.0.0.1",resolve));
const browser=await chromium.launch({headless:true,args:["--no-sandbox","--use-gl=swiftshader"]});
const failures=[];
async function runProfile(name,viewport,device={}){
 const context=await browser.newContext({viewport,...device});const page=await context.newPage();
 page.on("pageerror",e=>failures.push(name+" page error: "+e.message));
 page.on("console",m=>{if(m.type()==="error")failures.push(name+" console error: "+m.text());});
 page.on("requestfailed",r=>failures.push(name+" request failed: "+r.url()+" · "+r.failure()?.errorText));
 try{await page.goto("http://127.0.0.1:4173",{waitUntil:"domcontentloaded"});await page.waitForFunction(()=>document.documentElement.dataset.velaReady==="true"||document.documentElement.dataset.velaReady==="false",{timeout:45000});const state=await page.locator("#status").innerText();if(state!=="READY")throw new Error(name+" failed to initialize: "+state);await page.waitForFunction(()=>document.querySelector("#chart canvas, #chart svg"),{timeout:15000});const metrics=await page.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,chartWidth:document.querySelector("#chart").clientWidth,chartHeight:document.querySelector("#chart").clientHeight,rendered:!!document.querySelector("#chart canvas, #chart svg")}));if(metrics.scrollWidth>metrics.width+1)throw new Error(name+" horizontal overflow: "+JSON.stringify(metrics));if(metrics.chartWidth<250||metrics.chartHeight<250||!metrics.rendered)throw new Error(name+" chart viewport/render check failed: "+JSON.stringify(metrics));console.log(name+" PASS "+JSON.stringify(metrics));}
 catch(error){throw new Error(error.message+"\nBrowser diagnostics:\n"+failures.join("\n"));}finally{await context.close();}
}
try{await runProfile("DESKTOP",{width:1440,height:900});await runProfile("ANDROID-CHROME-EMULATION",{width:393,height:852},{isMobile:true,hasTouch:true,deviceScaleFactor:2.75});if(failures.length)throw new Error(failures.join("\n"));}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
