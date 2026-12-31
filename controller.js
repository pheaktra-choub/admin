"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { verifyKhqrPayment } = require("./backend/khqr");
const { normalizeAccountKey, normalizeTelegramContact, hashSecret, verifySecretHash } = require("./backend/store");
const { TelegramClient, escapeHtml } = require("./backend/telegram");

const SAFE_IMAGE_EXT = new Set(["webp", "png", "jpg", "jpeg"]);
const SESSION_COOKIE_NAME = "lbw_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

function parseCookies(req) {
  const raw = String(req?.headers?.cookie || "");
  const out = {};
  if (!raw) return out;
  raw.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx <= 0) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) return;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  });
  return out;
}

function extractSessionToken(req) {
  const authHeader = String(req?.headers?.authorization || "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const xAuthToken = String(req?.headers?.["x-auth-token"] || req?.headers?.["x-session-token"] || "").trim();
  if (xAuthToken) return xAuthToken;
  const cookies = parseCookies(req);
  return String(cookies[SESSION_COOKIE_NAME] || "").trim();
}

function signSessionToken(sessionId, secret) {
  const sig = crypto.createHmac("sha256", String(secret)).update(String(sessionId)).digest("base64url");
  return `${sessionId}.${sig}`;
}

function verifySignedSessionToken(token, secret, safeEqual) {
  const raw = String(token || "").trim();
  const dotIdx = raw.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx >= raw.length - 1) return "";
  const sessionId = raw.slice(0, dotIdx);
  const sig = raw.slice(dotIdx + 1);
  if (!sessionId || !sig || !secret) return "";
  const expected = crypto.createHmac("sha256", String(secret)).update(sessionId).digest("base64url");
  const isEqual =
    typeof safeEqual === "function"
      ? safeEqual(sig, expected)
      : sig === expected;
  return isEqual ? sessionId : "";
}

function buildSessionCookieHeader(token, maxAgeSec = SESSION_TTL_SECONDS) {
  const cleanMaxAge = Math.max(0, Math.floor(Number(maxAgeSec) || 0));
  const encodedVal = token ? encodeURIComponent(String(token)) : "";
  return `${SESSION_COOKIE_NAME}=${encodedVal}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${cleanMaxAge}`;
}

function verifyTelegramLoginWidgetPayload(payload, botToken, safeEqual) {
  if (!botToken || !String(botToken).trim()) {
    return { ok: false, statusCode: 400, error: "សូមកំណត់ Telegram Bot Token ក្នុង Admin Panel ជាមុនសិន" };
  }
  if (!payload || typeof payload !== "object") {
    return { ok: false, statusCode: 400, error: "Invalid Telegram auth payload" };
  }
  const incomingHash = String(payload.hash || "").trim().toLowerCase();
  const id = String(payload.id || "").trim();
  const authDate = Number(payload.auth_date || 0);
  if (!incomingHash || !id || !Number.isFinite(authDate) || authDate <= 0) {
    return { ok: false, statusCode: 400, error: "Telegram auth payload requires id, auth_date, and hash" };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec - authDate > 86400 || authDate - nowSec > 300) {
    return { ok: false, statusCode: 401, error: "Telegram auth session expired" };
  }

  const allowedKeys = ["auth_date", "first_name", "id", "last_name", "photo_url", "username"];
  const dataCheckString = allowedKeys
    .filter((k) => payload[k] !== undefined && payload[k] !== null && String(payload[k]) !== "")
    .sort()
    .map((k) => `${k}=${String(payload[k])}`)
    .join("\n");

  const secretKey = crypto.createHash("sha256").update(String(botToken).trim()).digest();
  const expectedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex").toLowerCase();
  const isValid =
    typeof safeEqual === "function"
      ? safeEqual(incomingHash, expectedHash)
      : incomingHash === expectedHash;

  if (!isValid) {
    return { ok: false, statusCode: 401, error: "ការផ្ទៀងផ្ទាត់ Telegram signature មិនត្រឹមត្រូវទេ" };
  }

  return {
    ok: true,
    user: {
      id,
      username: String(payload.username || "").trim(),
      first_name: String(payload.first_name || "").trim(),
      last_name: String(payload.last_name || "").trim()
    }
  };
}

function isPublicHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const host = u.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.endsWith(".local")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function decodeBase64DataUrl(dataUrl, defaultName = "image.webp") {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  const trimmed = dataUrl.trim();
  if (!trimmed) return null;
  const m = trimmed.match(/^data:([^;]+);base64,(.+)$/s);
  if (m) {
    const contentType = m[1].trim().toLowerCase();
    const subtype = (contentType.split("/")[1] || "webp").replace(/[^a-z0-9]/g, "");
    const ext = SAFE_IMAGE_EXT.has(subtype) ? subtype : "webp";
    return {
      buffer: Buffer.from(m[2], "base64"),
      contentType,
      filename: defaultName.includes(".") ? defaultName : `${defaultName}.${ext}`
    };
  }
  return {
    buffer: Buffer.from(trimmed, "base64"),
    contentType: "image/webp",
    filename: defaultName
  };
}

function inferImageExtension(imageObj) {
  const ct = String(imageObj?.contentType || "").toLowerCase();
  if (ct.includes("png")) return "png";
  if (ct.includes("jpeg") || ct.includes("jpg")) return "jpg";
  if (ct.includes("webp")) return "webp";
  const ext = path.extname(String(imageObj?.filename || "")).replace(".", "").toLowerCase();
  return SAFE_IMAGE_EXT.has(ext) ? ext : "webp";
}

async function persistMediaAsset(imageObj, mediaDir, publicBaseUrl) {
  if (!imageObj || !imageObj.buffer || imageObj.buffer.length === 0 || !mediaDir) {
    return { fileName: "", publicUrl: "" };
  }
  await fs.promises.mkdir(mediaDir, { recursive: true });
  const ext = inferImageExtension(imageObj);
  const fileName = `${crypto.randomUUID()}.${ext}`;
  const targetPath = path.join(mediaDir, fileName);
  await fs.promises.writeFile(targetPath, imageObj.buffer);

  const cleanBase = String(publicBaseUrl || "").replace(/\/+$/, "");
  const publicUrl = isPublicHttpUrl(cleanBase) ? `${cleanBase}/api/media/${fileName}` : "";
  return { fileName, publicUrl };
}

function buildTextFromBody(body) {
  if (!body || typeof body !== "object") return "";
  if (body.telegram_caption) return String(body.telegram_caption);
  if (body.text) return String(body.text);
  if (body.message) return String(body.message);
  if (body.caption) return String(body.caption);
  return "";
}

/**
 * Extract order, text caption, KHQR fields, and image buffers/URLs from an incoming JSON or Multipart payload.
 */
async function extractPayloadData(req, { parseJsonBody, parseMultipartBody }) {
  const contentType = String(req.headers["content-type"] || "").toLowerCase();

  if (contentType.includes("multipart/form-data")) {
    const { fields, files } = await parseMultipartBody(req);
    const rawOrderJson = fields.order_json || fields.order_data || fields.order || "";
    let order = null;
    if (rawOrderJson) {
      try {
        order = typeof rawOrderJson === "string" ? JSON.parse(rawOrderJson) : rawOrderJson;
      } catch {
        const err = new Error("Invalid order_json payload");
        err.statusCode = 400;
        throw err;
      }
    }
    const rawSnapshotJson = fields.snapshot_json || fields.snapshot || "";
    let snapshot = null;
    if (rawSnapshotJson) {
      try {
        snapshot = typeof rawSnapshotJson === "string" ? JSON.parse(rawSnapshotJson) : rawSnapshotJson;
      } catch {
        snapshot = null;
      }
    }
    return {
      inputFormat: "multipart",
      isTest: fields.test === "true",
      source: fields.source || "Laormen BW Web",
      order,
      snapshot,
      caption: buildTextFromBody(fields),
      chatId: String(fields.chat_id || fields.chatId || "").trim(),
      khqrString: String(fields.khqr_string || fields.khqrString || "").trim(),
      md5: String(fields.khqr_md5 || fields.md5 || "").trim(),
      cardImage: files.card_image || files.photo || files.image || null,
      paymentSlip: files.payment_slip || null,
      cardImageUrl: isPublicHttpUrl(fields.card_image_url) ? fields.card_image_url.trim() : "",
      paymentSlipUrl: isPublicHttpUrl(fields.payment_slip_url) ? fields.payment_slip_url.trim() : ""
    };
  }

  const body = await parseJsonBody(req);
  if (body.test === true) {
    return {
      inputFormat: "json",
      isTest: true,
      source: body.source || "Laormen BW Web",
      chatId: String(body.chatId || body.chat_id || "").trim(),
      caption: buildTextFromBody(body)
    };
  }

  const order = body.order || body.order_data || body.data || null;
  const rawCardUrl = body.card_image_url || body.image_url || body.photo_url || body.photo || "";
  const rawSlipUrl = body.payment_slip_url || body.slip_url || "";
  const cardB64 = body.card_image_base64 || body.cardImageBase64 || body.image_base64 || "";
  const slipB64 = body.payment_slip_base64 || body.paymentSlipBase64 || "";

  return {
    inputFormat: "json",
    isTest: false,
    source: body.source || "Laormen BW Web",
    order,
    snapshot: body.snapshot && typeof body.snapshot === "object" ? body.snapshot : null,
    caption: buildTextFromBody(body),
    chatId: String(body.chatId || body.chat_id || "").trim(),
    khqrString: String(body.khqrString || body.khqr_string || "").trim(),
    md5: String(body.md5 || body.khqr_md5 || "").trim(),
    cardImage: decodeBase64DataUrl(cardB64, `${order?.orderId || "card"}.webp`),
    paymentSlip: decodeBase64DataUrl(slipB64, "payment-slip.webp"),
    cardImageUrl: isPublicHttpUrl(rawCardUrl) ? String(rawCardUrl).trim() : "",
    paymentSlipUrl: isPublicHttpUrl(rawSlipUrl) ? String(rawSlipUrl).trim() : ""
  };
}

/**
 * Build sanitized HTML caption for Telegram notification from normalized order payload.
 */
function buildTelegramCaption(order, khqrMeta = null) {
  const card = order.cardData || {};
  const customer = order.customer || {};
  const payment = order.payment || {};
  const design = order.design || {};

  const recipientDisplay = card.recipient || card.recipientName || "-";
  const lines = [
    `🎉 <b>ការបញ្ជាទិញលិខិតជូនពរឌីជីថលថ្មី (ល្អមែន BW)</b>`,
    `🆔 <b>លេខកូដ:</b> <code>${escapeHtml(order.orderId)}</code>`,
    `📌 <b>ឱកាស:</b> ${escapeHtml(card.occasionTitle || "-")}`,
    `🎁 <b>ជូនចំពោះ:</b> ${escapeHtml(recipientDisplay)}`,
    `✍️ <b>អ្នកផ្ញើ:</b> ${escapeHtml(card.sender || "-")} (${escapeHtml(card.role || "-")})`,
    `──────────────`,
    `👤 <b>អតិថិជន:</b> ${escapeHtml(customer.name || "-")}`,
    `📞 <b>ទូរស័ព្ទ/Telegram:</b> ${escapeHtml(customer.phone || "-")}${customer.telegram ? ` (${escapeHtml(customer.telegram)})` : ""}`
  ];

  if (order.gateMode === "payment" && payment) {
    const usd = Number(payment.amountUsd || 0).toFixed(2);
    const khr = Number(payment.amountKhr || 0).toLocaleString("en-US");
    const refPart = payment.reference ? ` • Ref: <code>${escapeHtml(payment.reference)}</code>` : "";
    lines.push(`💳 <b>ការទូទាត់:</b> ${escapeHtml(payment.method || "KHQR")} • $${usd} (${khr}៛)${refPart}`);
    const statusText = order.paymentStatus === "PAID" ? "✅ បានបញ្ជាក់ការបង់ប្រាក់" : "⏳ កំពុងរង់ចាំការផ្ទៀងផ្ទាត់ KHQR";
    lines.push(`🔐 <b>ស្ថានភាពទូទាត់:</b> ${statusText}`);
    if (khqrMeta && khqrMeta.md5) {
      lines.push(`🧾 <b>KHQR MD5:</b> <code>${escapeHtml(khqrMeta.md5)}</code>`);
    }
  } else {
    lines.push(`💳 <b>ប្រភេទ:</b> ចុះឈ្មោះសមាជិក (Member)`);
  }

  if (design.templateName) {
    const layerParts = [];
    if (design.bgId) layerParts.push(`BG: ${escapeHtml(design.bgId)}`);
    if (design.frameId) layerParts.push(`Frame: ${escapeHtml(design.frameId)}`);
    const suffix = layerParts.length ? ` | ${layerParts.join(" | ")}` : "";
    lines.push(`🎨 <b>គំរូ:</b> ${escapeHtml(design.templateName)} (9:13)${suffix}`);
  }

  if (order.exportWatermarkStatus) {
    const wmText =
      order.exportWatermarkStatus === "CLEAN"
        ? order.exportUnlockMethod === "telegram"
          ? "✅ គ្មាន Watermark (បញ្ជូនទៅ Telegram)"
          : "✅ គ្មាន Watermark (មាន Credit / ទូទាត់រួច)"
        : "💧 មាន Watermark";
    lines.push(`🖼️ <b>ស្ថានភាព Watermark:</b> ${wmText}`);
  }

  return lines.join("\n").slice(0, 1024);
}

function maskSecret(val) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "*".repeat(s.length);
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

function resolveCanonicalPlan(planId, config) {
  if (!planId) return null;
  return config.plans[String(planId).trim()] || null;
}

function isSelfWebhookLoop(targetUrl, config) {
  try {
    const target = new URL(targetUrl);
    const p = target.pathname.replace(/\/+$/, "");
    const isPayloadRoute =
      p === "/api/webhook/order" ||
      p === "/api/webhook/telegram" ||
      p === "/api/admin/telegram/dispatch";
    if (!isPayloadRoute) return false;
    if (config.publicBaseUrl) {
      try {
        const pub = new URL(config.publicBaseUrl);
        if (target.host.toLowerCase() === pub.host.toLowerCase()) return true;
      } catch { }
    }
    const host = target.hostname.toLowerCase();
    const port = target.port || (target.protocol === "https:" ? "443" : "80");
    return (
      (host === "localhost" || host === "127.0.0.1" || host === "::1") &&
      Number(port) === Number(config.port || 3000)
    );
  } catch {
    return false;
  }
}

function buildCleanSettingsPatch(body = {}) {
  const patch = {};
  const checkHttpUrl = (val, field) => {
    const clean = String(val || "").trim();
    if (!clean) return "";
    if (!/^https?:\/\/.+/i.test(clean)) {
      const err = new Error(`${field} must start with http:// or https://`);
      err.statusCode = 400;
      throw err;
    }
    return clean;
  };

  if (typeof body.telegramBotToken === "string" && body.telegramBotToken.trim()) {
    patch.telegramBotToken = body.telegramBotToken.trim();
  }
  if (body.telegramChatId !== undefined) {
    patch.telegramChatId = String(body.telegramChatId).trim();
  }
  if (typeof body.telegramWebhookSecret === "string" && body.telegramWebhookSecret.trim()) {
    patch.telegramWebhookSecret = body.telegramWebhookSecret.trim();
  }
  if (body.clearTelegramWebhookSecret === true) {
    patch.telegramWebhookSecret = "";
  }
  if (body.publicBaseUrl !== undefined) {
    patch.publicBaseUrl = checkHttpUrl(body.publicBaseUrl, "publicBaseUrl").replace(/\/+$/, "");
  }
  if (body.webhookUrl !== undefined) {
    patch.webhookUrl = checkHttpUrl(body.webhookUrl, "webhookUrl");
  }
  if (body.webhookFormat !== undefined) {
    patch.webhookFormat = body.webhookFormat === "multipart" ? "multipart" : "json";
  }
  if (typeof body.bakongId === "string" && body.bakongId.trim()) {
    patch.bakongId = body.bakongId.trim();
  }
  if (typeof body.merchantName === "string" && body.merchantName.trim()) {
    patch.merchantName = body.merchantName.trim();
  }
  if (typeof body.merchantCity === "string" && body.merchantCity.trim()) {
    patch.merchantCity = body.merchantCity.trim();
  }
  if (body.defaultCreditCost !== undefined) {
    const cost = Number(body.defaultCreditCost);
    if (!Number.isFinite(cost) || cost < 1 || cost > 100) {
      const err = new Error("defaultCreditCost must be between 1 and 100");
      err.statusCode = 400;
      throw err;
    }
    patch.defaultCreditCost = Math.round(cost);
  }
  if (body.requireDownloadCredit !== undefined) {
    patch.requireDownloadCredit = Boolean(body.requireDownloadCredit);
  }
  if (body.freeTelegramDispatch !== undefined) {
    patch.freeTelegramDispatch = Boolean(body.freeTelegramDispatch);
  }
  if (body.maintenanceMode !== undefined) {
    patch.maintenanceMode = Boolean(body.maintenanceMode);
  }
  if (body.announcementKm !== undefined) {
    patch.announcementKm = String(body.announcementKm).trim().slice(0, 400);
  }
  return patch;
}

/**
 * Create the Admin Controller responsible for:
 * - Telegram Bot & Webhook settings/lifecycle management
 * - Receiving order/card payloads (JSON & Multipart) and dispatching to Telegram / External Webhooks
 * - Admin overview, user credit management, and KHQR order confirmation
 */
function createAdminController({
  config,
  store,
  telegram,
  fetchFn = fetch,
  parseJsonBody,
  parseMultipartBody,
  safeTimingEqual
}) {
  let cachedBotToken = "";
  let cachedBotInfo = null;

  function applyStoredSettings() {
    const saved = store.getSettings();
    if (saved.telegramBotToken) config.telegramBotToken = String(saved.telegramBotToken).trim();
    if (saved.telegramChatId !== undefined) config.telegramChatId = String(saved.telegramChatId).trim();
    if (saved.telegramWebhookSecret !== undefined) config.telegramWebhookSecret = String(saved.telegramWebhookSecret).trim();
    if (saved.publicBaseUrl !== undefined) config.publicBaseUrl = String(saved.publicBaseUrl).trim().replace(/\/+$/, "");
    if (saved.webhookUrl !== undefined) config.webhookUrl = String(saved.webhookUrl).trim();
    if (saved.webhookFormat !== undefined) config.webhookFormat = saved.webhookFormat === "multipart" ? "multipart" : "json";
    if (saved.bakongId) config.bakongId = String(saved.bakongId).trim();
    if (saved.merchantName) config.merchantName = String(saved.merchantName).trim();
    if (saved.merchantCity) config.merchantCity = String(saved.merchantCity).trim();
    if (saved.defaultCreditCost !== undefined) config.defaultCreditCost = Math.max(1, Number(saved.defaultCreditCost) || 1);
    if (saved.requireDownloadCredit !== undefined) config.requireDownloadCredit = Boolean(saved.requireDownloadCredit);
    if (saved.freeTelegramDispatch !== undefined) config.freeTelegramDispatch = Boolean(saved.freeTelegramDispatch);
    if (saved.maintenanceMode !== undefined) config.maintenanceMode = Boolean(saved.maintenanceMode);
    if (saved.announcementKm !== undefined) config.announcementKm = String(saved.announcementKm).trim();

    if (telegram) {
      if (config.telegramBotToken) telegram.botToken = config.telegramBotToken;
      telegram.defaultChatId = config.telegramChatId || "";
    }
    if (cachedBotToken !== config.telegramBotToken) {
      cachedBotToken = config.telegramBotToken;
      cachedBotInfo = null;
    }
  }

  function verifyAdminSecret(candidate) {
    const raw = String(candidate || "").trim();
    if (!raw) return false;
    const saved = store && typeof store.getSettings === "function" ? store.getSettings() : {};
    if (saved && saved.adminSecretSalt && saved.adminSecretHash) {
      return verifySecretHash(raw, saved.adminSecretSalt, saved.adminSecretHash);
    }
    return Boolean(config.adminSecret && safeTimingEqual(raw, config.adminSecret));
  }

  function getSanitizedSettings() {
    const saved = store.getSettings();
    return {
      telegramBotTokenConfigured: Boolean(config.telegramBotToken),
      telegramBotTokenMasked: maskSecret(config.telegramBotToken),
      telegramChatId: config.telegramChatId || "",
      telegramWebhookSecretConfigured: Boolean(config.telegramWebhookSecret),
      publicBaseUrl: config.publicBaseUrl || "",
      webhookUrl: config.webhookUrl || "",
      webhookFormat: config.webhookFormat === "multipart" ? "multipart" : "json",
      bakongId: config.bakongId || "",
      merchantName: config.merchantName || "",
      merchantCity: config.merchantCity || "",
      bakongApiConfigured: Boolean(config.bakongApiToken),
      defaultCreditCost: Math.max(1, Number(config.defaultCreditCost) || 1),
      requireDownloadCredit: config.requireDownloadCredit !== false,
      freeTelegramDispatch: config.freeTelegramDispatch !== false,
      maintenanceMode: Boolean(config.maintenanceMode),
      announcementKm: config.announcementKm || "",
      customAdminPasswordConfigured: Boolean(saved && saved.adminSecretHash),
      adminPasswordUpdatedAt: (saved && saved.adminSecretUpdatedAt) || "",
      updatedAt: saved.updatedAt || ""
    };
  }

  async function changeAdminPassword(rawBody = {}) {
    const currentPassword = String(rawBody.currentPassword || "").trim();
    const newPassword = String(rawBody.newPassword || "").trim();
    const confirmPassword = rawBody.confirmPassword !== undefined ? String(rawBody.confirmPassword || "").trim() : newPassword;

    if (!currentPassword || !verifyAdminSecret(currentPassword)) {
      const err = new Error("លេខសម្ងាត់បច្ចុប្បន្នមិនត្រឹមត្រូវទេ");
      err.statusCode = 400;
      throw err;
    }
    if (newPassword.length < 6) {
      const err = new Error("លេខសម្ងាត់ថ្មីត្រូវមានយ៉ាងតិច ៦ តួអក្សរ");
      err.statusCode = 400;
      throw err;
    }
    if (newPassword.length > 128) {
      const err = new Error("លេខសម្ងាត់ថ្មីវែងពេក (អតិបរមា ១២៨ តួអក្សរ)");
      err.statusCode = 400;
      throw err;
    }
    if (confirmPassword !== newPassword) {
      const err = new Error("លេខសម្ងាត់ថ្មី និងការបញ្ជាក់មិនដូចគ្នាទេ");
      err.statusCode = 400;
      throw err;
    }
    if (safeTimingEqual(newPassword, currentPassword)) {
      const err = new Error("លេខសម្ងាត់ថ្មីត្រូវតែខុសពីលេខសម្ងាត់ចាស់");
      err.statusCode = 400;
      throw err;
    }

    const { salt, hash } = hashSecret(newPassword);
    const updatedAt = new Date().toISOString();
    await store.updateSettings({
      adminSecretSalt: salt,
      adminSecretHash: hash,
      adminSecretUpdatedAt: updatedAt
    });
    await store.recordWebhookLog({
      direction: "outgoing",
      route: "/api/admin/change-password",
      ok: true,
      status: "SAVED",
      detail: "Admin password updated"
    }).catch(() => {});
    return {
      updatedAt,
      customAdminPasswordConfigured: true,
      settings: getSanitizedSettings()
    };
  }

  async function saveSettings(rawBody = {}, routeTag = "/api/admin/settings") {
    const patch = buildCleanSettingsPatch(rawBody);
    await store.updateSettings(patch);
    applyStoredSettings();
    const settings = getSanitizedSettings();
    await store.recordWebhookLog({
      direction: "outgoing",
      route: routeTag,
      ok: true,
      status: "SAVED",
      detail: `Updated keys: ${Object.keys(patch).join(", ") || "none"}`
    }).catch(() => { });
    return settings;
  }

  function sanitizeOrderForOverview(order) {
    if (!order || typeof order !== "object") return order;
    const {
      receiptImageDataUrl,
      cardImageDataUrl,
      paymentSlip,
      ...rest
    } = order;
    const hasSlip = Boolean(
      receiptImageDataUrl ||
        order.receiptSubmitted ||
        (paymentSlip && typeof paymentSlip === "object" && paymentSlip.dataUrl)
    );
    return {
      ...rest,
      hasReceiptSlip: hasSlip,
      receiptSubmitted: hasSlip,
      receiptSubmittedAt: order.receiptSubmittedAt || "",
      receiptAccountName: order.receiptAccountName || order.customer?.payerAccountName || "",
      receiptFilename: order.receiptFilename || "",
      receiptMimeType: order.receiptMimeType || "",
      receiptSizeBytes: Number(order.receiptSizeBytes || 0) || 0
    };
  }

  function getOverview(filter = "all", query = "") {
    const summary = store.getAdminUsersSummary();
    const hasFilter = (filter && filter !== "all") || Boolean(query);
    const users = hasFilter ? store.filterAdminUsers(summary.users, filter, query) : summary.users;
    const allOrders = store.listOrders();
    const recentOrders = allOrders.slice(0, 30).map(sanitizeOrderForOverview);
    const pendingReceiptCount = allOrders.filter(
      (o) =>
        Boolean(o.receiptImageDataUrl || o.receiptSubmitted) &&
        o.paymentStatus !== "PAID" &&
        o.paymentStatus !== "REJECTED"
    ).length;
    const totalReceiptsCount = allOrders.filter((o) =>
      Boolean(o.receiptImageDataUrl || o.receiptSubmitted)
    ).length;
    const pendingOrderCount = allOrders.filter(
      (o) =>
        o.paymentStatus !== "PAID" &&
        o.paymentStatus !== "REJECTED" &&
        (o.gateMode === "payment" || Boolean(o.receiptImageDataUrl || o.receiptSubmitted))
    ).length;
    return {
      stats: {
        ...(summary.stats || {}),
        pendingReceiptCount,
        pendingOrderCount,
        totalReceiptsCount
      },
      users,
      recentOrders,
      webhookLogs: store.listWebhookLogs(30),
      settings: getSanitizedSettings()
    };
  }

  function getOrderReceipt(orderId) {
    const cleanId = String(orderId || "").trim();
    if (!cleanId) {
      const err = new Error("orderId is required");
      err.statusCode = 400;
      throw err;
    }
    const order = store.getOrder(cleanId);
    if (!order) {
      const err = new Error("Order not found");
      err.statusCode = 404;
      throw err;
    }
    const receiptDataUrl = String(
      order.receiptImageDataUrl ||
        (order.paymentSlip && typeof order.paymentSlip === "object" ? order.paymentSlip.dataUrl : "") ||
        ""
    ).trim();
    if (!receiptDataUrl) {
      const err = new Error("មិនមានរូបភាពវិក្កយបត្រសម្រាប់ Order នេះទេ");
      err.statusCode = 404;
      throw err;
    }
    return {
      orderId: order.orderId,
      paymentStatus: order.paymentStatus || "PENDING_VERIFICATION",
      receiptSubmitted: true,
      receiptSubmittedAt: order.receiptSubmittedAt || order.updatedAt || order.createdAt || "",
      receiptAccountName: order.receiptAccountName || order.customer?.payerAccountName || "",
      receiptFilename: order.receiptFilename || "payment-receipt.jpg",
      receiptMimeType: order.receiptMimeType || "image/jpeg",
      receiptSizeBytes: Number(order.receiptSizeBytes || 0) || 0,
      receiptImageDataUrl: receiptDataUrl,
      customer: order.customer || {},
      payment: order.payment || {}
    };
  }

  function getUsers(filter = "all", query = "") {
    const summary = store.getAdminUsersSummary();
    const users = store.filterAdminUsers(summary.users, filter, query);
    return { filter, stats: summary.stats, users };
  }

  function getFreeDownloadStats() {
    if (typeof store.getFreeDownloadStats === "function") {
      return store.getFreeDownloadStats();
    }
    return { totalFreeDownloads: 0, freeDownloadsCount: 0, lastFreeDownloadAt: "", recentFreeDownloads: [] };
  }

  async function grantAccountCredits(body = {}) {
    const phone = String(body.phone || body.accountId || "").trim();
    if (!phone) {
      const err = new Error("phone is required");
      err.statusCode = 400;
      throw err;
    }
    const isAbsolute = body.credits !== undefined && body.delta === undefined && body.amount === undefined;
    const val = isAbsolute ? body.credits : (body.delta !== undefined ? body.delta : body.amount);
    const orderId = String(body.orderId || "").trim();
    const account = await store.grantCredits(phone, val, {
      absolute: isAbsolute,
      note: body.note,
      orderId,
      allowDuplicateOrderGrant: Boolean(body.allowDuplicateOrderGrant || body.force),
      source: body.source || (orderId ? "order-credit" : "admin-manual"),
      actor: body.actor || "admin-panel"
    });
    const usedCredits = Math.max(
      0,
      Number(account.usedCredits) || 0,
      Array.isArray(account.unlockedOrderIds) ? account.unlockedOrderIds.length : 0
    );
    return {
      phone: account.accountKey,
      credits: account.credits,
      usedCredits,
      totalCredits: account.credits + usedCredits
    };
  }

  async function clearAccountCredits(body = {}) {
    const phone = String(body.phone || body.accountId || "").trim();
    if (!phone) {
      const err = new Error("phone is required");
      err.statusCode = 400;
      throw err;
    }
    return store.clearAccountCredits(phone, {
      note: body.note,
      actor: body.actor || "admin-panel"
    });
  }

  async function deleteAdminUser(body = {}) {
    const targetId = String(body.accountId || body.phone || body.id || "").trim();
    if (!targetId) {
      const err = new Error("accountId or phone is required");
      err.statusCode = 400;
      throw err;
    }
    return store.deleteAccount(targetId);
  }

  function getUserCreditHistory(phone = "", limit = 150) {
    const cleanPhone = String(phone || "").trim();
    const summary = store.getAdminUsersSummary();
    const summaryUser = cleanPhone
      ? summary.users.find((u) => u.phone === cleanPhone || u.id === cleanPhone) || null
      : null;
    const acc = cleanPhone ? store.getAccount(cleanPhone) : null;
    const ledger = typeof store.listCreditLedger === "function"
      ? store.listCreditLedger({ phone: cleanPhone, limit })
      : [];
    const unlockedOrderIds = acc && Array.isArray(acc.unlockedOrderIds)
      ? [...acc.unlockedOrderIds].reverse()
      : [];
    const paidOrders = cleanPhone
      ? store
          .listOrders()
          .filter((o) => String(o?.customer?.phone || o?.unlockedByPhone || "").trim() === cleanPhone)
          .slice(0, 50)
          .map(sanitizeOrderForOverview)
      : [];
    return {
      phone: cleanPhone,
      stats: summary.stats,
      summaryUser,
      ledger,
      unlockedOrderIds,
      paidOrders
    };
  }

  function sanitizeWorkHistoryForAdmin(row, { unlockedSet, paidOrderSet, freeDlByOrderMap } = {}) {
    if (!row || typeof row !== "object") return null;
    const t = row.texts && typeof row.texts === "object" ? row.texts : {};
    const snap = row.snapshot && typeof row.snapshot === "object" ? row.snapshot : {};
    const form = snap.form && typeof snap.form === "object" ? snap.form : {};
    const design = snap.design && typeof snap.design === "object" ? snap.design : {};
    const cleanText = (v, max = 180) => String(v || "").replace(/\s+/g, " ").trim().slice(0, max);

    const recipient = cleanText(t.recipient || form.recipient || "", 120);
    const sender = cleanText(t.sender || form.sender || "", 120);
    const role = cleanText(t.role || form.role || "", 120);
    const occasionTitle = cleanText(row.occasionTitle || t.occasionTitle || form.occasionTitle || "", 140);
    const bannerLine1 = cleanText(t.bannerLine1 || form.bannerLine1 || "", 140);
    const bannerLine2 = cleanText(t.bannerLine2 || form.bannerLine2 || "", 140);
    const greeting = cleanText(t.greeting || form.greeting || "", 260);
    const orderId = String(row.orderId || "").trim();
    const unlockedByCredit = Boolean(orderId && unlockedSet && unlockedSet.has(orderId));
    const paidOrder = Boolean(orderId && paidOrderSet && paidOrderSet.has(orderId));

    return {
      id: String(row.id || ""),
      userId: String(row.userId || ""),
      orderId,
      occasionId: String(row.occasionId || form.occasionId || "khmer-new-year"),
      occasionTitle,
      templateId: String(row.templateId || snap.selectedTemplateId || ""),
      templateName: cleanText(row.templateName || snap.templateName || "", 120),
      bgId: String(row.bgId || design.bgId || ""),
      frameId: String(row.frameId || design.frameId || ""),
      recipient,
      sender,
      role,
      bannerLine1,
      bannerLine2,
      greeting,
      personLabel: recipient || sender,
      hasPhoto: Boolean(snap.photoState && typeof snap.photoState.src === "string" && snap.photoState.src.trim()),
      unlockedByCredit,
      paidOrder,
      unlockedClean: unlockedByCredit || paidOrder,
      freeDownloadsCount: orderId && freeDlByOrderMap ? Number(freeDlByOrderMap.get(orderId) || 0) : 0,
      createdAt: String(row.createdAt || ""),
      updatedAt: String(row.updatedAt || row.createdAt || "")
    };
  }

  function getUserWorkHistory(phone = "", limit = 50) {
    const cleanPhone = String(phone || "").trim();
    if (!cleanPhone) {
      const err = new Error("phone is required");
      err.statusCode = 400;
      throw err;
    }
    const summary = store.getAdminUsersSummary();
    const summaryUser =
      summary.users.find((u) => u.phone === cleanPhone || u.id === cleanPhone) || null;
    const isGuest = cleanPhone.startsWith("session:");
    const acc = !isGuest ? store.getAccount(cleanPhone) : null;
    const unlockedSet = new Set(
      acc && Array.isArray(acc.unlockedOrderIds)
        ? acc.unlockedOrderIds.map((id) => String(id || "").trim()).filter(Boolean)
        : []
    );
    const paidOrderSet = new Set();
    if (!isGuest) {
      for (const ord of store.listOrders()) {
        if (!ord || ord.customerAccountDeleted) continue;
        const ordPhone = String(ord?.customer?.phone || ord?.unlockedByPhone || "").trim();
        if (ordPhone !== cleanPhone) continue;
        if (ord.paymentStatus === "PAID" || ord.creditUnlocked) {
          if (ord.orderId) paidOrderSet.add(String(ord.orderId));
        }
      }
    }

    const freeStats = typeof store.getFreeDownloadStats === "function"
      ? store.getFreeDownloadStats()
      : { recentFreeDownloads: [] };
    const freeDownloads = (Array.isArray(freeStats.recentFreeDownloads) ? freeStats.recentFreeDownloads : [])
      .filter((entry) => entry && entry.phone === cleanPhone)
      .slice(0, 60);
    const freeDlByOrderMap = new Map();
    for (const dl of freeDownloads) {
      if (!dl.orderId) continue;
      freeDlByOrderMap.set(dl.orderId, (freeDlByOrderMap.get(dl.orderId) || 0) + 1);
    }

    const cap = Math.min(50, Math.max(1, Number(limit) || 50));
    const rawRows =
      !isGuest && typeof store.listWorkHistoryByUserId === "function"
        ? store.listWorkHistoryByUserId(cleanPhone, { limit: cap })
        : [];
    const cards = rawRows
      .map((row) => sanitizeWorkHistoryForAdmin(row, { unlockedSet, paidOrderSet, freeDlByOrderMap }))
      .filter(Boolean);

    const uniquePeopleMap = new Map();
    for (const card of cards) {
      const label = String(card.personLabel || "").trim();
      if (!label) continue;
      const key = label.toLowerCase();
      if (!uniquePeopleMap.has(key)) uniquePeopleMap.set(key, label);
    }
    const uniquePeople = Array.from(uniquePeopleMap.values());
    const cleanUnlockedCount = cards.filter((c) => c.unlockedClean).length;

    return {
      phone: cleanPhone,
      stats: summary.stats,
      summaryUser,
      cards,
      totalCards: cards.length,
      cleanUnlockedCount,
      uniquePeople,
      freeDownloads,
      watermarkPolicy: {
        freeAlwaysWatermarked: true,
        watermarkAlpha: 0.62,
        boldSave: true,
        note: "ការទាញយក Free/Preview តែងតែភ្ជាប់ Watermark (alpha 0.62) ជានិច្ច; ការទាញយកគ្មាន Watermark តម្រូវឱ្យមាន Order PAID ឬ Credit > 0។"
      }
    };
  }

  function resolveSafeMainAppUrl(candidate = "") {
    const fallbackUrl = String(config.mainAppUrl || "https://laormen-bw.vercel.app").trim().replace(/\/+$/, "");
    const raw = String(candidate || "").trim();
    if (!raw) return fallbackUrl;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return fallbackUrl;
      const fallbackParsed = new URL(fallbackUrl);
      const isSameHost = parsed.hostname.toLowerCase() === fallbackParsed.hostname.toLowerCase();
      const isLocal = !process.env.VERCEL && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
      if (isSameHost || isLocal) {
        return parsed.origin.replace(/\/+$/, "");
      }
    } catch {}
    return fallbackUrl;
  }

  async function createAdminTestLoginSession(body = {}) {
    const rawTarget = String(body.phone || body.userId || body.accountId || body.targetKey || "").trim();
    if (!rawTarget || rawTarget.startsWith("session:")) {
      const err = new Error("សូមជ្រើសរើសគណនីដែលបានចុះឈ្មោះលេខទូរស័ព្ទជាមុនសិន (Guest Session មិនមានគណនី Login ទេ)");
      err.statusCode = 400;
      throw err;
    }
    const cleanPhone = normalizeAccountKey(rawTarget);
    if (!cleanPhone) {
      const err = new Error("phone is required");
      err.statusCode = 400;
      throw err;
    }
    let acc = store.getAccount(cleanPhone);
    if (!acc && !process.env.VERCEL && typeof store.refresh === "function") {
      await store.refresh();
      acc = store.getAccount(cleanPhone);
    }
    if (!acc) {
      const err = new Error("រកមិនឃើញគណនីដែលបានចុះឈ្មោះសម្រាប់លេខនេះទេ");
      err.statusCode = 404;
      throw err;
    }
    if (typeof store.createAuthSession !== "function" || typeof store.getOrCreateAuthSecret !== "function") {
      const err = new Error("Auth session store is unavailable");
      err.statusCode = 500;
      throw err;
    }
    const ttlMs = 15 * 60 * 1000;
    const session = await store.createAuthSession(acc.accountKey, ttlMs);
    const secret = await store.getOrCreateAuthSecret();
    const token = signSessionToken(session.sessionId, secret);
    const mainAppUrl = resolveSafeMainAppUrl(body.mainAppBaseUrl || body.mainAppUrl || "");
    const cleanHistoryId = String(body.historyId || "").trim().slice(0, 80);
    const hashParams = new URLSearchParams({
      adminTestToken: token,
      adminTestPhone: acc.accountKey
    });
    if (cleanHistoryId) {
      hashParams.set("adminTestHistoryId", cleanHistoryId);
    }
    const testLoginUrl = `${mainAppUrl}/#${hashParams.toString()}`;
    return {
      phone: acc.accountKey,
      name: acc.name || acc.accountKey,
      credits: Math.max(0, Number(acc.credits) || 0),
      sessionId: session.sessionId,
      expiresAtMs: session.expiresAtMs,
      mainAppUrl,
      testLoginUrl
    };
  }

  async function getUserMessages(targetKey = "", { markRead = true, limit = 150 } = {}) {
    const cleanTarget = String(targetKey || "").trim();
    if (!cleanTarget) {
      const err = new Error("targetKey is required");
      err.statusCode = 400;
      throw err;
    }
    const thread =
      typeof store.getDirectMessagesThread === "function"
        ? await store.getDirectMessagesThread(cleanTarget, { limit, markReadByAdmin: markRead })
        : { targetKey: cleanTarget, messages: [], unreadFromUserCount: 0 };
    const summary = store.getAdminUsersSummary();
    const summaryUser =
      summary.users.find((u) => u.id === thread.targetKey || u.phone === thread.targetKey) || null;
    return {
      targetKey: thread.targetKey,
      messages: thread.messages,
      unreadFromUserCount: thread.unreadFromUserCount,
      summaryUser,
      stats: summary.stats
    };
  }

  async function sendDirectMessageToUser(body = {}) {
    const targetKey = String(body.targetKey || body.accountId || body.phone || body.id || "").trim();
    const message = String(body.message || body.text || "").trim();
    const senderName = String(body.senderName || "អ្នកគ្រប់គ្រង (Admin)").trim();
    if (!targetKey) {
      const err = new Error("targetKey is required");
      err.statusCode = 400;
      throw err;
    }
    if (!message) {
      const err = new Error("message is required");
      err.statusCode = 400;
      throw err;
    }
    const sent = await store.sendAdminDirectMessage({ targetKey, message, senderName });
    const summary = store.getAdminUsersSummary();
    return {
      targetKey: sent.targetKey,
      entry: sent,
      stats: summary.stats
    };
  }

  async function notifyPaidConfirmation(order, khqrResult, chatIdOverride = "") {
    if (!config.telegramBotToken) return { sent: false, reason: "missing-token" };
    const targetChat = String(chatIdOverride || config.telegramChatId || "").trim();
    if (!targetChat) return { sent: false, reason: "missing-chat-id" };

    const tx = khqrResult.transaction || {};
    const txRef = tx.hash || tx.externalRef || order.payment?.reference || "-";
    const amountText =
      tx.amount !== undefined
        ? `${tx.amount} ${tx.currency || "USD"}`
        : order.payment
          ? `$${Number(order.payment.amountUsd || 0).toFixed(2)} (${Number(order.payment.amountKhr || 0).toLocaleString("en-US")}៛)`
          : "-";

    const lines = [
      `✅ <b>បញ្ជាក់ការទូទាត់ KHQR ជោគជ័យ!</b>`,
      `🆔 <b>លេខកូដ:</b> <code>${escapeHtml(order.orderId)}</code>`,
      `👤 <b>អតិថិជន:</b> ${escapeHtml(order.customer?.name || "-")} (${escapeHtml(order.customer?.phone || "-")})`,
      `💰 <b>ចំនួនទឹកប្រាក់:</b> ${escapeHtml(amountText)}`,
      `🔐 <b>ប្រភពផ្ទៀងផ្ទាត់:</b> ${escapeHtml(khqrResult.source || "khqr")}`,
      `🧾 <b>Ref/Hash:</b> <code>${escapeHtml(txRef)}</code>`
    ];
    await telegram.sendMessage(targetChat, lines.join("\n"));
    return { sent: true };
  }

  async function confirmKhqrOrder(body = {}) {
    const orderId = String(body.orderId || "").trim();
    const status = body.status === "REJECTED" ? "REJECTED" : "PAID";
    if (!orderId) {
      const err = new Error("orderId is required");
      err.statusCode = 400;
      throw err;
    }
    const existing = store.getOrder(orderId);
    if (!existing) {
      const err = new Error("Order not found");
      err.statusCode = 404;
      throw err;
    }
    const updated = await store.upsertOrder(orderId, {
      paymentStatus: status,
      verificationSource: "admin-api",
      adminNote: String(body.note || ""),
      payment: {
        ...(existing.payment || {}),
        reference: body.reference || existing.payment?.reference || ""
      },
      verifiedAt: new Date().toISOString(),
      telegramPaidNotified: status === "PAID"
    });

    if (status === "PAID" && !existing.telegramPaidNotified) {
      await notifyPaidConfirmation(
        updated,
        { source: "admin-api", transaction: { externalRef: body.reference || existing.payment?.reference } },
        body.chatId
      ).catch(() => { });
    } else if (status === "REJECTED" && config.telegramBotToken && (body.chatId || config.telegramChatId)) {
      await telegram
        .sendMessage(
          body.chatId || config.telegramChatId,
          `❌ <b>បានបដិសេធការទូទាត់</b> <code>${escapeHtml(orderId)}</code>${body.note ? `\n📝 ${escapeHtml(body.note)}` : ""}`
        )
        .catch(() => { });
    }
    return { orderId, paymentStatus: updated.paymentStatus };
  }

  async function getBotInfo() {
    return telegram.getMe();
  }

  async function discoverChats() {
    return telegram.discoverChats();
  }

  async function getWebhookInfo() {
    let bot = null;
    let webhookInfo = null;
    let telegramError = "";
    if (config.telegramBotToken) {
      try {
        bot = await telegram.getMe();
        webhookInfo = await telegram.getWebhookInfo();
      } catch (tgErr) {
        telegramError = tgErr.message;
      }
    } else {
      telegramError = "TELEGRAM_BOT_TOKEN is not configured in .env or Admin settings";
    }
    return {
      botConfigured: Boolean(config.telegramBotToken),
      chatIdConfigured: Boolean(config.telegramChatId),
      webhookSecretConfigured: Boolean(config.telegramWebhookSecret),
      publicBaseUrl: config.publicBaseUrl,
      webhookUrl: config.webhookUrl || "",
      webhookFormat: config.webhookFormat === "multipart" ? "multipart" : "json",
      recommendedWebhookUrl: config.publicBaseUrl ? `${config.publicBaseUrl}/api/telegram/webhook` : "",
      bot,
      webhookInfo,
      telegramError: telegramError || undefined,
      webhookLogs: store.listWebhookLogs(30)
    };
  }

  async function setWebhook(body = {}, routeTag = "/api/admin/telegram/set-webhook") {
    const targetUrl = String(
      body.url || (config.publicBaseUrl ? `${config.publicBaseUrl}/api/telegram/webhook` : "")
    ).trim();
    if (!/^https:\/\/.+/i.test(targetUrl)) {
      const err = new Error("Valid public HTTPS Webhook URL is required (https://...)");
      err.statusCode = 400;
      throw err;
    }
    const secretToken = body.secretToken !== undefined ? String(body.secretToken) : config.telegramWebhookSecret;
    const result = await telegram.setWebhook(targetUrl, {
      secretToken,
      dropPendingUpdates: Boolean(body.dropPendingUpdates)
    });
    const webhookInfo = await telegram.getWebhookInfo().catch(() => null);
    await store.recordWebhookLog({
      direction: "outgoing",
      route: routeTag,
      ok: true,
      status: "SET",
      detail: `Webhook set to ${targetUrl}`
    }).catch(() => { });
    return { url: targetUrl, result, webhookInfo };
  }

  async function deleteWebhook(body = {}, routeTag = "/api/admin/telegram/delete-webhook") {
    const result = await telegram.deleteWebhook(Boolean(body.dropPendingUpdates));
    const webhookInfo = await telegram.getWebhookInfo().catch(() => null);
    await store.recordWebhookLog({
      direction: "outgoing",
      route: routeTag,
      ok: true,
      status: "DELETED",
      detail: "Webhook deleted"
    }).catch(() => { });
    return { result, webhookInfo };
  }

  async function checkExternalWebhookUrl(body = {}) {
    const targetUrl = String(body.url || "").trim();
    if (!/^https?:\/\/.+/i.test(targetUrl)) {
      const err = new Error("Valid http:// or https:// Webhook URL is required");
      err.statusCode = 400;
      throw err;
    }
    const startedAt = Date.now();
    try {
      const resp = await fetchFn(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ test: true, source: "Laormen BW Admin", timestamp: new Date().toISOString() }),
        signal: AbortSignal.timeout(12000)
      });
      const latencyMs = Date.now() - startedAt;
      const responseText = await resp.text().catch(() => "");
      await store.recordWebhookLog({
        direction: "outgoing",
        route: "check-external-webhook",
        ok: resp.ok,
        status: `HTTP ${resp.status}`,
        detail: `${targetUrl} (${latencyMs}ms)`
      }).catch(() => { });
      return {
        ok: resp.ok,
        status: resp.status,
        statusText: resp.statusText,
        latencyMs,
        responseBody: responseText.slice(0, 600)
      };
    } catch (err) {
      const latencyMs = Date.now() - startedAt;
      await store.recordWebhookLog({
        direction: "outgoing",
        route: "check-external-webhook",
        ok: false,
        status: "ERROR",
        detail: `${targetUrl} -> ${err.message}`
      }).catch(() => { });
      return { ok: false, status: 0, latencyMs, error: err.message };
    }
  }

  async function sendTelegramTestMessage(body = {}, routeTag = "/api/telegram/test") {
    const text =
      body.message ||
      `✅ តេស្តភ្ជាប់ Backend ល្អមែន BW ជោគជ័យ (${new Date().toISOString()})`;
    const overrideToken = typeof body.botToken === "string" ? body.botToken.trim() : "";
    const client = overrideToken
      ? new TelegramClient({ botToken: overrideToken, defaultChatId: config.telegramChatId, fetchFn })
      : telegram;
    const result = await client.sendMessage(body.chatId, text);
    await store.recordWebhookLog({
      direction: "outgoing",
      route: routeTag,
      ok: true,
      status: "SENT",
      detail: `Sent test message #${result.message_id}`
    }).catch(() => { });
    return { messageId: result.message_id, chatId: result.chat?.id };
  }

  async function forwardToExternalWebhook({
    webhookUrl,
    webhookFormat,
    order,
    caption,
    cardImage,
    paymentSlip,
    cardImageUrl,
    paymentSlipUrl
  }) {
    if (webhookFormat === "multipart") {
      const fd = new FormData();
      fd.append("order_json", JSON.stringify(order));
      fd.append("telegram_caption", caption);
      if (cardImage && cardImage.buffer && cardImage.buffer.length > 0) {
        fd.append(
          "card_image",
          new Blob([cardImage.buffer], { type: cardImage.contentType || "image/webp" }),
          cardImage.filename || `${order.orderId || "card"}.webp`
        );
      }
      if (paymentSlip && paymentSlip.buffer && paymentSlip.buffer.length > 0) {
        fd.append(
          "payment_slip",
          new Blob([paymentSlip.buffer], { type: paymentSlip.contentType || "image/webp" }),
          paymentSlip.filename || "payment-slip.webp"
        );
      }
      const resp = await fetchFn(webhookUrl, {
        method: "POST",
        body: fd,
        signal: AbortSignal.timeout(15000)
      });
      if (!resp.ok) {
        throw new Error(`External webhook HTTP ${resp.status}`);
      }
      return { format: "multipart", status: resp.status };
    }

    const cardBase64 =
      cardImage && cardImage.buffer && cardImage.buffer.length > 0
        ? `data:${cardImage.contentType || "image/webp"};base64,${cardImage.buffer.toString("base64")}`
        : undefined;
    const slipBase64 =
      paymentSlip && paymentSlip.buffer && paymentSlip.buffer.length > 0
        ? `data:${paymentSlip.contentType || "image/webp"};base64,${paymentSlip.buffer.toString("base64")}`
        : undefined;

    const resp = await fetchFn(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        order,
        order_data: order,
        text: caption,
        telegram_caption: caption,
        ...(cardImageUrl ? { card_image_url: cardImageUrl } : {}),
        ...(paymentSlipUrl ? { payment_slip_url: paymentSlipUrl } : {}),
        ...(cardBase64 ? { card_image_base64: cardBase64 } : {}),
        ...(slipBase64 ? { payment_slip_base64: slipBase64 } : {})
      }),
      signal: AbortSignal.timeout(15000)
    });
    if (!resp.ok) {
      throw new Error(`External webhook HTTP ${resp.status}`);
    }
    return { format: "json", status: resp.status };
  }

  /**
   * Receive incoming order/card payload (JSON or Multipart), verify KHQR if needed,
   * store order & media assets, and send notification to Telegram Bot API and/or configured external Webhook.
   */
  async function handleOrderPayloadWebhook(req, routeTag = "/api/webhook/order") {
    const payload = await extractPayloadData(req, { parseJsonBody, parseMultipartBody });

    if (payload.isTest) {
      let telegramResult = null;
      let externalForwarded = false;
      if (config.telegramBotToken && (payload.chatId || config.telegramChatId)) {
        telegramResult = await telegram.sendMessage(
          payload.chatId || config.telegramChatId,
          payload.caption || `✅ តេស្តភ្ជាប់ Webhook ពី ${escapeHtml(payload.source)} ជោគជ័យ!`
        );
      }
      if (config.webhookUrl && !isSelfWebhookLoop(config.webhookUrl, config)) {
        const resp = await fetchFn(config.webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ test: true, source: payload.source, timestamp: new Date().toISOString() }),
          signal: AbortSignal.timeout(12000)
        }).catch(() => null);
        externalForwarded = Boolean(resp && resp.ok);
      }
      await store.recordWebhookLog({
        direction: "outgoing",
        route: routeTag,
        ok: Boolean(telegramResult || externalForwarded),
        status: telegramResult || externalForwarded ? "TEST_OK" : "TEST_SKIPPED",
        detail: `Test payload from ${payload.source}`
      }).catch(() => { });
      return {
        statusCode: 200,
        body: {
          ok: true,
          test: true,
          telegramConfigured: Boolean(config.telegramBotToken),
          telegramSent: Boolean(telegramResult),
          telegramTransport: telegramResult ? "json" : undefined,
          externalWebhookDispatched: externalForwarded || undefined
        }
      };
    }

    const order = payload.order;
    if (!order && !payload.caption && !payload.cardImage && !payload.cardImageUrl) {
      return {
        statusCode: 400,
        body: { ok: false, error: "Provide valid order, text caption, or image data" }
      };
    }

    const effectiveOrder =
      order && order.orderId
        ? order
        : {
            orderId: order?.orderId || `LBW-WH-${Date.now()}`,
            createdAt: new Date().toISOString(),
            gateMode: order?.gateMode || "notice",
            customer: order?.customer || {},
            cardData: order?.cardData || {},
            design: order?.design || {}
          };

    let paymentStatus = effectiveOrder.gateMode === "payment" ? "PENDING_VERIFICATION" : "MEMBER_REGISTERED";
    let verificationResult = null;
    let khqrRecord = effectiveOrder.khqr || null;

    if (effectiveOrder.gateMode === "payment") {
      const plan = resolveCanonicalPlan(effectiveOrder.payment?.planId, config);
      if (plan && effectiveOrder.payment) {
        effectiveOrder.payment.amountUsd = plan.priceUsd;
        effectiveOrder.payment.amountKhr = plan.priceKhr;
      }
      const existing = store.getOrder(effectiveOrder.orderId);
      const resolvedKhqrStr = payload.khqrString || effectiveOrder.khqr?.qrString || "";
      const resolvedMd5 = payload.md5 || effectiveOrder.khqr?.md5 || existing?.khqr?.md5 || "";

      if (resolvedKhqrStr || resolvedMd5 || existing) {
        verificationResult = await verifyKhqrPayment({
          khqrString: resolvedKhqrStr,
          md5: resolvedMd5,
          orderId: effectiveOrder.orderId,
          expectedAmount: plan ? plan.priceUsd : effectiveOrder.payment?.amountUsd,
          currency: "USD",
          config,
          store,
          fetchFn
        });
        if (verificationResult.status === "PAID") {
          paymentStatus = "PAID";
        } else if (
          verificationResult.status === "INVALID_KHQR" ||
          verificationResult.status === "MERCHANT_MISMATCH" ||
          verificationResult.status === "AMOUNT_MISMATCH" ||
          verificationResult.status === "RECEIVER_MISMATCH"
        ) {
          return {
            statusCode: 400,
            body: { ok: false, error: verificationResult.reason, verification: verificationResult }
          };
        }
        if (verificationResult.md5 || verificationResult.parsed) {
          khqrRecord = {
            ...(existing?.khqr || {}),
            qrString: resolvedKhqrStr || existing?.khqr?.qrString || "",
            md5: verificationResult.md5 || existing?.khqr?.md5 || ""
          };
        }
      }
    }

    const savedCardAsset = await persistMediaAsset(payload.cardImage, config.mediaDir, config.publicBaseUrl);
    const savedSlipAsset = await persistMediaAsset(payload.paymentSlip, config.mediaDir, config.publicBaseUrl);
    const cardImageUrl = payload.cardImageUrl || savedCardAsset.publicUrl;
    const paymentSlipUrl = payload.paymentSlipUrl || savedSlipAsset.publicUrl;

    const savedOrder = await store.upsertOrder(effectiveOrder.orderId, {
      ...effectiveOrder,
      paymentStatus,
      verificationSource: verificationResult?.source || "",
      transaction: verificationResult?.transaction || null,
      khqr: khqrRecord,
      mediaFiles: {
        cardImage: savedCardAsset.fileName || undefined,
        paymentSlip: savedSlipAsset.fileName || undefined
      },
      telegramPaidNotified: paymentStatus === "PAID"
    });

    if (savedOrder?.customer?.phone) {
      await store.upsertAccountProfile(savedOrder.customer.phone, {
        name: savedOrder.customer.name,
        telegram: savedOrder.customer.telegram,
        telegramUsername: savedOrder.customer.telegramUsername || "",
        telegramLink: savedOrder.customer.telegramLink || ""
      }).catch(() => { });
    }

    const auth = await resolveAuthenticatedUser(req).catch(() => null);
    const historyUserId = auth?.userId || String(savedOrder?.customer?.phone || savedOrder?.userId || "").trim();
    if (historyUserId && historyUserId !== "-" && typeof store.saveWorkHistory === "function") {
      const cardData = savedOrder.cardData || {};
      const design = savedOrder.design || {};
      const fallbackSnap = {
        textSchemaVersion: 2,
        khmerCleanV1: true,
        hasSelectedOccasion: Boolean(cardData.occasionId || cardData.occasionTitle),
        hasSelectedTemplate: Boolean(design.templateId),
        selectedTemplateId: design.templateId || "",
        templateName: design.templateName || "",
        form: { ...cardData },
        design: { ...design }
      };
      await store
        .saveWorkHistory(historyUserId, {
          orderId: savedOrder.orderId,
          occasionId: cardData.occasionId || "",
          occasionTitle: cardData.occasionTitle || "",
          templateId: design.templateId || "",
          templateName: design.templateName || "",
          bgId: design.bgId || "",
          frameId: design.frameId || "frame-none",
          texts: cardData,
          snapshot: payload.snapshot || fallbackSnap
        })
        .catch(() => { });
    }

    const captionText = payload.caption || buildTelegramCaption(savedOrder, khqrRecord);

    let telegramDispatched = false;
    let telegramTransport = "";
    let telegramError = "";

    if (config.telegramBotToken && (payload.chatId || config.telegramChatId)) {
      try {
        const dispatchRes = await telegram.notifyOrder({
          order: savedOrder,
          cardImage: payload.cardImage,
          paymentSlip: payload.paymentSlip,
          cardImageUrl,
          paymentSlipUrl,
          caption: captionText,
          chatId: payload.chatId,
          includeApprovalButtons: savedOrder.gateMode === "payment" && savedOrder.paymentStatus !== "PAID"
        });
        telegramDispatched = true;
        telegramTransport = dispatchRes?.transport || "";
      } catch (tgErr) {
        telegramError = tgErr.message;
      }
    }

    let externalWebhookDispatched = false;
    let externalWebhookFormat = "";
    let externalWebhookError = "";

    if (config.webhookUrl && !isSelfWebhookLoop(config.webhookUrl, config)) {
      try {
        const extRes = await forwardToExternalWebhook({
          webhookUrl: config.webhookUrl,
          webhookFormat: config.webhookFormat === "multipart" ? "multipart" : "json",
          order: savedOrder,
          caption: captionText,
          cardImage: payload.cardImage,
          paymentSlip: payload.paymentSlip,
          cardImageUrl,
          paymentSlipUrl
        });
        externalWebhookDispatched = true;
        externalWebhookFormat = extRes.format;
      } catch (extErr) {
        externalWebhookError = extErr.message;
      }
    }

    await store.recordWebhookLog({
      direction: "outgoing",
      route: routeTag,
      ok: Boolean(telegramDispatched || externalWebhookDispatched),
      status: telegramDispatched
        ? (telegramTransport || "DISPATCHED")
        : externalWebhookDispatched
          ? `EXT_${externalWebhookFormat.toUpperCase()}`
          : "SKIPPED",
      detail:
        telegramError ||
        externalWebhookError ||
        `Order ${savedOrder.orderId} (${savedOrder.paymentStatus})`
    }).catch(() => { });

    return {
      statusCode: 200,
      body: {
        ok: true,
        inputFormat: payload.inputFormat,
        orderId: savedOrder.orderId,
        paymentStatus: savedOrder.paymentStatus,
        khqrVerification: verificationResult,
        mediaUrls:
          cardImageUrl || paymentSlipUrl
            ? { cardImageUrl: cardImageUrl || undefined, paymentSlipUrl: paymentSlipUrl || undefined }
            : undefined,
        telegramDispatched,
        telegramTransport: telegramTransport || undefined,
        telegramError: telegramError || undefined,
        externalWebhookDispatched: externalWebhookDispatched || undefined,
        externalWebhookFormat: externalWebhookFormat || undefined,
        externalWebhookError: externalWebhookError || undefined
      }
    };
  }

  /**
   * Handle direct notification payload (/api/telegram/notify) via JSON or Multipart.
   */
  async function handleTelegramNotify(req, routeTag = "/api/telegram/notify") {
    const payload = await extractPayloadData(req, { parseJsonBody, parseMultipartBody });
    const message = payload.caption || "";
    const order = payload.order || null;
    const cardImage = payload.cardImage || null;
    const paymentSlip = payload.paymentSlip || null;

    if (!message && !order && !cardImage && !payload.cardImageUrl) {
      return {
        statusCode: 400,
        body: { ok: false, error: "Provide message, order, or photo to notify Telegram" }
      };
    }

    let result;
    if (order || cardImage || paymentSlip || payload.cardImageUrl) {
      const notifyRes = await telegram.notifyOrder({
        order: order || { orderId: "NOTICE", cardData: {}, customer: {} },
        cardImage,
        paymentSlip,
        cardImageUrl: payload.cardImageUrl,
        paymentSlipUrl: payload.paymentSlipUrl,
        caption: message,
        chatId: payload.chatId
      });
      result = notifyRes?.result || notifyRes;
    } else {
      result = await telegram.sendMessage(payload.chatId, message);
    }

    await store.recordWebhookLog({
      direction: "outgoing",
      route: routeTag,
      ok: true,
      status: "NOTIFIED",
      detail: `Message #${result?.message_id || "-"} (${payload.inputFormat})`
    }).catch(() => { });

    return {
      statusCode: 200,
      body: { ok: true, messageId: result?.message_id || null }
    };
  }

  /**
   * Handle incoming Telegram Bot Webhook updates (inline Approve / Reject callbacks).
   */
  async function handleTelegramCallbackWebhook(req, routeTag = "/api/telegram/webhook") {
    if (config.telegramWebhookSecret) {
      const incomingSecret = String(req.headers["x-telegram-bot-api-secret-token"] || "");
      if (!safeTimingEqual(incomingSecret, config.telegramWebhookSecret)) {
        await store.recordWebhookLog({
          direction: "incoming",
          route: routeTag,
          ok: false,
          status: "403",
          detail: "Invalid X-Telegram-Bot-Api-Secret-Token"
        }).catch(() => { });
        return {
          statusCode: 403,
          body: { ok: false, error: "Invalid Telegram webhook secret" }
        };
      }
    }

    const update = await parseJsonBody(req);

    // Handle Telegram Bot /start <connectToken> authentication confirmation
    const incomingMsg = update.message || update.edited_message;
    const msgText = String(incomingMsg?.text || "").trim();
    const startAuthMatch = msgText.match(/^\/start(?:@[A-Za-z0-9_]+)?\s+(tg_[A-Za-z0-9_-]{8,64})$/i);
    if (startAuthMatch && incomingMsg?.from) {
      const connectToken = startAuthMatch[1];
      const verifiedSess = await completeTelegramVerificationFromUser(
        connectToken,
        incomingMsg.from,
        routeTag
      );
      if (verifiedSess && incomingMsg.chat?.id) {
        const who = verifiedSess.telegramUsername || verifiedSess.telegramName || "គណនីរបស់អ្នក";
        await telegram
          .sendMessage(
            String(incomingMsg.chat.id),
            `✅ <b>តភ្ជាប់ &amp; ផ្ទៀងផ្ទាត់ Telegram ជោគជ័យ!</b>\n👤 <b>គណនី:</b> <code>${escapeHtml(who)}</code>\nសូមត្រឡប់ទៅផ្ទាំងចុះឈ្មោះនៅលើគេហទំព័រវិញ។`
          )
          .catch(() => { });
      }
      return {
        statusCode: 200,
        body: {
          ok: true,
          handled: Boolean(verifiedSess),
          telegramAuthVerified: Boolean(verifiedSess),
          connectToken
        }
      };
    }

    const cb = update.callback_query;
    if (cb && cb.data) {
      const [action, orderId] = String(cb.data).split(":");
      const existing = store.getOrder(orderId);
      if (!existing) {
        await telegram.answerCallbackQuery(cb.id, `រកមិនឃើញលេខកូដ ${orderId}`, true);
        await store.recordWebhookLog({
          direction: "incoming",
          route: routeTag,
          ok: false,
          status: "NOT_FOUND",
          detail: `Callback ${action} for unknown order ${orderId}`
        }).catch(() => { });
        return { statusCode: 200, body: { ok: true, handled: false } };
      }

      if (action === "khqr_approve" || action === "khqr_reject") {
        const newStatus = action === "khqr_approve" ? "PAID" : "REJECTED";
        const updated = await store.upsertOrder(orderId, {
          paymentStatus: newStatus,
          verificationSource: "telegram-admin",
          verifiedBy: cb.from?.username || cb.from?.first_name || "admin",
          verifiedAt: new Date().toISOString(),
          telegramPaidNotified: newStatus === "PAID"
        });
        await telegram.answerCallbackQuery(
          cb.id,
          newStatus === "PAID" ? `✅ បានអនុម័ត ${orderId}` : `❌ បានបដិសេធ ${orderId}`,
          false
        );
        if (cb.message?.chat?.id && cb.message?.message_id) {
          await telegram
            .editMessageReplyMarkup(cb.message.chat.id, cb.message.message_id, { inline_keyboard: [] })
            .catch(() => { });
          const statusNote =
            newStatus === "PAID"
              ? `✅ <b>អនុម័តការទូទាត់រួចរាល់</b> សម្រាប់ <code>${escapeHtml(orderId)}</code>`
              : `❌ <b>បានបដិសេធការទូទាត់</b> សម្រាប់ <code>${escapeHtml(orderId)}</code>`;
          await telegram.sendMessage(cb.message.chat.id, statusNote).catch(() => { });
        }
        await store.recordWebhookLog({
          direction: "incoming",
          route: routeTag,
          ok: true,
          status: newStatus,
          detail: `${action} -> ${orderId}`
        }).catch(() => { });
        return {
          statusCode: 200,
          body: { ok: true, handled: true, orderId, paymentStatus: updated.paymentStatus }
        };
      }
    }

    await store.recordWebhookLog({
      direction: "incoming",
      route: routeTag,
      ok: true,
      status: "IGNORED",
      detail: `Update keys: ${Object.keys(update || {}).join(", ") || "empty"}`
    }).catch(() => { });
    return { statusCode: 200, body: { ok: true, handled: false } };
  }

  async function handlePanelAction({ method, action, filter, query, body, pathname }) {
    if (action === "overview" || action === "fetch_overview") {
      if (!process.env.VERCEL && typeof store.refreshMetaOnly === "function") {
        await store.refreshMetaOnly();
      }
      if (!process.env.VERCEL && typeof store.refreshDirectMessages === "function") {
        await store.refreshDirectMessages();
      }
      if (!process.env.VERCEL && typeof store.refreshWorkHistory === "function") {
        await store.refreshWorkHistory();
      }
      return { statusCode: 200, body: { ok: true, action, ...getOverview(filter, query) } };
    }
    if (action === "get_users") {
      if (!process.env.VERCEL && typeof store.refreshDirectMessages === "function") {
        await store.refreshDirectMessages();
      }
      if (!process.env.VERCEL && typeof store.refreshWorkHistory === "function") {
        await store.refreshWorkHistory();
      }
      return { statusCode: 200, body: { ok: true, action, ...getUsers(filter, query) } };
    }
    if (action === "get_user_work_history") {
      if (!process.env.VERCEL && typeof store.refreshMetaOnly === "function") {
        await store.refreshMetaOnly();
      }
      if (!process.env.VERCEL && typeof store.refreshWorkHistory === "function") {
        await store.refreshWorkHistory();
      }
      const phone = String(body.phone || body.userId || body.targetKey || "").trim();
      const limit = Number(body.limit) || 50;
      return { statusCode: 200, body: { ok: true, action, ...getUserWorkHistory(phone, limit) } };
    }
    if (action === "get_free_download_stats") {
      if (!process.env.VERCEL && typeof store.refreshMetaOnly === "function") {
        await store.refreshMetaOnly();
      }
      return { statusCode: 200, body: { ok: true, action, ...getFreeDownloadStats() } };
    }
    if (action === "get_settings") {
      return { statusCode: 200, body: { ok: true, action, settings: getSanitizedSettings() } };
    }
    if (action === "get_credit_ledger") {
      const phone = String(body.phone || "").trim();
      const limit = Number(body.limit) || 150;
      return { statusCode: 200, body: { ok: true, action, ...getUserCreditHistory(phone, limit) } };
    }
    if (action === "get_user_messages") {
      const targetKey = String(body.targetKey || body.accountId || body.phone || "").trim();
      const limit = Number(body.limit) || 150;
      const markRead = body.markRead !== false;
      const out = await getUserMessages(targetKey, { markRead, limit });
      return { statusCode: 200, body: { ok: true, action, ...out } };
    }
    if (method === "GET" && action === "get_webhook_info") {
      return { statusCode: 200, body: { ok: true, action, ...(await getWebhookInfo()) } };
    }
    if (method !== "POST") {
      return {
        statusCode: 405,
        headers: { Allow: "POST, OPTIONS" },
        body: { ok: false, error: `Action '${action}' requires POST method` }
      };
    }

    if (action === "send_user_message") {
      const out = await sendDirectMessageToUser(body);
      return { statusCode: 200, body: { ok: true, action, ...out } };
    }
    if (action === "impersonate_user") {
      const out = await createAdminTestLoginSession(body);
      return { statusCode: 200, body: { ok: true, action, ...out } };
    }

    if (action === "save_settings" || action === "update_settings") {
      const settings = await saveSettings(body.settings || body, pathname);
      return { statusCode: 200, body: { ok: true, action, settings } };
    }
    if (action === "grant_credit") {
      const out = await grantAccountCredits(body);
      return { statusCode: 200, body: { ok: true, action, ...out } };
    }
    if (action === "clear_credit") {
      const out = await clearAccountCredits(body);
      return { statusCode: 200, body: { ok: true, action, ...out } };
    }
    if (action === "delete_account") {
      const out = await deleteAdminUser(body);
      return { statusCode: 200, body: { ok: true, action, ...out } };
    }
    if (action === "confirm_order") {
      const out = await confirmKhqrOrder(body);
      return { statusCode: 200, body: { ok: true, action, ...out } };
    }
    if (action === "prune_offline_sessions") {
      const out = await store.prunePresenceSessions(Number(body.maxAgeMs) || 90000);
      return { statusCode: 200, body: { ok: true, action, ...out } };
    }
    if (action === "get_webhook_info") {
      return { statusCode: 200, body: { ok: true, action, ...(await getWebhookInfo()) } };
    }
    if (action === "set_webhook") {
      const out = await setWebhook(body, pathname);
      return { statusCode: 200, body: { ok: true, action, ...out } };
    }
    if (action === "delete_webhook") {
      const out = await deleteWebhook(body, pathname);
      return { statusCode: 200, body: { ok: true, action, ...out } };
    }
    if (action === "check_webhook_url") {
      const out = await checkExternalWebhookUrl(body);
      return { statusCode: 200, body: { action, ...out } };
    }
    if (action === "test_telegram") {
      const out = await sendTelegramTestMessage(body, pathname);
      return { statusCode: 200, body: { ok: true, action, ...out } };
    }

    return { statusCode: 400, body: { ok: false, error: `Unknown admin action: ${action}` } };
  }

  async function handleAdminCommand(body = {}) {
    const command = String(body.command || "").trim();
    if (!command) {
      return { statusCode: 400, body: { ok: false, error: "command is required" } };
    }
    if (command === "prune_offline_sessions") {
      const result = await store.prunePresenceSessions(Number(body.maxAgeMs) || 90000);
      return { statusCode: 200, body: { ok: true, command, ...result } };
    }
    if (command === "update_settings") {
      const settings = await saveSettings(body.settings || body, "/api/admin/commands");
      return { statusCode: 200, body: { ok: true, command, settings } };
    }
    if (command === "grant_credit") {
      const out = await grantAccountCredits(body);
      return { statusCode: 200, body: { ok: true, command, ...out } };
    }
    return { statusCode: 400, body: { ok: false, error: `Unknown admin command: ${command}` } };
  }

  async function resolveAuthenticatedUser(req) {
    const token = extractSessionToken(req);
    if (!token) return null;
    if (typeof store.getOrCreateAuthSecret !== "function" || typeof store.getAuthSession !== "function") {
      return null;
    }
    const secret = await store.getOrCreateAuthSecret();
    const sessionId = verifySignedSessionToken(token, secret, safeTimingEqual);
    if (!sessionId) return null;
    const session = await store.getAuthSession(sessionId);
    if (!session || !session.userId) return null;
    return {
      sessionId: session.sessionId,
      userId: normalizeAccountKey(session.userId),
      account: session.account || null
    };
  }

  async function resolveTelegramBotUsername() {
    if (!config.telegramBotToken) {
      const err = new Error("សូមកំណត់ Telegram Bot Token ក្នុង Admin Panel ជាមុនសិន");
      err.statusCode = 400;
      throw err;
    }
    if (cachedBotToken === config.telegramBotToken && cachedBotInfo && cachedBotInfo.username) {
      return cachedBotInfo;
    }
    const me = await telegram.getMe();
    cachedBotToken = config.telegramBotToken;
    cachedBotInfo = me || null;
    return me;
  }

  async function completeTelegramVerificationFromUser(connectToken, tgUser, routeTag = "telegram-auth") {
    if (!tgUser || typeof store.completeTelegramConnectSession !== "function") return null;
    const verified = await store.completeTelegramConnectSession(connectToken, tgUser);
    if (!verified) return null;
    const tgDisplay = verified.telegramUsername || verified.telegramLink || verified.telegramName || verified.telegramId;
    await store.recordWebhookLog({
      direction: "incoming",
      route: routeTag,
      ok: true,
      status: "TG_VERIFIED",
      detail: `Telegram verified: ${tgDisplay}${verified.phone ? ` (${verified.phone})` : ""}`
    }).catch(() => { });
    return verified;
  }

  async function handleTelegramAuthStart(req) {
    const body = await parseJsonBody(req);
    const auth = await resolveAuthenticatedUser(req).catch(() => null);
    const targetPhone = normalizeAccountKey(auth?.userId || body.phone || body.userId || "");
    const bot = await resolveTelegramBotUsername();
    if (!bot || !bot.username) {
      return {
        statusCode: 400,
        body: { ok: false, error: "មិនអាចទាញយក Bot Username ពី Telegram បានទេ" }
      };
    }
    const sess = await store.createTelegramConnectSession({ phone: targetPhone });
    const botId = String(config.telegramBotToken || "").split(":")[0] || "";
    const authUrl = `https://t.me/${bot.username}?start=${encodeURIComponent(sess.connectToken)}`;
    return {
      statusCode: 200,
      body: {
        ok: true,
        connectToken: sess.connectToken,
        botUsername: bot.username,
        botId,
        authUrl,
        expiresAtMs: sess.expiresAtMs
      }
    };
  }

  async function handleTelegramAuthStatus(req, urlObj) {
    const connectToken = String(
      urlObj?.searchParams?.get("token") || urlObj?.searchParams?.get("connectToken") || ""
    ).trim();
    if (!connectToken) {
      return { statusCode: 400, body: { ok: false, error: "token is required" } };
    }

    let sess = store.getTelegramConnectSession(connectToken);
    if (!sess) {
      return {
        statusCode: 404,
        body: { ok: false, error: "រកមិនឃើញ ឬផុតកំណត់លេខកូដតភ្ជាប់ Telegram នេះទេ" }
      };
    }

    // Fallback polling via Bot getUpdates for local/non-webhook environments
    if (sess.status !== "verified" && config.telegramBotToken) {
      const updates = await telegram.getUpdates(-20).catch(() => null);
      if (Array.isArray(updates)) {
        for (let i = updates.length - 1; i >= 0; i--) {
          const u = updates[i];
          const msg = u && (u.message || u.edited_message);
          const text = String(msg?.text || "").trim();
          const m = text.match(/^\/start(?:@[A-Za-z0-9_]+)?\s+(tg_[A-Za-z0-9_-]{8,64})$/i);
          if (m && m[1] === connectToken && msg?.from) {
            const verified = await completeTelegramVerificationFromUser(
              connectToken,
              msg.from,
              "/api/auth/telegram/status"
            );
            if (verified) {
              sess = verified;
              if (msg.chat?.id) {
                const who = verified.telegramUsername || verified.telegramName || "គណនីរបស់អ្នក";
                await telegram
                  .sendMessage(
                    String(msg.chat.id),
                    `✅ <b>តភ្ជាប់ &amp; ផ្ទៀងផ្ទាត់ Telegram ជោគជ័យ!</b>\n👤 <b>គណនី:</b> <code>${escapeHtml(who)}</code>\nសូមត្រឡប់ទៅផ្ទាំងចុះឈ្មោះនៅលើគេហទំព័រវិញ។`
                  )
                  .catch(() => { });
              }
            }
            break;
          }
        }
      }
    }

    if (sess.status === "verified") {
      const auth = await resolveAuthenticatedUser(req).catch(() => null);
      if (auth && auth.userId) {
        await store.upsertAccountProfile(auth.userId, {
          telegram: sess.telegramUsername || sess.telegramName || "",
          telegramUsername: sess.telegramUsername || "",
          telegramLink: sess.telegramLink || "",
          telegramId: sess.telegramId || "",
          telegramVerified: true,
          telegramVerifiedAt: sess.verifiedAt || new Date().toISOString()
        }).catch(() => { });
      }
      return {
        statusCode: 200,
        body: {
          ok: true,
          verified: true,
          connectToken: sess.connectToken,
          telegramId: sess.telegramId,
          telegramUsername: sess.telegramUsername,
          telegramLink: sess.telegramLink,
          telegramName: sess.telegramName,
          verifiedAt: sess.verifiedAt
        }
      };
    }

    return {
      statusCode: 200,
      body: {
        ok: true,
        verified: false,
        status: "pending",
        connectToken: sess.connectToken,
        expiresAtMs: sess.expiresAtMs
      }
    };
  }

  async function handleTelegramAuthVerify(req) {
    const body = await parseJsonBody(req);
    const ver = verifyTelegramLoginWidgetPayload(body, config.telegramBotToken, safeTimingEqual);
    if (!ver.ok) {
      return {
        statusCode: ver.statusCode || 401,
        body: { ok: false, error: ver.error }
      };
    }

    const auth = await resolveAuthenticatedUser(req).catch(() => null);
    const targetPhone = normalizeAccountKey(auth?.userId || body.phone || "");
    let token = String(body.connectToken || "").trim();
    if (!token || !store.getTelegramConnectSession(token)) {
      const created = await store.createTelegramConnectSession({ phone: targetPhone });
      token = created.connectToken;
    }

    const verified = await completeTelegramVerificationFromUser(
      token,
      { ...ver.user, phone: targetPhone },
      "/api/auth/telegram/verify"
    );
    if (!verified) {
      return { statusCode: 400, body: { ok: false, error: "Could not complete Telegram verification" } };
    }

    if (targetPhone && !store.getAccount(targetPhone)?.pinHash) {
      await store.upsertAccountProfile(targetPhone, {
        telegram: verified.telegramUsername || verified.telegramName || "",
        telegramUsername: verified.telegramUsername || "",
        telegramLink: verified.telegramLink || "",
        telegramId: verified.telegramId || "",
        telegramVerified: true,
        telegramVerifiedAt: verified.verifiedAt
      }).catch(() => { });
    }

    return {
      statusCode: 200,
      body: {
        ok: true,
        verified: true,
        connectToken: verified.connectToken,
        telegramId: verified.telegramId,
        telegramUsername: verified.telegramUsername,
        telegramLink: verified.telegramLink,
        telegramName: verified.telegramName,
        verifiedAt: verified.verifiedAt
      }
    };
  }

  async function handleAuthRegisterOrLogin(req, mode = "register") {
    const body = await parseJsonBody(req);
    const connectToken = String(body.telegramConnectToken || body.connectToken || "").trim();
    const verifiedTg = connectToken ? store.getTelegramConnectSession(connectToken) : null;
    const hasVerifiedTg = Boolean(verifiedTg && verifiedTg.status === "verified");
    const tgNorm = hasVerifiedTg
      ? {
          telegramUsername: verifiedTg.telegramUsername || "",
          telegramLink: verifiedTg.telegramLink || "",
          telegramId: verifiedTg.telegramId || "",
          telegram: verifiedTg.telegramUsername || verifiedTg.telegramName || "",
          telegramVerified: true,
          telegramVerifiedAt: verifiedTg.verifiedAt || new Date().toISOString()
        }
      : normalizeTelegramContact({
          username: body.telegramUsername || "",
          link: body.telegramLink || "",
          fallbackRaw: body.telegram || ""
        });

    const resAuth = await store.registerOrLoginAccount({
      phone: body.phone || body.userId || body.accountId || "",
      pin: body.pin || body.password || "",
      name: body.name || "",
      telegram: hasVerifiedTg ? tgNorm.telegram : (tgNorm.telegramUsername || body.telegram || ""),
      telegramUsername: tgNorm.telegramUsername || "",
      telegramLink: tgNorm.telegramLink || "",
      telegramId: tgNorm.telegramId || "",
      telegramVerified: Boolean(tgNorm.telegramVerified),
      telegramVerifiedAt: tgNorm.telegramVerifiedAt || "",
      mode
    });
    if (!resAuth.ok) {
      return {
        statusCode: resAuth.statusCode || 401,
        body: { ok: false, error: resAuth.error }
      };
    }
    const session = await store.createAuthSession(resAuth.account.userId, SESSION_TTL_SECONDS * 1000);
    const secret = await store.getOrCreateAuthSecret();
    const token = signSessionToken(session.sessionId, secret);
    return {
      statusCode: 200,
      headers: {
        "Set-Cookie": buildSessionCookieHeader(token, SESSION_TTL_SECONDS)
      },
      body: {
        ok: true,
        userId: resAuth.account.userId,
        token,
        sessionId: session.sessionId,
        expiresAtMs: session.expiresAtMs,
        account: resAuth.account
      }
    };
  }

  async function handleAuthSession(req) {
    const auth = await resolveAuthenticatedUser(req);
    if (!auth) {
      return {
        statusCode: 200,
        body: { ok: true, authenticated: false, userId: "", account: null }
      };
    }
    return {
      statusCode: 200,
      body: {
        ok: true,
        authenticated: true,
        userId: auth.userId,
        sessionId: auth.sessionId,
        account: auth.account
      }
    };
  }

  async function handleAuthLogout(req) {
    const auth = await resolveAuthenticatedUser(req);
    if (auth && auth.sessionId) {
      await store.deleteAuthSession(auth.sessionId);
    }
    return {
      statusCode: 200,
      headers: {
        "Set-Cookie": buildSessionCookieHeader("", 0)
      },
      body: { ok: true, loggedOut: true }
    };
  }

  /**
   * Handle GET /api/history & GET /api/history_:
   * Ignore query parameters for userId; extract userId strictly from logged-in Session or Token.
   * When ?id=<historyId> is supplied, return that single work snapshot only if owned by auth.userId.
   */
  async function handleGetHistory(req, urlObj) {
    const auth = await resolveAuthenticatedUser(req);
    if (!auth || !auth.userId) {
      return {
        statusCode: 401,
        body: { ok: false, error: "សូម Login ចូលគណនីជាមុនសិន ដើម្បីទាញយកប្រវត្តិការងារ" }
      };
    }
    const userId = auth.userId;
    const historyId = String(
      urlObj?.searchParams?.get("id") || urlObj?.searchParams?.get("historyId") || ""
    ).trim();

    if (historyId) {
      const entry =
        typeof store.getWorkHistoryById === "function"
          ? store.getWorkHistoryById(historyId)
          : null;
      if (!entry || normalizeAccountKey(entry.userId) !== userId) {
        return {
          statusCode: 404,
          body: { ok: false, error: "រកមិនឃើញប្រវត្តិការងារនេះសម្រាប់គណនីរបស់អ្នកទេ" }
        };
      }
      return {
        statusCode: 200,
        body: {
          ok: true,
          userId,
          id: entry.id,
          entry,
          snapshot: entry.snapshot || null
        }
      };
    }

    const limit = Math.min(50, Math.max(1, Number(urlObj?.searchParams?.get("limit")) || 20));
    const history = store.listWorkHistoryByUserId(userId, { limit });
    return {
      statusCode: 200,
      body: {
        ok: true,
        userId,
        count: history.length,
        history,
        latestSnapshot: history[0]?.snapshot || null
      }
    };
  }

  /**
   * Handle POST /api/history: save work snapshot strictly for the authenticated user's session/token.
   */
  async function handleSaveHistory(req) {
    const auth = await resolveAuthenticatedUser(req);
    if (!auth || !auth.userId) {
      return {
        statusCode: 401,
        body: { ok: false, error: "សូម Login ចូលគណនីជាមុនសិន ដើម្បីរក្សាទុកប្រវត្តិការងារ" }
      };
    }
    const body = await parseJsonBody(req);
    if (!body.snapshot && !body.templateId && !body.bgId && !body.texts) {
      return {
        statusCode: 400,
        body: { ok: false, error: "Provide snapshot or work data (templateId, bgId, texts)" }
      };
    }
    const entry = await store.saveWorkHistory(auth.userId, body);
    return {
      statusCode: 200,
      body: { ok: true, id: entry.id, userId: entry.userId, entry }
    };
  }

  return {
    applyStoredSettings,
    verifyAdminSecret,
    changeAdminPassword,
    getSanitizedSettings,
    saveSettings,
    getOverview,
    getOrderReceipt,
    getUsers,
    getUserCreditHistory,
    getUserWorkHistory,
    createAdminTestLoginSession,
    getUserMessages,
    sendDirectMessageToUser,
    getFreeDownloadStats,
    grantAccountCredits,
    clearAccountCredits,
    deleteAdminUser,
    notifyPaidConfirmation,
    confirmKhqrOrder,
    getBotInfo,
    discoverChats,
    getWebhookInfo,
    setWebhook,
    deleteWebhook,
    checkExternalWebhookUrl,
    sendTelegramTestMessage,
    handleOrderPayloadWebhook,
    handleTelegramNotify,
    handleTelegramCallbackWebhook,
    resolveAuthenticatedUser,
    handleTelegramAuthStart,
    handleTelegramAuthStatus,
    handleTelegramAuthVerify,
    handleAuthRegisterOrLogin,
    handleAuthSession,
    handleAuthLogout,
    handleGetHistory,
    handleSaveHistory,
    handlePanelAction,
    handleAdminCommand
  };
}

module.exports = {
  isPublicHttpUrl,
  decodeBase64DataUrl,
  extractPayloadData,
  extractWebhookData: extractPayloadData,
  persistMediaAsset,
  buildTelegramCaption,
  createAdminController
};
