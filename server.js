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
const MAX_BODY = 40 * 1024 * 1024;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

/* ---------------- Маълумотлар омбори (JSON файл) ---------------- */
let db = { state: null, profiles: {}, orders: [], seq: 0 };
try {
  db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, "utf8")));
} catch (e) {
  if (e.code !== "ENOENT") console.error("db.json ўқилмади:", e.message);
}
let saveTimer = null;
let saving = false;
function saveDb() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    if (saving) return saveDb();
    saving = true;
    try {
      const tmp = DB_FILE + ".tmp";
      await fs.promises.writeFile(tmp, JSON.stringify(db));
      await fs.promises.rename(tmp, DB_FILE); // атомар ёзиш — файл бузилмайди
    } catch (e) {
      console.error("Сақлашда хато:", e.message);
    }
    saving = false;
  }, 150);
}
function flushSync() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db));
  } catch (e) {
    console.error(e.message);
  }
}
process.on("SIGTERM", () => { flushSync(); process.exit(0); });
process.on("SIGINT", () => { flushSync(); process.exit(0); });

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
function send(req, res, status, data, extra) {
  const body = JSON.stringify(absolutize(data, baseUrl(req)));
  res.writeHead(status, Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, cors(), extra));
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
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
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
  const r = await fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.error("Telegram хато (" + method + "):", j.description || r.status);
  return j;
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

  if (p === "/api/health") return send(req, res, 200, { ok: true });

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
    if (m === "GET") return send(req, res, 200, db.state || {});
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
      saveDb();
      const stock = {};
      db.state.products.forEach((x) => { stock[x.id] = x.stock; });
      return send(req, res, 200, { ok: true, stock });
    }
  }

  // Мижоз профили
  let mm = /^\/api\/profile\/([^/]+)$/.exec(p);
  if (mm) {
    const cid = clientId(req, decodeURIComponent(mm[1]));
    if (!cid) return send(req, res, 403, { error: "Bad client" });
    if (m === "GET") return send(req, res, 200, db.profiles[cid] || {});
    if (m === "PUT") {
      const b = await readJson(req);
      const pr = b.profile || {};
      const lang = ["uz", "tg", "ru", "en"].includes(b.lang) ? b.lang : "uz";
      db.profiles[cid] = {
        profile: { name: str(pr.name, 120), phone: str(pr.phone, 40), address: str(pr.address, 300) },
        lang,
        updatedAt: new Date().toISOString(),
      };
      saveDb();
      return send(req, res, 200, { ok: true });
    }
  }
  if (p === "/api/profiles" && m === "GET") {
    if (!isAdmin(req)) return send(req, res, 401, { error: "Admin only" });
    return send(req, res, 200, { profiles: db.profiles });
  }

  // Буюртмалар
  if (p === "/api/orders") {
    if (m === "GET") {
      if (isAdmin(req)) return send(req, res, 200, { orders: db.orders });
      const cid = clientId(req, url.searchParams.get("clientId"));
      if (!cid) return send(req, res, 403, { error: "Bad client" });
      return send(req, res, 200, { orders: db.orders.filter((o) => o.clientId === cid) });
    }
    if (m === "POST") {
      const b = await readJson(req);
      const cid = clientId(req, b.clientId);
      if (!cid) {
        console.log("Буюртма РАД этилди: мижоз ID текширувдан ўтмади (BOT_TOKEN бошқа ботники бўлиши мумкин)");
        return send(req, res, 403, { error: "Bad client" });
      }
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
            console.log("Омбор: " + String(it.name).trim() + " " + have + " → " + left);
          } else {
            console.log("Омбор: маҳсулот топилмади (камайтирилмади): " + String(it && it.name).trim());
          }
        }
      } else {
        console.log("Омбор камайтирилмади: серверда маҳсулотлар рўйхати йўқ (админга бир марта киринг)");
      }
      db.orders.unshift(order);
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
    const o = db.orders.find((x) => x.id === decodeURIComponent(mm[1]));
    if (!o) return send(req, res, 404, { error: "Not found" });
    o.status = b.status;
    saveDb();
    return send(req, res, 200, { ok: true });
  }

  return send(req, res, 404, { error: "Not found" });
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
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  let file, cache = "no-cache", isUpload = false;
  if (rel.startsWith("/uploads/")) {
    file = path.normalize(path.join(UPLOAD_DIR, rel.slice("/uploads".length)));
    if (!file.startsWith(UPLOAD_DIR)) {
      res.writeHead(403);
      return res.end();
    }
    cache = "public, max-age=31536000, immutable";
    isUpload = true;
  } else if (rel === "/" || rel === "/index.html") {
    file = findIndex(); // фақат дўкон саҳифаси берилади, server.js ва бошқалар ташқарига чиқмайди
  }
  if (!file) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("index.html topilmadi / index.html файли топилмади");
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not found");
    }
    res.writeHead(200, Object.assign({ "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": cache }, isUpload ? cors() : {}));
    res.end(buf);
  });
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

server.listen(PORT, () => {
  console.log("Alidukon сервери ишга тушди: http://localhost:" + PORT);
  console.log("Маълумотлар папкаси:", DATA_DIR);
  console.log("Telegram: BOT_TOKEN " + (BOT_TOKEN ? "бор" : "ЙЎҚ") + ", ADMIN_CHAT_ID " + (ADMIN_CHAT_ID ? "бор" : "ЙЎҚ"));
  if (ADMIN_PASSWORD === "nurxon2468") console.log("ЭСЛАТМА: ADMIN_PASSWORD ўзгартирилмаган — ўзингизнинг паролингизни қўйинг!");
});
