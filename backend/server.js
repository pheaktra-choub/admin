"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { loadConfig } = require("./config");
const { OrderStore } = require("./store");
const { TelegramClient } = require("./telegram");
const { createAdminController } = require("../controller");

const MAX_BODY_BYTES = 15 * 1024 * 1024; // 15 MB

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon"
});

const BLOCKED_TOP_PATHS = new Set([
  ".env",
  ".env.example",
  ".gitignore",
  "package.json",
  "package-lock.json",
  "node_modules",
  "server.js",
  "controller.js",
  "vercel.json",
  "api",
  "backend",
  "scripts",
  "logs"
]);

const ALLOWED_CORS_HEADERS =
  "Content-Type, Authorization, X-Auth-Token, X-Session-Token, X-Admin-Secret, X-Telegram-Bot-Api-Secret-Token, X-Requested-With";

const API_ALLOWED_METHODS = Object.freeze({
  "/api/health": ["GET"],
  "/api/telegram/bot-info": ["GET"],
  "/api/telegram/chats": ["GET"],
  "/api/telegram/test": ["POST"],
  "/api/telegram/notify": ["POST"],
  "/api/telegram/webhook": ["POST"],
  "/api/admin": ["GET", "POST"],
  "/api/admin/panel": ["GET", "POST"],
  "/api/admin/overview": ["GET", "POST"],
  "/api/admin/orders/receipt": ["GET", "POST"],
  "/api/admin/users": ["GET", "POST"],
  "/api/admin/users/delete": ["POST"],
  "/api/admin/users/history": ["GET", "POST"],
  "/api/admin/users/impersonate": ["POST"],
  "/api/admin/credits/history": ["GET", "POST"],
  "/api/admin/messages": ["GET", "POST"],
  "/api/admin/messages/send": ["POST"],
  "/api/admin/downloads/free-stats": ["GET", "POST"],
  "/api/admin/settings": ["GET", "POST"],
  "/api/admin/change-password": ["POST"],
  "/api/admin/commands": ["POST"],
  "/api/admin/telegram/webhook-info": ["GET", "POST"],
  "/api/admin/telegram/set-webhook": ["POST"],
  "/api/admin/telegram/delete-webhook": ["POST"],
  "/api/admin/telegram/check-url": ["POST"],
  "/api/admin/telegram/dispatch": ["POST"],
  "/api/khqr/confirm": ["POST"],
  "/api/credits/grant": ["POST"],
  "/api/credits/clear": ["POST"]
});

function sendJson(res, statusCode, payload, corsOrigin = "*", extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": corsOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": ALLOWED_CORS_HEADERS,
    ...extraHeaders
  });
  res.end(body);
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error("Payload too large");
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function parseJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    const err = new Error("Invalid JSON request body");
    err.statusCode = 400;
    throw err;
  }
}

async function parseMultipartBody(req) {
  const raw = await readRawBody(req);
  const response = new Response(raw, { headers: req.headers });
  const form = await response.formData();
  const fields = {};
  const files = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") {
      fields[key] = value;
    } else if (value && typeof value.arrayBuffer === "function") {
      const ab = await value.arrayBuffer();
      files[key] = {
        buffer: Buffer.from(ab),
        filename: value.name || `${key}.bin`,
        contentType: value.type || "application/octet-stream"
      };
    }
  }
  return { fields, files };
}

function safeTimingEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractAdminSecret(req) {
  const headerSecret = req.headers["x-admin-secret"];
  if (headerSecret) return String(headerSecret);
  const auth = String(req.headers.authorization || "");
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

function formatDbUnavailableMessage(err) {
  const msg = String(err?.message || "Connection failed");
  if (/ENOTFOUND\s+db\.[a-z0-9]+\.supabase\.co/i.test(msg)) {
    return `External PostgreSQL database unavailable: ${msg} (Use Supabase IPv4 Connection Pooler URI '*.pooler.supabase.com' in DATABASE_URL for Vercel/IPv4)`;
  }
  return `External PostgreSQL database unavailable: ${msg}`;
}

/**
 * Create standalone Admin HTTP server & Vercel requestHandler backed by shared PostgreSQL.
 */
function createAdminServer(options = {}) {
  const config = options.config || loadConfig(options.configOverrides);
  let store = options.store || null;
  let storeConfigError = null;
  if (!store) {
    try {
      store = new OrderStore({
        connectionString: config.databaseUrl,
        host: config.pgHost,
        port: config.pgPort,
        user: config.pgUser,
        password: config.pgPassword,
        database: config.pgDatabase,
        ssl: config.pgSsl,
        pool: options.pgPool
      });
    } catch (err) {
      storeConfigError = err;
    }
  }
  const fetchFn = options.fetchFn || fetch;
  const telegram =
    options.telegram ||
    new TelegramClient({
      botToken: config.telegramBotToken,
      defaultChatId: config.telegramChatId,
      fetchFn
    });

  const adminController = store
    ? createAdminController({
        config,
        store,
        telegram,
        fetchFn,
        parseJsonBody,
        parseMultipartBody,
        safeTimingEqual
      })
    : null;

  function requireAdmin(req, res, cfg = config, origin = corsOriginFallback()) {
    const candidate = extractAdminSecret(req);
    const valid =
      adminController && typeof adminController.verifyAdminSecret === "function"
        ? adminController.verifyAdminSecret(candidate)
        : Boolean(cfg.adminSecret && safeTimingEqual(candidate, cfg.adminSecret));
    if (!valid) {
      sendJson(res, 401, { ok: false, error: "Unauthorized admin secret" }, origin);
      return false;
    }
    return true;
  }

  function corsOriginFallback() {
    return config.allowedOrigin;
  }

  let initError = storeConfigError;
  let initPromise = null;
  let refreshPromise = null;
  let isStoreReady = false;

  async function ensureReady() {
    if (storeConfigError) {
      initError = storeConfigError;
      throw storeConfigError;
    }
    if (!isStoreReady) {
      if (!initPromise) {
        initPromise = (async () => {
          try {
            if (store && typeof store.init === "function") {
              await store.init();
            }
            if (adminController) {
              adminController.applyStoredSettings();
            }
            initError = null;
            isStoreReady = true;
          } catch (err) {
            initError = err;
            initPromise = null;
            throw err;
          }
        })();
      }
      return initPromise;
    }
    if (process.env.VERCEL && store && typeof store.refresh === "function") {
      if (!refreshPromise) {
        refreshPromise = store
          .refresh()
          .then(() => {
            if (adminController) adminController.applyStoredSettings();
          })
          .finally(() => {
            refreshPromise = null;
          });
      }
      await refreshPromise;
    }
  }

  const ready = ensureReady();
  ready.catch(() => {});

  function serveStaticFile(reqPath, res) {
    let decoded;
    try {
      decoded = decodeURIComponent(reqPath);
    } catch {
      sendJson(res, 400, { ok: false, error: "Malformed URL path" }, config.allowedOrigin);
      return;
    }
    if (decoded.includes("\0")) {
      sendJson(res, 400, { ok: false, error: "Invalid path" }, config.allowedOrigin);
      return;
    }

    const normalizedRel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
    const firstSegment = normalizedRel.split("/")[0].toLowerCase();
    if (BLOCKED_TOP_PATHS.has(firstSegment) || firstSegment.startsWith(".")) {
      sendJson(res, 403, { ok: false, error: "Forbidden" }, config.allowedOrigin);
      return;
    }

    const resolved = path.resolve(config.rootDir, normalizedRel);
    if (!resolved.startsWith(config.rootDir + path.sep)) {
      sendJson(res, 403, { ok: false, error: "Forbidden" }, config.allowedOrigin);
      return;
    }

    const sendFile = (filePath) => {
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": [".html", ".js", ".css"].includes(ext) ? "no-cache" : "public, max-age=3600"
      });
      fs.createReadStream(filePath).pipe(res);
    };

    fs.stat(resolved, (err, stats) => {
      if (err) {
        sendJson(res, 404, { ok: false, error: "Not found" }, config.allowedOrigin);
        return;
      }
      if (stats.isDirectory()) {
        if (!decoded.endsWith("/")) {
          res.writeHead(302, { Location: `${reqPath}/` });
          res.end();
          return;
        }
        const indexPath = path.join(resolved, "index.html");
        fs.stat(indexPath, (idxErr, idxStats) => {
          if (idxErr || !idxStats.isFile()) {
            sendJson(res, 404, { ok: false, error: "Not found" }, config.allowedOrigin);
            return;
          }
          sendFile(indexPath);
        });
        return;
      }
      if (!stats.isFile()) {
        sendJson(res, 404, { ok: false, error: "Not found" }, config.allowedOrigin);
        return;
      }
      sendFile(resolved);
    });
  }

  async function requestHandler(req, res) {
    const corsOrigin = config.allowedOrigin;

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": corsOrigin,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": ALLOWED_CORS_HEADERS
      });
      res.end();
      return;
    }

    const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const routedApiPath = urlObj.searchParams.get("__api_path");
    if (routedApiPath && routedApiPath.startsWith("/api/")) {
      urlObj.pathname = routedApiPath;
      urlObj.searchParams.delete("__api_path");
    }
    const pathname = urlObj.pathname;

    try {
      if (pathname.startsWith("/api/")) {
        try {
          await ensureReady();
        } catch (dbErr) {
          sendJson(
            res,
            503,
            {
              ok: false,
              service: "laormen-bw-backend",
              databaseEngine: "postgresql",
              databaseConnected: false,
              error: formatDbUnavailableMessage(dbErr || initError)
            },
            corsOrigin
          );
          return;
        }
      }

      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(
          res,
          200,
          {
            ok: true,
            service: "laormen-bw-backend",
            role: "admin",
            databaseEngine: "postgresql",
            databaseConnected: !initError,
            telegramConfigured: Boolean(config.telegramBotToken),
            chatIdConfigured: Boolean(config.telegramChatId),
            bakongApiConfigured: Boolean(config.bakongApiToken),
            bakongId: config.bakongId
          },
          corsOrigin
        );
        return;
      }

      if (req.method === "GET" && pathname === "/api/telegram/bot-info") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const me = await adminController.getBotInfo();
        sendJson(res, 200, { ok: true, bot: me }, corsOrigin);
        return;
      }

      if (req.method === "GET" && pathname === "/api/telegram/chats") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const chats = await adminController.discoverChats();
        sendJson(res, 200, { ok: true, chats }, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/telegram/test") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = await parseJsonBody(req);
        const out = await adminController.sendTelegramTestMessage(body, "/api/telegram/test");
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/telegram/notify") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const out = await adminController.handleTelegramNotify(req, "/api/telegram/notify");
        sendJson(res, out.statusCode, out.body, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/telegram/webhook") {
        const out = await adminController.handleTelegramCallbackWebhook(req, "/api/telegram/webhook");
        sendJson(res, out.statusCode, out.body, corsOrigin);
        return;
      }

      if (
        (req.method === "POST" || req.method === "GET") &&
        (pathname === "/api/admin/panel" || pathname === "/api/admin" || pathname === "/api/admin/users")
      ) {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = req.method === "POST" ? await parseJsonBody(req) : {};
        const defaultAction = pathname === "/api/admin/users" ? "get_users" : "overview";
        const action = String(
          body.action || body.command || urlObj.searchParams.get("action") || defaultAction
        ).trim();
        const filter = String(body.filter || urlObj.searchParams.get("filter") || "all").trim();
        const query = String(body.q || urlObj.searchParams.get("q") || "").trim();

        const out = await adminController.handlePanelAction({
          method: req.method,
          action,
          filter,
          query,
          body,
          pathname
        });
        sendJson(res, out.statusCode, out.body, corsOrigin, out.headers || {});
        return;
      }

      if ((req.method === "GET" || req.method === "POST") && pathname === "/api/admin/overview") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        if (!process.env.VERCEL && store && typeof store.refreshMetaOnly === "function") {
          await store.refreshMetaOnly();
        }
        if (!process.env.VERCEL && store && typeof store.refreshDirectMessages === "function") {
          await store.refreshDirectMessages();
        }
        if (!process.env.VERCEL && store && typeof store.refreshWorkHistory === "function") {
          await store.refreshWorkHistory();
        }
        const body = req.method === "POST" ? await parseJsonBody(req) : {};
        const filterVal = String(body.filter || urlObj.searchParams.get("filter") || "all").trim();
        const qVal = String(body.q || urlObj.searchParams.get("q") || "").trim();
        sendJson(res, 200, { ok: true, ...adminController.getOverview(filterVal, qVal) }, corsOrigin);
        return;
      }

      if ((req.method === "GET" || req.method === "POST") && pathname === "/api/admin/users/history") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        if (!process.env.VERCEL && store && typeof store.refreshMetaOnly === "function") {
          await store.refreshMetaOnly();
        }
        if (!process.env.VERCEL && store && typeof store.refreshWorkHistory === "function") {
          await store.refreshWorkHistory();
        }
        const body = req.method === "POST" ? await parseJsonBody(req) : {};
        const phone = String(
          body.phone || body.userId || body.targetKey || urlObj.searchParams.get("phone") || urlObj.searchParams.get("userId") || urlObj.searchParams.get("targetKey") || ""
        ).trim();
        const limit = Number(body.limit || urlObj.searchParams.get("limit") || 50) || 50;
        const out = adminController.getUserWorkHistory(phone, limit);
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if ((req.method === "GET" || req.method === "POST") && pathname === "/api/admin/orders/receipt") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = req.method === "POST" ? await parseJsonBody(req) : {};
        const orderId = String(body.orderId || urlObj.searchParams.get("orderId") || "").trim();
        const receipt = adminController.getOrderReceipt(orderId);
        sendJson(res, 200, { ok: true, ...receipt }, corsOrigin);
        return;
      }

      if ((req.method === "GET" || req.method === "POST") && pathname === "/api/admin/downloads/free-stats") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        if (!process.env.VERCEL && store && typeof store.refreshMetaOnly === "function") {
          await store.refreshMetaOnly();
        }
        const freeStats = adminController.getFreeDownloadStats();
        sendJson(res, 200, { ok: true, ...freeStats }, corsOrigin);
        return;
      }

      if ((req.method === "GET" || req.method === "POST") && pathname === "/api/admin/credits/history") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = req.method === "POST" ? await parseJsonBody(req) : {};
        const phone = String(body.phone || urlObj.searchParams.get("phone") || "").trim();
        const limit = Number(body.limit || urlObj.searchParams.get("limit") || 150) || 150;
        const out = adminController.getUserCreditHistory(phone, limit);
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if ((req.method === "GET" || req.method === "POST") && pathname === "/api/admin/messages") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = req.method === "POST" ? await parseJsonBody(req) : {};
        const targetKey = String(
          body.targetKey || body.accountId || body.phone || urlObj.searchParams.get("targetKey") || urlObj.searchParams.get("phone") || ""
        ).trim();
        const limit = Number(body.limit || urlObj.searchParams.get("limit") || 150) || 150;
        const markReadParam = urlObj.searchParams.get("markRead");
        const markRead = body.markRead !== undefined ? Boolean(body.markRead) : markReadParam !== "0" && markReadParam !== "false";
        const out = await adminController.getUserMessages(targetKey, { markRead, limit });
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/messages/send") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = await parseJsonBody(req);
        const out = await adminController.sendDirectMessageToUser(body);
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/users/impersonate") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = await parseJsonBody(req);
        const out = await adminController.createAdminTestLoginSession(body);
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if ((req.method === "GET" || req.method === "POST") && pathname === "/api/admin/settings") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        if (req.method === "GET") {
          sendJson(res, 200, { ok: true, settings: adminController.getSanitizedSettings() }, corsOrigin);
          return;
        }
        const body = await parseJsonBody(req);
        const settings = await adminController.saveSettings(body.settings || body, "/api/admin/settings");
        sendJson(res, 200, { ok: true, settings }, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/change-password") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = await parseJsonBody(req);
        const out = await adminController.changeAdminPassword(body);
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/commands") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = await parseJsonBody(req);
        const out = await adminController.handleAdminCommand(body);
        sendJson(res, out.statusCode, out.body, corsOrigin);
        return;
      }

      if ((req.method === "GET" || req.method === "POST") && pathname === "/api/admin/telegram/webhook-info") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const info = await adminController.getWebhookInfo();
        sendJson(res, 200, { ok: true, ...info }, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/telegram/set-webhook") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = await parseJsonBody(req);
        const out = await adminController.setWebhook(body, "/api/admin/telegram/set-webhook");
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/telegram/delete-webhook") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = await parseJsonBody(req);
        const out = await adminController.deleteWebhook(body, "/api/admin/telegram/delete-webhook");
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/telegram/check-url") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = await parseJsonBody(req);
        const out = await adminController.checkExternalWebhookUrl(body);
        sendJson(res, 200, out, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/telegram/dispatch") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const out = await adminController.handleOrderPayloadWebhook(req, "/api/admin/telegram/dispatch");
        sendJson(res, out.statusCode, out.body, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/khqr/confirm") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = await parseJsonBody(req);
        const out = await adminController.confirmKhqrOrder(body);
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/credits/grant") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = await parseJsonBody(req);
        const out = await adminController.grantAccountCredits(body);
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/credits/clear") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = await parseJsonBody(req);
        const out = await adminController.clearAccountCredits(body);
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/admin/users/delete") {
        if (!requireAdmin(req, res, config, corsOrigin)) return;
        const body = await parseJsonBody(req);
        const out = await adminController.deleteAdminUser(body);
        sendJson(res, 200, { ok: true, ...out }, corsOrigin);
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/api/media/")) {
        const fileName = pathname.slice("/api/media/".length);
        if (!/^[a-f0-9-]{8,64}\.(webp|png|jpe?g)$/i.test(fileName)) {
          sendJson(res, 400, { ok: false, error: "Invalid media filename" }, corsOrigin);
          return;
        }
        const mediaPath = path.resolve(config.mediaDir, fileName);
        if (!mediaPath.startsWith(config.mediaDir + path.sep)) {
          sendJson(res, 403, { ok: false, error: "Forbidden" }, corsOrigin);
          return;
        }
        fs.stat(mediaPath, (err, stats) => {
          if (err || !stats.isFile()) {
            sendJson(res, 404, { ok: false, error: "Media not found" }, corsOrigin);
            return;
          }
          const ext = path.extname(mediaPath).toLowerCase();
          res.writeHead(200, {
            "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
            "Cache-Control": "public, max-age=86400"
          });
          fs.createReadStream(mediaPath).pipe(res);
        });
        return;
      }

      const allowedMethods = API_ALLOWED_METHODS[pathname];
      if (allowedMethods && !allowedMethods.includes(req.method)) {
        sendJson(
          res,
          405,
          {
            ok: false,
            error: `Method ${req.method} is not allowed for ${pathname}`,
            allowedMethods
          },
          corsOrigin,
          { Allow: [...allowedMethods, "OPTIONS"].join(", ") }
        );
        return;
      }

      if (req.method === "GET") {
        serveStaticFile(pathname, res);
        return;
      }

      sendJson(res, 404, { ok: false, error: "API route not found" }, corsOrigin);
    } catch (err) {
      const code = err.statusCode || 500;
      sendJson(
        res,
        code,
        { ok: false, error: err.message || "Internal server error", ...(err.code ? { code: err.code } : {}) },
        corsOrigin
      );
    }
  }

  const server = http.createServer(requestHandler);

  return { server, requestHandler, config, store, telegram, adminController, ready };
}

module.exports = {
  createAdminServer
};
