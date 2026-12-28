"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT_DIR = path.resolve(__dirname, "..");

/**
 * Load key=value pairs from .env into process.env without overriding existing env vars.
 * @param {string} [envPath]
 */
function loadDotEnv(envPath = path.join(ROOT_DIR, ".env")) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

const PLANS = Object.freeze({
  "credit-1": {
    id: "credit-1",
    nameKm: "១ Credit (ទាញយក ១ ដង)",
    priceUsd: 1.0,
    priceKhr: 4000,
    creditsGranted: 1,
    creditCost: 1
  },
  "credit-10": {
    id: "credit-10",
    nameKm: "១០ Credit (ទាញយក ១០ ដង)",
    priceUsd: 5.0,
    priceKhr: 20000,
    creditsGranted: 10,
    creditCost: 1
  },
  standard: {
    id: "standard",
    nameKm: "គម្រោងស្តង់ដារ (HD ឌីជីថល)",
    priceUsd: 1.5,
    priceKhr: 6000,
    creditCost: 1
  },
  vip: {
    id: "vip",
    nameKm: "គម្រោងពិសេស (VIP Print-Ready)",
    priceUsd: 3.0,
    priceKhr: 12000,
    creditCost: 2
  }
});

/**
 * Build runtime configuration from environment variables and .env file.
 * @param {Record<string, string>} [overrides]
 */
function loadConfig(overrides = {}) {
  loadDotEnv();
  const env = { ...process.env, ...overrides };
  const defaultMediaDir = env.VERCEL
    ? path.join(os.tmpdir(), "laormen-media")
    : path.join(__dirname, "data", "media");

  return {
    rootDir: ROOT_DIR,
    port: Number(env.PORT || 3001),
    host: env.HOST || "0.0.0.0",
    allowedOrigin: env.ALLOWED_ORIGIN || "*",
    telegramBotToken: String(env.TELEGRAM_BOT_TOKEN || "").trim(),
    telegramChatId: String(env.TELEGRAM_CHAT_ID || "").trim(),
    telegramWebhookSecret: String(env.TELEGRAM_WEBHOOK_SECRET || "").trim(),
    bakongId: String(env.BAKONG_ID || "laormen_bw@aclb").trim(),
    merchantName: String(env.MERCHANT_NAME || "LAORMEN BW STUDIO").trim(),
    merchantCity: String(env.MERCHANT_CITY || "Phnom Penh").trim(),
    bakongApiBaseUrl: String(env.BAKONG_API_BASE_URL || "https://api-bakong.nbc.gov.kh").replace(/\/+$/, ""),
    bakongApiToken: String(env.BAKONG_API_TOKEN || "").trim(),
    adminSecret: String(env.ADMIN_SECRET || "").trim(),
    publicBaseUrl: String(env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, ""),
    mainAppUrl: String(env.MAIN_APP_URL || "https://laormen-bw.vercel.app").trim().replace(/\/+$/, ""),
    databaseUrl: String(env.DATABASE_URL || env.POSTGRES_URL || "").trim(),
    pgHost: String(env.PGHOST || "").trim(),
    pgPort: Number(env.PGPORT || 5432),
    pgUser: String(env.PGUSER || "").trim(),
    pgPassword: env.PGPASSWORD !== undefined ? String(env.PGPASSWORD) : "",
    pgDatabase: String(env.PGDATABASE || "").trim(),
    pgSsl: String(env.PG_SSL || env.PGSSLMODE || "").trim(),
    mediaDir: path.resolve(env.MEDIA_DIR || defaultMediaDir),
    plans: PLANS
  };
}

module.exports = {
  ROOT_DIR,
  PLANS,
  loadDotEnv,
  loadConfig
};
