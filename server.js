#!/usr/bin/env node
/*
 * PDF Toolkit - local scanner bridge
 * ----------------------------------
 *  - serves the PDF Toolkit app from ./public
 *  - talks eSCL / AirScan (plain HTTP) to scanners on your LAN on the page's behalf,
 *    because a web page cannot do that itself (CORS, mixed content, sandboxing).
 *
 * Zero dependencies. Needs Node.js 18 or newer.
 *
 *   node server.js [--port 8787] [--allow-loopback]
 *
 * Safety: listens on 127.0.0.1 only, rejects requests from other web sites,
 * and only ever connects to private-network addresses (10.x, 172.16-31.x,
 * 192.168.x, 169.254.x, 100.64-127.x).
 */
"use strict";

const http = require("http");
const https = require("https");
const net = require("net");
const fs = require("fs");
const path = require("path");
const dns = require("dns").promises;
const crypto = require("crypto");

const VERSION = "1.0.0";
const INSTANCE = require("crypto").randomUUID();   // changes every time the bridge restarts
const argv = process.argv.slice(2);

if (argv.includes("--help") || argv.includes("-h")) {
  console.log(`PDF Toolkit scanner bridge v${VERSION}

Usage: node server.js [options]

  --port <n>         Port to listen on (default 8787, or $PORT)
  --allow-loopback   Also allow scanners on 127.x.x.x (only useful for testing
                     with extras/mock-scanner.js)
  -h, --help         Show this help
`);
  process.exit(0);
}

const argVal = (name, def) => { const i = argv.indexOf(name); return i !== -1 && argv[i + 1] ? argv[i + 1] : def; };
const PORT = parseInt(argVal("--port", process.env.PORT || "8787"), 10);
const ALLOW_LOOPBACK = argv.includes("--allow-loopback");
const PUBLIC_DIR = path.join(__dirname, "public");

const MAX_RESPONSE_BYTES = 256 * 1024 * 1024;   // largest single scanned page we will relay
const SCAN_WAIT_MS = 180 * 1000;                 // how long to wait for one page to appear

// ───────────────────────────── helpers ─────────────────────────────

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function readJson(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", c => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, "Request too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(new HttpError(400, "Invalid JSON")); }
    });
    req.on("error", reject);
  });
}

function friendlyError(e) {
  const code = e && e.code;
  const msg = (e && e.message) || String(e);
  if (code === "ECONNREFUSED") return "connection refused";
  if (code === "ETIMEDOUT" || /timed out/i.test(msg)) return "no response (timed out)";
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return "host unreachable";
  if (code === "ECONNRESET") return "connection reset by the device";
  if (code === "ENOTFOUND") return "host name not found";
  if (/SSL|TLS|EPROTO|handshake|certificate/i.test(code + " " + msg)) return "secure (TLS) connection failed";
  return msg;
}

// ─────────────────── network safety: private addresses only ───────────────────

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function isAllowedIPv4(ip) {
  const [a, b] = ip.split(".").map(Number);
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;   // CGNAT / Tailscale
  if (a === 127) return ALLOW_LOOPBACK;
  return false;
}

async function resolveTarget(rawHost) {
  const host = String(rawHost || "").trim();
  if (!host || host.length > 253 || /[\s\/\\@?#:]/.test(host)) {
    throw new HttpError(400, "Enter the printer's IPv4 address, for example 192.168.1.50.");
  }
  if (IPV4.test(host)) {
    if (!isAllowedIPv4(host)) throw new HttpError(403, `${host} isn't a private-network address. For safety the bridge only talks to devices on your local network (192.168.x.x, 10.x.x.x, 172.16-31.x.x).`);
    return { ip: host, host };
  }
  let addrs;
  try { addrs = await dns.lookup(host, { family: 4, all: true }); }
  catch { throw new HttpError(400, `Couldn't find a device called "${host}". Try its IP address instead.`); }
  if (!addrs.length || addrs.some(a => !isAllowedIPv4(a.address))) {
    throw new HttpError(403, `"${host}" doesn't resolve to a private-network address, so the bridge won't connect to it.`);
  }
  return { ip: addrs[0].address, host };
}

function normaliseRoot(root) {
  let r = String(root || "/eSCL").trim();
  if (!r.startsWith("/")) r = "/" + r;
  r = r.replace(/\/+$/, "");
  if (!/^\/[A-Za-z0-9._~\-\/]{1,64}$/.test(r) || r.includes("..")) throw new HttpError(400, "That eSCL path looks invalid. The usual one is /eSCL");
  return r;
}

// One HTTP(S) request to a scanner. Always a fresh connection: embedded web servers are fussy.
function upstream(target, method, reqPath, { body, headers = {}, timeout = 15000, track } = {}) {
  return new Promise((resolve, reject) => {
    const isTls = target.scheme === "https";
    const defaultPort = isTls ? 443 : 80;
    const opts = {
      host: target.ip,
      port: target.port,
      method,
      path: reqPath,
      agent: false,
      headers: {
        Host: target.port === defaultPort ? target.host : `${target.host}:${target.port}`,
        Connection: "close",
        Accept: "*/*",
        "User-Agent": "pdf-toolkit-bridge/" + VERSION,
        ...headers,
      },
    };
    if (isTls) {
      // Printers use self-signed certificates and often ancient TLS settings.
      Object.assign(opts, { rejectUnauthorized: false, minVersion: "TLSv1", ciphers: "DEFAULT@SECLEVEL=0" });
      if (!net.isIP(target.host)) opts.servername = target.host;
    }
    if (body) opts.headers["Content-Length"] = Buffer.byteLength(body);

    let timer;
    const done = (fn, v) => { clearTimeout(timer); fn(v); };
    const req = (isTls ? https : http).request(opts, res => {
      const chunks = [];
      let size = 0;
      res.on("data", c => {
        size += c.length;
        if (size > MAX_RESPONSE_BYTES) { req.destroy(new Error("The scanner sent more data than expected")); return; }
        chunks.push(c);
      });
      res.on("end", () => done(resolve, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", e => done(reject, e));
    });
    timer = setTimeout(() => req.destroy(new Error("Timed out waiting for the scanner")), timeout);
    req.on("error", e => done(reject, e));
    if (track) track(req);
    if (body) req.write(body);
    req.end();
  });
}

function describeUpstream(r, what) {
  const text = r.body.toString("utf8", 0, 2000).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
  return `${what} (HTTP ${r.status}${text ? ": " + text : ""})`;
}

function firstTruthy(promises) {
  return new Promise(resolve => {
    let pending = promises.length;
    if (!pending) return resolve(null);
    promises.forEach(p => p.then(
      v => { if (v) resolve(v); else if (--pending === 0) resolve(null); },
      () => { if (--pending === 0) resolve(null); }
    ));
  });
}

// ───────────────────────────── scanner sessions ─────────────────────────────

const scanners = new Map();   // id -> { target, label, touched }
const jobs = new Map();       // id -> { scannerId, path, source, delivered, done, active, touched }

setInterval(() => {
  const now = Date.now();
  for (const [id, j] of jobs) if (now - j.touched > 15 * 60e3) jobs.delete(id);
  for (const [id, s] of scanners) if (now - s.touched > 6 * 3600e3) scanners.delete(id);
}, 60e3).unref();

function getScanner(id) {
  const s = scanners.get(String(id || ""));
  if (!s) throw new HttpError(404, "The scanner session expired. Press Connect again.");
  s.touched = Date.now();
  return s;
}

async function apiProbe(body) {
  const { ip } = await resolveTarget(body.host);
  const host = String(body.host).trim();
  const root = normaliseRoot(body.root);
  const port = body.port ? parseInt(body.port, 10) : 0;
  if (body.port && !(port >= 1 && port <= 65535)) throw new HttpError(400, "Port must be between 1 and 65535.");
  const scheme = body.scheme === "http" || body.scheme === "https" ? body.scheme : "";

  const cands = [];
  if (port) cands.push({ scheme: scheme || (port === 443 || port === 8443 ? "https" : "http"), port });
  else if (scheme === "http") cands.push({ scheme, port: 80 }, { scheme, port: 8080 });
  else if (scheme === "https") cands.push({ scheme, port: 443 }, { scheme, port: 8443 });
  else cands.push({ scheme: "http", port: 80 }, { scheme: "https", port: 443 }, { scheme: "http", port: 8080 }, { scheme: "https", port: 8443 });

  const tried = [];
  const attempts = cands.map(async c => {
    const target = { scheme: c.scheme, ip, host, port: c.port, root };
    const where = `${c.scheme}://${host}:${c.port}`;
    try {
      const r = await upstream(target, "GET", `${root}/ScannerCapabilities`, { timeout: 4000 });
      const text = r.body.toString("utf8");
      if (r.status === 200 && text.includes("ScannerCapabilities")) return { target, caps: text };
      tried.push(`${where}${root} answered HTTP ${r.status}${r.status === 200 ? " but not with scanner data" : ""}`);
    } catch (e) { tried.push(`${where} - ${friendlyError(e)}`); }
    return null;
  });
  const win = await firstTruthy(attempts);
  if (!win) {
    throw new HttpError(502, `Couldn't reach a scanner at ${host}. Tried: ${tried.join("; ")}. Check the IP address, that the printer is on and on the same network, and that it supports AirScan/eSCL.`);
  }

  let statusXml = "";
  try {
    const s = await upstream(win.target, "GET", `${root}/ScannerStatus`, { timeout: 4000 });
    if (s.status === 200) statusXml = s.body.toString("utf8");
  } catch { /* status is optional */ }

  const m = /<(?:\w+:)?MakeAndModel>([^<]*)</.exec(win.caps);
  const label = m ? m[1].trim() : "Network scanner";
  const id = crypto.randomUUID();
  scanners.set(id, { target: win.target, label, touched: Date.now() });
  const t = win.target;
  log(`[probe] connected to ${label} at ${t.scheme}://${t.host}:${t.port}${root}`);
  return { ok: true, id, label, instance: INSTANCE, base: `${t.scheme}://${t.host}:${t.port}${root}`, capsXml: win.caps, statusXml };
}

async function apiStatus(body) {
  const sc = getScanner(body.id);
  const r = await upstream(sc.target, "GET", `${sc.target.root}/ScannerStatus`, { timeout: 6000 }).catch(e => {
    throw new HttpError(502, `Couldn't read the scanner's status: ${friendlyError(e)}`);
  });
  if (r.status !== 200) throw new HttpError(502, describeUpstream(r, "The scanner wouldn't report its status"));
  return { ok: true, statusXml: r.body.toString("utf8") };
}

const SOURCES = new Set(["Platen", "Feeder"]);
const COLOR_MODES = new Set(["RGB24", "Grayscale8", "BlackAndWhite1"]);
const FORMAT_ELEMENTS = new Set(["pwg:DocumentFormat", "scan:DocumentFormatExt"]);

function validateSettings(s) {
  if (!s || typeof s !== "object") throw new HttpError(400, "Missing scan settings.");
  const int = (v, lo, hi, name) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new HttpError(400, `Invalid ${name}.`);
    return n;
  };
  if (!SOURCES.has(s.source)) throw new HttpError(400, "Invalid input source.");
  if (!COLOR_MODES.has(s.colorMode)) throw new HttpError(400, "Invalid colour mode.");
  return {
    source: s.source,
    colorMode: s.colorMode,
    dpi: int(s.dpi, 50, 1200, "resolution"),
    width: int(s.width, 100, 10000, "width"),
    height: int(s.height, 100, 14000, "height"),
    duplex: s.duplex === true,
    version: /^\d{1,2}\.\d{1,3}$/.test(String(s.version || "")) ? String(s.version) : "2.0",
    formatElement: FORMAT_ELEMENTS.has(s.formatElement) ? s.formatElement : "pwg:DocumentFormat",
  };
}

// Element order follows what widely-used clients (SANE, Apple, Mopria) send.
function buildScanSettings(s) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<scan:ScanSettings xmlns:pwg="http://www.pwg.org/schemas/2010/12/sm" xmlns:scan="http://schemas.hp.com/imaging/escl/2011/05/03">
  <pwg:Version>${s.version}</pwg:Version>
  <pwg:ScanRegions>
    <pwg:ScanRegion>
      <pwg:ContentRegionUnits>escl:ThreeHundredthsOfInches</pwg:ContentRegionUnits>
      <pwg:Height>${s.height}</pwg:Height>
      <pwg:Width>${s.width}</pwg:Width>
      <pwg:XOffset>0</pwg:XOffset>
      <pwg:YOffset>0</pwg:YOffset>
    </pwg:ScanRegion>
  </pwg:ScanRegions>
  <${s.formatElement}>image/jpeg</${s.formatElement}>
  <scan:XResolution>${s.dpi}</scan:XResolution>
  <scan:YResolution>${s.dpi}</scan:YResolution>
  <scan:ColorMode>${s.colorMode}</scan:ColorMode>
  <pwg:InputSource>${s.source}</pwg:InputSource>${s.duplex ? "\n  <scan:Duplex>true</scan:Duplex>" : ""}
</scan:ScanSettings>`;
}

async function apiScanStart(body) {
  const sc = getScanner(body.id);
  const s = validateSettings(body.settings);
  const xml = buildScanSettings(s);
  let r;
  try {
    r = await upstream(sc.target, "POST", `${sc.target.root}/ScanJobs`, { body: xml, headers: { "Content-Type": "text/xml" }, timeout: 30000 });
  } catch (e) { throw new HttpError(502, `Couldn't start the scan: ${friendlyError(e)}`); }

  if (![200, 201, 202].includes(r.status) || !r.headers.location) {
    if (r.status === 409 || r.status === 503) throw new HttpError(409, describeUpstream(r, "The scanner is busy, or the feeder is empty"));
    if (r.status === 400 || r.status === 415 || r.status === 417) throw new HttpError(400, describeUpstream(r, "The scanner rejected these settings"));
    throw new HttpError(502, describeUpstream(r, "The scanner didn't accept the scan job"));
  }
  // Devices sometimes put a wrong host in Location, so we only trust the path.
  let jobPath;
  try { jobPath = new URL(r.headers.location, "http://placeholder").pathname.replace(/\/+$/, ""); }
  catch { throw new HttpError(502, "The scanner sent an unreadable job address."); }
  if (!/^\/[A-Za-z0-9._~\-\/]+$/.test(jobPath) || jobPath.includes("..")) throw new HttpError(502, "The scanner sent an unexpected job address.");

  const jobId = crypto.randomUUID();
  jobs.set(jobId, { scannerId: body.id, path: jobPath, source: s.source, delivered: 0, done: false, active: null, touched: Date.now() });
  log(`[scan] started ${s.source} ${s.colorMode} ${s.dpi}dpi on ${sc.label}`);
  return { ok: true, jobId };
}

async function apiScanNext(body, req, res) {
  const job = jobs.get(String(body.jobId || ""));
  if (!job) throw new HttpError(404, "That scan job isn't active any more.");
  const sc = getScanner(job.scannerId);
  job.touched = Date.now();
  if (job.done) { res.writeHead(204, { "Cache-Control": "no-store" }); return res.end(); }

  let aborted = false;
  res.on("close", () => { if (!res.writableEnded) { aborted = true; if (job.active) job.active.destroy(); } });

  const deadline = Date.now() + SCAN_WAIT_MS;
  for (;;) {
    let r;
    try {
      r = await upstream(sc.target, "GET", `${job.path}/NextDocument`, {
        timeout: Math.max(5000, deadline - Date.now()),
        track: q => { job.active = q; },
      });
    } catch (e) {
      job.active = null;
      if (aborted) return;
      throw new HttpError(502, `Lost contact with the scanner: ${friendlyError(e)}`);
    }
    job.active = null;
    if (aborted) return;

    if (r.status === 200) {
      job.delivered++;
      res.writeHead(200, {
        "Content-Type": r.headers["content-type"] || "image/jpeg",
        "Content-Length": r.body.length,
        "Cache-Control": "no-store",
        "X-Page-Index": String(job.delivered),
      });
      return res.end(r.body);
    }
    if (r.status === 404 || r.status === 410) { job.done = true; res.writeHead(204, { "Cache-Control": "no-store" }); return res.end(); }
    if (r.status === 503 || r.status === 202) {            // scanner still warming up / feeding
      if (Date.now() > deadline) throw new HttpError(504, "The scanner took too long to deliver the page.");
      const ra = parseInt(r.headers["retry-after"], 10);
      await sleep(Math.min(Math.max(Number.isFinite(ra) ? ra * 1000 : 1000, 500), 5000));
      continue;
    }
    throw new HttpError(502, describeUpstream(r, "The scanner couldn't deliver the page"));
  }
}

async function apiScanCancel(body) {
  const id = String(body.jobId || "");
  const job = jobs.get(id);
  if (!job) return { ok: true };
  jobs.delete(id);
  if (job.active) job.active.destroy();
  const sc = scanners.get(job.scannerId);
  if (sc && !job.done) { try { await upstream(sc.target, "DELETE", job.path, { timeout: 5000 }); } catch { /* best effort */ } }
  return { ok: true };
}

// ───────────────────────────── HTTP server ─────────────────────────────

function hostAllowed(req) {
  const h = String(req.headers.host || "").toLowerCase();

  return (
    h === `localhost:${PORT}` ||
    h === `127.0.0.1:${PORT}` ||
    h === "172.16.0.6"
  );
}

// Stops other web sites (or DNS-rebinding tricks) from driving your scanner.
function originAllowed(req) {
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}`) return false;
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return false;
  return true;
}

async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/ping") {
    return sendJson(res, 200, { ok: true, name: "pdf-toolkit-bridge", version: VERSION, instance: INSTANCE, allowLoopback: ALLOW_LOOPBACK });
  }
  if (req.method !== "POST") throw new HttpError(405, "Use POST.");
  if (!/^application\/json/i.test(req.headers["content-type"] || "")) throw new HttpError(415, "Send JSON.");
  const body = await readJson(req);
  switch (url.pathname) {
    case "/api/probe":       return sendJson(res, 200, await apiProbe(body));
    case "/api/status":      return sendJson(res, 200, await apiStatus(body));
    case "/api/scan/start":  return sendJson(res, 200, await apiScanStart(body));
    case "/api/scan/next":   return apiScanNext(body, req, res);
    case "/api/scan/cancel": return sendJson(res, 200, await apiScanCancel(body));
    default: throw new HttpError(404, "Unknown endpoint.");
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
};

function serveStatic(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Not allowed.");
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, "Bad path."); }
  if (rel === "/") rel = "/index.html";
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(403, "Forbidden.");
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("Not found"); }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Content-Length": st.size,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!hostAllowed(req)) throw new HttpError(403, "Forbidden host.");
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) {
      if (!originAllowed(req)) throw new HttpError(403, "Requests from other web sites aren't allowed.");
      await handleApi(req, res, url);
    } else {
      serveStatic(req, res, url);
    }
  } catch (e) {
    const known = e instanceof HttpError;
    if (!known) console.error("[error]", e);
    if (res.headersSent || res.destroyed) { try { res.end(); } catch { /* socket gone */ } return; }
    const message = known ? e.message : "Internal error";
    if ((req.url || "").startsWith("/api/")) sendJson(res, known ? e.status : 500, { ok: false, error: message });
    else { res.writeHead(known ? e.status : 500, { "Content-Type": "text/plain; charset=utf-8" }); res.end(message); }
  }
});

server.on("error", e => {
  if (e.code === "EADDRINUSE") console.error(`Port ${PORT} is already in use. Try: node server.js --port ${PORT + 1}`);
  else console.error(e);
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`\n  PDF Toolkit is running.\n\n  Open:  http://localhost:${PORT}\n\n  Scanner bridge v${VERSION}${ALLOW_LOOPBACK ? "  (loopback scanners allowed - test mode)" : ""}`);
  console.log("  Press Ctrl+C to stop.\n");
});
