// MBLUE AI Render - Node runtime
// Uses one persistent Playwright browser page. It does not bypass upstream 403 restrictions.
process.env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH || "0";

const express = require("express");
const { chromium } = require("playwright");
const path = require("path");

const app = express();
const PORT = Number(process.env.PORT || 10000);
const APP_API_KEY = process.env.APP_API_KEY || "";
const WEBSITE = "https://notrack.ai/chat";
const POLL_MS = 700;
const MAX_WAIT_MS = 180000;
const SELECTOR_WAIT_MS = 25000;
const RETRY_START_MS = 30000;

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

let browser = null, context = null, page = null;
let browserReady = false, startupError = null, startingPromise = null;
let lastStartAttempt = 0;
let queue = Promise.resolve();
const jobs = new Map();
const logs = [];
const stats = { total: 0, success: 0, failed: 0, startedAt: new Date().toISOString() };

function log(type, message, extra) {
  const item = Object.assign({ time: new Date().toISOString(), type, message }, extra || {});
  logs.unshift(item);
  if (logs.length > 500) logs.pop();
  console.log("[" + type + "] " + message);
}
function auth(req, res, next) {
  if (!APP_API_KEY) return res.status(503).json({ ok: false, error: "APP_API_KEY is not configured on Render" });
  const key = req.get("X-App-Key") || req.query.key;
  if (key !== APP_API_KEY) return res.status(401).json({ ok: false, error: "Invalid app key" });
  next();
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function pageIsUsable() {
  try { return !!(browser && browser.isConnected() && page && !page.isClosed()); }
  catch (_) { return false; }
}
async function closeBrowser() {
  browserReady = false;
  const old = browser;
  browser = null; context = null; page = null;
  if (old) { try { await old.close(); } catch (_) {} }
}
async function startBrowser() {
  if (startingPromise) return startingPromise;
  startingPromise = (async function () {
    browserReady = false;
    startupError = null;
    lastStartAttempt = Date.now();
    await closeBrowser();
    try {
      log("system", "Launching Chromium browser session");
      browser = await chromium.launch({
        headless: true,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
          "--no-zygote"
        ]
      });
      browser.on("disconnected", function () {
        browserReady = false;
        log("error", "Chromium disconnected unexpectedly");
      });
      context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        ignoreHTTPSErrors: false
      });
      page = await context.newPage();
      page.setDefaultTimeout(20000);
      page.on("console", function (msg) {
        if (msg.type() === "error") log("browser", "Console error: " + msg.text().slice(0, 400));
      });
      page.on("pageerror", function (err) { log("error", "Website JavaScript error: " + err.message); });
      page.on("requestfailed", function (req) {
        const failure = req.failure();
        log("network", "Request failed: " + req.url().slice(0, 250), { reason: failure ? failure.errorText : "unknown" });
      });
      page.on("close", function () { browserReady = false; log("error", "Website page was closed"); });

      log("website", "Loading NoTrack AI website", { url: WEBSITE });
      const response = await page.goto(WEBSITE, { waitUntil: "domcontentloaded", timeout: 60000 });
      const httpStatus = response ? response.status() : null;
      const finalUrl = page.url();
      const title = await page.title().catch(function () { return ""; });
      log("website", "Website navigation completed", { httpStatus: httpStatus, finalUrl: finalUrl, title: title });

      if (httpStatus === 403) {
        throw new Error("NoTrack returned HTTP 403 to the Render server. The website is refusing this request; this cannot be fixed by changing the #field selector.");
      }
      if (!pageIsUsable()) throw new Error("Chromium page/browser closed during website navigation");

      try {
        await page.waitForSelector("#field", { state: "visible", timeout: SELECTOR_WAIT_MS });
      } catch (selectorError) {
        if (!pageIsUsable()) throw new Error("Chromium page/browser closed while waiting for #field");
        const diagnostic = await page.evaluate(function () {
          return {
            title: document.title || "",
            url: location.href,
            readyState: document.readyState,
            hasField: !!document.querySelector("#field"),
            hasButton: !!document.querySelector("#goBtn"),
            hasFlow: !!document.querySelector("#flow"),
            bodyText: (document.body ? document.body.innerText : "").slice(0, 900)
          };
        }).catch(function () { return null; });
        log("diagnostic", "NoTrack input selector was not visible", { diagnostic: diagnostic });
        throw new Error("NoTrack #field selector did not become visible. HTTP " + httpStatus + "; title: " + title + ". Check /admin logs for page diagnostics. Original: " + selectorError.message);
      }

      await page.waitForSelector("#goBtn", { state: "visible", timeout: 10000 });
      await page.waitForSelector("#flow", { timeout: 10000 });
      browserReady = true;
      startupError = null;
      log("website", "NoTrack page is ready; persistent browser session started");
      return true;
    } catch (err) {
      startupError = err && err.message ? err.message : String(err);
      log("error", "Browser startup failed: " + startupError);
      await closeBrowser();
      return false;
    } finally {
      startingPromise = null;
    }
  })();
  return startingPromise;
}
async function ensureBrowser() {
  if (browserReady && pageIsUsable()) return;
  if (Date.now() - lastStartAttempt < RETRY_START_MS && startupError) {
    throw new Error(startupError);
  }
  await startBrowser();
  if (!browserReady || !pageIsUsable()) throw new Error(startupError || "Browser is not ready");
}
async function getResponseText() {
  return page.evaluate(function () {
    const flow = document.querySelector("#flow");
    if (!flow) return { text: "", thinking: false };
    const rows = flow.querySelectorAll(".row:not(.usr)");
    if (!rows.length) return { text: "", thinking: false };
    const last = rows[rows.length - 1];
    const body = last.querySelector(".message-body");
    const text = ((body ? body.innerText : last.innerText) || "").trim();
    return { text: text, thinking: /no\s*track\s+thinking/i.test(text) };
  });
}
function cleanResponse(text) {
  return (text || "").split(/\r?\n/).map(function (line) { return line.trim(); }).filter(function (line) {
    const lower = line.toLowerCase();
    return !(lower === "notrack" || lower === "no track" ||
      /^no\s*track\s+thinking/i.test(lower) || lower === "live fetch" ||
      lower === "live fetching" || lower === "fetching..." ||
      lower === "loading..." || lower === "ai is typing..." ||
      lower === "powered by notrack" || lower === "powered by notrack.ai");
  }).join("\n").trim();
}
async function processJob(job) {
  const started = Date.now();
  try {
    await ensureBrowser();
    job.status = "working";
    job.stage = "sending";
    const selectors = await page.evaluate(function () {
      return {
        input: !!document.querySelector("#field"),
        button: !!document.querySelector("#goBtn"),
        flow: !!document.querySelector("#flow")
      };
    });
    if (!selectors.input || !selectors.button || !selectors.flow) {
      throw new Error("NoTrack selectors missing: #field=" + selectors.input + ", #goBtn=" + selectors.button + ", #flow=" + selectors.flow);
    }
    const baseline = await page.locator("#flow .row:not(.usr)").count();
    await page.locator("#field").fill(job.message);
    const button = page.locator("#goBtn");
    if (await button.isDisabled()) throw new Error("NoTrack send button is disabled");
    await button.click();
    job.stage = "waiting";
    log("request", "Message sent to NoTrack AI", { jobId: job.id });
    let previous = "", stable = 0, latest = "", thinkingLogged = false;
    while (Date.now() - started < MAX_WAIT_MS) {
      if (!pageIsUsable()) throw new Error("NoTrack browser page closed while waiting for the response");
      await sleep(POLL_MS);
      const count = await page.locator("#flow .row:not(.usr)").count();
      if (count > baseline) {
        const found = await getResponseText();
        if (found.thinking) {
          job.stage = "thinking"; job.thinking = true; job.response = "";
          stable = 0; previous = "";
          if (!thinkingLogged) { log("thinking", "NoTrack AI is thinking", { jobId: job.id }); thinkingLogged = true; }
        } else if (found.text) {
          job.thinking = false;
          latest = cleanResponse(found.text);
          job.response = latest;
          job.stage = "receiving";
          if (found.text === previous) stable++; else stable = 0;
          previous = found.text;
          if (stable >= 4 && latest.length) {
            job.status = "done"; job.stage = "completed"; job.response = latest;
            job.finishedAt = new Date().toISOString();
            stats.success++;
            log("success", "AI response completed", { jobId: job.id, characters: latest.length });
            return;
          }
        }
      }
    }
    throw new Error("Response timeout: NoTrack did not finish within 3 minutes");
  } catch (err) {
    job.status = "error"; job.stage = "error";
    job.error = err && err.message ? err.message : String(err);
    job.finishedAt = new Date().toISOString();
    stats.failed++;
    log("error", job.error, { jobId: job.id });
  }
}

app.get("/health", function (req, res) {
  res.json({
    ok: true, server: "MBLUE AI Render", runtime: "Node",
    browserReady: browserReady && pageIsUsable(), website: WEBSITE,
    uptime: process.uptime(), browserExecutable: chromium.executablePath(),
    startupError: startupError
  });
});
app.post("/api/chat", auth, async function (req, res) {
  const message = String((req.body || {}).message || "").trim();
  if (!message) return res.status(400).json({ ok: false, error: "Message is required" });
  if (message.length > 12000) return res.status(413).json({ ok: false, error: "Message is too long" });
  const id = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 9);
  const job = { id: id, message: message, status: "queued", stage: "queued", response: "", thinking: false, createdAt: new Date().toISOString() };
  jobs.set(id, job); stats.total++;
  log("request", "New app message queued", { jobId: id });
  queue = queue.then(function () { return processJob(job); }).catch(function (err) { log("error", "Queue error: " + err.message); });
  res.json({ ok: true, jobId: id, status: "queued" });
});
app.get("/api/jobs/:id", auth, function (req, res) {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: "Job not found" });
  res.json({ ok: true, jobId: job.id, status: job.status, stage: job.stage, response: job.response, thinking: job.thinking, error: job.error || "" });
});
app.get("/admin/data", auth, function (req, res) {
  res.json({ ok: true, browserReady: browserReady && pageIsUsable(), website: WEBSITE, stats: stats, logs: logs.slice(0, 150), queueActive: Array.from(jobs.values()).some(function (j) { return j.status === "queued" || j.status === "working"; }) });
});
app.get("/admin/screenshot", auth, async function (req, res) {
  try {
    await ensureBrowser();
    const shot = await page.screenshot({ type: "jpeg", quality: 60, timeout: 10000 });
    res.type("image/jpeg").send(shot);
  } catch (err) {
    res.status(503).type("text/plain").send("Browser not ready: " + err.message);
  }
});
app.get("/admin", function (req, res) { res.sendFile(path.join(__dirname, "public", "index.html")); });

const server = app.listen(PORT, "0.0.0.0", function () {
  log("system", "HTTP server listening on " + PORT);
  startBrowser();
});
async function shutdown(signal) {
  log("system", signal + " received; shutting down");
  await closeBrowser();
  server.close(function () { process.exit(0); });
  setTimeout(function () { process.exit(0); }, 8000).unref();
}
process.on("SIGTERM", function () { shutdown("SIGTERM"); });
process.on("SIGINT", function () { shutdown("SIGINT"); });
