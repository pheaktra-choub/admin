"use strict";

const crypto = require("crypto");

const CURRENCY_CODES = Object.freeze({
  USD: "840",
  KHR: "116"
});

const CODE_TO_CURRENCY = Object.freeze({
  "840": "USD",
  "116": "KHR"
});

/**
 * Compute EMVCo CRC-16/CCITT-FALSE checksum (polynomial 0x1021, init 0xFFFF).
 * @param {string} input
 * @returns {string} 4-char uppercase hex string
 */
function crc16ccitt(input) {
  let crc = 0xffff;
  const buf = Buffer.from(String(input || ""), "utf8");
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

/**
 * Encode one EMVCo TLV segment.
 * @param {string} tag 2-digit tag
 * @param {string} value
 * @returns {string}
 */
function formatTlv(tag, value) {
  const str = String(value ?? "");
  const byteLen = Buffer.byteLength(str, "utf8");
  if (byteLen > 99) {
    throw new Error(`KHQR TLV value for tag ${tag} exceeds 99 bytes (${byteLen})`);
  }
  return `${tag}${String(byteLen).padStart(2, "0")}${str}`;
}

/**
 * Parse EMVCo TLV string into an ordered map of tag -> value.
 * Throws on malformed length.
 * @param {string} raw
 * @returns {Record<string, string>}
 */
function parseTlv(raw) {
  const str = String(raw || "");
  const tags = {};
  let idx = 0;
  while (idx < str.length) {
    if (idx + 4 > str.length) {
      throw new Error("Malformed KHQR TLV header");
    }
    const tag = str.slice(idx, idx + 2);
    const lenStr = str.slice(idx + 2, idx + 4);
    if (!/^\d{2}$/.test(lenStr)) {
      throw new Error(`Invalid KHQR length at tag ${tag}`);
    }
    const len = Number(lenStr);
    const valStart = idx + 4;
    const valEnd = valStart + len;
    if (valEnd > str.length) {
      throw new Error(`Truncated KHQR value for tag ${tag}`);
    }
    tags[tag] = str.slice(valStart, valEnd);
    idx = valEnd;
  }
  return tags;
}

/**
 * Verify EMVCo CRC-16 checksum (tag 63 at end of KHQR payload).
 * @param {string} qrString
 * @returns {boolean}
 */
function verifyKhqrChecksum(qrString) {
  const raw = String(qrString || "").trim();
  if (raw.length < 12) return false;
  const crcTagIdx = raw.length - 8;
  if (raw.slice(crcTagIdx, crcTagIdx + 4) !== "6304") return false;
  const expectedCrc = raw.slice(crcTagIdx + 4).toUpperCase();
  if (!/^[0-9A-F]{4}$/.test(expectedCrc)) return false;
  const payloadForCrc = raw.slice(0, crcTagIdx + 4);
  return crc16ccitt(payloadForCrc) === expectedCrc;
}

/**
 * Compute Bakong MD5 identifier of a KHQR string.
 * @param {string} qrString
 * @returns {string}
 */
function computeKhqrMd5(qrString) {
  return crypto.createHash("md5").update(String(qrString || "").trim(), "utf8").digest("hex");
}

/**
 * Parse a KHQR string and validate structure and CRC16 checksum.
 * @param {string} qrString
 */
function parseKhqr(qrString) {
  const raw = String(qrString || "").trim();
  if (!raw) {
    return { valid: false, error: "KHQR string is empty" };
  }
  try {
    const tags = parseTlv(raw);
    const crcValid = verifyKhqrChecksum(raw);
    const merchantRaw = tags["29"] || tags["30"] || "";
    const merchantSub = merchantRaw ? parseTlv(merchantRaw) : {};
    const additionalSub = tags["62"] ? parseTlv(tags["62"]) : {};
    const timestampSub = tags["99"] ? parseTlv(tags["99"]) : {};
    const currencyCode = tags["53"] || "";
    const amountRaw = tags["54"] || "";
    const amount = amountRaw ? Number(amountRaw) : null;

    const valid =
      crcValid &&
      tags["00"] === "01" &&
      Boolean(merchantSub["00"]) &&
      tags["58"] === "KH" &&
      Boolean(CODE_TO_CURRENCY[currencyCode]);

    return {
      valid,
      crcValid,
      md5: computeKhqrMd5(raw),
      version: tags["00"] || "",
      initiationMethod: tags["01"] || "",
      bakongId: merchantSub["00"] || "",
      merchantId: merchantSub["01"] || "",
      acquiringBank: merchantSub["02"] || "",
      mcc: tags["52"] || "",
      currencyCode,
      currency: CODE_TO_CURRENCY[currencyCode] || "",
      amount: Number.isFinite(amount) ? amount : null,
      countryCode: tags["58"] || "",
      merchantName: tags["59"] || "",
      merchantCity: tags["60"] || "",
      billNumber: additionalSub["01"] || "",
      createdAtMs: timestampSub["00"] ? Number(timestampSub["00"]) : null,
      expiresAtMs: timestampSub["01"] ? Number(timestampSub["01"]) : null,
      crc: tags["63"] || ""
    };
  } catch (err) {
    return { valid: false, crcValid: false, error: err.message };
  }
}

/**
 * Format transaction amount per EMVCo/Bakong currency rules.
 * @param {number} amount
 * @param {"USD"|"KHR"} currency
 */
function formatAmount(amount, currency) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error("Amount must be a positive number");
  }
  if (currency === "KHR") {
    return String(Math.round(num));
  }
  return num.toFixed(2);
}

/**
 * Generate an EMVCo/Bakong-compliant KHQR string and its MD5 hash.
 * @param {object} opts
 * @param {string} opts.bakongId
 * @param {string} opts.merchantName
 * @param {string} [opts.merchantCity]
 * @param {number} [opts.amount]
 * @param {"USD"|"KHR"} [opts.currency]
 * @param {string} [opts.billNumber]
 * @param {number} [opts.expirationMinutes]
 */
function generateKhqr({
  bakongId,
  merchantName,
  merchantCity = "Phnom Penh",
  amount,
  currency = "USD",
  billNumber = "",
  expirationMinutes = 15
}) {
  const cleanBakongId = String(bakongId || "").trim();
  if (!cleanBakongId) throw new Error("bakongId is required");

  const cur = String(currency || "USD").toUpperCase();
  const currencyCode = CURRENCY_CODES[cur];
  if (!currencyCode) throw new Error(`Unsupported currency: ${currency}`);

  const hasAmount = amount !== undefined && amount !== null && Number(amount) > 0;
  const merchantInfo = formatTlv("00", cleanBakongId);
  const safeName = String(merchantName || "MERCHANT").trim().slice(0, 25);
  const safeCity = String(merchantCity || "Phnom Penh").trim().slice(0, 15);

  const parts = [
    formatTlv("00", "01"),
    formatTlv("01", hasAmount ? "12" : "11"),
    formatTlv("29", merchantInfo),
    formatTlv("52", "5999"),
    formatTlv("53", currencyCode)
  ];

  if (hasAmount) {
    parts.push(formatTlv("54", formatAmount(amount, cur)));
  }

  parts.push(formatTlv("58", "KH"));
  parts.push(formatTlv("59", safeName));
  parts.push(formatTlv("60", safeCity));

  if (billNumber) {
    const cleanBill = String(billNumber).trim().slice(0, 25);
    parts.push(formatTlv("62", formatTlv("01", cleanBill)));
  }

  if (hasAmount) {
    const nowMs = Date.now();
    const expMs = nowMs + Math.max(1, Number(expirationMinutes) || 15) * 60 * 1000;
    parts.push(formatTlv("99", formatTlv("00", String(nowMs)) + formatTlv("01", String(expMs))));
  }

  const bodyWithCrcTag = `${parts.join("")}6304`;
  const crc = crc16ccitt(bodyWithCrcTag);
  const qrString = `${bodyWithCrcTag}${crc}`;

  return {
    qrString,
    md5: computeKhqrMd5(qrString),
    parsed: parseKhqr(qrString)
  };
}

/**
 * Call Bakong Open API to check transaction status by KHQR MD5.
 * @param {string} md5
 * @param {object} config
 * @param {typeof fetch} [fetchFn]
 */
async function checkBakongTransactionByMd5(md5, config, fetchFn = fetch) {
  const token = String(config.bakongApiToken || "").trim();
  if (!token) {
    return { configured: false, paid: false, reason: "BAKONG_API_TOKEN is not configured" };
  }
  const cleanMd5 = String(md5 || "").trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(cleanMd5)) {
    throw new Error("Invalid MD5 format (expected 32 hex characters)");
  }

  const url = `${config.bakongApiBaseUrl}/v1/check_transaction_by_md5`;
  const resp = await fetchFn(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ md5: cleanMd5 }),
    signal: AbortSignal.timeout(15000)
  });

  const payload = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(payload.responseMessage || `Bakong API HTTP ${resp.status}`);
  }

  // Bakong Open API returns responseCode === 0 when transaction exists and succeeded
  if (Number(payload.responseCode) === 0 && payload.data) {
    return {
      configured: true,
      paid: true,
      transaction: payload.data,
      raw: payload
    };
  }

  return {
    configured: true,
    paid: false,
    reason: payload.responseMessage || "Transaction not found yet",
    raw: payload
  };
}

function amountsMatch(actual, expected, currency) {
  const a = Number(actual);
  const b = Number(expected);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const tol = String(currency).toUpperCase() === "KHR" ? 1 : 0.01;
  return Math.abs(a - b) <= tol;
}

/**
 * Validate KHQR payload, match expected merchant/amount, and verify payment via Bakong API or local store.
 * @param {object} params
 */
async function verifyKhqrPayment({
  khqrString,
  md5,
  orderId,
  expectedAmount,
  currency = "USD",
  config,
  store,
  fetchFn = fetch
}) {
  let parsed = null;
  let resolvedMd5 = String(md5 || "").trim().toLowerCase();

  if (khqrString) {
    parsed = parseKhqr(khqrString);
    if (!parsed.valid) {
      return {
        verified: false,
        status: "INVALID_KHQR",
        reason: parsed.error || "Invalid KHQR checksum or structure",
        parsed
      };
    }
    if (config.bakongId && parsed.bakongId !== config.bakongId) {
      return {
        verified: false,
        status: "MERCHANT_MISMATCH",
        reason: `KHQR Bakong ID (${parsed.bakongId}) does not match configured merchant (${config.bakongId})`,
        parsed
      };
    }
    if (expectedAmount !== undefined && expectedAmount !== null && parsed.amount !== null) {
      if (parsed.currency !== String(currency).toUpperCase() || !amountsMatch(parsed.amount, expectedAmount, parsed.currency)) {
        return {
          verified: false,
          status: "AMOUNT_MISMATCH",
          reason: `KHQR amount (${parsed.amount} ${parsed.currency}) does not match expected (${expectedAmount} ${currency})`,
          parsed
        };
      }
    }
    if (resolvedMd5 && resolvedMd5 !== parsed.md5) {
      return {
        verified: false,
        status: "MD5_MISMATCH",
        reason: "Provided md5 does not match KHQR payload MD5",
        parsed
      };
    }
    resolvedMd5 = parsed.md5;
  }

  // Check stored order status first (e.g., already paid or manually confirmed via Telegram)
  const existingOrder =
    (orderId && store ? store.getOrder(orderId) : null) ||
    (resolvedMd5 && store ? store.findOrderByMd5(resolvedMd5) : null);

  if (existingOrder && existingOrder.paymentStatus === "PAID") {
    return {
      verified: true,
      status: "PAID",
      source: existingOrder.verificationSource || "store",
      orderId: existingOrder.orderId,
      md5: resolvedMd5 || existingOrder.khqr?.md5 || "",
      transaction: existingOrder.transaction || null,
      parsed
    };
  }

  if (existingOrder && existingOrder.paymentStatus === "REJECTED") {
    return {
      verified: false,
      status: "REJECTED",
      orderId: existingOrder.orderId,
      md5: resolvedMd5 || existingOrder.khqr?.md5 || "",
      reason: "Payment was rejected by administrator",
      parsed
    };
  }

  // If Bakong API token is configured and we have an MD5, query NBC Bakong API
  if (config.bakongApiToken && resolvedMd5) {
    const bakongRes = await checkBakongTransactionByMd5(resolvedMd5, config, fetchFn);
    if (bakongRes.paid && bakongRes.transaction) {
      const tx = bakongRes.transaction;
      if (config.bakongId && tx.toAccountId && tx.toAccountId !== config.bakongId) {
        return {
          verified: false,
          status: "RECEIVER_MISMATCH",
          reason: `Transaction receiver (${tx.toAccountId}) does not match merchant (${config.bakongId})`,
          md5: resolvedMd5,
          parsed
        };
      }
      if (expectedAmount !== undefined && expectedAmount !== null && tx.amount !== undefined) {
        const txCurrency = tx.currency || currency;
        if (!amountsMatch(tx.amount, expectedAmount, txCurrency)) {
          return {
            verified: false,
            status: "AMOUNT_MISMATCH",
            reason: `Paid amount (${tx.amount} ${txCurrency}) does not match expected (${expectedAmount} ${currency})`,
            md5: resolvedMd5,
            parsed
          };
        }
      }
      return {
        verified: true,
        status: "PAID",
        source: "bakong-api",
        orderId: existingOrder?.orderId || orderId || "",
        md5: resolvedMd5,
        transaction: tx,
        parsed
      };
    }

    return {
      verified: false,
      status: "UNPAID",
      source: "bakong-api",
      orderId: existingOrder?.orderId || orderId || "",
      md5: resolvedMd5,
      reason: bakongRes.reason || "Transaction not yet confirmed on Bakong",
      parsed
    };
  }

  return {
    verified: false,
    status: "PENDING_VERIFICATION",
    source: "manual",
    orderId: existingOrder?.orderId || orderId || "",
    md5: resolvedMd5,
    reason:
      "KHQR checksum/structure is valid; awaiting Bakong API token or administrator confirmation in Telegram",
    parsed
  };
}

module.exports = {
  CURRENCY_CODES,
  crc16ccitt,
  formatTlv,
  parseTlv,
  verifyKhqrChecksum,
  computeKhqrMd5,
  parseKhqr,
  generateKhqr,
  checkBakongTransactionByMd5,
  verifyKhqrPayment
};
