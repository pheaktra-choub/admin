"use strict";

const crypto = require("crypto");
const { SCHEMA_SQL, createPgPool } = require("./db");

function normalizeAccountKey(raw) {
  return String(raw || "").replace(/\s+/g, "").trim();
}

function normalizeTelegramContact({ username = "", link = "", telegramId = "", fallbackRaw = "" } = {}) {
  const cleanId = String(telegramId || "").replace(/[^0-9]/g, "").trim();
  const candidates = [username, link, fallbackRaw];
  let handle = "";
  let explicitSafeLink = "";

  for (const rawVal of candidates) {
    const raw = String(rawVal || "").trim();
    if (!raw) continue;
    const tmeMatch = raw.match(/(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z0-9_]{3,64})(?:[/?#].*)?$/i);
    if (tmeMatch) {
      handle = tmeMatch[1];
      break;
    }
    if (/^tg:\/\/user\?id=[0-9]+$/i.test(raw)) {
      explicitSafeLink = raw;
      continue;
    }
    const cleanHandle = raw.replace(/^@+/, "").trim();
    if (/^[A-Za-z0-9_]{3,64}$/.test(cleanHandle)) {
      handle = cleanHandle;
      break;
    }
  }

  const telegramUsername = handle ? `@${handle}` : "";
  const telegramLink = handle
    ? `https://t.me/${handle}`
    : explicitSafeLink || (cleanId ? `tg://user?id=${cleanId}` : "");

  return {
    telegramUsername,
    telegramLink,
    telegramId: cleanId
  };
}

function normalizeFreeDownloadEntry(item) {
  if (!item || typeof item !== "object") return null;
  const orderId = String(item.orderId || "").trim().slice(0, 80);
  const phone = normalizeAccountKey(item.phone || "");
  const name = String(item.name || "").trim().slice(0, 120);
  const templateId = String(item.templateId || "").trim().slice(0, 80);
  const downloadedAt = typeof item.downloadedAt === "string" ? item.downloadedAt : "";
  if (!orderId && !phone && !name && !downloadedAt) return null;
  return {
    id: String(item.id || "").trim() || `fd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    orderId,
    phone,
    name,
    templateId,
    downloadedAt
  };
}

function normalizeWorkHistoryText(val, maxLen = 180) {
  return String(val || "").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function extractWorkHistoryCardSummary(row) {
  const t = row && row.texts && typeof row.texts === "object" ? row.texts : {};
  const snap = row && row.snapshot && typeof row.snapshot === "object" ? row.snapshot : {};
  const form = snap.form && typeof snap.form === "object" ? snap.form : {};
  const recipient = normalizeWorkHistoryText(t.recipient || form.recipient || "", 120);
  const sender = normalizeWorkHistoryText(t.sender || form.sender || "", 120);
  const role = normalizeWorkHistoryText(t.role || form.role || "", 120);
  const occasionTitle = normalizeWorkHistoryText(row?.occasionTitle || t.occasionTitle || form.occasionTitle || "", 140);
  const bannerLine1 = normalizeWorkHistoryText(t.bannerLine1 || form.bannerLine1 || "", 140);
  const bannerLine2 = normalizeWorkHistoryText(t.bannerLine2 || form.bannerLine2 || "", 140);
  const greeting = normalizeWorkHistoryText(t.greeting || form.greeting || "", 260);
  const primaryPersonLabel = recipient || sender;
  const normalizedPersonKey = primaryPersonLabel ? primaryPersonLabel.toLowerCase() : "";
  return {
    recipient,
    sender,
    role,
    occasionTitle,
    bannerLine1,
    bannerLine2,
    greeting,
    primaryPersonLabel,
    normalizedPersonKey,
    hasPhoto: Boolean(snap.photoState && typeof snap.photoState.src === "string" && snap.photoState.src.trim())
  };
}

function normalizeMetricsPayload(val) {
  const m = val && typeof val === "object" ? val : {};
  const rawLogs = Array.isArray(m.recentFreeDownloads) ? m.recentFreeDownloads : [];
  return {
    freeDownloadsCount: Math.max(0, Math.round(Number(m.freeDownloadsCount) || 0)),
    lastFreeDownloadAt: typeof m.lastFreeDownloadAt === "string" ? m.lastFreeDownloadAt : "",
    ...(m.lastFreeDownloadOrderId ? { lastFreeDownloadOrderId: String(m.lastFreeDownloadOrderId) } : {}),
    recentFreeDownloads: rawLogs.map(normalizeFreeDownloadEntry).filter(Boolean).slice(0, 200)
  };
}

function createEmptyCache() {
  return {
    orders: {},
    accounts: {},
    creditLedger: [],
    directMessages: [],
    sessions: {},
    authSessions: {},
    telegramConnects: {},
    authSecret: "",
    webhookLogs: [],
    settings: {},
    workHistory: [],
    metrics: normalizeMetricsPayload({})
  };
}

function parseJsonValue(val, fallback) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === "object") return val;
  try {
    return JSON.parse(String(val));
  } catch {
    return fallback;
  }
}

function rowToAccount(row) {
  if (!row || !row.account_key) return null;
  const parsedUnlocks = parseJsonValue(row.unlocked_order_ids, []);
  const unlockedOrderIds = Array.isArray(parsedUnlocks) ? parsedUnlocks : [];
  const credits = Math.max(0, Number(row.credits) || 0);
  const usedCredits = Math.max(0, Number(row.used_credits) || 0, unlockedOrderIds.length);
  const totalGrantedCredits = Math.max(0, Number(row.total_granted_credits) || 0, credits + usedCredits);
  return {
    accountKey: String(row.account_key),
    name: row.name || "",
    telegram: row.telegram || "",
    telegramUsername: row.telegram_username || "",
    telegramLink: row.telegram_link || "",
    telegramId: row.telegram_id || "",
    telegramVerified: Boolean(row.telegram_verified),
    telegramVerifiedAt: row.telegram_verified_at || "",
    pinSalt: row.pin_salt || "",
    pinHash: row.pin_hash || "",
    credits,
    usedCredits,
    totalGrantedCredits,
    unlockedOrderIds,
    lastNote: row.last_note || "",
    lastSeenAt: row.last_seen_at || "",
    lastLoginAt: row.last_login_at || "",
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || ""
  };
}

function rowToCreditLedgerEntry(row) {
  if (!row || !row.id) return null;
  return {
    id: String(row.id),
    accountKey: String(row.account_key || ""),
    eventType: row.event_type || "grant",
    delta: Math.round(Number(row.delta) || 0),
    balanceAfter: Math.max(0, Math.round(Number(row.balance_after) || 0)),
    usedAfter: Math.max(0, Math.round(Number(row.used_after) || 0)),
    orderId: row.order_id || "",
    source: row.source || "",
    note: row.note || "",
    actor: row.actor || "",
    createdAt: row.created_at || ""
  };
}

function estimateOrderPurchasedCredits(ord) {
  if (!ord || ord.paymentStatus !== "PAID") return 0;
  const planId = String(ord?.payment?.planId || "").trim().toLowerCase();
  const creditMatch = planId.match(/^credit-(\d+)$/);
  if (creditMatch && Number(creditMatch[1]) > 0) return Number(creditMatch[1]);
  if (planId === "vip") return 2;
  if (planId === "standard") return 1;
  const usd = Number(ord?.payment?.amountUsd || 0);
  if (usd >= 5) return 10;
  if (usd > 0) return 1;
  return 0;
}

function rowToOrder(row) {
  if (!row || !row.order_id) return null;
  const payload = parseJsonValue(row.payload, {});
  return {
    ...payload,
    orderId: String(row.order_id),
    paymentStatus: payload.paymentStatus !== undefined ? payload.paymentStatus : row.payment_status || "",
    creditUnlocked:
      payload.creditUnlocked !== undefined ? Boolean(payload.creditUnlocked) : Boolean(row.credit_unlocked),
    unlockedByPhone: payload.unlockedByPhone !== undefined ? payload.unlockedByPhone : row.unlocked_by_phone || "",
    telegramPaidNotified:
      payload.telegramPaidNotified !== undefined
        ? Boolean(payload.telegramPaidNotified)
        : Boolean(row.telegram_paid_notified),
    createdAt: payload.createdAt || row.created_at || "",
    updatedAt: payload.updatedAt || row.updated_at || ""
  };
}

function rowToPresenceSession(row) {
  if (!row || !row.session_id) return null;
  return {
    sessionId: String(row.session_id),
    phone: row.phone || "",
    name: row.name || "",
    telegram: row.telegram || "",
    credits: Math.max(0, Number(row.credits) || 0),
    isPaid: Boolean(row.is_paid),
    currentView: row.current_view || "setup",
    firstSeenAt: row.first_seen_at || "",
    lastSeenAt: row.last_seen_at || ""
  };
}

function rowToAuthSession(row) {
  if (!row || !row.session_id) return null;
  return {
    sessionId: String(row.session_id),
    userId: String(row.user_id || ""),
    createdAt: row.created_at || "",
    lastUsedAt: row.last_used_at || "",
    expiresAtMs: Number(row.expires_at_ms || 0)
  };
}

function rowToTelegramConnect(row) {
  if (!row || !row.connect_token) return null;
  return {
    connectToken: String(row.connect_token),
    status: row.status || "pending",
    phone: row.phone || "",
    telegramId: row.telegram_id || "",
    telegramUsername: row.telegram_username || "",
    telegramLink: row.telegram_link || "",
    telegramName: row.telegram_name || "",
    verifiedAt: row.verified_at || "",
    createdAt: row.created_at || "",
    expiresAtMs: Number(row.expires_at_ms || 0)
  };
}

function rowToWorkHistory(row) {
  if (!row || !row.id) return null;
  return {
    id: String(row.id),
    userId: String(row.user_id || ""),
    orderId: row.order_id || "",
    occasionId: row.occasion_id || "khmer-new-year",
    occasionTitle: row.occasion_title || "",
    templateId: row.template_id || "",
    templateName: row.template_name || "",
    bgId: row.bg_id || "",
    frameId: row.frame_id || "frame-none",
    texts: parseJsonValue(row.texts, {}),
    snapshot: parseJsonValue(row.snapshot, {}),
    createdAt: row.created_at || "",
    updatedAt: row.updated_at || ""
  };
}

function rowToWebhookLog(row) {
  if (!row || !row.id) return null;
  return {
    id: String(row.id),
    timestamp: row.timestamp || "",
    direction: row.direction || "outgoing",
    route: row.route || "",
    ok: Boolean(row.ok),
    status: row.status || "ERROR",
    detail: row.detail || ""
  };
}

function normalizeDirectMessageTarget(raw) {
  const str = String(raw || "").trim();
  if (!str) return "";
  if (str.startsWith("session:")) {
    const sid = str.slice("session:".length).trim().slice(0, 80);
    return sid ? `session:${sid}` : "";
  }
  return normalizeAccountKey(str);
}

function rowToDirectMessage(row) {
  if (!row || !row.id) return null;
  return {
    id: String(row.id),
    targetKey: String(row.target_key || ""),
    accountKey: String(row.account_key || ""),
    sessionId: String(row.session_id || ""),
    senderRole: row.sender_role === "user" ? "user" : "admin",
    senderName: String(row.sender_name || ""),
    message: String(row.message || ""),
    readByUser: Boolean(row.read_by_user),
    readByAdmin: Boolean(row.read_by_admin),
    createdAt: String(row.created_at || "")
  };
}

async function insertCreditLedgerRow(client, entry) {
  const id = String(entry.id || `cr_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`);
  const row = {
    id,
    accountKey: normalizeAccountKey(entry.accountKey),
    eventType: String(entry.eventType || "grant"),
    delta: Math.round(Number(entry.delta) || 0),
    balanceAfter: Math.max(0, Math.round(Number(entry.balanceAfter) || 0)),
    usedAfter: Math.max(0, Math.round(Number(entry.usedAfter) || 0)),
    orderId: String(entry.orderId || "").trim(),
    source: String(entry.source || "").trim(),
    note: String(entry.note || "").trim(),
    actor: String(entry.actor || "").trim(),
    createdAt: entry.createdAt || new Date().toISOString()
  };
  await client.query(
    `INSERT INTO credit_ledger (
      id, account_key, event_type, delta, balance_after, used_after,
      order_id, source, note, actor, created_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      row.id,
      row.accountKey,
      row.eventType,
      row.delta,
      row.balanceAfter,
      row.usedAfter,
      row.orderId,
      row.source,
      row.note,
      row.actor,
      row.createdAt
    ]
  );
  return row;
}

async function upsertAccountRow(client, acc) {
  const unlockedArr = Array.isArray(acc.unlockedOrderIds) ? acc.unlockedOrderIds : [];
  const nextCredits = Math.max(0, Math.round(Number(acc.credits) || 0));
  const nextUsedCredits = Math.max(0, Math.round(Number(acc.usedCredits) || 0), unlockedArr.length);
  const nextTotalGrantedCredits = Math.max(
    0,
    Math.round(Number(acc.totalGrantedCredits) || 0),
    nextCredits + nextUsedCredits
  );
  await client.query(
    `INSERT INTO accounts (
      account_key, name, telegram, telegram_username, telegram_link, telegram_id,
      telegram_verified, telegram_verified_at, pin_salt, pin_hash, credits,
      unlocked_order_ids, last_note, last_seen_at, last_login_at, created_at, updated_at,
      used_credits, total_granted_credits
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18,$19)
    ON CONFLICT (account_key) DO UPDATE SET
      name = EXCLUDED.name,
      telegram = EXCLUDED.telegram,
      telegram_username = EXCLUDED.telegram_username,
      telegram_link = EXCLUDED.telegram_link,
      telegram_id = EXCLUDED.telegram_id,
      telegram_verified = EXCLUDED.telegram_verified,
      telegram_verified_at = EXCLUDED.telegram_verified_at,
      pin_salt = EXCLUDED.pin_salt,
      pin_hash = EXCLUDED.pin_hash,
      credits = EXCLUDED.credits,
      unlocked_order_ids = EXCLUDED.unlocked_order_ids,
      last_note = EXCLUDED.last_note,
      last_seen_at = EXCLUDED.last_seen_at,
      last_login_at = EXCLUDED.last_login_at,
      updated_at = EXCLUDED.updated_at,
      used_credits = EXCLUDED.used_credits,
      total_granted_credits = EXCLUDED.total_granted_credits`,
    [
      acc.accountKey,
      acc.name || "",
      acc.telegram || "",
      acc.telegramUsername || "",
      acc.telegramLink || "",
      acc.telegramId || "",
      Boolean(acc.telegramVerified),
      acc.telegramVerifiedAt || "",
      acc.pinSalt || "",
      acc.pinHash || "",
      nextCredits,
      JSON.stringify(unlockedArr),
      acc.lastNote || "",
      acc.lastSeenAt || "",
      acc.lastLoginAt || "",
      acc.createdAt || new Date().toISOString(),
      acc.updatedAt || new Date().toISOString(),
      nextUsedCredits,
      nextTotalGrantedCredits
    ]
  );
}

async function upsertOrderRow(client, order) {
  await client.query(
    `INSERT INTO orders (
      order_id, payment_status, khqr_md5, customer_phone,
      credit_unlocked, unlocked_by_phone, telegram_paid_notified,
      payload, created_at, updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10)
    ON CONFLICT (order_id) DO UPDATE SET
      payment_status = EXCLUDED.payment_status,
      khqr_md5 = EXCLUDED.khqr_md5,
      customer_phone = EXCLUDED.customer_phone,
      credit_unlocked = EXCLUDED.credit_unlocked,
      unlocked_by_phone = EXCLUDED.unlocked_by_phone,
      telegram_paid_notified = EXCLUDED.telegram_paid_notified,
      payload = EXCLUDED.payload,
      updated_at = EXCLUDED.updated_at`,
    [
      order.orderId,
      String(order.paymentStatus || ""),
      String(order.khqr?.md5 || ""),
      normalizeAccountKey(order.customer?.phone || order.unlockedByPhone || ""),
      Boolean(order.creditUnlocked),
      normalizeAccountKey(order.unlockedByPhone || ""),
      Boolean(order.telegramPaidNotified),
      JSON.stringify(order),
      order.createdAt || new Date().toISOString(),
      order.updatedAt || new Date().toISOString()
    ]
  );
}

/**
 * External PostgreSQL store for orders, KHQR payment state, accounts/credits,
 * work history, active presence sessions, auth sessions, Telegram connections,
 * settings, and metrics (no local JSON file storage).
 */
class OrderStore {
  /**
   * @param {string | { connectionString?: string, databaseUrl?: string, host?: string, port?: number, user?: string, password?: string, database?: string, ssl?: any, pool?: any }} [options]
   */
  constructor(options = {}) {
    const normalizedOpts =
      typeof options === "string"
        ? { connectionString: options }
        : options && typeof options === "object"
          ? options
          : {};
    this._pool = normalizedOpts.pool || createPgPool(normalizedOpts);
    this._ownsPool = !normalizedOpts.pool;
    this._writeQueue = Promise.resolve();
    this._initPromise = null;
    this._initialized = false;
    this._cache = createEmptyCache();
  }

  _ensureCache() {
    if (!this._cache) {
      this._cache = createEmptyCache();
    }
    return this._cache;
  }

  async init() {
    if (this._initialized) return;
    if (!this._initPromise) {
      this._initPromise = (async () => {
        await this._pool.query(SCHEMA_SQL);
        await this.refresh();
        this._initialized = true;
      })().catch((err) => {
        this._initPromise = null;
        throw err;
      });
    }
    return this._initPromise;
  }

  async refreshMetaOnly() {
    const metaRes = await this._pool.query("SELECT key, value FROM app_meta");
    const cache = this._ensureCache();
    for (const row of metaRes.rows || []) {
      const val = parseJsonValue(row.value, {});
      if (row.key === "settings" && val && typeof val === "object") {
        cache.settings = val;
      } else if (row.key === "auth_secret" && val && typeof val.secret === "string") {
        cache.authSecret = val.secret;
      } else if (row.key === "metrics" && val && typeof val === "object") {
        cache.metrics = normalizeMetricsPayload(val);
      }
    }
    return cache.metrics;
  }

  async refreshDirectMessages() {
    const res = await this._pool
      .query("SELECT * FROM direct_messages ORDER BY created_at ASC")
      .catch(() => ({ rows: [] }));
    const cache = this._ensureCache();
    cache.directMessages = (res.rows || []).map(rowToDirectMessage).filter(Boolean);
    return cache.directMessages;
  }

  async refreshWorkHistory() {
    const res = await this._pool
      .query("SELECT * FROM work_history ORDER BY updated_at DESC, created_at DESC")
      .catch(() => ({ rows: [] }));
    const cache = this._ensureCache();
    cache.workHistory = (res.rows || []).map(rowToWorkHistory).filter(Boolean);
    return cache.workHistory;
  }

  async refresh() {
    const nowMs = Date.now();
    await this._pool.query("DELETE FROM auth_sessions WHERE expires_at_ms <= $1", [nowMs]);
    await this._pool.query("DELETE FROM telegram_connects WHERE expires_at_ms <= $1", [nowMs]);

    const [metaRes, accRes, ordRes, sessRes, authSessRes, tgRes, histRes, logRes, ledgerRes, msgRes] = await Promise.all([
      this._pool.query("SELECT key, value FROM app_meta"),
      this._pool.query("SELECT * FROM accounts"),
      this._pool.query("SELECT * FROM orders"),
      this._pool.query("SELECT * FROM presence_sessions"),
      this._pool.query("SELECT * FROM auth_sessions WHERE expires_at_ms > $1", [nowMs]),
      this._pool.query("SELECT * FROM telegram_connects WHERE expires_at_ms > $1", [nowMs]),
      this._pool.query("SELECT * FROM work_history ORDER BY updated_at DESC, created_at DESC"),
      this._pool.query("SELECT * FROM webhook_logs ORDER BY created_at DESC, timestamp DESC LIMIT 30"),
      this._pool.query("SELECT * FROM credit_ledger ORDER BY created_at DESC LIMIT 1000").catch(() => ({ rows: [] })),
      this._pool.query("SELECT * FROM direct_messages ORDER BY created_at ASC").catch(() => ({ rows: [] }))
    ]);

    const nextCache = createEmptyCache();

    for (const row of metaRes.rows || []) {
      const val = parseJsonValue(row.value, {});
      if (row.key === "settings" && val && typeof val === "object") {
        nextCache.settings = val;
      } else if (row.key === "auth_secret" && val && typeof val.secret === "string") {
        nextCache.authSecret = val.secret;
      } else if (row.key === "metrics" && val && typeof val === "object") {
        nextCache.metrics = normalizeMetricsPayload(val);
      }
    }

    for (const row of accRes.rows || []) {
      const acc = rowToAccount(row);
      if (acc) nextCache.accounts[acc.accountKey] = acc;
    }

    for (const row of ledgerRes.rows || []) {
      const entry = rowToCreditLedgerEntry(row);
      if (entry) nextCache.creditLedger.push(entry);
    }

    for (const row of ordRes.rows || []) {
      const ord = rowToOrder(row);
      if (ord) nextCache.orders[ord.orderId] = ord;
    }

    for (const row of sessRes.rows || []) {
      const s = rowToPresenceSession(row);
      if (s) nextCache.sessions[s.sessionId] = s;
    }

    for (const row of authSessRes.rows || []) {
      const s = rowToAuthSession(row);
      if (s) nextCache.authSessions[s.sessionId] = s;
    }

    for (const row of tgRes.rows || []) {
      const t = rowToTelegramConnect(row);
      if (t) nextCache.telegramConnects[t.connectToken] = t;
    }

    nextCache.workHistory = (histRes.rows || []).map(rowToWorkHistory).filter(Boolean);
    nextCache.webhookLogs = (logRes.rows || []).map(rowToWebhookLog).filter(Boolean);
    nextCache.directMessages = (msgRes.rows || []).map(rowToDirectMessage).filter(Boolean);

    this._cache = nextCache;
    return this._cache;
  }

  async _enqueue(fn) {
    await this.init();
    const run = async () => fn();
    const next = this._writeQueue.then(run, run);
    this._writeQueue = next.catch(() => {});
    return next;
  }

  async _withTransaction(fn) {
    const client = await this._pool.connect();
    try {
      await client.query("BEGIN");
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async close() {
    await this._writeQueue.catch(() => {});
    if (this._ownsPool && this._pool && typeof this._pool.end === "function") {
      await this._pool.end();
    }
  }

  /**
   * @param {string} orderId
   */
  getOrder(orderId) {
    if (!orderId) return null;
    const data = this._ensureCache();
    return data.orders[orderId] || null;
  }

  /**
   * @param {string} md5
   */
  findOrderByMd5(md5) {
    if (!md5) return null;
    const clean = String(md5).trim().toLowerCase();
    const data = this._ensureCache();
    return (
      Object.values(data.orders).find(
        (o) => o && o.khqr && String(o.khqr.md5 || "").toLowerCase() === clean
      ) || null
    );
  }

  /**
   * @param {string} orderId
   * @param {Record<string, any>} patch
   */
  async upsertOrder(orderId, patch) {
    if (!orderId) throw new Error("orderId is required");
    return this._enqueue(async () => {
      const data = this._ensureCache();
      const existing = data.orders[orderId] || {
        orderId,
        createdAt: new Date().toISOString()
      };
      const next = {
        ...existing,
        ...patch,
        orderId,
        updatedAt: new Date().toISOString()
      };
      await upsertOrderRow(this._pool, next);
      data.orders[orderId] = next;
      return next;
    });
  }

  listOrders() {
    const data = this._ensureCache();
    return Object.values(data.orders).sort((a, b) =>
      String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || ""))
    );
  }

  getAccount(accountId) {
    const key = normalizeAccountKey(accountId);
    if (!key) return null;
    const data = this._ensureCache();
    if (!data.accounts) data.accounts = {};
    return data.accounts[key] || { accountKey: key, credits: 0, unlockedOrderIds: [] };
  }

  getCredits(accountId) {
    const acc = this.getAccount(accountId);
    return acc ? Math.max(0, Number(acc.credits) || 0) : 0;
  }

  listCreditLedger({ phone = "", limit = 150 } = {}) {
    const data = this._ensureCache();
    const key = normalizeAccountKey(phone);
    const cap = Math.max(1, Math.min(500, Math.round(Number(limit) || 150)));
    const rows = Array.isArray(data.creditLedger) ? data.creditLedger : [];
    const filtered = key ? rows.filter((r) => normalizeAccountKey(r?.accountKey) === key) : rows;
    return filtered.slice(0, cap);
  }

  async grantCredits(accountId, deltaOrAbsolute, opts = {}) {
    const key = normalizeAccountKey(accountId);
    if (!key) throw new Error("phone or accountId is required");
    const cleanOrderId = String(opts.orderId || "").trim();
    const allowDuplicateOrderGrant = Boolean(opts.allowDuplicateOrderGrant);
    return this._enqueue(async () => {
      const data = this._ensureCache();
      let ledgerEntry = null;
      let updatedOrder = null;
      const updatedAcc = await this._withTransaction(async (client) => {
        if (cleanOrderId && !allowDuplicateOrderGrant) {
          const ordRes = await client.query("SELECT * FROM orders WHERE order_id = $1 FOR UPDATE", [cleanOrderId]);
          const ordRow = ordRes.rows && ordRes.rows[0] ? rowToOrder(ordRes.rows[0]) : data.orders[cleanOrderId] || null;
          if (ordRow && ordRow.paymentStatus === "REJECTED") {
            const err = new Error(`Order ${cleanOrderId} ត្រូវបានបដិសេធ (REJECTED) — សូមបញ្ជាក់ពិសេសមុនផ្ដល់ Credit។`);
            err.statusCode = 409;
            err.code = "ORDER_REJECTED";
            throw err;
          }
          if (ordRow && ordRow.creditGranted) {
            const prevAmt = Math.max(0, Number(ordRow.creditGrantedAmount) || 0);
            const err = new Error(
              `Order ${cleanOrderId} បានផ្ដល់ +${prevAmt || "?"} Credit រួចហើយ (${ordRow.creditGrantedToPhone || "-"}) — កុំចុចផ្ដល់ម្ដងទៀតដើម្បីការពារការលើស Credit។`
            );
            err.statusCode = 409;
            err.code = "ORDER_ALREADY_CREDITED";
            throw err;
          }
          const dupLedger = (Array.isArray(data.creditLedger) ? data.creditLedger : []).find(
            (r) => r && String(r.orderId || "") === cleanOrderId && Number(r.delta) > 0
          );
          if (dupLedger) {
            const err = new Error(
              `Order ${cleanOrderId} មានប្រវត្តិផ្ដល់ +${dupLedger.delta} Credit រួចហើយជូន ${dupLedger.accountKey}។`
            );
            err.statusCode = 409;
            err.code = "ORDER_ALREADY_CREDITED";
            throw err;
          }
        }

        const res = await client.query("SELECT * FROM accounts WHERE account_key = $1 FOR UPDATE", [key]);
        const rowAcc = res.rows && res.rows[0] ? rowToAccount(res.rows[0]) : null;
        const existing = rowAcc || data.accounts[key] || {
          accountKey: key,
          credits: 0,
          usedCredits: 0,
          totalGrantedCredits: 0,
          unlockedOrderIds: [],
          createdAt: new Date().toISOString()
        };
        const numericVal = Number(deltaOrAbsolute) || 0;
        const prevCredits = Math.max(0, Number(existing.credits) || 0);
        const prevUsedCredits = Math.max(
          0,
          Number(existing.usedCredits) || 0,
          Array.isArray(existing.unlockedOrderIds) ? existing.unlockedOrderIds.length : 0
        );
        const nextCredits = opts.absolute
          ? Math.max(0, Math.round(numericVal))
          : Math.max(0, Math.round(prevCredits + numericVal));
        const actualDelta = nextCredits - prevCredits;
        const nowIso = new Date().toISOString();

        const next = {
          ...existing,
          accountKey: key,
          credits: nextCredits,
          usedCredits: prevUsedCredits,
          totalGrantedCredits: nextCredits + prevUsedCredits,
          lastNote: opts.note ? String(opts.note) : existing.lastNote || "",
          updatedAt: nowIso
        };
        await upsertAccountRow(client, next);

        if (actualDelta !== 0 || opts.forceLedger) {
          ledgerEntry = await insertCreditLedgerRow(client, {
            accountKey: key,
            eventType: opts.eventType || (opts.absolute ? "set" : "grant"),
            delta: actualDelta,
            balanceAfter: nextCredits,
            usedAfter: prevUsedCredits,
            orderId: cleanOrderId,
            source: opts.source || (cleanOrderId ? "order-credit" : opts.absolute ? "admin-set" : "admin-grant"),
            note: opts.note || "",
            actor: opts.actor || "admin-panel",
            createdAt: nowIso
          });
        }

        await client.query("UPDATE presence_sessions SET credits = $2 WHERE phone = $1", [key, nextCredits]).catch(() => {});

        if (cleanOrderId && actualDelta > 0) {
          const ordRes = await client.query("SELECT * FROM orders WHERE order_id = $1 FOR UPDATE", [cleanOrderId]);
          const ordRow = ordRes.rows && ordRes.rows[0] ? rowToOrder(ordRes.rows[0]) : data.orders[cleanOrderId] || null;
          if (ordRow) {
            updatedOrder = {
              ...ordRow,
              creditGranted: true,
              creditGrantedAmount: Math.max(0, Number(ordRow.creditGrantedAmount) || 0) + actualDelta,
              creditGrantedToPhone: key,
              creditGrantedAt: nowIso,
              updatedAt: nowIso
            };
            await upsertOrderRow(client, updatedOrder);
          }
        }
        return next;
      });
      data.accounts[key] = updatedAcc;
      if (data.sessions) {
        for (const s of Object.values(data.sessions)) {
          if (s && normalizeAccountKey(s.phone) === key) {
            s.credits = updatedAcc.credits;
          }
        }
      }
      if (updatedOrder) {
        data.orders[cleanOrderId] = updatedOrder;
      }
      if (ledgerEntry) {
        if (!Array.isArray(data.creditLedger)) data.creditLedger = [];
        data.creditLedger.unshift(ledgerEntry);
        data.creditLedger = data.creditLedger.slice(0, 1000);
      }
      return updatedAcc;
    });
  }

  async clearAccountCredits(accountId, opts = {}) {
    const key = normalizeAccountKey(accountId);
    if (!key) {
      const err = new Error("phone or accountId is required");
      err.statusCode = 400;
      throw err;
    }
    const data = this._ensureCache();
    const existing = (data.accounts && data.accounts[key]) || null;
    if (!existing) {
      const err = new Error("Account not found");
      err.statusCode = 404;
      throw err;
    }
    const previousCredits = Math.max(0, Number(existing.credits) || 0);
    const updatedAcc = await this.grantCredits(key, 0, {
      absolute: true,
      eventType: "clear",
      source: "admin-clear",
      note: opts.note || `លុប Credit ពី Admin (ពី ${previousCredits} -> 0)`,
      actor: opts.actor || "admin-panel",
      forceLedger: true
    });
    return {
      accountKey: key,
      previousCredits,
      credits: updatedAcc.credits,
      usedCredits: updatedAcc.usedCredits
    };
  }

  async deleteAccount(targetId) {
    const raw = String(targetId || "").trim();
    if (!raw) {
      const err = new Error("accountId or sessionId is required");
      err.statusCode = 400;
      throw err;
    }
    return this._enqueue(async () => {
      const data = this._ensureCache();
      if (raw.startsWith("session:")) {
        const sid = raw.slice("session:".length).trim();
        if (!sid) {
          const err = new Error("Invalid guest session id");
          err.statusCode = 400;
          throw err;
        }
        await this._withTransaction(async (client) => {
          await client.query("DELETE FROM presence_sessions WHERE session_id = $1", [sid]);
          await client.query("DELETE FROM direct_messages WHERE target_key = $1", [raw]).catch(() => {});
        });
        if (data.sessions) delete data.sessions[sid];
        if (Array.isArray(data.directMessages)) {
          data.directMessages = data.directMessages.filter((m) => m && m.targetKey !== raw);
        }
        return { deleted: true, kind: "guest_session", id: raw, sessionId: sid };
      }

      const key = normalizeAccountKey(raw);
      if (!key) {
        const err = new Error("phone or accountId is required");
        err.statusCode = 400;
        throw err;
      }

      const nowIso = new Date().toISOString();
      const updatedOrders = [];

      await this._withTransaction(async (client) => {
        const ordRes = await client.query(
          "SELECT * FROM orders WHERE customer_phone = $1 OR unlocked_by_phone = $1",
          [key]
        );
        const matchedOrders = new Map();
        for (const r of ordRes.rows || []) {
          const ord = rowToOrder(r);
          if (ord) matchedOrders.set(ord.orderId, ord);
        }
        for (const ord of Object.values(data.orders || {})) {
          const ordPhone = normalizeAccountKey(ord?.customer?.phone || ord?.unlockedByPhone || "");
          if (ord && ordPhone === key && !matchedOrders.has(ord.orderId)) {
            matchedOrders.set(ord.orderId, ord);
          }
        }
        for (const ord of matchedOrders.values()) {
          if (!ord.customerAccountDeleted) {
            const archived = { ...ord, customerAccountDeleted: true, updatedAt: nowIso };
            await upsertOrderRow(client, archived);
            updatedOrders.push(archived);
          }
        }

        await client.query("DELETE FROM accounts WHERE account_key = $1", [key]);
        await client.query("DELETE FROM auth_sessions WHERE user_id = $1", [key]);
        await client.query("DELETE FROM presence_sessions WHERE phone = $1", [key]);
        await client.query("DELETE FROM telegram_connects WHERE phone = $1", [key]);
        await client.query("DELETE FROM work_history WHERE user_id = $1", [key]);
        await client.query("DELETE FROM credit_ledger WHERE account_key = $1", [key]);
        await client.query("DELETE FROM direct_messages WHERE target_key = $1 OR account_key = $1", [key]).catch(() => {});
      });

      if (data.accounts) delete data.accounts[key];
      if (Array.isArray(data.directMessages)) {
        data.directMessages = data.directMessages.filter(
          (m) => m && m.targetKey !== key && normalizeAccountKey(m.accountKey) !== key
        );
      }
      if (data.authSessions) {
        for (const [sid, sess] of Object.entries(data.authSessions)) {
          if (sess && normalizeAccountKey(sess.userId) === key) delete data.authSessions[sid];
        }
      }
      if (data.sessions) {
        for (const [sid, sess] of Object.entries(data.sessions)) {
          if (sess && normalizeAccountKey(sess.phone) === key) delete data.sessions[sid];
        }
      }
      if (data.telegramConnects) {
        for (const [tok, tc] of Object.entries(data.telegramConnects)) {
          if (tc && normalizeAccountKey(tc.phone) === key) delete data.telegramConnects[tok];
        }
      }
      if (Array.isArray(data.workHistory)) {
        data.workHistory = data.workHistory.filter((h) => normalizeAccountKey(h?.userId) !== key);
      }
      if (Array.isArray(data.creditLedger)) {
        data.creditLedger = data.creditLedger.filter((r) => normalizeAccountKey(r?.accountKey) !== key);
      }
      for (const ord of updatedOrders) {
        data.orders[ord.orderId] = ord;
      }
      return { deleted: true, kind: "account", id: key, phone: key };
    });
  }

  /**
   * Update profile metadata (name, telegram, lastSeenAt) on an account without altering credits.
   */
  async upsertAccountProfile(accountId, profile = {}) {
    const key = normalizeAccountKey(accountId);
    if (!key) return null;
    return this._enqueue(async () => {
      const data = this._ensureCache();
      const updatedAcc = await this._withTransaction(async (client) => {
        const res = await client.query("SELECT * FROM accounts WHERE account_key = $1 FOR UPDATE", [key]);
        const rowAcc = res.rows && res.rows[0] ? rowToAccount(res.rows[0]) : null;
        const existing = rowAcc || data.accounts[key] || {
          accountKey: key,
          credits: 0,
          unlockedOrderIds: [],
          createdAt: new Date().toISOString()
        };
        const tg = normalizeTelegramContact({
          username: profile.telegramUsername || existing.telegramUsername || "",
          link: profile.telegramLink || existing.telegramLink || "",
          telegramId: profile.telegramId || existing.telegramId || "",
          fallbackRaw: profile.telegram || existing.telegram || ""
        });
        const nextTelegramDisplay = tg.telegramUsername || String(profile.telegram || existing.telegram || "").trim();
        const next = {
          ...existing,
          accountKey: key,
          name: String(profile.name || existing.name || "").trim(),
          telegram: nextTelegramDisplay,
          telegramUsername: tg.telegramUsername,
          telegramLink: tg.telegramLink,
          telegramId: tg.telegramId || existing.telegramId || "",
          telegramVerified:
            profile.telegramVerified !== undefined
              ? Boolean(profile.telegramVerified)
              : Boolean(existing.telegramVerified),
          telegramVerifiedAt: profile.telegramVerifiedAt || existing.telegramVerifiedAt || "",
          lastSeenAt: profile.lastSeenAt || existing.lastSeenAt || new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        await upsertAccountRow(client, next);
        return next;
      });
      data.accounts[key] = updatedAcc;
      return updatedAcc;
    });
  }

  /**
   * Record or refresh an active browser presence session in memory and PostgreSQL.
   */
  async upsertPresenceSession(sessionData = {}) {
    const sessionId = String(sessionData.sessionId || "").trim().slice(0, 80);
    if (!sessionId) throw new Error("sessionId is required");
    return this._enqueue(async () => {
      const data = this._ensureCache();
      if (!data.sessions) data.sessions = {};

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const maxAgeMs = 24 * 60 * 60 * 1000;
      const expiredIds = [];
      for (const [sid, s] of Object.entries(data.sessions)) {
        const seenMs = Date.parse(s?.lastSeenAt || "");
        if (!Number.isFinite(seenMs) || nowMs - seenMs > maxAgeMs) {
          expiredIds.push(sid);
          delete data.sessions[sid];
        }
      }
      if (expiredIds.length > 0) {
        const cutoffIso = new Date(nowMs - maxAgeMs).toISOString();
        await this._pool.query("DELETE FROM presence_sessions WHERE last_seen_at = '' OR last_seen_at < $1", [cutoffIso]);
      }

      const phone = normalizeAccountKey(sessionData.phone || "");
      const existing = data.sessions[sessionId] || {};
      const nextSession = {
        sessionId,
        phone,
        name: String(sessionData.name || existing.name || "").trim(),
        telegram: String(sessionData.telegram || existing.telegram || "").trim(),
        credits: Math.max(0, Number(sessionData.credits ?? existing.credits) || 0),
        isPaid: Boolean(sessionData.isPaid),
        currentView: String(sessionData.currentView || existing.currentView || "setup").trim(),
        firstSeenAt: existing.firstSeenAt || nowIso,
        lastSeenAt: nowIso
      };

      await this._pool.query(
        `INSERT INTO presence_sessions (
          session_id, phone, name, telegram, credits, is_paid, current_view, first_seen_at, last_seen_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (session_id) DO UPDATE SET
          phone = EXCLUDED.phone,
          name = EXCLUDED.name,
          telegram = EXCLUDED.telegram,
          credits = EXCLUDED.credits,
          is_paid = EXCLUDED.is_paid,
          current_view = EXCLUDED.current_view,
          last_seen_at = EXCLUDED.last_seen_at`,
        [
          nextSession.sessionId,
          nextSession.phone,
          nextSession.name,
          nextSession.telegram,
          nextSession.credits,
          nextSession.isPaid,
          nextSession.currentView,
          nextSession.firstSeenAt,
          nextSession.lastSeenAt
        ]
      );
      data.sessions[sessionId] = nextSession;

      if (phone) {
        if (!data.accounts) data.accounts = {};
        const existingAcc = data.accounts[phone];
        const nextName = String(sessionData.name || existingAcc?.name || "").trim();
        const nextTelegram = String(sessionData.telegram || existingAcc?.telegram || "").trim();
        const acc = existingAcc || {
          accountKey: phone,
          credits: 0,
          unlockedOrderIds: [],
          createdAt: nowIso
        };
        const shouldPersistAccount =
          !existingAcc || nextName !== (existingAcc.name || "") || nextTelegram !== (existingAcc.telegram || "");

        const nextAcc = {
          ...acc,
          accountKey: phone,
          name: nextName,
          telegram: nextTelegram,
          lastSeenAt: nowIso,
          updatedAt: shouldPersistAccount ? nowIso : acc.updatedAt || nowIso
        };
        if (shouldPersistAccount) {
          await upsertAccountRow(this._pool, nextAcc);
        }
        data.accounts[phone] = nextAcc;
      }

      return nextSession;
    });
  }

  /**
   * Append a Telegram webhook activity record (keeping the latest 30 events in PostgreSQL).
   */
  async recordWebhookLog(entry = {}) {
    return this._enqueue(async () => {
      const data = this._ensureCache();
      if (!Array.isArray(data.webhookLogs)) data.webhookLogs = [];
      const row = {
        id: `wh-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: new Date().toISOString(),
        direction: entry.direction || "outgoing",
        route: entry.route || "",
        ok: Boolean(entry.ok),
        status: entry.status || (entry.ok ? "OK" : "ERROR"),
        detail: String(entry.detail || "").slice(0, 300)
      };

      await this._pool.query(
        `INSERT INTO webhook_logs (id, timestamp, direction, route, ok, status, detail, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())`,
        [row.id, row.timestamp, row.direction, row.route, row.ok, row.status, row.detail]
      );
      await this._pool.query(
        `DELETE FROM webhook_logs WHERE id NOT IN (
           SELECT id FROM webhook_logs ORDER BY created_at DESC, timestamp DESC LIMIT 30
         )`
      );

      data.webhookLogs.unshift(row);
      data.webhookLogs = data.webhookLogs.slice(0, 30);
      return row;
    });
  }

  listWebhookLogs(limit = 30) {
    const data = this._ensureCache();
    const logs = Array.isArray(data.webhookLogs) ? data.webhookLogs : [];
    return logs.slice(0, Math.max(1, Number(limit) || 30));
  }

  /**
   * Aggregate users (accounts + orders + active online sessions) and compute free/online stats.
   */
  getAdminUsersSummary({ onlineWindowMs = 90000 } = {}) {
    const data = this._ensureCache();
    const accounts = data.accounts || {};
    const orders = Object.values(data.orders || {});
    const sessions = Object.values(data.sessions || {});
    const nowMs = Date.now();
    const userMap = new Map();

    const ensureEntry = (key, phone = "") => {
      if (!userMap.has(key)) {
        userMap.set(key, {
          id: key,
          phone,
          name: "",
          telegram: "",
          telegramUsername: "",
          telegramLink: "",
          telegramVerified: false,
          credits: 0,
          usedCredits: 0,
          totalGrantedCredits: 0,
          paidOrdersCount: 0,
          purchasedCreditsEstimated: 0,
          totalOrders: 0,
          isPaid: false,
          isOnline: false,
          currentView: "",
          lastSeenAt: "",
          lastNote: "",
          isGuestSession: key.startsWith("session:")
        });
      }
      return userMap.get(key);
    };

    const pickLaterIso = (a, b) => {
      const ta = Date.parse(a || "") || 0;
      const tb = Date.parse(b || "") || 0;
      return tb > ta ? b : a;
    };

    for (const acc of Object.values(accounts)) {
      if (!acc || !acc.accountKey) continue;
      const entry = ensureEntry(acc.accountKey, acc.accountKey);
      const tg = normalizeTelegramContact({
        username: acc.telegramUsername || "",
        link: acc.telegramLink || "",
        telegramId: acc.telegramId || "",
        fallbackRaw: acc.telegram || ""
      });
      entry.name = acc.name || entry.name;
      entry.telegram = tg.telegramUsername || acc.telegram || entry.telegram;
      entry.telegramUsername = tg.telegramUsername || entry.telegramUsername;
      entry.telegramLink = tg.telegramLink || entry.telegramLink;
      entry.telegramVerified = Boolean(acc.telegramVerified) || entry.telegramVerified;
      entry.credits = Math.max(0, Number(acc.credits) || 0);
      entry.usedCredits = Math.max(
        0,
        Number(acc.usedCredits) || 0,
        Array.isArray(acc.unlockedOrderIds) ? acc.unlockedOrderIds.length : 0
      );
      entry.totalGrantedCredits = Math.max(
        0,
        Number(acc.totalGrantedCredits) || 0,
        entry.credits + entry.usedCredits
      );
      entry.lastNote = acc.lastNote || entry.lastNote;
      entry.lastSeenAt = pickLaterIso(entry.lastSeenAt, acc.lastSeenAt || acc.updatedAt || acc.createdAt || "");
    }

    for (const ord of orders) {
      if (ord?.customerAccountDeleted) continue;
      const phone = normalizeAccountKey(ord?.customer?.phone || ord?.unlockedByPhone || "");
      if (!phone) continue;
      const entry = ensureEntry(phone, phone);
      const tgOrd = normalizeTelegramContact({
        username: ord?.customer?.telegramUsername || "",
        link: ord?.customer?.telegramLink || "",
        telegramId: ord?.customer?.telegramId || "",
        fallbackRaw: ord?.customer?.telegram || ""
      });
      entry.name = entry.name || ord?.customer?.name || "";
      entry.telegram = entry.telegram || tgOrd.telegramUsername || ord?.customer?.telegram || "";
      entry.telegramUsername = entry.telegramUsername || tgOrd.telegramUsername;
      entry.telegramLink = entry.telegramLink || tgOrd.telegramLink;
      entry.totalOrders += 1;
      if (ord.paymentStatus === "PAID") {
        entry.paidOrdersCount += 1;
        entry.isPaid = true;
        entry.purchasedCreditsEstimated += estimateOrderPurchasedCredits(ord);
      }
      entry.lastSeenAt = pickLaterIso(entry.lastSeenAt, ord.updatedAt || ord.createdAt || "");
    }

    for (const sess of sessions) {
      if (!sess || !sess.sessionId) continue;
      const seenMs = Date.parse(sess.lastSeenAt || "") || 0;
      const isSessOnline = seenMs > 0 && nowMs - seenMs <= onlineWindowMs;
      const key = sess.phone ? sess.phone : `session:${sess.sessionId}`;
      const entry = ensureEntry(key, sess.phone || "");
      if (sess.name) entry.name = sess.name;
      if (sess.telegram) {
        const tgSess = normalizeTelegramContact({ fallbackRaw: sess.telegram });
        entry.telegram = tgSess.telegramUsername || sess.telegram;
        entry.telegramUsername = entry.telegramUsername || tgSess.telegramUsername;
        entry.telegramLink = entry.telegramLink || tgSess.telegramLink;
      }
      if (sess.isPaid) entry.isPaid = true;
      if (isSessOnline) {
        entry.isOnline = true;
        entry.currentView = sess.currentView || entry.currentView;
      }
      entry.lastSeenAt = pickLaterIso(entry.lastSeenAt, sess.lastSeenAt || "");
    }

    const msgStatsMap = new Map();
    for (const m of Array.isArray(data.directMessages) ? data.directMessages : []) {
      if (!m || !m.targetKey) continue;
      const tKey = String(m.targetKey);
      let stat = msgStatsMap.get(tKey);
      if (!stat) {
        stat = {
          unreadUserMessagesCount: 0,
          totalMessagesCount: 0,
          lastMessagePreview: "",
          lastMessageAt: "",
          lastMessageSenderRole: ""
        };
        msgStatsMap.set(tKey, stat);
      }
      stat.totalMessagesCount += 1;
      if (m.senderRole === "user" && !m.readByAdmin) {
        stat.unreadUserMessagesCount += 1;
      }
      if (!stat.lastMessageAt || String(m.createdAt || "") >= stat.lastMessageAt) {
        stat.lastMessageAt = String(m.createdAt || "");
        stat.lastMessagePreview = String(m.message || "").slice(0, 140);
        stat.lastMessageSenderRole = m.senderRole || "";
      }
    }

    const workStatsMap = new Map();
    for (const row of Array.isArray(data.workHistory) ? data.workHistory : []) {
      if (!row || !row.userId) continue;
      const uid = normalizeAccountKey(row.userId);
      if (!uid) continue;
      let stat = workStatsMap.get(uid);
      if (!stat) {
        stat = {
          workHistoryCount: 0,
          personMap: new Map(),
          lastCardAt: ""
        };
        workStatsMap.set(uid, stat);
      }
      stat.workHistoryCount += 1;
      const extracted = extractWorkHistoryCardSummary(row);
      if (extracted.normalizedPersonKey && !stat.personMap.has(extracted.normalizedPersonKey)) {
        stat.personMap.set(extracted.normalizedPersonKey, extracted.primaryPersonLabel);
      }
      stat.lastCardAt = pickLaterIso(stat.lastCardAt, row.updatedAt || row.createdAt || "");
    }

    const freeStats = this.getFreeDownloadStats();
    const freeDlCountMap = new Map();
    for (const dl of Array.isArray(freeStats.recentFreeDownloads) ? freeStats.recentFreeDownloads : []) {
      if (!dl || !dl.phone) continue;
      const phoneKey = normalizeAccountKey(dl.phone);
      if (!phoneKey) continue;
      freeDlCountMap.set(phoneKey, (freeDlCountMap.get(phoneKey) || 0) + 1);
    }

    const users = Array.from(userMap.values())
      .map((u) => {
        const usedCredits = Math.max(0, Number(u.usedCredits) || 0);
        const totalCredits = u.credits + usedCredits;
        const purchasedCreditsEstimated = Math.max(0, Number(u.purchasedCreditsEstimated) || 0);
        const unpurchasedCredits = Math.max(0, totalCredits - purchasedCreditsEstimated);
        const isExhausted = usedCredits > 0 && u.credits === 0;
        const isFreeUser = !u.isPaid && u.credits === 0 && usedCredits === 0;
        const tg = normalizeTelegramContact({
          username: u.telegramUsername || "",
          link: u.telegramLink || "",
          fallbackRaw: u.telegram || ""
        });
        const msgStat = msgStatsMap.get(u.id) || {
          unreadUserMessagesCount: 0,
          totalMessagesCount: 0,
          lastMessagePreview: "",
          lastMessageAt: "",
          lastMessageSenderRole: ""
        };
        const workStat = workStatsMap.get(u.id) || {
          workHistoryCount: 0,
          personMap: new Map(),
          lastCardAt: ""
        };
        const workHistoryCount = workStat.workHistoryCount;
        const uniqueCardPeopleCount = workStat.personMap.size;
        const cardPeoplePreview = Array.from(workStat.personMap.values()).slice(0, 6);
        const freeDownloadsByUserCount = freeDlCountMap.get(u.id) || 0;
        const isSuspiciousFreeMulti = Boolean(
          !u.isPaid &&
            usedCredits === 0 &&
            (workHistoryCount >= 2 || uniqueCardPeopleCount >= 2 || freeDownloadsByUserCount >= 2)
        );
        let tierLabel = "ប្រើឥតគិតថ្លៃ (Free)";
        if (isExhausted) {
          tierLabel = u.isPaid ? "ប្រើអស់ Credit (KHQR)" : "ប្រើអស់ Credit (គ្មាន KHQR)";
        } else if (u.isPaid) {
          tierLabel = "បានទូទាត់ KHQR";
        } else if (u.credits > 0) {
          tierLabel = "មាន Credit (អត់ទាន់មាន Order PAID)";
        }
        return {
          ...u,
          usedCredits,
          totalCredits,
          purchasedCreditsEstimated,
          unpurchasedCredits,
          hasUnpurchasedCredits: unpurchasedCredits > 0,
          isExhausted,
          name: u.name || (u.isGuestSession ? "អ្នកទស្សនា (Guest)" : u.phone),
          telegram: tg.telegramUsername || u.telegram || "",
          telegramUsername: tg.telegramUsername || u.telegramUsername || "",
          telegramLink: tg.telegramLink || u.telegramLink || "",
          isFreeUser,
          tierLabel,
          unreadUserMessagesCount: msgStat.unreadUserMessagesCount,
          totalMessagesCount: msgStat.totalMessagesCount,
          lastMessagePreview: msgStat.lastMessagePreview,
          lastMessageAt: msgStat.lastMessageAt,
          lastMessageSenderRole: msgStat.lastMessageSenderRole,
          workHistoryCount,
          uniqueCardPeopleCount,
          cardPeoplePreview,
          freeDownloadsByUserCount,
          lastCardAt: workStat.lastCardAt,
          isSuspiciousFreeMulti
        };
      })
      .sort((a, b) => {
        if (a.unreadUserMessagesCount !== b.unreadUserMessagesCount) {
          return b.unreadUserMessagesCount - a.unreadUserMessagesCount;
        }
        if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
        return (Date.parse(b.lastSeenAt || "") || 0) - (Date.parse(a.lastSeenAt || "") || 0);
      });

    const totalCredits = users.reduce((sum, u) => sum + u.credits, 0);
    const totalUsedCredits = users.reduce((sum, u) => sum + u.usedCredits, 0);
    const unreadMessageUsers = users
      .filter((u) => u.unreadUserMessagesCount > 0)
      .sort((a, b) => String(b.lastMessageAt || "").localeCompare(String(a.lastMessageAt || "")))
      .slice(0, 10)
      .map((u) => ({
        targetKey: u.id,
        name: u.name,
        phone: u.phone,
        unreadCount: u.unreadUserMessagesCount,
        lastMessagePreview: u.lastMessagePreview,
        lastMessageAt: u.lastMessageAt
      }));
    const stats = {
      totalUsers: users.length,
      onlineUsersCount: users.filter((u) => u.isOnline).length,
      onlineFreeUsersCount: users.filter((u) => u.isOnline && u.isFreeUser).length,
      totalFreeUsersCount: users.filter((u) => u.isFreeUser).length,
      paidOrCreditUsersCount: users.filter((u) => !u.isFreeUser).length,
      exhaustedUsersCount: users.filter((u) => u.isExhausted).length,
      unpurchasedCreditUsersCount: users.filter((u) => u.hasUnpurchasedCredits).length,
      totalUnpurchasedCredits: users.reduce((sum, u) => sum + u.unpurchasedCredits, 0),
      totalCredits,
      totalUsedCredits,
      totalAllCredits: totalCredits + totalUsedCredits,
      totalOrders: orders.length,
      paidOrdersCount: orders.filter((o) => o && o.paymentStatus === "PAID").length,
      totalFreeDownloads: freeStats.totalFreeDownloads,
      lastFreeDownloadAt: freeStats.lastFreeDownloadAt,
      totalWorkHistoryCards: Array.isArray(data.workHistory) ? data.workHistory.length : 0,
      freeMultiCardUsersCount: users.filter((u) => u.isSuspiciousFreeMulti).length,
      unreadUserMessagesCount: users.reduce((sum, u) => sum + u.unreadUserMessagesCount, 0),
      unreadMessageUsers
    };

    return { users, stats };
  }

  filterAdminUsers(users, filter = "all", query = "") {
    const q = String(query || "").trim().toLowerCase();
    return (Array.isArray(users) ? users : []).filter((u) => {
      if (filter === "online" && !u.isOnline) return false;
      if (filter === "online-free" && !(u.isOnline && u.isFreeUser)) return false;
      if (filter === "free" && !u.isFreeUser) return false;
      if (filter === "paid" && u.isFreeUser) return false;
      if (filter === "exhausted" && !u.isExhausted) return false;
      if (filter === "unpurchased" && !u.hasUnpurchasedCredits) return false;
      if (filter === "free-multi" && !u.isSuspiciousFreeMulti) return false;
      if (filter === "unread-msg" && !(Number(u.unreadUserMessagesCount || 0) > 0)) return false;
      if (!q) return true;
      return (
        String(u.name || "").toLowerCase().includes(q) ||
        String(u.phone || "").toLowerCase().includes(q) ||
        String(u.telegram || "").toLowerCase().includes(q) ||
        String(u.telegramUsername || "").toLowerCase().includes(q) ||
        String(u.telegramLink || "").toLowerCase().includes(q)
      );
    });
  }

  async prunePresenceSessions(maxAgeMs = 90000) {
    return this._enqueue(async () => {
      const data = this._ensureCache();
      if (!data.sessions) data.sessions = {};
      const nowMs = Date.now();
      let removed = 0;
      for (const [sid, s] of Object.entries(data.sessions)) {
        const seenMs = Date.parse(s?.lastSeenAt || "");
        if (!Number.isFinite(seenMs) || nowMs - seenMs > maxAgeMs) {
          delete data.sessions[sid];
          removed += 1;
        }
      }
      if (removed > 0) {
        const cutoffIso = new Date(nowMs - maxAgeMs).toISOString();
        await this._pool.query("DELETE FROM presence_sessions WHERE last_seen_at = '' OR last_seen_at < $1", [cutoffIso]);
      }
      return { removed, remaining: Object.keys(data.sessions).length };
    });
  }

  getSettings() {
    const data = this._ensureCache();
    return { ...(data.settings || {}) };
  }

  async updateSettings(patch = {}) {
    return this._enqueue(async () => {
      const data = this._ensureCache();
      const existing = data.settings && typeof data.settings === "object" ? data.settings : {};
      const next = {
        ...existing,
        ...patch,
        updatedAt: new Date().toISOString()
      };
      await this._pool.query(
        `INSERT INTO app_meta (key, value, updated_at)
         VALUES ('settings', $1::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET
           value = EXCLUDED.value,
           updated_at = NOW()`,
        [JSON.stringify(next)]
      );
      data.settings = next;
      return { ...next };
    });
  }

  async useCredits(accountId, cost = 1, orderId = "") {
    const key = normalizeAccountKey(accountId);
    const needed = Math.max(1, Math.round(Number(cost) || 1));
    if (!key) {
      return { ok: false, unlocked: false, reason: "MISSING_ACCOUNT", credits: 0, required: needed };
    }
    return this._enqueue(async () => {
      const data = this._ensureCache();
      const txOut = await this._withTransaction(async (client) => {
        const res = await client.query("SELECT * FROM accounts WHERE account_key = $1 FOR UPDATE", [key]);
        const rowAcc = res.rows && res.rows[0] ? rowToAccount(res.rows[0]) : null;
        const existing = rowAcc || data.accounts[key] || {
          accountKey: key,
          credits: 0,
          unlockedOrderIds: [],
          createdAt: new Date().toISOString()
        };
        const unlockedSet = new Set(Array.isArray(existing.unlockedOrderIds) ? existing.unlockedOrderIds : []);
        const cleanOrderId = String(orderId || "").trim();

        if (cleanOrderId && unlockedSet.has(cleanOrderId)) {
          return {
            account: existing,
            result: {
              ok: true,
              unlocked: true,
              alreadyUnlocked: true,
              credits: Math.max(0, Number(existing.credits) || 0),
              deducted: 0
            }
          };
        }

        const currentCredits = Math.max(0, Number(existing.credits) || 0);
        if (currentCredits < needed) {
          return {
            account: existing,
            result: {
              ok: false,
              unlocked: false,
              reason: "INSUFFICIENT_CREDITS",
              credits: currentCredits,
              required: needed
            }
          };
        }

        const prevUsed = Math.max(
          0,
          Number(existing.usedCredits) || 0,
          unlockedSet.size
        );
        if (cleanOrderId) {
          unlockedSet.add(cleanOrderId);
        }
        const nextCredits = currentCredits - needed;
        const nextUsedCredits = prevUsed + needed;
        const nowIso = new Date().toISOString();
        const updatedAcc = {
          ...existing,
          accountKey: key,
          credits: nextCredits,
          usedCredits: nextUsedCredits,
          totalGrantedCredits: nextCredits + nextUsedCredits,
          unlockedOrderIds: Array.from(unlockedSet).slice(-100),
          updatedAt: nowIso
        };
        await upsertAccountRow(client, updatedAcc);
        const ledgerEntry = await insertCreditLedgerRow(client, {
          accountKey: key,
          eventType: "use",
          delta: -needed,
          balanceAfter: nextCredits,
          usedAfter: nextUsedCredits,
          orderId: cleanOrderId,
          source: "export",
          note: cleanOrderId ? `ប្រើប្រាស់ពេលទាញយក (${cleanOrderId})` : "ប្រើប្រាស់ពេលទាញយក",
          actor: "user",
          createdAt: nowIso
        });
        return {
          account: updatedAcc,
          ledgerEntry,
          result: {
            ok: true,
            unlocked: true,
            alreadyUnlocked: false,
            credits: nextCredits,
            usedCredits: nextUsedCredits,
            deducted: needed
          }
        };
      });

      if (txOut.result.ok && txOut.account) {
        data.accounts[key] = txOut.account;
      }
      if (txOut.result.ok && txOut.ledgerEntry) {
        if (!Array.isArray(data.creditLedger)) data.creditLedger = [];
        data.creditLedger.unshift(txOut.ledgerEntry);
        data.creditLedger = data.creditLedger.slice(0, 1000);
      }
      return txOut.result;
    });
  }

  /**
   * Persist a user's work snapshot into the PostgreSQL work_history table.
   * Keeps the newest 30 records per userId.
   */
  async saveWorkHistory(userId, entry = {}) {
    const key = normalizeAccountKey(userId);
    if (!key) throw new Error("userId is required");

    return this._enqueue(async () => {
      const data = this._ensureCache();
      if (!Array.isArray(data.workHistory)) data.workHistory = [];

      const rawSnap = entry.snapshot && typeof entry.snapshot === "object" ? entry.snapshot : {};
      const rawForm = rawSnap.form && typeof rawSnap.form === "object" ? rawSnap.form : {};
      const rawTexts = entry.texts && typeof entry.texts === "object" ? entry.texts : {};
      const rawDesign = rawSnap.design && typeof rawSnap.design === "object" ? rawSnap.design : {};

      const occasionId = String(entry.occasionId || rawForm.occasionId || rawTexts.occasionId || "khmer-new-year").trim();
      const occasionTitle = String(
        entry.occasionTitle || rawForm.occasionTitle || rawTexts.occasionTitle || ""
      ).trim();
      const templateId = String(entry.templateId || rawSnap.selectedTemplateId || "").trim();
      const templateName = String(entry.templateName || rawSnap.templateName || "").trim();
      const bgId = String(entry.bgId || rawDesign.bgId || "").trim();
      const frameId = String(entry.frameId || rawDesign.frameId || "frame-none").trim();

      const texts = {
        occasionId,
        occasionTitle: String(rawTexts.occasionTitle ?? rawForm.occasionTitle ?? occasionTitle).trim(),
        customOccasion: String(rawTexts.customOccasion ?? rawForm.customOccasion ?? "").trim(),
        invitationText: String(rawTexts.invitationText ?? rawForm.invitationText ?? ""),
        bannerLine1: String(rawTexts.bannerLine1 ?? rawForm.bannerLine1 ?? ""),
        bannerLine2: String(rawTexts.bannerLine2 ?? rawForm.bannerLine2 ?? ""),
        recipientName: String(
          rawTexts.recipientName ?? rawTexts.recipient ?? rawForm.recipientName ?? rawForm.recipient ?? ""
        ),
        recipient: String(rawTexts.recipient ?? rawTexts.recipientName ?? rawForm.recipient ?? rawForm.recipientName ?? ""),
        sender: String(rawTexts.sender ?? rawForm.sender ?? ""),
        role: String(rawTexts.role ?? rawForm.role ?? ""),
        greeting: String(rawTexts.greeting ?? rawForm.greeting ?? "")
      };

      const maxInlineAssetChars = 1500000;
      const safeCustomLayers =
        rawSnap.customLayers && typeof rawSnap.customLayers === "object"
          ? {
              bg:
                typeof rawSnap.customLayers.bg === "string" && rawSnap.customLayers.bg.length <= maxInlineAssetChars
                  ? rawSnap.customLayers.bg
                  : "",
              frame:
                typeof rawSnap.customLayers.frame === "string" && rawSnap.customLayers.frame.length <= maxInlineAssetChars
                  ? rawSnap.customLayers.frame
                  : ""
            }
          : { bg: "", frame: "" };

      let safePhotoState = null;
      if (rawSnap.photoState && typeof rawSnap.photoState === "object") {
        const srcStr = typeof rawSnap.photoState.src === "string" ? rawSnap.photoState.src : "";
        safePhotoState = {
          ...rawSnap.photoState,
          src: srcStr.length <= maxInlineAssetChars ? srcStr : ""
        };
      }

      const cleanSnapshot = {
        ...rawSnap,
        textSchemaVersion: Math.max(2, Number(rawSnap.textSchemaVersion || 0)),
        khmerCleanV1: rawSnap.khmerCleanV1 !== undefined ? Boolean(rawSnap.khmerCleanV1) : true,
        hasSelectedOccasion:
          rawSnap.hasSelectedOccasion !== undefined ? Boolean(rawSnap.hasSelectedOccasion) : Boolean(occasionId),
        hasSelectedTemplate:
          rawSnap.hasSelectedTemplate !== undefined ? Boolean(rawSnap.hasSelectedTemplate) : Boolean(templateId),
        selectedTemplateId: templateId,
        templateName,
        form: {
          ...rawForm,
          ...texts
        },
        design: {
          ...rawDesign,
          ...(bgId ? { bgId } : {}),
          ...(frameId ? { frameId } : {}),
          ratio: "9:13"
        },
        customLayers: safeCustomLayers,
        ...(safePhotoState ? { photoState: safePhotoState } : {})
      };

      const nowIso = new Date().toISOString();
      const cleanOrderId = String(entry.orderId || "").trim();
      const existingIdx = cleanOrderId
        ? data.workHistory.findIndex((row) => row && row.userId === key && row.orderId === cleanOrderId)
        : -1;

      const prevRow = existingIdx >= 0 ? data.workHistory[existingIdx] : null;
      const record = {
        id: prevRow?.id || `hist-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        userId: key,
        orderId: cleanOrderId,
        occasionId,
        occasionTitle: texts.occasionTitle,
        templateId,
        templateName,
        bgId: cleanSnapshot.design.bgId || bgId,
        frameId: cleanSnapshot.design.frameId || frameId,
        texts,
        snapshot: cleanSnapshot,
        createdAt: prevRow?.createdAt || nowIso,
        updatedAt: nowIso
      };

      await this._withTransaction(async (client) => {
        await client.query(
          `INSERT INTO work_history (
            id, user_id, order_id, occasion_id, occasion_title, template_id, template_name,
            bg_id, frame_id, texts, snapshot, created_at, updated_at
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13)
          ON CONFLICT (id) DO UPDATE SET
            order_id = EXCLUDED.order_id,
            occasion_id = EXCLUDED.occasion_id,
            occasion_title = EXCLUDED.occasion_title,
            template_id = EXCLUDED.template_id,
            template_name = EXCLUDED.template_name,
            bg_id = EXCLUDED.bg_id,
            frame_id = EXCLUDED.frame_id,
            texts = EXCLUDED.texts,
            snapshot = EXCLUDED.snapshot,
            updated_at = EXCLUDED.updated_at`,
          [
            record.id,
            record.userId,
            record.orderId,
            record.occasionId,
            record.occasionTitle,
            record.templateId,
            record.templateName,
            record.bgId,
            record.frameId,
            JSON.stringify(record.texts),
            JSON.stringify(record.snapshot),
            record.createdAt,
            record.updatedAt
          ]
        );
        await client.query(
          `DELETE FROM work_history
           WHERE user_id = $1
             AND id NOT IN (
               SELECT id FROM work_history WHERE user_id = $1 ORDER BY updated_at DESC, created_at DESC LIMIT 30
             )`,
          [key]
        );
      });

      if (existingIdx >= 0) {
        data.workHistory.splice(existingIdx, 1);
      }
      data.workHistory.unshift(record);

      let userCount = 0;
      data.workHistory = data.workHistory.filter((row) => {
        if (!row || row.userId !== key) return true;
        userCount += 1;
        return userCount <= 30;
      });

      return record;
    });
  }

  /**
   * Fetch workHistory rows for a specific userId, sorted newest-first.
   */
  listWorkHistoryByUserId(userId, { limit = 20 } = {}) {
    const key = normalizeAccountKey(userId);
    if (!key) return [];
    const data = this._ensureCache();
    const rows = Array.isArray(data.workHistory) ? data.workHistory : [];
    const cap = Math.min(50, Math.max(1, Number(limit) || 20));
    return rows
      .filter((row) => row && row.userId === key)
      .sort((a, b) =>
        String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || ""))
      )
      .slice(0, cap);
  }

  /**
   * Lookup a single workHistory row by its primary key id.
   */
  getWorkHistoryById(historyId) {
    const id = String(historyId || "").trim();
    if (!id) return null;
    const data = this._ensureCache();
    const rows = Array.isArray(data.workHistory) ? data.workHistory : [];
    return rows.find((row) => row && row.id === id) || null;
  }

  /**
   * Return persistent HMAC secret for signing session tokens (stored in PostgreSQL app_meta).
   */
  async getOrCreateAuthSecret() {
    return this._enqueue(async () => {
      const data = this._ensureCache();
      if (data.authSecret && data.authSecret.length >= 32) {
        return data.authSecret;
      }
      const existingRes = await this._pool.query("SELECT value FROM app_meta WHERE key = 'auth_secret'");
      let secret = parseJsonValue(existingRes.rows?.[0]?.value, {})?.secret || "";
      if (!secret || secret.length < 32) {
        secret = crypto.randomBytes(32).toString("hex");
        await this._pool.query(
          `INSERT INTO app_meta (key, value, updated_at)
           VALUES ('auth_secret', $1::jsonb, NOW())
           ON CONFLICT (key) DO NOTHING`,
          [JSON.stringify({ secret })]
        );
        const verifyRes = await this._pool.query("SELECT value FROM app_meta WHERE key = 'auth_secret'");
        secret = parseJsonValue(verifyRes.rows?.[0]?.value, {})?.secret || secret;
      }
      data.authSecret = secret;
      return data.authSecret;
    });
  }

  /**
   * Authenticate an existing account or register/claim a PIN for an account.
   */
  async registerOrLoginAccount(input = {}) {
    const key = normalizeAccountKey(input.phone || input.userId || input.accountId || "");
    const cleanPin = String(input.pin || "").trim();
    const mode = input.mode === "login" ? "login" : "register";

    if (!key) {
      return { ok: false, statusCode: 400, error: "សូមបញ្ចូលលេខទូរស័ព្ទ / User ID" };
    }
    if (cleanPin.length < 4) {
      return { ok: false, statusCode: 400, error: "លេខកូដសម្ងាត់ (PIN) ត្រូវមានយ៉ាងតិច ៤ ខ្ទង់" };
    }

    return this._enqueue(async () => {
      const data = this._ensureCache();
      if (!data.accounts) data.accounts = {};
      const nowIso = new Date().toISOString();

      const txRes = await this._withTransaction(async (client) => {
        const res = await client.query("SELECT * FROM accounts WHERE account_key = $1 FOR UPDATE", [key]);
        const rowAcc = res.rows && res.rows[0] ? rowToAccount(res.rows[0]) : null;
        const existing = rowAcc || data.accounts[key] || null;

        if (mode === "login") {
          if (!existing || !existing.pinHash || !existing.pinSalt) {
            return {
              ok: false,
              statusCode: 401,
              error: "គណនីនេះមិនទាន់មានឬមិនទាន់កំណត់លេខកូដសម្ងាត់ (PIN) ទេ"
            };
          }
          if (!verifyPinHash(cleanPin, existing.pinSalt, existing.pinHash)) {
            return {
              ok: false,
              statusCode: 401,
              error: "លេខទូរស័ព្ទ ឬលេខកូដសម្ងាត់ (PIN) មិនត្រឹមត្រូវទេ"
            };
          }
          const next = {
            ...existing,
            lastLoginAt: nowIso,
            updatedAt: nowIso
          };
          await upsertAccountRow(client, next);
          return { ok: true, internalAccount: next, account: sanitizePublicAccount(next) };
        }

        const tg = normalizeTelegramContact({
          username: input.telegramUsername || existing?.telegramUsername || "",
          link: input.telegramLink || existing?.telegramLink || "",
          telegramId: input.telegramId || existing?.telegramId || "",
          fallbackRaw: input.telegram || existing?.telegram || ""
        });
        const nextTelegramDisplay = tg.telegramUsername || String(input.telegram || existing?.telegram || "").trim();
        const nextTelegramVerified = Boolean(input.telegramVerified || existing?.telegramVerified);
        const nextTelegramVerifiedAt = input.telegramVerifiedAt || existing?.telegramVerifiedAt || "";

        if (existing && existing.pinHash && existing.pinSalt) {
          if (!verifyPinHash(cleanPin, existing.pinSalt, existing.pinHash)) {
            return {
              ok: false,
              statusCode: 401,
              error: "គណនីនេះមានរួចហើយ ប៉ុន្តែលេខកូដសម្ងាត់ (PIN) មិនត្រឹមត្រូវទេ"
            };
          }
          const next = {
            ...existing,
            accountKey: key,
            name: String(input.name || existing.name || "").trim(),
            telegram: nextTelegramDisplay,
            telegramUsername: tg.telegramUsername,
            telegramLink: tg.telegramLink,
            telegramId: tg.telegramId || existing.telegramId || "",
            telegramVerified: nextTelegramVerified,
            telegramVerifiedAt: nextTelegramVerifiedAt,
            lastLoginAt: nowIso,
            updatedAt: nowIso
          };
          await upsertAccountRow(client, next);
          return { ok: true, internalAccount: next, account: sanitizePublicAccount(next), created: false };
        }

        const { salt, hash } = hashPin(cleanPin);
        const next = {
          ...(existing || { credits: 0, unlockedOrderIds: [], createdAt: nowIso }),
          accountKey: key,
          name: String(input.name || existing?.name || "").trim(),
          telegram: nextTelegramDisplay,
          telegramUsername: tg.telegramUsername,
          telegramLink: tg.telegramLink,
          telegramId: tg.telegramId || existing?.telegramId || "",
          telegramVerified: nextTelegramVerified,
          telegramVerifiedAt: nextTelegramVerifiedAt,
          pinSalt: salt,
          pinHash: hash,
          lastLoginAt: nowIso,
          updatedAt: nowIso
        };
        await upsertAccountRow(client, next);
        return { ok: true, internalAccount: next, account: sanitizePublicAccount(next), created: !existing };
      });

      if (txRes.ok && txRes.internalAccount) {
        data.accounts[key] = txRes.internalAccount;
        const { internalAccount, ...publicOut } = txRes;
        return publicOut;
      }
      return txRes;
    });
  }

  /**
   * Create a persistent authenticated session record in PostgreSQL.
   */
  async createAuthSession(userId, ttlMs = 30 * 24 * 60 * 60 * 1000) {
    const key = normalizeAccountKey(userId);
    if (!key) throw new Error("userId is required");
    return this._enqueue(async () => {
      const data = this._ensureCache();
      if (!data.authSessions) data.authSessions = {};

      const nowMs = Date.now();
      for (const [sid, sess] of Object.entries(data.authSessions)) {
        if (!sess || Number(sess.expiresAtMs || 0) <= nowMs) {
          delete data.authSessions[sid];
        }
      }

      const sessionId =
        typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : crypto.randomBytes(16).toString("hex");
      const session = {
        sessionId,
        userId: key,
        createdAt: new Date(nowMs).toISOString(),
        lastUsedAt: new Date(nowMs).toISOString(),
        expiresAtMs: nowMs + Math.max(60 * 1000, Number(ttlMs) || 30 * 24 * 60 * 60 * 1000)
      };

      await this._pool.query("DELETE FROM auth_sessions WHERE expires_at_ms <= $1", [nowMs]);
      await this._pool.query(
        `INSERT INTO auth_sessions (session_id, user_id, created_at, last_used_at, expires_at_ms)
         VALUES ($1,$2,$3,$4,$5)`,
        [session.sessionId, session.userId, session.createdAt, session.lastUsedAt, session.expiresAtMs]
      );
      data.authSessions[sessionId] = session;
      return session;
    });
  }

  /**
   * Look up an active non-expired session by sessionId.
   */
  async getAuthSession(sessionId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return null;
    await this.init();
    const data = this._ensureCache();
    const sessions = data.authSessions || {};
    let sess = sessions[sid] || null;
    if (!sess) {
      const res = await this._pool.query("SELECT * FROM auth_sessions WHERE session_id = $1", [sid]);
      if (res.rows && res.rows[0]) {
        sess = rowToAuthSession(res.rows[0]);
        if (sess) sessions[sid] = sess;
      }
    }
    if (!sess) return null;
    if (Number(sess.expiresAtMs || 0) <= Date.now()) {
      await this._enqueue(async () => {
        delete sessions[sid];
        await this._pool.query("DELETE FROM auth_sessions WHERE session_id = $1", [sid]);
      });
      return null;
    }
    const account = data.accounts?.[sess.userId];
    if (!account) return null;
    return {
      ...sess,
      account: sanitizePublicAccount(account)
    };
  }

  /**
   * Revoke an authenticated session on logout.
   */
  async deleteAuthSession(sessionId) {
    const sid = String(sessionId || "").trim();
    if (!sid) return false;
    return this._enqueue(async () => {
      const data = this._ensureCache();
      const existed = Boolean(data.authSessions && data.authSessions[sid]);
      if (data.authSessions) delete data.authSessions[sid];
      const res = await this._pool.query("DELETE FROM auth_sessions WHERE session_id = $1", [sid]);
      return existed || (res && Number(res.rowCount || 0) > 0);
    });
  }

  /**
   * Return cumulative total free (watermarked preview) image download stats with enriched downloader names.
   */
  getFreeDownloadStats() {
    const data = this._ensureCache();
    const m = normalizeMetricsPayload(data.metrics);
    const accounts = data.accounts || {};
    const orders = data.orders || {};
    const recentFreeDownloads = (Array.isArray(m.recentFreeDownloads) ? m.recentFreeDownloads : []).map((entry) => {
      const ord = entry.orderId ? orders[entry.orderId] || null : null;
      const phone = entry.phone || normalizeAccountKey(ord?.customer?.phone || ord?.unlockedByPhone || "");
      const acc = phone ? accounts[phone] || null : null;
      const name =
        entry.name ||
        String(acc?.name || ord?.customer?.name || ord?.receiptAccountName || "").trim().slice(0, 120);
      const tg = acc
        ? normalizeTelegramContact({
            username: acc.telegramUsername || "",
            link: acc.telegramLink || "",
            telegramId: acc.telegramId || "",
            fallbackRaw: acc.telegram || ""
          })
        : null;
      return {
        ...entry,
        phone,
        name,
        hasAccount: Boolean(acc),
        credits: acc ? Math.max(0, Number(acc.credits) || 0) : null,
        telegram: (tg && tg.telegramUsername) || (acc && acc.telegram) || ""
      };
    });
    return {
      totalFreeDownloads: m.freeDownloadsCount,
      freeDownloadsCount: m.freeDownloadsCount,
      lastFreeDownloadAt: m.lastFreeDownloadAt,
      recentFreeDownloads
    };
  }

  /**
   * Create a short-lived Telegram Connect / Auth verification session token.
   */
  async createTelegramConnectSession({ phone = "", userId = "", ttlMs = 10 * 60 * 1000 } = {}) {
    return this._enqueue(async () => {
      const data = this._ensureCache();
      if (!data.telegramConnects || typeof data.telegramConnects !== "object") {
        data.telegramConnects = {};
      }
      const nowMs = Date.now();
      for (const [tok, row] of Object.entries(data.telegramConnects)) {
        if (!row || Number(row.expiresAtMs || 0) <= nowMs) {
          delete data.telegramConnects[tok];
        }
      }
      const connectToken = `tg_${crypto.randomBytes(12).toString("hex")}`;
      const boundPhone = normalizeAccountKey(userId || phone || "");
      const record = {
        connectToken,
        status: "pending",
        phone: boundPhone,
        telegramId: "",
        telegramUsername: "",
        telegramLink: "",
        telegramName: "",
        verifiedAt: "",
        createdAt: new Date(nowMs).toISOString(),
        expiresAtMs: nowMs + Math.max(60 * 1000, Number(ttlMs) || 10 * 60 * 1000)
      };

      await this._pool.query("DELETE FROM telegram_connects WHERE expires_at_ms <= $1", [nowMs]);
      await this._pool.query(
        `INSERT INTO telegram_connects (
          connect_token, status, phone, telegram_id, telegram_username,
          telegram_link, telegram_name, verified_at, created_at, expires_at_ms
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          record.connectToken,
          record.status,
          record.phone,
          record.telegramId,
          record.telegramUsername,
          record.telegramLink,
          record.telegramName,
          record.verifiedAt,
          record.createdAt,
          record.expiresAtMs
        ]
      );
      data.telegramConnects[connectToken] = record;
      return record;
    });
  }

  getTelegramConnectSession(connectToken) {
    const tok = String(connectToken || "").trim();
    if (!tok) return null;
    const data = this._ensureCache();
    const row = data.telegramConnects?.[tok] || null;
    if (!row) return null;
    if (Number(row.expiresAtMs || 0) <= Date.now()) {
      delete data.telegramConnects[tok];
      return null;
    }
    return row;
  }

  /**
   * Mark a Telegram connect token verified with Telegram profile and attach to user account if bound.
   */
  async completeTelegramConnectSession(connectToken, tgProfile = {}) {
    const tok = String(connectToken || "").trim();
    if (!tok) return null;
    return this._enqueue(async () => {
      const data = this._ensureCache();
      const nowMs = Date.now();
      const existing = data.telegramConnects ? data.telegramConnects[tok] : null;
      if (!existing || Number(existing.expiresAtMs || 0) <= nowMs) {
        return null;
      }
      const tg = normalizeTelegramContact({
        username: tgProfile.username || tgProfile.telegramUsername || "",
        link: tgProfile.telegramLink || "",
        telegramId: tgProfile.id || tgProfile.telegramId || "",
        fallbackRaw: tgProfile.telegram || ""
      });
      const fullName =
        [tgProfile.first_name || tgProfile.firstName, tgProfile.last_name || tgProfile.lastName]
          .filter(Boolean)
          .join(" ")
          .trim() || String(tgProfile.telegramName || "").trim();
      const nowIso = new Date(nowMs).toISOString();

      const updated = {
        ...existing,
        status: "verified",
        telegramId: tg.telegramId,
        telegramUsername: tg.telegramUsername,
        telegramLink: tg.telegramLink,
        telegramName: fullName,
        verifiedAt: nowIso
      };

      const targetAccountId = normalizeAccountKey(tgProfile.phone || existing.phone || "");
      let updatedAccount = null;

      await this._withTransaction(async (client) => {
        await client.query(
          `UPDATE telegram_connects SET
            status = $2,
            telegram_id = $3,
            telegram_username = $4,
            telegram_link = $5,
            telegram_name = $6,
            verified_at = $7
           WHERE connect_token = $1`,
          [
            updated.connectToken,
            updated.status,
            updated.telegramId,
            updated.telegramUsername,
            updated.telegramLink,
            updated.telegramName,
            updated.verifiedAt
          ]
        );

        if (targetAccountId) {
          const accRes = await client.query("SELECT * FROM accounts WHERE account_key = $1 FOR UPDATE", [targetAccountId]);
          const acc = accRes.rows && accRes.rows[0] ? rowToAccount(accRes.rows[0]) : data.accounts?.[targetAccountId] || null;
          if (acc) {
            updatedAccount = {
              ...acc,
              telegram: tg.telegramUsername || acc.telegram || fullName,
              telegramUsername: tg.telegramUsername || acc.telegramUsername || "",
              telegramLink: tg.telegramLink || acc.telegramLink || "",
              telegramId: tg.telegramId || acc.telegramId || "",
              telegramVerified: true,
              telegramVerifiedAt: nowIso,
              updatedAt: nowIso
            };
            await upsertAccountRow(client, updatedAccount);
          }
        }
      });

      data.telegramConnects[tok] = updated;
      if (targetAccountId && updatedAccount) {
        data.accounts[targetAccountId] = updatedAccount;
      }
      return updated;
    });
  }

  /**
   * Increment the persistent free image download counter immediately in PostgreSQL.
   */
  async incrementFreeDownloadCount(meta = {}) {
    return this._enqueue(async () => {
      const data = this._ensureCache();
      const nowIso = new Date().toISOString();

      const nextMetrics = await this._withTransaction(async (client) => {
        const res = await client.query("SELECT value FROM app_meta WHERE key = 'metrics' FOR UPDATE");
        const current = parseJsonValue(res.rows?.[0]?.value, data.metrics || {});
        const nextCount = Math.max(0, Math.round(Number(current?.freeDownloadsCount) || 0)) + 1;
        const cleanOrderId = String(meta?.orderId || "").trim().slice(0, 80);
        const cleanPhone = normalizeAccountKey(meta?.phone || "");
        let cleanName = String(meta?.name || "").trim().slice(0, 120);
        const cleanTemplateId = String(meta?.templateId || "").trim().slice(0, 80);
        if (!cleanName && cleanPhone) {
          const accRes = await client.query("SELECT * FROM accounts WHERE account_key = $1", [cleanPhone]);
          if (accRes.rows && accRes.rows[0] && accRes.rows[0].name) {
            cleanName = String(accRes.rows[0].name).trim().slice(0, 120);
          } else if (data.accounts && data.accounts[cleanPhone] && data.accounts[cleanPhone].name) {
            cleanName = String(data.accounts[cleanPhone].name).trim().slice(0, 120);
          }
        }
        const newLog = normalizeFreeDownloadEntry({
          id: `fd_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
          orderId: cleanOrderId,
          phone: cleanPhone,
          name: cleanName,
          templateId: cleanTemplateId,
          downloadedAt: nowIso
        });
        const prevLogs = Array.isArray(current?.recentFreeDownloads) ? current.recentFreeDownloads : [];
        const next = normalizeMetricsPayload({
          ...(current && typeof current === "object" ? current : {}),
          freeDownloadsCount: nextCount,
          lastFreeDownloadAt: nowIso,
          ...(cleanOrderId ? { lastFreeDownloadOrderId: cleanOrderId } : {}),
          recentFreeDownloads: newLog ? [newLog, ...prevLogs].slice(0, 200) : prevLogs
        });
        await client.query(
          `INSERT INTO app_meta (key, value, updated_at)
           VALUES ('metrics', $1::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET
             value = EXCLUDED.value,
             updated_at = NOW()`,
          [JSON.stringify(next)]
        );
        return next;
      });

      data.metrics = nextMetrics;
      return {
        totalFreeDownloads: nextMetrics.freeDownloadsCount,
        freeDownloadsCount: nextMetrics.freeDownloadsCount,
        lastFreeDownloadAt: nextMetrics.lastFreeDownloadAt,
        recentFreeDownloads: nextMetrics.recentFreeDownloads
      };
    });
  }

  async getDirectMessagesThread(targetKey, { limit = 150, markReadByAdmin = false } = {}) {
    const key = normalizeDirectMessageTarget(targetKey);
    if (!key) {
      const err = new Error("targetKey is required");
      err.statusCode = 400;
      throw err;
    }
    const cap = Math.min(300, Math.max(1, Number(limit) || 150));
    const res = await this._pool
      .query("SELECT * FROM direct_messages WHERE target_key = $1 ORDER BY created_at ASC", [key])
      .catch(() => ({ rows: [] }));
    let messages = (res.rows || []).map(rowToDirectMessage).filter(Boolean);
    if (markReadByAdmin) {
      await this._pool
        .query("UPDATE direct_messages SET read_by_admin = TRUE WHERE target_key = $1 AND sender_role = 'user' AND read_by_admin = FALSE", [key])
        .catch(() => {});
      messages = messages.map((m) => (m.senderRole === "user" ? { ...m, readByAdmin: true } : m));
      const data = this._ensureCache();
      if (Array.isArray(data.directMessages)) {
        data.directMessages = data.directMessages.map((m) =>
          m && m.targetKey === key && m.senderRole === "user" ? { ...m, readByAdmin: true } : m
        );
      }
    }
    const unreadFromUserCount = messages.filter((m) => m.senderRole === "user" && !m.readByAdmin).length;
    return {
      targetKey: key,
      messages: messages.slice(-cap),
      unreadFromUserCount
    };
  }

  async sendAdminDirectMessage({ targetKey, message, senderName = "អ្នកគ្រប់គ្រង (Admin)" } = {}) {
    const key = normalizeDirectMessageTarget(targetKey);
    const cleanMsg = String(message || "").trim().slice(0, 1000);
    if (!key) {
      const err = new Error("targetKey is required");
      err.statusCode = 400;
      throw err;
    }
    if (!cleanMsg) {
      const err = new Error("message is required");
      err.statusCode = 400;
      throw err;
    }
    return this._enqueue(async () => {
      const data = this._ensureCache();
      if (!Array.isArray(data.directMessages)) data.directMessages = [];
      const nowIso = new Date().toISOString();
      const row = {
        id: `dm_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
        targetKey: key,
        accountKey: key.startsWith("session:") ? "" : key,
        sessionId: key.startsWith("session:") ? key.slice("session:".length) : "",
        senderRole: "admin",
        senderName: String(senderName || "អ្នកគ្រប់គ្រង (Admin)").trim().slice(0, 120) || "អ្នកគ្រប់គ្រង (Admin)",
        message: cleanMsg,
        readByUser: false,
        readByAdmin: true,
        createdAt: nowIso
      };
      await this._pool.query(
        `INSERT INTO direct_messages (
          id, target_key, account_key, session_id, sender_role, sender_name,
          message, read_by_user, read_by_admin, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          row.id,
          row.targetKey,
          row.accountKey,
          row.sessionId,
          row.senderRole,
          row.senderName,
          row.message,
          row.readByUser,
          row.readByAdmin,
          row.createdAt
        ]
      );
      data.directMessages.push(row);
      return row;
    });
  }

  /**
   * Import a legacy JSON dump object into PostgreSQL tables (used by scripts/migrate-json-to-postgres.js).
   */
  async importSnapshot(parsed = {}) {
    return this._enqueue(async () => {
      const counts = {
        orders: 0,
        accounts: 0,
        workHistory: 0,
        sessions: 0,
        authSessions: 0,
        telegramConnects: 0,
        webhookLogs: 0
      };

      await this._withTransaction(async (client) => {
        if (parsed.settings && typeof parsed.settings === "object") {
          await client.query(
            `INSERT INTO app_meta (key, value, updated_at)
             VALUES ('settings', $1::jsonb, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [JSON.stringify(parsed.settings)]
          );
        }

        if (typeof parsed.authSecret === "string" && parsed.authSecret.length >= 32) {
          await client.query(
            `INSERT INTO app_meta (key, value, updated_at)
             VALUES ('auth_secret', $1::jsonb, NOW())
             ON CONFLICT (key) DO NOTHING`,
            [JSON.stringify({ secret: parsed.authSecret })]
          );
        }

        if (parsed.metrics && typeof parsed.metrics === "object") {
          await client.query(
            `INSERT INTO app_meta (key, value, updated_at)
             VALUES ('metrics', $1::jsonb, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [JSON.stringify(parsed.metrics)]
          );
        }

        for (const acc of Object.values(parsed.accounts || {})) {
          if (!acc || !acc.accountKey) continue;
          await upsertAccountRow(client, acc);
          counts.accounts += 1;
        }

        for (const ord of Object.values(parsed.orders || {})) {
          if (!ord || !ord.orderId) continue;
          await upsertOrderRow(client, ord);
          counts.orders += 1;
        }

        for (const row of Array.isArray(parsed.workHistory) ? parsed.workHistory : []) {
          if (!row || !row.id || !row.userId) continue;
          await client.query(
            `INSERT INTO work_history (
              id, user_id, order_id, occasion_id, occasion_title, template_id, template_name,
              bg_id, frame_id, texts, snapshot, created_at, updated_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13)
            ON CONFLICT (id) DO UPDATE SET
              texts = EXCLUDED.texts,
              snapshot = EXCLUDED.snapshot,
              updated_at = EXCLUDED.updated_at`,
            [
              row.id,
              row.userId,
              row.orderId || "",
              row.occasionId || "khmer-new-year",
              row.occasionTitle || "",
              row.templateId || "",
              row.templateName || "",
              row.bgId || "",
              row.frameId || "frame-none",
              JSON.stringify(row.texts || {}),
              JSON.stringify(row.snapshot || {}),
              row.createdAt || new Date().toISOString(),
              row.updatedAt || new Date().toISOString()
            ]
          );
          counts.workHistory += 1;
        }

        for (const sess of Object.values(parsed.sessions || {})) {
          if (!sess || !sess.sessionId) continue;
          await client.query(
            `INSERT INTO presence_sessions (
              session_id, phone, name, telegram, credits, is_paid, current_view, first_seen_at, last_seen_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
            ON CONFLICT (session_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
            [
              sess.sessionId,
              sess.phone || "",
              sess.name || "",
              sess.telegram || "",
              Math.max(0, Number(sess.credits) || 0),
              Boolean(sess.isPaid),
              sess.currentView || "setup",
              sess.firstSeenAt || "",
              sess.lastSeenAt || ""
            ]
          );
          counts.sessions += 1;
        }

        const nowMs = Date.now();
        for (const s of Object.values(parsed.authSessions || {})) {
          if (!s || !s.sessionId || Number(s.expiresAtMs || 0) <= nowMs) continue;
          await client.query(
            `INSERT INTO auth_sessions (session_id, user_id, created_at, last_used_at, expires_at_ms)
             VALUES ($1,$2,$3,$4,$5) ON CONFLICT (session_id) DO NOTHING`,
            [s.sessionId, s.userId, s.createdAt || "", s.lastUsedAt || "", Number(s.expiresAtMs)]
          );
          counts.authSessions += 1;
        }

        for (const t of Object.values(parsed.telegramConnects || {})) {
          if (!t || !t.connectToken || Number(t.expiresAtMs || 0) <= nowMs) continue;
          await client.query(
            `INSERT INTO telegram_connects (
              connect_token, status, phone, telegram_id, telegram_username,
              telegram_link, telegram_name, verified_at, created_at, expires_at_ms
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (connect_token) DO NOTHING`,
            [
              t.connectToken,
              t.status || "pending",
              t.phone || "",
              t.telegramId || "",
              t.telegramUsername || "",
              t.telegramLink || "",
              t.telegramName || "",
              t.verifiedAt || "",
              t.createdAt || "",
              Number(t.expiresAtMs)
            ]
          );
          counts.telegramConnects += 1;
        }

        for (const log of (Array.isArray(parsed.webhookLogs) ? parsed.webhookLogs : []).slice(0, 30)) {
          if (!log || !log.id) continue;
          await client.query(
            `INSERT INTO webhook_logs (id, timestamp, direction, route, ok, status, detail, created_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,NOW()) ON CONFLICT (id) DO NOTHING`,
            [
              log.id,
              log.timestamp || "",
              log.direction || "outgoing",
              log.route || "",
              Boolean(log.ok),
              log.status || "ERROR",
              log.detail || ""
            ]
          );
          counts.webhookLogs += 1;
        }
      });

      await this.refresh();
      return counts;
    });
  }
}

function hashPin(pin, saltHex = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.scryptSync(String(pin), saltHex, 64).toString("hex");
  return { salt: saltHex, hash };
}

function verifyPinHash(pin, saltHex, expectedHashHex) {
  if (!saltHex || !expectedHashHex) return false;
  try {
    const derived = crypto.scryptSync(String(pin), String(saltHex), 64);
    const expected = Buffer.from(String(expectedHashHex), "hex");
    if (derived.length === 0 || derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function sanitizePublicAccount(acc) {
  if (!acc) return null;
  const tg = normalizeTelegramContact({
    username: acc.telegramUsername || "",
    link: acc.telegramLink || "",
    telegramId: acc.telegramId || "",
    fallbackRaw: acc.telegram || ""
  });
  return {
    accountKey: acc.accountKey,
    userId: acc.accountKey,
    name: acc.name || "",
    telegram: tg.telegramUsername || acc.telegram || "",
    telegramUsername: tg.telegramUsername || "",
    telegramLink: tg.telegramLink || "",
    telegramVerified: Boolean(acc.telegramVerified),
    credits: Math.max(0, Number(acc.credits) || 0),
    createdAt: acc.createdAt || null,
    lastLoginAt: acc.lastLoginAt || null
  };
}

module.exports = {
  OrderStore,
  normalizeAccountKey,
  normalizeTelegramContact,
  hashSecret: hashPin,
  verifySecretHash: verifyPinHash
};
