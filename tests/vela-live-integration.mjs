import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, extname } from "node:path";
import { existsSync } from "node:fs";
const root=process.cwd();
const server=createServer(async(req,res)=>{
 const pathname=decodeURIComponent(new URL(req.url,"http://127.0.0.1").pathname);
 const file=resolve(root,"."+pathname);
 if(!file.startsWith(root)||!existsSync(file)){res.writeHead(404);res.end("Not found");return;}
 const ext=extname(file);res.writeHead(200,{"content-type":ext===".js"||ext===".mjs"?"text/javascript; charset=utf-8":ext===".html"?"text/html; charset=utf-8":"application/octet-stream"});
 res.end(await readFile(file));
});
await new Promise(resolve=>server.listen(4174,"127.0.0.1",resolve));
const browser=await chromium.launch({headless:true,args:["--no-sandbox","--use-gl=swiftshader"]});
try{
 const context=await browser.newContext({viewport:{width:393,height:852},isMobile:true,hasTouch:true,deviceScaleFactor:2.75});
 const page=await context.newPage();
 page.setDefaultTimeout(240000);page.setDefaultNavigationTimeout(240000);
 page.on("pageerror",e=>console.error("PAGE ERROR",e.stack||e.message));
 page.on("console",m=>{if(m.type()==="error"||m.type()==="warning")console.error("BROWSER",m.type(),m.text());});
 page.on("requestfailed",r=>console.error("REQUEST FAILED",r.url(),r.failure()?.errorText));
 await page.goto("http://127.0.0.1:4174/tests/vela-live-integration.html",{waitUntil:"domcontentloaded",timeout:240000});
 try{await page.waitForFunction(()=>["PASS","FAIL"].includes(document.documentElement.dataset.testResult),{timeout:240000});}
 catch(error){const state=await page.evaluate(()=>({result:document.documentElement.dataset.testResult||null,status:document.querySelector("#status")?.textContent||null,ready:document.readyState}));console.error("VELA TEST DID NOT FINISH",JSON.stringify(state));throw error;}
 const report=await page.evaluate(()=>window.__velaTestReport);
 console.log("VELA LIVE INTEGRATION",JSON.stringify(report,null,2));
 if(report.status!=="PASS")throw new Error("Vela live integration failed: "+report.errors.join("; "));
 await context.close();
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
