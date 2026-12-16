const express = require("express");
const { chromium } = require("playwright");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 10000;
const APP_API_KEY = process.env.APP_API_KEY || "CHANGE_THIS_DEFAULT_APP_KEY";
const WEBSITE = "https://notrack.ai/chat";
const POLL_MS = 500;
const MAX_WAIT_MS = 180000;

app.use(express.json({limit:"1mb"}));
app.use(express.static(path.join(__dirname, "public")));

let browser, context, page;
let browserReady = false;
let startupError = null;
let queue = Promise.resolve();
const jobs = new Map();
const logs = [];
const stats = { total:0, success:0, failed:0, startedAt:new Date().toISOString() };

function log(type, message, extra) {
  const item = { time:new Date().toISOString(), type, message, ...(extra || {}) };
  logs.unshift(item);
  if (logs.length > 500) logs.pop();
  console.log(`[${type}] ${message}`);
}
function auth(req,res,next) {
  const key = req.get("X-App-Key") || req.query.key;
  if (key !== APP_API_KEY) return res.status(401).json({ok:false,error:"Invalid app key"});
  next();
}
function sleep(ms){ return new Promise(r=>setTimeout(r,ms)); }

async function startBrowser() {
  browserReady = false;
  startupError = null;
  try {
    log("system","Launching Chromium browser session");
    browser = await chromium.launch({headless:true,args:["--no-sandbox","--disable-dev-shm-usage","--disable-gpu"]});
    context = await browser.newContext({viewport:{width:1280,height:800},ignoreHTTPSErrors:false});
    page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.on("console", msg => { if(msg.type()==="error") log("browser","Console: "+msg.text()); });
    page.on("pageerror", err => log("error","Page error: "+err.message));
    page.on("requestfailed", req => log("network","Request failed: "+req.url()));
    log("website","Loading NoTrack AI website", {url:WEBSITE});
    await page.goto(WEBSITE,{waitUntil:"domcontentloaded",timeout:120000});
    await page.waitForSelector("#field",{timeout:120000});
    await page.waitForSelector("#goBtn",{timeout:30000});
    await page.waitForSelector("#flow",{timeout:30000});
    browserReady = true;
    log("website","NoTrack AI website loaded; persistent page session is ready");
  } catch(e) {
    startupError = e.message;
    log("error","Browser startup failed: "+e.message);
    try { if(browser) await browser.close(); } catch(_) {}
    browser = context = page = null;
    browserReady = false;
  }
}
async function ensureBrowser() {
  if (browserReady && page && !page.isClosed()) return;
  await startBrowser();
  if (!browserReady) throw new Error(startupError || "Browser is not ready");
}

function getResponseText() {
  return page.evaluate(() => {
    const flow=document.querySelector("#flow");
    if(!flow) return {text:"",thinking:false};
    const rows=flow.querySelectorAll(".row:not(.usr)");
    if(!rows.length) return {text:"",thinking:false};
    const last=rows[rows.length-1];
    const body=last.querySelector(".message-body");
    const text=((body?body.innerText:last.innerText)||"").trim();
    return {text,thinking:/no\s*track\s+thinking/i.test(text)};
  });
}
function cleanResponse(text) {
  return (text||"").split(/\r?\n/).map(s=>s.trim()).filter(line=>{
    const l=line.toLowerCase();
    return !(l==="notrack" || l==="no track" || /^no\s*track\s+thinking/i.test(l) ||
      l==="live fetch" || l==="live fetching" || l==="fetching..." ||
      l==="loading..." || l==="ai is typing..." ||
      l==="powered by notrack" || l==="powered by notrack.ai");
  }).join("\n").trim();
}
async function processJob(job) {
  const started=Date.now();
  try {
    await ensureBrowser();
    job.status="working";
    job.stage="sending";
    const selectors=await page.evaluate(()=>{
      return {input:!!document.querySelector("#field"),button:!!document.querySelector("#goBtn"),flow:!!document.querySelector("#flow")};
    });
    if(!selectors.input || !selectors.button || !selectors.flow) throw new Error("NoTrack page selectors not found (#field, #goBtn, #flow)");
    const baseline=await page.locator("#flow .row:not(.usr)").count();
    const input=page.locator("#field");
    await input.fill(job.message);
    const button=page.locator("#goBtn");
    if(await button.isDisabled()) throw new Error("NoTrack send button is disabled");
    await button.click();
    job.stage="waiting";
    log("request","Message sent to NoTrack AI", {jobId:job.id});
    let previous="", stable=0, latest="", thinkingLogged=false;
    while(Date.now()-started<MAX_WAIT_MS) {
      await sleep(POLL_MS);
      const count=await page.locator("#flow .row:not(.usr)").count();
      if(count>baseline) {
        const found=await getResponseText();
        if(found.thinking) {
          job.stage="thinking";
          job.thinking=true;
          job.response="";
          stable=0; previous="";
          if(!thinkingLogged){log("thinking","NoTrack AI is thinking", {jobId:job.id});thinkingLogged=true;}
        } else if(found.text) {
          job.thinking=false;
          latest=cleanResponse(found.text);
          job.response=latest;
          job.stage="receiving";
          if(found.text===previous) stable++; else stable=0;
          previous=found.text;
          if(stable>=4 && latest.length) {
            job.status="done";job.stage="completed";job.response=latest;job.finishedAt=new Date().toISOString();
            stats.success++;log("success","AI response completed",{jobId:job.id,characters:latest.length});return;
          }
        }
      }
    }
    throw new Error("Response timeout: NoTrack did not finish within 3 minutes");
  } catch(e) {
    job.status="error";job.stage="error";job.error=e.message;job.finishedAt=new Date().toISOString();
    stats.failed++;log("error",e.message,{jobId:job.id});
  }
}

app.get("/health",(req,res)=>res.json({ok:true,server:"MBLUE AI Render",browserReady,website:WEBSITE,uptime:process.uptime(),startupError}));
app.post("/api/chat",auth,async(req,res)=>{
  const message=String((req.body||{}).message||"").trim();
  if(!message) return res.status(400).json({ok:false,error:"Message is required"});
  if(message.length>12000) return res.status(413).json({ok:false,error:"Message is too long"});
  const id=Date.now().toString(36)+"-"+Math.random().toString(36).slice(2,9);
  const job={id,message,status:"queued",stage:"queued",response:"",thinking:false,createdAt:new Date().toISOString()};
  jobs.set(id,job);stats.total++;log("request","New app message queued",{jobId:id});
  queue=queue.then(()=>processJob(job)).catch(e=>log("error","Queue error: "+e.message));
  res.json({ok:true,jobId:id,status:"queued"});
});
app.get("/api/jobs/:id",auth,(req,res)=>{
  const job=jobs.get(req.params.id);
  if(!job)return res.status(404).json({ok:false,error:"Job not found"});
  res.json({ok:true,jobId:job.id,status:job.status,stage:job.stage,response:job.response,thinking:job.thinking,error:job.error||""});
});
app.get("/admin/data",(req,res)=>{
  if(req.query.admin !== (process.env.ADMIN_KEY || "CHANGE_THIS_ADMIN_KEY")) return res.status(401).json({ok:false,error:"Admin key required"});
  res.json({ok:true,browserReady,website:WEBSITE,stats,logs:logs.slice(0,150),queueActive:!!(jobs.size)});
});
app.get("/admin/preview",(req,res)=>{
  if(req.query.admin !== (process.env.ADMIN_KEY || "CHANGE_THIS_ADMIN_KEY")) return res.status(401).send("Admin key required");
  res.type("html").send('<html><body style="font:14px Arial;background:#111;color:#fff;padding:20px">Preview screenshot is generated from the single Render browser session. Use /admin/screenshot?admin=YOUR_ADMIN_KEY</body></html>');
});
app.get("/admin/screenshot",async(req,res)=>{
  if(req.query.admin !== (process.env.ADMIN_KEY || "CHANGE_THIS_ADMIN_KEY")) return res.status(401).send("Admin key required");
  try { await ensureBrowser(); const shot=await page.screenshot({type:"jpeg",quality:65});res.type("image/jpeg").send(shot); }
  catch(e){res.status(503).send("Browser not ready: "+e.message);}
});
app.get("/admin",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));

app.listen(PORT,"0.0.0.0",()=>{
  log("system",`HTTP server listening on ${PORT}`);
  startBrowser();
});
process.on("SIGTERM",async()=>{log("system","Render shutdown requested");try{if(browser)await browser.close();}catch(_){}process.exit(0);});
