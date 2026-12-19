"use strict";
/**
 * Alidukon — оддий сервер (қўшимча пакетлар КЕРАК ЭМАС, фақат Node.js 18+).
 *
 * Сақланадиган маълумотлар (DATA_DIR/db.json):
 *  - state    : админ киритган маҳсулотлар, етказиб бериш нархи, ҳудуд, тўлов созламалари
 *  - profiles : мижозларнинг профил маълумотлари (исм, телефон, манзил, тил)
 *  - orders   : буюртмалар
 * Расмлар (маҳсулот ва чек) DATA_DIR/uploads папкасига алоҳида файл қилиб сақланади.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "nurxon2468";
const BOT_TOKEN = process.env.BOT_TOKEN || ""; // ихтиёрий: Telegram мижозларини текшириш учун
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID || ""; // буюртмалар келадиган Telegram ID (бир нечта бўлса, вергул билан)
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*"; // фронтенд бошқа манзилда бўлса, шу ерга ёзинг
const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/$/, "");
const PUBLIC_DIR = __dirname; // index.html шу папкада туради
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
const DB_FILE = path.join(DATA_DIR, "db.json");
const ORDERS_FILE = path.join(DATA_DIR, "orders.json"); // буюртмалар алоҳида файлда (тез сақлаш учун)
const CLIENTS_FILE = path.join(DATA_DIR, "clients.json"); // дўкондан фойдаланган мижозлар
const MESSAGES_FILE = path.join(DATA_DIR, "messages.json"); // қўллаб-қувватлаш хабарлари
const TG_API = (process.env.TG_API_BASE || "https://api.telegram.org").replace(/\/$/, "");
const MAX_BODY = 40 * 1024 * 1024;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

/* ---------------- Маълумотлар омбори (JSON файл) ---------------- */
let db = { state: null, profiles: {}, orders: [], seq: 0, ver: 1, clients: {}, messages: [], msgSeq: 0, ann: [], annSeq: 0 };
const dirty = { main: false, orders: false, clients: false, messages: false };
try {
  const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  db.state = raw.state || null;
  db.profiles = raw.profiles || {};
  db.seq = raw.seq || 0;
  if (Array.isArray(raw.orders) && raw.orders.length) { db.orders = raw.orders; dirty.orders = true; dirty.main = true; } // эски формат: буюртмалар db.json ичида эди
} catch (e) {
  if (e.code !== "ENOENT") console.error("db.json ўқилмади:", e.message);
}
try {
  const ord = JSON.parse(fs.readFileSync(ORDERS_FILE, "utf8"));
  if (Array.isArray(ord)) db.orders = ord;
} catch (e) {
  if (e.code !== "ENOENT") console.error("orders.json ўқилмади:", e.message);
}
try {
  const cl = JSON.parse(fs.readFileSync(CLIENTS_FILE, "utf8"));
  if (cl && typeof cl === "object") db.clients = cl;
} catch (e) {
  if (e.code !== "ENOENT") console.error("clients.json ўқилмади:", e.message);
}
try {
  const ms = JSON.parse(fs.readFileSync(MESSAGES_FILE, "utf8"));
  if (ms && Array.isArray(ms.items)) { db.messages = ms.items; db.msgSeq = ms.seq || 0; }
  if (ms && Array.isArray(ms.ann)) { db.ann = ms.ann; db.annSeq = ms.annSeq || 0; } // админ юборган умумий хабарлар
} catch (e) {
  if (e.code !== "ENOENT") console.error("messages.json ўқилмади:", e.message);
}
// Мижоз бўйича тез излаш учун индекс
const byClient = new Map();
const byId = new Map();
function indexOrder(o, front) {
  byId.set(o.id, o);
  let list = byClient.get(o.clientId);
  if (!list) byClient.set(o.clientId, (list = []));
  if (front) list.unshift(o); else list.push(o);
}
for (const o of db.orders) indexOrder(o, false);

const touchSaved = new Map();
const supportRate = new Map();
function touchClient(cid, u) {
  const now = Date.now();
  let c = db.clients[cid];
  let changed = false;
  if (!c) { c = db.clients[cid] = { id: cid, first: now, last: now, visits: 1 }; changed = true; }
  if (u && u.id) {
    const fn = String(u.first_name || "").slice(0, 60), ln = String(u.last_name || "").slice(0, 60), un = String(u.username || "").slice(0, 60);
    if (c.tg !== u.id || c.fn !== fn || c.ln !== ln || c.un !== un) { c.tg = u.id; c.fn = fn; c.ln = ln; c.un = un; changed = true; }
  }
  if (now - c.last > 30 * 60 * 1000) { c.visits = (c.visits || 0) + 1; changed = true; }
  c.last = now;
  if (changed || now - (touchSaved.get(cid) || 0) > 10 * 60 * 1000) {
    touchSaved.set(cid, now);
    if (touchSaved.size > 200000) touchSaved.clear();
    saveDb("clients");
  }
}
function tgInfo(req) {
  const init = req.headers["x-tg-init-data"];
  return init && BOT_TOKEN ? tgUser(init) : null;
}

let saveTimer = null;
let saving = false;
function saveDb(which) {
  if (which === "orders") dirty.orders = true;
  else if (which === "main") dirty.main = true;
  else if (which === "clients") dirty.clients = true;
  else if (which === "messages") dirty.messages = true;
  else dirty.main = dirty.orders = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; flushAsync(); }, 800);
}
async function writeAtomic(file, text) {
  const tmp = file + ".tmp";
  await fs.promises.writeFile(tmp, text);
  await fs.promises.rename(tmp, file); // атомар ёзиш — файл бузилмайди
}
async function flushAsync() {
  if (saving) return;
  saving = true;
  try {
    while (dirty.main || dirty.orders || dirty.clients || dirty.messages) {
      const m = dirty.main, o = dirty.orders, c = dirty.clients, g = dirty.messages;
      dirty.main = dirty.orders = dirty.clients = dirty.messages = false;
      if (m) await writeAtomic(DB_FILE, JSON.stringify({ state: db.state, profiles: db.profiles, seq: db.seq }));
      if (o) await writeAtomic(ORDERS_FILE, JSON.stringify(db.orders));
      if (c) await writeAtomic(CLIENTS_FILE, JSON.stringify(db.clients));
      if (g) await writeAtomic(MESSAGES_FILE, JSON.stringify({ items: db.messages, seq: db.msgSeq, ann: db.ann, annSeq: db.annSeq }));
    }
  } catch (e) {
    console.error("Сақлашда хато:", e.message);
  }
  saving = false;
}
function flushSync() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify({ state: db.state, profiles: db.profiles, seq: db.seq }));
    fs.writeFileSync(ORDERS_FILE, JSON.stringify(db.orders));
    fs.writeFileSync(CLIENTS_FILE, JSON.stringify(db.clients));
    fs.writeFileSync(MESSAGES_FILE, JSON.stringify({ items: db.messages, seq: db.msgSeq, ann: db.ann, annSeq: db.annSeq }));
  } catch (e) {
    console.error(e.message);
  }
}
process.on("SIGTERM", () => { flushSync(); process.exit(0); });
process.on("SIGINT", () => { flushSync(); process.exit(0); });
if (dirty.orders) flushAsync(); // эски форматдан кўчириш

/* ---------------- Расмларни файлга ажратиш ---------------- */
const EXT = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };
function storeDataUrl(str) {
  const m = /^data:(image\/[a-z+.-]+);base64,(.+)$/is.exec(str);
  if (!m) return str;
  const ext = EXT[m[1].toLowerCase()];
  if (!ext) return str;
  const buf = Buffer.from(m[2], "base64");
  const name = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 40) + "." + ext;
  const file = path.join(UPLOAD_DIR, name);
  if (!fs.existsSync(file)) fs.writeFileSync(file, buf);
  return "/uploads/" + name;
}
// Ичидаги ҳамма data:image ни файлга айлантиради, тўлиқ URL ни нисбий кўринишга қайтаради
function normalize(v) {
  if (typeof v === "string") {
    if (v.startsWith("data:image/")) return storeDataUrl(v);
    const m = /^https?:\/\/[^/]+(\/uploads\/[a-f0-9]+\.[a-z]+)$/.exec(v);
    return m ? m[1] : v;
  }
  if (Array.isArray(v)) return v.map(normalize);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v)) o[k] = normalize(v[k]);
    return o;
  }
  return v;
}
// Жавобда нисбий /uploads/... ни тўлиқ манзилга айлантиради (фронтенд бошқа доменда бўлса ҳам ишласин)
function absolutize(v, base) {
  if (typeof v === "string") return v.startsWith("/uploads/") ? base + v : v;
  if (Array.isArray(v)) return v.map((x) => absolutize(x, base));
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v)) o[k] = absolutize(v[k], base);
    return o;
  }
  return v;
}

/* ---------------- Ёрдамчи функциялар ---------------- */
function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = (req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
  return proto + "://" + req.headers.host;
}
function wantsGzip(req) {
  return /\bgzip\b/.test(req.headers["accept-encoding"] || "");
}
function send(req, res, status, data, extra) {
  let body = Buffer.from(JSON.stringify(absolutize(data, baseUrl(req))));
  const h = Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", Vary: "Accept-Encoding" }, cors(), extra);
  if (body.length > 1024 && wantsGzip(req)) {
    body = zlib.gzipSync(body, { level: 4 });
    h["Content-Encoding"] = "gzip";
  }
  h["Content-Length"] = body.length;
  res.writeHead(status, h);
  res.end(body);
}
// Катта ва кам ўзгарадиган жавоблар (маҳсулотлар рўйхати, омбор қолдиғи) — бир марта тайёрланиб, хотирада турали
const cacheMap = new Map();
function stockMap() {
  const s = {};
  if (db.state && Array.isArray(db.state.products)) db.state.products.forEach((x) => { s[x.id] = x.stock; });
  return s;
}
function cachedBody(kind, req) {
  const base = baseUrl(req);
  const key = kind + "|" + base;
  let c = cacheMap.get(key);
  if (!c || c.ver !== db.ver) {
    const obj = kind === "state" ? db.state || {} : { stock: stockMap() };
    const json = Buffer.from(JSON.stringify(absolutize(obj, base)));
    c = { ver: db.ver, json, gz: zlib.gzipSync(json, { level: 6 }), etag: '"' + crypto.createHash("sha1").update(json).digest("hex").slice(0, 24) + '"' };
    if (cacheMap.size > 20) cacheMap.clear();
    cacheMap.set(key, c);
  }
  return c;
}
function sendCached(req, res, c) {
  const h = Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache", ETag: c.etag, Vary: "Accept-Encoding" }, cors());
  if (req.headers["if-none-match"] === c.etag) {
    res.writeHead(304, h);
    return res.end();
  }
  const gz = wantsGzip(req);
  const body = gz ? c.gz : c.json;
  if (gz) h["Content-Encoding"] = "gzip";
  h["Content-Length"] = body.length;
  res.writeHead(200, h);
  res.end(body);
}
function cors() {
  return {
    "Access-Control-Allow-Origin": CORS_ORIGIN,
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,x-admin-password,x-tg-init-data",
    "Access-Control-Max-Age": "86400",
  };
}
function readJson(req, max) {
  const limit = max || MAX_BODY;
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("Too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch (e) {
        reject(Object.assign(new Error("Bad JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}
function safeEq(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
// Админ паролини нотўғри киритишни чеклаш (IP бўйича, 1 дақиқада 8 та)
const fails = new Map();
function ipOf(req) {
  return (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
}
function tooMany(req) {
  const rec = fails.get(ipOf(req));
  return rec && rec.n >= 8 && Date.now() - rec.t < 60000;
}
function noteFail(req) {
  const ip = ipOf(req);
  const rec = fails.get(ip);
  if (!rec || Date.now() - rec.t >= 60000) fails.set(ip, { n: 1, t: Date.now() });
  else rec.n++;
}
function isAdmin(req) {
  const pw = req.headers["x-admin-password"];
  if (!pw) return false;
  if (tooMany(req)) return false;
  const ok = safeEq(pw, ADMIN_PASSWORD);
  if (!ok) noteFail(req);
  return ok;
}
// Telegram initData текшируви (BOT_TOKEN берилган бўлса)
function tgUser(initData) {
  if (!BOT_TOKEN || !initData) return null;
  try {
    const p = new URLSearchParams(initData);
    const hash = p.get("hash");
    p.delete("hash");
    const check = [...p.entries()].map(([k, v]) => k + "=" + v).sort().join("\n");
    const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const calc = crypto.createHmac("sha256", secret).update(check).digest("hex");
    if (!hash || !safeEq(calc, hash)) return null;
    const age = Date.now() / 1000 - Number(p.get("auth_date") || 0);
    if (age > 7 * 24 * 3600) return null;
    return JSON.parse(p.get("user"));
  } catch (e) {
    return null;
  }
}
// Мижоз ID сини аниқлаш
function clientId(req, wanted) {
  const init = req.headers["x-tg-init-data"];
  if (init && BOT_TOKEN) {
    const u = tgUser(init);
    return u && u.id ? "tg" + u.id : null;
  }
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(String(wanted || ""))) return null;
  if (BOT_TOKEN && /^tg\d+$/.test(wanted)) return null; // Telegram ID имзосиз қабул қилинмайди
  return wanted;
}
const str = (v, n) => String(v == null ? "" : v).slice(0, n);

/* ---------------- Telegram га хабар юбориш ---------------- */
const esc = (t) => String(t == null ? "" : t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
async function tgApi(method, body) {
  const r = await fetch(TG_API + "/bot" + BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.error("Telegram хато (" + method + "):", j.description || r.status);
  return j;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OPEN_BTN = { uz: "🛒 Дўконни очиш", tg: "🛒 Кушодани дӯкон", ru: "🛒 Открыть магазин", en: "🛒 Open shop" };
const STATUS_MSG = {
  preparing: { uz: "👨‍🍳 Буюртмангиз {id} тайёрланмоқда.", tg: "👨‍🍳 Фармоиши шумо {id} омода карда истодааст.", ru: "👨‍🍳 Ваш заказ {id} готовится.", en: "👨‍🍳 Your order {id} is being prepared." },
  onway: { uz: "🚚 Буюртмангиз {id} йўлда!", tg: "🚚 Фармоиши шумо {id} дар роҳ аст!", ru: "🚚 Ваш заказ {id} в пути!", en: "🚚 Your order {id} is on the way!" },
  delivered: { uz: "✅ Буюртмангиз {id} етказилди. Харид учун раҳмат!", tg: "✅ Фармоиши шумо {id} расонида шуд. Ташаккур барои харид!", ru: "✅ Ваш заказ {id} доставлен. Спасибо за покупку!", en: "✅ Your order {id} was delivered. Thank you for your purchase!" },
};
const REPLY_HEAD = { uz: "💬 Қўллаб-қувватлаш жавоби:", tg: "💬 Ҷавоби маркази дастгирӣ:", ru: "💬 Ответ службы поддержки:", en: "💬 Support reply:" };
function pickLang(cid) {
  const l = db.profiles[cid] && db.profiles[cid].lang;
  return ["uz", "tg", "ru", "en"].includes(l) ? l : "uz";
}
// Битта мижозга Telegram орқали хабар юбориш (хато бўлса йиқилмайди, натижани қайтаради)
async function tgSend(chat, text, opts, attempt) {
  try {
    const body = { chat_id: chat, text: String(text).slice(0, 4000), disable_web_page_preview: true };
    if (opts && opts.shop && /^https:\/\//.test(opts.shop)) {
      body.reply_markup = { inline_keyboard: [[{ text: opts.btn || OPEN_BTN.uz, web_app: { url: opts.shop } }]] };
    }
    const r = await fetch(TG_API + "/bot" + BOT_TOKEN + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (j.ok) return { ok: true };
    if (j.error_code === 429 && j.parameters && j.parameters.retry_after && (attempt || 0) < 2) {
      await sleep(Math.min(30, j.parameters.retry_after) * 1000 + 200); // Telegram "секинроқ" деса, кутиб қайта уринади
      return tgSend(chat, text, opts, (attempt || 0) + 1);
    }
    return { ok: false, err: j.description || String(r.status), code: j.error_code };
  } catch (e) {
    return { ok: false, err: e.message };
  }
}
function markClient(cid, ok) {
  const cl = db.clients[cid];
  if (!cl) return;
  if (ok && cl.fail) { delete cl.fail; saveDb("clients"); }
  else if (!ok && !cl.fail) { cl.fail = 1; saveDb("clients"); }
}
// Буюртма ҳолати ўзгарганда мижозга хабар
async function notifyStatus(o, status, shop) {
  if (!BOT_TOKEN) return;
  const m = /^tg(\d+)$/.exec(o.clientId || "");
  const msgs = STATUS_MSG[status];
  if (!m || !msgs) return;
  const lang = pickLang(o.clientId);
  const r = await tgSend(m[1], msgs[lang].replace("{id}", o.id), { shop, btn: OPEN_BTN[lang] });
  markClient(o.clientId, r.ok);
  if (!r.ok) console.log("Мижозга хабар юборилмади (" + o.clientId + "): " + r.err);
}
// Мижоз қўллаб-қувватлашга ёзганда админга Telegram хабари
async function notifySupport(msg) {
  if (!BOT_TOKEN || !ADMIN_CHAT_ID) return;
  const text = "💬 Қўллаб-қувватлаш хабари\n\n👤 " + (msg.name || "—") + (msg.un ? " (@" + msg.un + ")" : "") + "\n\n" + msg.text + "\n\nЖавоб бериш: дўкон → Профил → Админ → Мижозлар";
  for (const chat of ADMIN_CHAT_ID.split(",").map((x) => x.trim()).filter(Boolean)) await tgSend(chat, text);
}
// Ҳамма мижозга хабар юбориш (секундига ~15 та, Telegram чегарасидан паст)
let bc = { running: false, total: 0, sent: 0, failed: 0, text: "", startedAt: 0, finishedAt: 0 };
async function runBroadcast(ids, text, shop) {
  for (const cid of ids) {
    const cl = db.clients[cid];
    if (!cl || !cl.tg) { bc.failed++; continue; }
    const lang = pickLang(cid);
    const r = await tgSend(cl.tg, text, { shop, btn: OPEN_BTN[lang] });
    if (r.ok) bc.sent++; else { bc.failed++; if (bc.failed <= 5) console.log("Умумий хабар юборилмади (" + cid + "): " + r.err); }
    markClient(cid, r.ok);
    await sleep(65);
  }
  bc.running = false;
  bc.finishedAt = Date.now();
  console.log("Умумий хабар тугади: юборилди " + bc.sent + ", юборилмади " + bc.failed);
}
async function notifyOrder(order, base) {
  if (!BOT_TOKEN || !ADMIN_CHAT_ID) {
    console.log("Telegram хабар юборилмади: BOT_TOKEN ёки ADMIN_CHAT_ID Render да киритилмаган");
    return;
  }
  const items = (order.items || []).map((i) => "• " + esc(i.name) + " × " + esc(i.qty) + " = " + esc(Number(i.price) * Number(i.qty))).join("\n");
  const pay = order.payMethod === "eshata" ? "Эсхата" : "Нақд (курьерга)";
  const text =
    "🛒 <b>Янги буюртма " + esc(order.id) + "</b>\n\n" +
    "👤 " + esc(order.name) + "\n📞 " + esc(order.phone) + "\n\n" +
    items + "\n\n" +
    "🚚 Етказиб бериш: " + esc(order.deliveryFee || 0) + "\n" +
    "💰 <b>Жами: " + esc(order.total) + "</b>\n" +
    "💳 " + pay + (order.receiptStatus ? " — " + esc(order.receiptStatus) : "") + "\n\n" +
    "📍 " + esc(order.address || "") + (order.landmark ? " • " + esc(order.landmark) : "") + "\n" +
    (order.note ? "📝 " + esc(order.note) : "");
  const m = /(-?\d+\.\d+),\s*(-?\d+\.\d+)/.exec(order.note || "");
  for (const chat of ADMIN_CHAT_ID.split(",").map((x) => x.trim()).filter(Boolean)) {
    try {
      await tgApi("sendMessage", { chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true });
      if (m) await tgApi("sendLocation", { chat_id: chat, latitude: Number(m[1]), longitude: Number(m[2]) });
      if (order.receiptImage && String(order.receiptImage).startsWith("/uploads/"))
        await tgApi("sendPhoto", { chat_id: chat, photo: base + order.receiptImage, caption: "Чек " + order.id });
      console.log("Telegram: " + order.id + " буюртма хабари чат " + chat + " га юборилди");
    } catch (e) {
      console.error("Telegram юбориб бўлмади:", e.message);
    }
  }
}

/* ---------------- Роутлар ---------------- */
async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  if (p === "/api/health") return send(req, res, 200, { ok: true, thumbs: !!sharp });

  // Telegram созламаларини текшириш: браузерда /api/telegram-test?key=ADMIN_PASSWORD
  if (p === "/api/telegram-test" && m === "GET") {
    if (!safeEq(url.searchParams.get("key") || "", ADMIN_PASSWORD)) return send(req, res, 401, { error: "key нотўғри" });
    const out = { BOT_TOKEN_borми: !!BOT_TOKEN, ADMIN_CHAT_ID_борми: !!ADMIN_CHAT_ID, ADMIN_CHAT_ID_қиймати: ADMIN_CHAT_ID };
    if (!BOT_TOKEN) return send(req, res, 200, out);
    try {
      const me = await tgApi("getMe", {});
      out.бот = me.ok ? "@" + me.result.username : "ТОКЕН НОТЎҒРИ: " + me.description;
      out.хабарлар = [];
      for (const chat of ADMIN_CHAT_ID.split(",").map((x) => x.trim()).filter(Boolean)) {
        const r = await tgApi("sendMessage", { chat_id: chat, text: "✅ Alidukon: Telegram уланиши ишлаяпти" });
        out.хабарлар.push({ chat, юборилдими: !!r.ok, сабаб: r.ok ? "" : r.description });
      }
    } catch (e) {
      out.хато = "Telegram га уланиб бўлмади: " + e.message;
    }
    return send(req, res, 200, out);
  }

  if (p === "/api/admin/login" && m === "POST") {
    if (tooMany(req)) return send(req, res, 429, { error: "Too many attempts" });
    const b = await readJson(req);
    if (safeEq(b.password || "", ADMIN_PASSWORD)) return send(req, res, 200, { ok: true });
    noteFail(req);
    return send(req, res, 401, { ok: false });
  }

  // Умумий дўкон маълумотлари
  if (p === "/api/state") {
    if (m === "GET") return sendCached(req, res, cachedBody("state", req));
    if (m === "PUT") {
      if (!isAdmin(req)) return send(req, res, 401, { error: "Admin only" });
      const b = await readJson(req);
      if (!Array.isArray(b.products)) return send(req, res, 400, { error: "products required" });
      // Омбор қолдиғи: админ уни ўзгартирмаган бўлса, сервердаги (мижозлар харидидан кейинги) қолдиқ сақланади
      const base = b.stockBase && typeof b.stockBase === "object" ? b.stockBase : null;
      const cur = {};
      ((db.state && db.state.products) || []).forEach((x) => { cur[x.id] = x.stock; });
      const products = b.products.map((x) =>
        base && x && x.id in base && x.id in cur && Number(x.stock) === Number(base[x.id]) ? Object.assign({}, x, { stock: cur[x.id] }) : x
      );
      db.state = normalize({ products, delivery: b.delivery, zone: b.zone, payment: b.payment });
      db.ver++;
      saveDb("main");
      scheduleWarm(3000);
      const stock = {};
      db.state.products.forEach((x) => { stock[x.id] = x.stock; });
      return send(req, res, 200, { ok: true, stock });
    }
  }

  // Фақат омбор қолдиқлари (кичик ва тез; мижозлар шуни тез-тез сўрайди)
  if (p === "/api/stock" && m === "GET") return sendCached(req, res, cachedBody("stock", req));

  // Мижоз профили
  let mm = /^\/api\/profile\/([^/]+)$/.exec(p);
  if (mm) {
    const cid = clientId(req, decodeURIComponent(mm[1]));
    if (!cid) return send(req, res, 403, { error: "Bad client" });
    if (m === "GET") {
      touchClient(cid, tgInfo(req)); // дўкон очилганда мижоз рўйхатга олинади
      return send(req, res, 200, db.profiles[cid] || {});
    }
    if (m === "PUT") {
      const b = await readJson(req);
      const pr = b.profile || {};
      const lang = ["uz", "tg", "ru", "en"].includes(b.lang) ? b.lang : "uz";
      db.profiles[cid] = {
        profile: { name: str(pr.name, 120), phone: str(pr.phone, 40), address: str(pr.address, 300) },
        lang,
        updatedAt: new Date().toISOString(),
      };
      saveDb("main");
      return send(req, res, 200, { ok: true });
    }
  }
  if (p === "/api/profiles" && m === "GET") {
    if (!isAdmin(req)) return send(req, res, 401, { error: "Admin only" });
    return send(req, res, 200, { profiles: db.profiles });
  }

  // Дўкондан хабарлар (админ юборган умумий хабарлар) — мижознинг профилида кўринади
  if (p === "/api/announcements" && m === "GET") return send(req, res, 200, { items: db.ann.slice(0, 20) });

  // Қўллаб-қувватлаш маркази (мижоз ёзади)
  if (p === "/api/support") {
    if (m === "GET") {
      const cid = clientId(req, url.searchParams.get("clientId"));
      if (!cid) return send(req, res, 403, { error: "Bad client" });
      const items = db.messages.filter((x) => x.cid === cid).slice(0, 20).map((x) => ({ id: x.id, text: x.text, at: x.at, replies: x.replies || [] }));
      return send(req, res, 200, { items });
    }
    if (m === "POST") {
      const b = await readJson(req, 64 * 1024);
      const cid = clientId(req, b.clientId);
      if (!cid) return send(req, res, 403, { error: "Bad client" });
      const text = str(b.text, 1000).trim();
      if (text.length < 2) return send(req, res, 400, { error: "Too short" });
      const now = Date.now();
      const arr = (supportRate.get(cid) || []).filter((t) => now - t < 600000);
      if (arr.length >= 5) return send(req, res, 429, { error: "Too many" }); // 10 дақиқада 5 тадан кўп эмас
      arr.push(now);
      supportRate.set(cid, arr);
      if (supportRate.size > 20000) supportRate.clear();
      touchClient(cid, tgInfo(req));
      const cl = db.clients[cid] || {};
      db.msgSeq += 1;
      const msg = { id: "m" + db.msgSeq, cid, name: str(b.name, 80).trim() || [cl.fn, cl.ln].filter(Boolean).join(" "), un: cl.un || "", text, at: new Date().toISOString(), read: false, replies: [] };
      db.messages.unshift(msg);
      if (db.messages.length > 3000) db.messages.length = 3000;
      saveDb("messages");
      console.log("Қўллаб-қувватлаш: янги хабар " + msg.id + " (" + cid + ")");
      notifySupport(msg).catch((e) => console.error(e.message));
      return send(req, res, 200, { ok: true, id: msg.id });
    }
  }

  // Админ: мижозлар, хабарлар, умумий хабар юбориш
  if (p.startsWith("/api/admin/") && p !== "/api/admin/login") {
    if (!isAdmin(req)) return send(req, res, 401, { error: "Admin only" });
    if (p === "/api/admin/overview" && m === "GET") {
      const all = Object.values(db.clients);
      const now = Date.now(), DAY = 86400000;
      const stats = {
        total: all.length,
        today: all.filter((c) => now - c.first < DAY).length,
        active24: all.filter((c) => now - c.last < DAY).length,
        active7: all.filter((c) => now - c.last < 7 * DAY).length,
        withTelegram: all.filter((c) => c.tg).length,
        reachable: all.filter((c) => c.tg && !c.fail).length,
        unread: db.messages.filter((x) => !x.read).length,
      };
      const list = all.sort((a, b) => b.last - a.last).slice(0, 30).map((c) => {
        const pr = (db.profiles[c.id] || {}).profile || {};
        return { id: c.id, name: [c.fn, c.ln].filter(Boolean).join(" ") || pr.name || "", username: c.un || "", phone: pr.phone || "", tg: !!c.tg, fail: !!c.fail, first: c.first, last: c.last, orders: (byClient.get(c.id) || []).length };
      });
      return send(req, res, 200, { stats, list });
    }
    if (p === "/api/admin/messages" && m === "GET") {
      const items = db.messages.slice(0, 100).map((x) => Object.assign({}, x, { wasUnread: !x.read }));
      let changed = false;
      for (const x of db.messages.slice(0, 100)) if (!x.read) { x.read = true; changed = true; } // очилгач ўқилган деб белгиланади
      if (changed) saveDb("messages");
      return send(req, res, 200, { items, unread: db.messages.filter((x) => !x.read).length });
    }
    const rm = /^\/api\/admin\/messages\/([^/]+)\/reply$/.exec(p);
    if (rm && m === "POST") {
      const msg = db.messages.find((x) => x.id === decodeURIComponent(rm[1]));
      if (!msg) return send(req, res, 404, { error: "Not found" });
      const b = await readJson(req, 64 * 1024);
      const text = str(b.text, 1000).trim();
      if (!text) return send(req, res, 400, { error: "Empty" });
      msg.replies = msg.replies || [];
      msg.replies.push({ text, at: new Date().toISOString() });
      msg.read = true;
      saveDb("messages");
      let delivered = false;
      const cl = db.clients[msg.cid];
      if (BOT_TOKEN && cl && cl.tg) {
        const lang = pickLang(msg.cid);
        const r = await tgSend(cl.tg, REPLY_HEAD[lang] + "\n\n" + text, { shop: baseUrl(req), btn: OPEN_BTN[lang] });
        delivered = r.ok;
        markClient(msg.cid, r.ok);
        if (!r.ok) console.log("Жавоб юборилмади (" + msg.cid + "): " + r.err);
      }
      return send(req, res, 200, { ok: true, delivered });
    }
    const dm = /^\/api\/admin\/announcements\/([^/]+)\/delete$/.exec(p);
    if (dm && m === "POST") {
      const k = db.ann.findIndex((x) => x.id === decodeURIComponent(dm[1]));
      if (k < 0) return send(req, res, 404, { error: "Not found" });
      db.ann.splice(k, 1);
      saveDb("messages");
      return send(req, res, 200, { ok: true });
    }
    if (p === "/api/admin/broadcast") {
      if (m === "GET") return send(req, res, 200, bc);
      if (m === "POST") {
        if (bc.running) return send(req, res, 409, { error: "Юбориш давом этяпти" });
        const b = await readJson(req, 64 * 1024);
        const text = str(b.text, 1000).trim();
        if (text.length < 2) return send(req, res, 400, { error: "Too short" });
        // 1) хабар ҳамма мижознинг профилидаги "Дўкондан хабарлар" бўлимига тушади (браузердан кирганларга ҳам)
        db.annSeq += 1;
        db.ann.unshift({ id: "a" + db.annSeq, text, at: new Date().toISOString() });
        if (db.ann.length > 200) db.ann.length = 200;
        saveDb("messages");
        // 2) Telegram орқали ботда ҳам юборилади
        const ids = BOT_TOKEN ? Object.values(db.clients).filter((c) => c.tg).map((c) => c.id) : [];
        bc = { running: ids.length > 0, total: ids.length, sent: 0, failed: 0, text, startedAt: Date.now(), finishedAt: ids.length ? 0 : Date.now() };
        if (ids.length) runBroadcast(ids, text, baseUrl(req)).catch((e) => { bc.running = false; console.error(e.message); });
        console.log("Умумий хабар бошланди: " + ids.length + " та мижоз");
        return send(req, res, 200, { ok: true, total: ids.length });
      }
    }
    return send(req, res, 404, { error: "Not found" });
  }

  // Буюртмалар
  if (p === "/api/orders") {
    if (m === "GET") {
      if (isAdmin(req)) {
        const lim = Math.min(2000, Math.max(1, Number(url.searchParams.get("limit")) || 500)); // энг сўнгги буюртмалар
        return send(req, res, 200, { orders: db.orders.slice(0, lim), total: db.orders.length });
      }
      const cid = clientId(req, url.searchParams.get("clientId"));
      if (!cid) return send(req, res, 403, { error: "Bad client" });
      touchClient(cid, tgInfo(req));
      return send(req, res, 200, { orders: (byClient.get(cid) || []).slice(0, 100) });
    }
    if (m === "POST") {
      const b = await readJson(req, 12 * 1024 * 1024);
      const cid = clientId(req, b.clientId);
      if (!cid) {
        console.log("Буюртма РАД этилди: мижоз ID текширувдан ўтмади (BOT_TOKEN бошқа ботники бўлиши мумкин)");
        return send(req, res, 403, { error: "Bad client" });
      }
      touchClient(cid, tgInfo(req));
      const o = b.order;
      if (!o || !Array.isArray(o.items) || !o.items.length) return send(req, res, 400, { error: "Bad order" });
      db.seq += 1;
      const order = normalize(Object.assign({}, o, { id: "#" + String(db.seq).padStart(4, "0"), clientId: cid, status: "new", createdAt: new Date().toISOString() }));
      // Харид қилинган маҳсулотлар омбордан камаяди
      if (db.state && Array.isArray(db.state.products)) {
        const norm = (t) => String(t == null ? "" : t).trim().toLowerCase();
        for (const it of order.items) {
          // 1) ID бўйича, 2) ID бўлмаса — ном ва нарх бўйича топади
          let pr = it && it.id ? db.state.products.find((x) => x.id === it.id) : null;
          if (!pr && it) {
            pr = db.state.products.find((x) => Number(x.price) === Number(it.price) && Object.values(x.names || {}).some((n) => norm(n) && norm(n) === norm(it.name)));
          }
          const have = pr ? Number(pr.stock) : NaN;
          if (pr && !isNaN(have)) {
            const left = Math.max(0, have - (Math.floor(Number(it.qty)) || 0));
            pr.stock = left;
            db.ver++;
            console.log("Омбор: " + String(it.name).trim() + " " + have + " → " + left);
          } else {
            console.log("Омбор: маҳсулот топилмади (камайтирилмади): " + String(it && it.name).trim());
          }
        }
      } else {
        console.log("Омбор камайтирилмади: серверда маҳсулотлар рўйхати йўқ (админга бир марта киринг)");
      }
      db.orders.unshift(order);
      indexOrder(order, true);
      saveDb();
      console.log("Янги буюртма қабул қилинди: " + order.id);
      notifyOrder(order, baseUrl(req)).catch((e) => console.error(e.message));
      return send(req, res, 200, { ok: true, order: { id: order.id } });
    }
  }
  mm = /^\/api\/orders\/([^/]+)\/status$/.exec(p);
  if (mm && m === "PATCH") {
    if (!isAdmin(req)) return send(req, res, 401, { error: "Admin only" });
    const b = await readJson(req);
    if (!["new", "preparing", "onway", "delivered"].includes(b.status)) return send(req, res, 400, { error: "Bad status" });
    const o = byId.get(decodeURIComponent(mm[1]));
    if (!o) return send(req, res, 404, { error: "Not found" });
    if (o.status === b.status) return send(req, res, 200, { ok: true });
    o.status = b.status;
    saveDb("orders");
    notifyStatus(o, b.status, baseUrl(req)).catch((e) => console.error(e.message)); // мижозга "Буюртмангиз йўлда" хабари
    return send(req, res, 200, { ok: true });
  }

  return send(req, res, 404, { error: "Not found" });
}

/* ---------------- Кичик расмлар (thumbnails) ---------------- */
// sharp кутубхонаси ўрнатилган бўлса, расмлар керакли ўлчамда кичрайтирилиб берилади (10 баравар тез).
// Ўрнатилмаган бўлса — расм аслидагидек берилади (ҳеч нарса бузилмайди).
let sharp = null;
if (!process.env.NO_SHARP) {
  try {
    sharp = require("sharp");
    sharp.cache(false);
    sharp.concurrency(1);
  } catch (e) {
    sharp = null;
  }
}
const THUMB_DIR = path.join(DATA_DIR, "thumbs");
fs.mkdirSync(THUMB_DIR, { recursive: true });
const THUMB_WIDTHS = [120, 240, 480, 720, 1080];
const thumbPending = new Map();
let thumbActive = 0;
const thumbQueue = [];
function runLimited(fn) {
  return new Promise((resolve, reject) => {
    const go = () => {
      thumbActive++;
      fn().then(resolve, reject).finally(() => {
        thumbActive--;
        const next = thumbQueue.shift();
        if (next) next();
      });
    };
    if (thumbActive < 2) go(); else thumbQueue.push(go);
  });
}
function thumbFile(name, w) {
  return path.join(THUMB_DIR, name.replace(/\.[a-z0-9]+$/i, "") + "." + w + ".webp");
}
function makeThumb(file, name, w) {
  const out = thumbFile(name, w);
  if (thumbPending.has(out)) return thumbPending.get(out);
  const pr = runLimited(async () => {
    try { await fs.promises.access(out); return out; } catch (e) {}
    const buf = await sharp(file).rotate().resize({ width: w, withoutEnlargement: true }).webp({ quality: 72 }).toBuffer();
    const tmp = out + "." + process.pid + ".tmp";
    await fs.promises.writeFile(tmp, buf);
    await fs.promises.rename(tmp, out);
    return out;
  }).finally(() => thumbPending.delete(out));
  thumbPending.set(out, pr);
  return pr;
}
function pickWidth(req) {
  const want = Number(new URL(req.url, "http://x").searchParams.get("w")) || 0;
  if (!want) return 0;
  return THUMB_WIDTHS.find((x) => x >= want) || THUMB_WIDTHS[THUMB_WIDTHS.length - 1];
}
// Маҳсулот расмларининг кичик нусхаларини олдиндан тайёрлаб қўяди (мижозлар биринчи марта кирганда кутиб қолмасин)
// Кичик расмлар хотирада сақланади (файлдан ўқишдан кўра бир неча баравар тез)
const memCache = new Map();
let memBytes = 0;
const MEM_LIMIT = 80 * 1024 * 1024;
function memGet(f) {
  const hit = memCache.get(f);
  if (hit) { memCache.delete(f); memCache.set(f, hit); }
  return hit;
}
function memPut(f, buf) {
  if (buf.length > 2 * 1024 * 1024) return;
  memCache.set(f, buf);
  memBytes += buf.length;
  for (const [k, b] of memCache) {
    if (memBytes <= MEM_LIMIT) break;
    memCache.delete(k);
    memBytes -= b.length;
  }
}
let warming = false;
async function warmThumbs() {
  if (!sharp || warming || !db.state || !Array.isArray(db.state.products)) return;
  warming = true;
  try {
    const names = new Set();
    for (const p of db.state.products) for (const u of p.images || (p.image ? [p.image] : [])) {
      const m = /\/uploads\/([a-f0-9]+\.(?:jpe?g|png|webp))$/i.exec(String(u)); // нисбий ҳам, тўлиқ манзил ҳам
      if (m) names.add(m[1]);
    }
    for (const name of names) {
      const file = path.join(UPLOAD_DIR, name);
      for (const w of [120, 480]) {
        try { await makeThumb(file, name, w); } catch (e) {}
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    if (names.size) console.log("Кичик расмлар тайёр: " + names.size + " та расм");
  } catch (e) {
    console.error("warmThumbs:", e.message);
  }
  warming = false;
}
let warmTimer = null;
function scheduleWarm(ms) {
  if (!sharp) return;
  clearTimeout(warmTimer);
  warmTimer = setTimeout(warmThumbs, ms);
}

/* ---------------- Статик файллар ---------------- */
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
function findIndex() {
  const dirs = [__dirname, path.join(__dirname, "public")];
  for (const d of dirs) {
    const f = path.join(d, "index.html");
    if (fs.existsSync(f)) return f;
  }
  // "index (1).html" каби номлар билан юкланган бўлса ҳам топади
  for (const d of dirs) {
    try {
      const n = fs.readdirSync(d).find((x) => /^index.*\.html$/i.test(x));
      if (n) return path.join(d, n);
    } catch (e) {}
  }
  return null;
}
let indexCache = null;
function getIndex() {
  if (indexCache) return indexCache;
  const f = findIndex();
  if (!f) return null;
  const buf = fs.readFileSync(f);
  indexCache = {
    buf,
    gz: zlib.gzipSync(buf, { level: 9 }),
    br: zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }),
    etag: '"' + crypto.createHash("sha1").update(buf).digest("hex").slice(0, 24) + '"',
  };
  return indexCache;
}
function serveStatic(req, res, url) {
  const rel = decodeURIComponent(url.pathname);
  if (rel.startsWith("/uploads/")) {
    const file = path.normalize(path.join(UPLOAD_DIR, rel.slice("/uploads".length)));
    if (!file.startsWith(UPLOAD_DIR)) {
      res.writeHead(403);
      return res.end();
    }
    const base = path.basename(file);
    const w = sharp && /\.(jpe?g|png|webp)$/i.test(base) ? pickWidth(req) : 0;
    const etag = '"' + base + (w ? "." + w : "") + '"'; // файл номи мазмун хеши, шунинг учун ўзгармайди
    const h0 = Object.assign({ "Cache-Control": "public, max-age=31536000, immutable", ETag: etag }, cors());
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, h0);
      return res.end();
    }
    const stream = (f) =>
      fs.stat(f, (err, st) => {
        if (err || !st.isFile()) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          return res.end("Not found");
        }
        res.writeHead(200, Object.assign({}, h0, { "Content-Type": MIME[path.extname(f).toLowerCase()] || "application/octet-stream", "Content-Length": st.size }));
        if (req.method === "HEAD") return res.end();
        const rs = fs.createReadStream(f);
        rs.on("error", () => res.destroy());
        rs.pipe(res);
      });
    if (!w) return stream(file);
    const sendBuf = (buf) => {
      res.writeHead(200, Object.assign({}, h0, { "Content-Type": "image/webp", "Content-Length": buf.length }));
      res.end(req.method === "HEAD" ? undefined : buf);
    };
    const out = thumbFile(base, w);
    const cached = memGet(out);
    if (cached) return sendBuf(cached);
    return fs.access(file, (err) => {
      if (err) return stream(file); // аслий расм йўқ — 404 қайтарилади
      makeThumb(file, base, w)
        .then((f) => fs.promises.readFile(f))
        .then((buf) => { memPut(out, buf); sendBuf(buf); })
        .catch(() => stream(file)); // кичрайтириб бўлмаса — аслини беради
    });
  }
  if (rel === "/" || rel === "/index.html") {
    const ix = getIndex(); // фақат дўкон саҳифаси берилади, server.js ва бошқалар ташқарига чиқмайди
    if (!ix) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("index.html topilmadi / index.html файли топилмади");
    }
    const h = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", ETag: ix.etag, Vary: "Accept-Encoding" };
    if (req.headers["if-none-match"] === ix.etag) {
      res.writeHead(304, h);
      return res.end();
    }
    const ae = req.headers["accept-encoding"] || "";
    let body = ix.buf;
    if (/\bbr\b/.test(ae)) { body = ix.br; h["Content-Encoding"] = "br"; }
    else if (/\bgzip\b/.test(ae)) { body = ix.gz; h["Content-Encoding"] = "gzip"; }
    h["Content-Length"] = body.length;
    res.writeHead(200, h);
    return res.end(req.method === "HEAD" ? undefined : body);
  }
  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
}

const server = http.createServer(async (req, res) => {
  const rawUrl = req.url;
  req.url = String(req.url || "/").replace(/^\/{2,}/, "/"); // "//api/..." каби манзилларни тўғрилайди
  { // "/[object Object]/api/..." каби нотўғри олд қисмни олиб ташлайди
    const k = req.url.indexOf("/api/");
    if (k > 0) req.url = req.url.slice(k);
  }
  const url = new URL(req.url, "http://localhost");
  // Logs да кўриш учун: ўзгартирувчи сўровлар ва хатолар (қайси манзил, қандай жавоб)
  res.on("finish", () => {
    if ((req.method !== "GET" && req.method !== "OPTIONS" && req.method !== "HEAD") || res.statusCode >= 400)
      console.log("REQ " + req.method + " " + rawUrl + " → " + res.statusCode + " (origin: " + (req.headers.origin || "-") + ")");
  });
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors());
      return res.end();
    }
    if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
    if (req.method === "GET" || req.method === "HEAD") return serveStatic(req, res, url);
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method not allowed: " + req.method + " " + url.pathname);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(req, res, status, { error: e.message });
  }
});

server.keepAliveTimeout = 65000; // Render прокси билан 502 хатоси чиқмаслиги учун
server.headersTimeout = 66000;

server.listen(PORT, () => {
  scheduleWarm(8000);
  console.log("Расмларни кичрайтириш (sharp): " + (sharp ? "ёқилган" : "ЎЧИРИЛГАН — расмлар аслидагидек берилади"));
  console.log("Alidukon сервери ишга тушди: http://localhost:" + PORT);
  console.log("Маълумотлар папкаси:", DATA_DIR);
  console.log("Telegram: BOT_TOKEN " + (BOT_TOKEN ? "бор" : "ЙЎҚ") + ", ADMIN_CHAT_ID " + (ADMIN_CHAT_ID ? "бор" : "ЙЎҚ"));
  if (ADMIN_PASSWORD === "nurxon2468") console.log("ЭСЛАТМА: ADMIN_PASSWORD ўзгартирилмаган — ўзингизнинг паролингизни қўйинг!");
});
