"use strict";

/**
 * Escape special HTML characters for Telegram HTML parse_mode.
 * @param {string} str
 */
function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Build Telegram HTML notification caption/message for an order.
 * @param {Record<string, any>} order
 * @param {Record<string, any>} [khqrMeta]
 */
function buildOrderNotificationHtml(order, khqrMeta = null) {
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
    lines.push(`🎨 <b>គំរូ:</b> ${escapeHtml(design.templateName)} (9:13)`);
  }

  return lines.join("\n");
}

class TelegramClient {
  /**
   * @param {object} opts
   * @param {string} opts.botToken
   * @param {string} [opts.defaultChatId]
   * @param {typeof fetch} [opts.fetchFn]
   */
  constructor({ botToken, defaultChatId = "", fetchFn = fetch }) {
    this.botToken = String(botToken || "").trim();
    this.defaultChatId = String(defaultChatId || "").trim();
    this.fetchFn = fetchFn;
  }

  get apiBase() {
    if (!this.botToken) {
      throw new Error("TELEGRAM_BOT_TOKEN is not configured");
    }
    return `https://api.telegram.org/bot${this.botToken}`;
  }

  async _callJson(method, body) {
    const resp = await this.fetchFn(`${this.apiBase}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000)
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      throw new Error(data.description || `Telegram ${method} HTTP ${resp.status}`);
    }
    return data.result;
  }

  async _callGet(method) {
    const resp = await this.fetchFn(`${this.apiBase}/${method}`, {
      method: "GET",
      signal: AbortSignal.timeout(10000)
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      throw new Error(data.description || `Telegram ${method} HTTP ${resp.status}`);
    }
    return data.result;
  }

  async getMe() {
    return this._callGet("getMe");
  }

  async getWebhookInfo() {
    return this._callGet("getWebhookInfo");
  }

  async setWebhook(url, options = {}) {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl) {
      throw new Error("Webhook URL is required");
    }
    const payload = { url: cleanUrl };
    if (options.secret_token || options.secretToken) {
      payload.secret_token = String(options.secret_token || options.secretToken).trim();
    }
    if (options.drop_pending_updates !== undefined || options.dropPendingUpdates !== undefined) {
      payload.drop_pending_updates = Boolean(options.drop_pending_updates ?? options.dropPendingUpdates);
    }
    if (Number.isFinite(Number(options.max_connections || options.maxConnections))) {
      payload.max_connections = Number(options.max_connections || options.maxConnections);
    }
    if (Array.isArray(options.allowed_updates || options.allowedUpdates)) {
      payload.allowed_updates = options.allowed_updates || options.allowedUpdates;
    }
    return this._callJson("setWebhook", payload);
  }

  async deleteWebhook(dropPendingUpdates = false) {
    return this._callJson("deleteWebhook", {
      drop_pending_updates: Boolean(dropPendingUpdates)
    });
  }

  async getUpdates(offset = 0) {
    return this._callJson("getUpdates", {
      offset,
      limit: 50,
      timeout: 0
    });
  }

  /**
   * Discover unique chats that have interacted with the bot recently.
   */
  async discoverChats() {
    const updates = await this.getUpdates();
    const map = new Map();
    for (const u of updates || []) {
      const msg = u.message || u.edited_message || u.channel_post || u.callback_query?.message;
      if (msg && msg.chat) {
        map.set(String(msg.chat.id), {
          id: String(msg.chat.id),
          type: msg.chat.type,
          title: msg.chat.title || "",
          username: msg.chat.username || "",
          firstName: msg.chat.first_name || "",
          lastName: msg.chat.last_name || ""
        });
      }
    }
    return Array.from(map.values());
  }

  async sendMessage(chatId, text, extra = {}) {
    const targetChat = String(chatId || this.defaultChatId || "").trim();
    if (!targetChat) {
      throw new Error("TELEGRAM_CHAT_ID is not configured and no chatId was provided");
    }
    return this._callJson("sendMessage", {
      chat_id: targetChat,
      text: String(text || "").slice(0, 4096),
      parse_mode: "HTML",
      ...extra
    });
  }

  async sendPhoto(chatId, buffer, filename, contentType, caption, extra = {}) {
    const targetChat = String(chatId || this.defaultChatId || "").trim();
    if (!targetChat) {
      throw new Error("TELEGRAM_CHAT_ID is not configured and no chatId was provided");
    }
    const fd = new FormData();
    fd.append("chat_id", targetChat);
    const blob = new Blob([buffer], { type: contentType || "image/webp" });
    fd.append("photo", blob, filename || "card.webp");
    if (caption) {
      fd.append("caption", String(caption).slice(0, 1024));
      fd.append("parse_mode", "HTML");
    }
    if (extra.reply_markup) {
      fd.append("reply_markup", JSON.stringify(extra.reply_markup));
    }

    const resp = await this.fetchFn(`${this.apiBase}/sendPhoto`, {
      method: "POST",
      body: fd,
      signal: AbortSignal.timeout(20000)
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      throw new Error(data.description || `Telegram sendPhoto HTTP ${resp.status}`);
    }
    return data.result;
  }

  /**
   * Send a photo via Telegram Bot API JSON payload (requires public HTTP/HTTPS URL or file_id).
   */
  async sendPhotoJson(chatId, photoUrlOrFileId, caption, extra = {}) {
    const targetChat = String(chatId || this.defaultChatId || "").trim();
    if (!targetChat) {
      throw new Error("TELEGRAM_CHAT_ID is not configured and no chatId was provided");
    }
    return this._callJson("sendPhoto", {
      chat_id: targetChat,
      photo: String(photoUrlOrFileId || "").trim(),
      ...(caption ? { caption: String(caption).slice(0, 1024), parse_mode: "HTML" } : {}),
      ...extra
    });
  }

  /**
   * Send multiple photos via Telegram Bot API JSON sendMediaGroup payload.
   */
  async sendMediaGroupJson(chatId, mediaItems) {
    const targetChat = String(chatId || this.defaultChatId || "").trim();
    if (!targetChat) {
      throw new Error("TELEGRAM_CHAT_ID is not configured and no chatId was provided");
    }
    return this._callJson("sendMediaGroup", {
      chat_id: targetChat,
      media: mediaItems
    });
  }

  async answerCallbackQuery(callbackQueryId, text, showAlert = false) {
    return this._callJson("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      text,
      show_alert: Boolean(showAlert)
    });
  }

  async editMessageReplyMarkup(chatId, messageId, replyMarkup) {
    return this._callJson("editMessageReplyMarkup", {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: replyMarkup
    });
  }

  /**
   * Send order notification (card image + optional payment slip + optional KHQR approve/reject buttons).
   * Uses pure Telegram Bot API JSON payloads when public image URLs or text-only messages are sent.
   */
  async notifyOrder({
    order,
    cardImage = null,
    paymentSlip = null,
    cardImageUrl = "",
    paymentSlipUrl = "",
    caption = "",
    chatId = "",
    includeApprovalButtons = false
  }) {
    const targetChat = String(chatId || this.defaultChatId || "").trim();
    const messageText = caption || buildOrderNotificationHtml(order, order.khqr || null);
    const replyMarkup =
      includeApprovalButtons && order.orderId
        ? {
            inline_keyboard: [
              [
                { text: "✅ អនុម័តការទូទាត់ (PAID)", callback_data: `khqr_approve:${order.orderId}` },
                { text: "❌ បដិសេធ (REJECT)", callback_data: `khqr_reject:${order.orderId}` }
              ]
            ]
          }
        : undefined;

    const hasCardUrl = Boolean(cardImageUrl && /^https?:\/\//i.test(cardImageUrl));
    const hasSlipUrl = Boolean(paymentSlipUrl && /^https?:\/\//i.test(paymentSlipUrl));

    // Case 1: Both card and slip have public URLs -> pure JSON sendMediaGroup (+ JSON sendMessage if needed)
    if (hasCardUrl && hasSlipUrl) {
      const cap = String(messageText).slice(0, 1024);
      const slipCaption = `🧾 <b>វិក្កយបត្របង់ប្រាក់</b> សម្រាប់ <code>${escapeHtml(order.orderId)}</code> (${escapeHtml(order.customer?.name || "-")})`;
      const mediaRes = await this.sendMediaGroupJson(targetChat, [
        { type: "photo", media: cardImageUrl, caption: cap, parse_mode: "HTML" },
        { type: "photo", media: paymentSlipUrl, caption: slipCaption, parse_mode: "HTML" }
      ]);
      if (messageText.length > 1024) {
        await this.sendMessage(targetChat, messageText.slice(1024), replyMarkup ? { reply_markup: replyMarkup } : {});
      } else if (replyMarkup) {
        await this.sendMessage(
          targetChat,
          `🔐 សកម្មភាពផ្ទៀងផ្ទាត់ការទូទាត់សម្រាប់ <code>${escapeHtml(order.orderId)}</code>៖`,
          { reply_markup: replyMarkup }
        );
      }
      return { transport: "json", result: mediaRes };
    }

    // Case 2: Card has public URL -> pure JSON sendPhoto
    if (hasCardUrl) {
      const cap = String(messageText).slice(0, 1024);
      const mainResult = await this.sendPhotoJson(
        targetChat,
        cardImageUrl,
        cap,
        !paymentSlip && replyMarkup ? { reply_markup: replyMarkup } : {}
      );
      if (messageText.length > 1024) {
        await this.sendMessage(targetChat, messageText.slice(1024));
      }
      if (paymentSlip && paymentSlip.buffer && paymentSlip.buffer.length > 0) {
        const slipCaption = `🧾 <b>វិក្កយបត្របង់ប្រាក់</b> សម្រាប់ <code>${escapeHtml(order.orderId)}</code> (${escapeHtml(order.customer?.name || "-")})`;
        await this.sendPhoto(
          targetChat,
          paymentSlip.buffer,
          paymentSlip.filename || "payment-slip.webp",
          paymentSlip.contentType || "image/webp",
          slipCaption,
          replyMarkup ? { reply_markup: replyMarkup } : {}
        );
      }
      return { transport: paymentSlip ? "json+multipart" : "json", result: mainResult };
    }

    // Case 3: Binary/base64 image buffers (local mode without public HTTPS URL) -> multipart upload
    let mainResult = null;
    let transport = "json";
    if (cardImage && cardImage.buffer && cardImage.buffer.length > 0) {
      transport = "multipart";
      const cap = String(messageText).slice(0, 1024);
      mainResult = await this.sendPhoto(
        targetChat,
        cardImage.buffer,
        cardImage.filename || `${order.orderId || "card"}.webp`,
        cardImage.contentType || "image/webp",
        cap,
        !paymentSlip && replyMarkup ? { reply_markup: replyMarkup } : {}
      );
      if (messageText.length > 1024) {
        await this.sendMessage(targetChat, messageText.slice(1024));
      }
    } else {
      mainResult = await this.sendMessage(targetChat, messageText, replyMarkup ? { reply_markup: replyMarkup } : {});
    }

    if (hasSlipUrl) {
      const slipCaption = `🧾 <b>វិក្កយបត្របង់ប្រាក់</b> សម្រាប់ <code>${escapeHtml(order.orderId)}</code> (${escapeHtml(order.customer?.name || "-")})`;
      await this.sendPhotoJson(targetChat, paymentSlipUrl, slipCaption, replyMarkup ? { reply_markup: replyMarkup } : {});
    } else if (paymentSlip && paymentSlip.buffer && paymentSlip.buffer.length > 0) {
      transport = "multipart";
      const slipCaption = `🧾 <b>វិក្កយបត្របង់ប្រាក់</b> សម្រាប់ <code>${escapeHtml(order.orderId)}</code> (${escapeHtml(order.customer?.name || "-")})`;
      await this.sendPhoto(
        targetChat,
        paymentSlip.buffer,
        paymentSlip.filename || "payment-slip.webp",
        paymentSlip.contentType || "image/webp",
        slipCaption,
        replyMarkup ? { reply_markup: replyMarkup } : {}
      );
    }

    return { transport, result: mainResult };
  }
}

module.exports = {
  escapeHtml,
  buildOrderNotificationHtml,
  TelegramClient
};
