(function (global) {
  "use strict";

  const SESSION_KEY = "laormen_bw_admin_secret_session_v1";
  const LOCAL_KEY = "laormen_bw_admin_secret_local_v1";
  const BACKEND_URL_KEY = "laormen_bw_admin_backend_url_v1";
  const DEFAULT_BACKEND_URL = "http://localhost:3000";
  const AUTO_REFRESH_MS = 10000;

  const VIEW_LABELS = {
    setup: "ជំហាន ១ • ជ្រើសរើសឱកាស",
    customizer: "ជំហាន ២ • ជ្រើសរើសគំរូ",
    editor: "ជំហាន ៣ • បំពេញព័ត៌មាន",
    checkout: "ជំហាន ៤ • រក្សាទុក/ទូទាត់"
  };

  const state = {
    secret: "",
    apiBase: DEFAULT_BACKEND_URL,
    backendConnected: false,
    activeTab: "all",
    filter: "all",
    query: "",
    autoRefresh: true,
    refreshTimer: null,
    searchTimer: null,
    overviewInFlight: false,
    lastUsersHtml: "",
    lastWebhookLogsHtml: "",
    lastOrdersHtml: "",
    stats: null,
    freeDownloadStats: null,
    users: [],
    allUsersCache: [],
    recentOrders: [],
    webhookLogs: [],
    webhookMeta: null,
    settings: null,
    drafts: new Map(), // phone -> { amount, note }
    confirmResolver: null,
    knownOrderIds: null,
    knownReceiptOrderIds: null,
    latestAlertOrderId: "",
    dismissedAlertOrderId: "",
    latestPendingReceiptOrderId: "",
    activeReceiptOrderId: "",
    activeCreditOrderId: "",
    activeWorkHistoryPhone: "",
    freeDownloadsModalQuery: "",
    activeChatTargetKey: "",
    activeChatMessages: [],
    userChatPollTimer: null,
    knownUnreadMsgSignature: null,
    dismissedChatAlertKey: "",
    latestUnreadChatTargetKey: ""
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function showToast(message, type = "info", opts = {}) {
    const box = $("toast-container");
    if (!box) return;
    const item = document.createElement("div");
    const hasClick = typeof opts.onClick === "function";
    item.className = `toast ${type === "success" ? "is-success" : type === "error" ? "is-error" : ""}${hasClick ? " toast-clickable" : ""}`;
    item.textContent = message;
    if (hasClick) {
      item.setAttribute("role", "button");
      item.setAttribute("tabindex", "0");
      item.addEventListener("click", () => {
        item.remove();
        opts.onClick();
      });
      item.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          item.remove();
          opts.onClick();
        }
      });
    }
    box.appendChild(item);
    setTimeout(() => {
      item.remove();
    }, hasClick ? 8500 : 4200);
  }

  function normalizePhoneKey(raw) {
    const str = String(raw || "").trim();
    if (!str || str === "-") return "";
    return str.replace(/\s+/g, "");
  }

  function findUserByPhoneOrAccount(phoneOrId) {
    const key = normalizePhoneKey(phoneOrId);
    if (!key) return null;
    const digitsOnly = key.replace(/\D+/g, "");
    const list = state.allUsersCache || [];
    return (
      list.find((u) => {
        const up = normalizePhoneKey(u?.phone);
        const uk = normalizePhoneKey(u?.accountKey);
        if (up === key || uk === key) return true;
        if (digitsOnly.length >= 6) {
          const ud = (up || uk).replace(/\D+/g, "");
          if (ud && ud === digitsOnly) return true;
        }
        return false;
      }) || null
    );
  }

  function getSuggestedCreditsForOrder(ord) {
    const planId = String(ord?.payment?.planId || "").trim().toLowerCase();
    const match = planId.match(/credit-(\d+)/);
    if (match && Number(match[1]) > 0) return Number(match[1]);
    return Math.max(1, Number(state.settings?.defaultCreditCost || 1) || 1);
  }

  function resolveOrderContext(ord) {
    const orderId = String(ord?.orderId || "").trim();
    const phone = normalizePhoneKey(ord?.customer?.phone || ord?.unlockedByPhone || ord?.userId || "");
    const account = findUserByPhoneOrAccount(phone);

    const custName =
      String(ord?.customer?.name || ord?.receiptAccountName || account?.name || "").trim() || "-";
    const payerAcct = String(ord?.receiptAccountName || ord?.customer?.payerAccountName || "").trim();
    const cardRecipient = String(ord?.cardData?.recipient || ord?.cardData?.recipientName || "").trim();
    const cardOccasion = String(ord?.cardData?.occasionTitle || "").trim();
    const cardSummary = [cardOccasion, cardRecipient ? `ជូន ${cardRecipient}` : ""].filter(Boolean).join(" • ");
    const planSummary = ord?.payment
      ? `${ord.payment.planName || ord.gateMode || "KHQR"} • $${Number(ord.payment.amountUsd || 0).toFixed(2)}`
      : ord?.gateMode || "-";
    const st = ord?.paymentStatus || "PENDING_VERIFICATION";

    return {
      orderId,
      phone,
      account,
      currentCredits: account ? Math.max(0, Number(account.credits) || 0) : null,
      suggestedCredits: getSuggestedCreditsForOrder(ord),
      name: custName,
      payerAccountName: payerAcct,
      telegram: ord?.customer?.telegram || account?.telegramUsername || account?.telegram || "",
      hasReceipt: Boolean(ord?.hasReceiptSlip || ord?.receiptImageDataUrl || ord?.receiptSubmitted),
      canMarkPaid: st !== "PAID",
      paymentStatus: st,
      cardSummary,
      planSummary
    };
  }

  function updateCreditBalancePill(pillEl, phoneOrId) {
    if (!pillEl) return;
    const acc = findUserByPhoneOrAccount(phoneOrId);
    if (acc) {
      const label = acc.name ? `${acc.name} • ` : "";
      pillEl.textContent = `💎 Credit បច្ចុប្បន្ន (${label}${acc.phone || acc.accountKey})៖ ${Number(acc.credits || 0)}`;
    } else if (normalizePhoneKey(phoneOrId)) {
      pillEl.textContent = `💎 គណនីថ្មី (${normalizePhoneKey(phoneOrId)})៖ 0 Credit`;
    } else {
      pillEl.textContent = `⚠️ សូមបញ្ចូល ឬជ្រើសរើសលេខទូរស័ព្ទអតិថិជន`;
    }
  }

  function renderQuickUserPickerChips(containerEl, phoneInputEl, pillEl, currentPhone) {
    if (!containerEl) return;
    const users = (state.allUsersCache || [])
      .filter((u) => !u.isGuestSession && normalizePhoneKey(u.phone))
      .slice(0, 6);
    if (!users.length || normalizePhoneKey(currentPhone)) {
      containerEl.innerHTML = "";
      containerEl.classList.add("hidden");
      return;
    }
    containerEl.innerHTML =
      `<span class="quick-user-chip-label">ជ្រើសរើសរហ័ស៖</span>` +
      users
        .map((u) => {
          const ph = escapeHtml(u.phone);
          const nm = escapeHtml(u.name || u.phone);
          const cr = Number(u.credits || 0);
          return `<button type="button" class="quick-user-chip" data-pick-phone="${ph}">${nm} (${ph} • ${cr} Cr)</button>`;
        })
        .join("");
    containerEl.classList.remove("hidden");
    containerEl.querySelectorAll("[data-pick-phone]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (phoneInputEl) {
          phoneInputEl.value = btn.dataset.pickPhone || "";
          phoneInputEl.focus();
        }
        updateCreditBalancePill(pillEl, btn.dataset.pickPhone || "");
      });
    });
  }

  function formatRelativeTime(iso) {
    if (!iso) return "-";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "-";
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 10) return "ទើបតែមុននេះ";
    if (diffSec < 60) return `មុននេះ ${diffSec} វិ.`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `មុននេះ ${diffMin} នាទី`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `មុននេះ ${diffHour} ម៉ោង`;
    return new Date(ms).toLocaleString();
  }

  function formatUnixTime(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return "-";
    return new Date(n * 1000).toLocaleString();
  }

  function loadStoredSecret() {
    try {
      return sessionStorage.getItem(SESSION_KEY) || localStorage.getItem(LOCAL_KEY) || "";
    } catch {
      return "";
    }
  }

  function saveStoredSecret(secret, persistLocal) {
    try {
      if (secret) {
        sessionStorage.setItem(SESSION_KEY, secret);
        if (persistLocal) {
          localStorage.setItem(LOCAL_KEY, secret);
        } else {
          localStorage.removeItem(LOCAL_KEY);
        }
      } else {
        sessionStorage.removeItem(SESSION_KEY);
        localStorage.removeItem(LOCAL_KEY);
      }
    } catch { }
  }

  function openChangePasswordModal() {
    const modal = $("change-password-modal");
    if (!modal) return;
    ["cp-current-password", "cp-new-password", "cp-confirm-password"].forEach((id) => {
      const inp = $(id);
      if (inp) {
        inp.value = "";
        inp.type = "password";
      }
    });
    const errEl = $("cp-error");
    if (errEl) {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }
    modal.classList.remove("hidden");
    $("cp-current-password")?.focus();
  }

  function closeChangePasswordModal() {
    $("change-password-modal")?.classList.add("hidden");
  }

  function lockToAuthGate(errorMsg = "") {
    stopAutoRefresh();
    stopUserChatPoll();
    closeUserChatModal();
    closeChangePasswordModal();
    state.secret = "";
    saveStoredSecret("", false);
    $("admin-dashboard").classList.add("hidden");
    $("live-status-pill").classList.add("hidden");
    $("btn-refresh-all").classList.add("hidden");
    $("btn-change-password")?.classList.add("hidden");
    $("btn-logout").classList.add("hidden");
    $("auth-gate").classList.remove("hidden");

    const errEl = $("auth-error");
    if (errorMsg) {
      errEl.textContent = errorMsg;
      errEl.classList.remove("hidden");
    } else {
      errEl.classList.add("hidden");
    }
    $("admin-secret-input").focus();
  }

  function unlockDashboard() {
    $("auth-gate").classList.add("hidden");
    $("auth-error").classList.add("hidden");
    $("admin-dashboard").classList.remove("hidden");
    $("live-status-pill").classList.remove("hidden");
    $("btn-refresh-all").classList.remove("hidden");
    $("btn-change-password")?.classList.remove("hidden");
    $("btn-logout").classList.remove("hidden");
    switchTab(state.activeTab || "all");
    startAutoRefresh();
  }

  function normalizeBaseUrl(raw) {
    return String(raw || "").trim().replace(/\/+$/, "");
  }

  function buildApiUrl(path) {
    if (/^https?:\/\//i.test(path)) return path;
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    const base = normalizeBaseUrl(state.apiBase) || DEFAULT_BACKEND_URL;
    return `${base}${cleanPath}`;
  }

  async function probeBackendHealth(baseUrl = DEFAULT_BACKEND_URL) {
    let clean = normalizeBaseUrl(baseUrl) || DEFAULT_BACKEND_URL;
    if (/^https?:\/\/[^/]+:5500$/i.test(clean)) {
      clean = DEFAULT_BACKEND_URL;
    }
    try {
      const resp = await fetch(`${clean}/api/health`, {
        method: "GET",
        signal: AbortSignal.timeout(4000)
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data && data.ok && data.service === "laormen-bw-backend") {
        return { reachable: true, dbOk: true };
      }
      if (resp.status === 503 && data && data.service === "laormen-bw-backend") {
        return { reachable: true, dbOk: false, error: data.error || "Database unavailable" };
      }
      return { reachable: false, dbOk: false };
    } catch {
      return { reachable: false, dbOk: false };
    }
  }

  function updateBackendBadge(kind, text, showCustomUrlInput = false) {
    const badge = $("backend-conn-badge");
    const group = $("backend-url-group");
    if (badge) {
      badge.className = `backend-conn-badge ${kind ? `is-${kind}` : ""}`;
      badge.textContent = text;
      badge.classList.remove("hidden");
    }
    if (group) {
      group.classList.toggle("hidden", !showCustomUrlInput);
    }
  }

  async function resolveBackendBase(explicitOverride = "") {
    const override = normalizeBaseUrl(explicitOverride);
    if (override) {
      const probe = await probeBackendHealth(override);
      if (probe.reachable) {
        state.apiBase = override;
        state.backendConnected = true;
        try {
          localStorage.setItem(BACKEND_URL_KEY, override);
        } catch { }
        if (probe.dbOk) {
          updateBackendBadge("ok", `🟢 ភ្ជាប់ទៅ Backend: ${override}`, true);
        } else {
          updateBackendBadge("warn", `🟡 ភ្ជាប់ Backend (${override}) បាន ប៉ុន្តែ Database មានបញ្ហា៖ ${probe.error}`, true);
        }
        return override;
      }
      state.backendConnected = false;
      updateBackendBadge(
        "err",
        `🔴 មិនអាចភ្ជាប់ទៅ ${override} បានទេ។ សូមពិនិត្យថា Node server.js កំពុងដំណើរការ។`,
        true
      );
      return null;
    }

    const loc = global.location;
    const isHttp = Boolean(loc && (loc.protocol === "http:" || loc.protocol === "https:"));
    const origin = isHttp ? normalizeBaseUrl(loc.origin) : "";
    const staticPreviewPorts = new Set(["5500", "5501", "5502", "5173", "4173", "8080", "8000"]);
    const isStaticPreview = Boolean(loc && staticPreviewPorts.has(String(loc.port || "")));

    if (origin && !isStaticPreview) {
      const originProbe = await probeBackendHealth(origin);
      if (originProbe.reachable) {
        state.apiBase = origin;
        state.backendConnected = true;
        if (originProbe.dbOk) {
          updateBackendBadge("ok", `🟢 ភ្ជាប់ជាមួយ Backend Server (${origin})`, false);
        } else {
          updateBackendBadge("warn", `🟡 ភ្ជាប់ Admin Backend បាន ប៉ុន្តែ Database មានបញ្ហា៖ ${originProbe.error}`, false);
        }
        return origin;
      }
    }

    let savedCustom = "";
    try {
      const rawSaved = normalizeBaseUrl(localStorage.getItem(BACKEND_URL_KEY) || "");
      if (rawSaved && !/^https?:\/\/[^/]+:5500$/i.test(rawSaved)) {
        savedCustom = rawSaved;
      }
    } catch { }

    const host = (loc && loc.hostname) || "localhost";
    const candidates = Array.from(
      new Set([savedCustom, DEFAULT_BACKEND_URL, `http://${host}:3000`, "http://127.0.0.1:3000"].filter(Boolean))
    );

    for (const candidate of candidates) {
      if (candidate === origin) continue;
      const candProbe = await probeBackendHealth(candidate);
      if (candProbe.reachable) {
        state.apiBase = candidate;
        state.backendConnected = true;
        if ($("backend-base-input")) $("backend-base-input").value = candidate;
        updateBackendBadge(
          "warn",
          candProbe.dbOk
            ? `🟡 កំពុងបើកតាម Static Preview (${origin || "file://"}) — បានភ្ជាប់ API ទៅ ${candidate} ដោយស្វ័យប្រវត្តិ។`
            : `🟡 ភ្ជាប់ API ទៅ ${candidate} បាន ប៉ុន្តែ Database មានបញ្ហា៖ ${candProbe.error}`,
          true
        );
        return candidate;
      }
    }

    state.apiBase = DEFAULT_BACKEND_URL;
    state.backendConnected = false;
    if ($("backend-base-input")) $("backend-base-input").value = state.apiBase;
    updateBackendBadge(
      "err",
      `🔴 រកមិនឃើញ Node Backend (Static Server នឹងបង្ក Error 405)។ សូមរត់ npm start ហើយបើក ${DEFAULT_BACKEND_URL}/admin/`,
      true
    );
    return null;
  }

  async function apiRequest(path, { method = "GET", body = null, secretOverride = "", allowOkFalse = false } = {}) {
    const token = String(secretOverride || state.secret || loadStoredSecret() || "").trim();
    const upperMethod = String(method || "GET").toUpperCase();
    const headers = {
      "X-Admin-Secret": token
    };
    const init = { method: upperMethod, headers };
    if (body !== null && upperMethod !== "GET") {
      if (typeof FormData !== "undefined" && body instanceof FormData) {
        init.body = body;
      } else {
        headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
    }
    const resp = await fetch(buildApiUrl(path), init);
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401) {
      const err = new Error(data.error || "លេខសម្ងាត់ Admin មិនត្រឹមត្រូវ (Unauthorized)");
      err.status = 401;
      if (!secretOverride) {
        lockToAuthGate("សម័យចូលប្រើផុតកំណត់ ឬលេខសម្ងាត់មិនត្រឹមត្រូវ។ សូមបញ្ចូលលេខសម្ងាត់ Admin ម្ដងទៀត។");
      }
      throw err;
    }
    if (resp.status === 405) {
      const allowed = Array.isArray(data.allowedMethods) ? data.allowedMethods.join(", ") : "";
      const hint = allowed
        ? `Method ${upperMethod} មិនត្រូវបានអនុញ្ញាតសម្រាប់ ${path} (Backend អនុញ្ញាត៖ ${allowed})`
        : `HTTP 405 Method Not Allowed — សូមប្រាកដថាអ្នកកំពុងបើក Admin Panel តាម Node Backend (${DEFAULT_BACKEND_URL}) មិនមែន Static Live Server ទេ។`;
      const err = new Error(hint);
      err.status = 405;
      throw err;
    }
    if (!resp.ok || (!allowOkFalse && data.ok === false)) {
      const err = new Error(data.error || `HTTP ${resp.status}`);
      err.status = resp.status;
      err.payload = data;
      throw err;
    }
    return data;
  }

  function askConfirm(title, message) {
    return new Promise((resolve) => {
      state.confirmResolver = resolve;
      $("confirm-title").textContent = title;
      $("confirm-message").textContent = message;
      $("confirm-modal").classList.remove("hidden");
    });
  }

  function closeConfirm(accepted) {
    $("confirm-modal").classList.add("hidden");
    if (typeof state.confirmResolver === "function") {
      const fn = state.confirmResolver;
      state.confirmResolver = null;
      fn(Boolean(accepted));
    }
  }

  // ==================== DATA FETCHING ====================
  async function loadOverview({ silent = false } = {}) {
    if (state.overviewInFlight) return;
    state.overviewInFlight = true;
    try {
      // Fetch overview and dedicated free download stats endpoint in parallel
      const [data, freeStatsData] = await Promise.all([
        apiRequest("/api/admin/overview"),
        apiRequest("/api/admin/downloads/free-stats").catch((err) => {
          if (err && err.status === 401) throw err;
          return null;
        })
      ]);
      state.stats = data.stats || {};
      if (freeStatsData && freeStatsData.ok) {
        state.freeDownloadStats = {
          totalFreeDownloads: Number(freeStatsData.totalFreeDownloads ?? freeStatsData.freeDownloadsCount) || 0,
          lastFreeDownloadAt: freeStatsData.lastFreeDownloadAt || "",
          recentFreeDownloads: Array.isArray(freeStatsData.recentFreeDownloads)
            ? freeStatsData.recentFreeDownloads
            : []
        };
      }
      state.allUsersCache = Array.isArray(data.users) ? data.users : [];
      state.recentOrders = Array.isArray(data.recentOrders) ? data.recentOrders : [];
      state.webhookLogs = Array.isArray(data.webhookLogs) ? data.webhookLogs : [];
      state.settings = data.settings || {};

      const currentOrderIds = new Set(state.recentOrders.filter(Boolean).map((o) => String(o.orderId)));
      const currentReceiptIds = new Set(
        state.recentOrders.filter((o) => o && o.hasReceiptSlip).map((o) => String(o.orderId))
      );
      if (state.knownOrderIds !== null && state.knownReceiptOrderIds !== null) {
        const newlyArrivedOrders = state.recentOrders.filter(
          (o) =>
            o &&
            o.paymentStatus !== "PAID" &&
            o.paymentStatus !== "REJECTED" &&
            !state.knownOrderIds.has(String(o.orderId))
        );
        const newlyArrivedReceipts = state.recentOrders.filter(
          (o) =>
            o &&
            o.hasReceiptSlip &&
            o.paymentStatus !== "PAID" &&
            o.paymentStatus !== "REJECTED" &&
            !state.knownReceiptOrderIds.has(String(o.orderId))
        );
        const freshAlertOrder = newlyArrivedReceipts[0] || newlyArrivedOrders[0] || null;
        if (freshAlertOrder) {
          const freshId = String(freshAlertOrder.orderId);
          state.latestAlertOrderId = freshId;
          state.dismissedAlertOrderId = "";
          const ctx = resolveOrderContext(freshAlertOrder);
          const who = ctx.payerAccountName || (ctx.name !== "-" ? ctx.name : freshId);
          const phonePart = ctx.phone ? ` (${ctx.phone})` : "";
          const toastMsg = freshAlertOrder.hasReceiptSlip
            ? `📥 វិក្កយបត្រថ្មី៖ ${who}${phonePart} — ចុចទីនេះដើម្បីផ្ដល់ Credit`
            : `🃏 មានគេផ្ញើកាត/ការបញ្ជាទិញថ្មី៖ ${who}${phonePart} — ចុចទីនេះដើម្បីផ្ដល់ Credit`;
          showToast(toastMsg, "success", {
            onClick: () => openOrderCreditModal(freshId)
          });
        }
      }
      state.knownOrderIds = currentOrderIds;
      state.knownReceiptOrderIds = currentReceiptIds;

      const unreadUsersList = Array.isArray(state.stats?.unreadMessageUsers)
        ? state.stats.unreadMessageUsers
        : [];
      const unreadSig = unreadUsersList
        .map((u) => `${u.targetKey}:${u.unreadCount}:${u.lastMessageAt}`)
        .join("|");
      if (state.knownUnreadMsgSignature !== null && unreadUsersList.length > 0 && unreadSig !== state.knownUnreadMsgSignature) {
        const topChatUser = unreadUsersList[0];
        if (topChatUser && state.activeChatTargetKey !== topChatUser.targetKey) {
          state.dismissedChatAlertKey = "";
          const preview = topChatUser.lastMessagePreview ? `: "${topChatUser.lastMessagePreview.slice(0, 60)}"` : "";
          showToast(`💬 សារថ្មីពី ${topChatUser.name}${preview} — ចុចដើម្បីតប`, "success", {
            onClick: () => openUserChatModal(topChatUser.targetKey)
          });
        }
      }
      state.knownUnreadMsgSignature = unreadSig;

      if (state.filter !== "all" || state.query.trim()) {
        const qs = new URLSearchParams({ filter: state.filter, q: state.query.trim() });
        const filtered = await apiRequest(`/api/admin/users?${qs.toString()}`);
        state.users = Array.isArray(filtered.users) ? filtered.users : [];
        if (filtered.stats) state.stats = filtered.stats;
      } else {
        state.users = state.allUsersCache;
      }

      renderStats();
      if ($("free-downloads-modal") && !$("free-downloads-modal").classList.contains("hidden")) {
        renderFreeDownloadsModal();
      }
      if ($("user-chat-modal") && !$("user-chat-modal").classList.contains("hidden") && state.activeChatTargetKey) {
        refreshActiveUserChat({ silent: true, markRead: true });
      }
      renderReceiptNotifications();
      renderChatNotifications();
      renderFilterCounts();
      renderUsersTableSafely();
      renderWebhookLogs();
      renderOrdersTable();
      hydrateSettingsForm();
      $("last-updated-text").textContent = `ធ្វើបច្ចុប្បន្នភាព៖ ${new Date().toLocaleTimeString()}`;
    } catch (err) {
      if (!silent && err.status !== 401) {
        showToast(`មិនអាចទាញទិន្នន័យបាន៖ ${err.message}`, "error");
      }
    } finally {
      state.overviewInFlight = false;
    }
  }

  async function loadFilteredUsersOnly() {
    try {
      const qs = new URLSearchParams({ filter: state.filter, q: state.query.trim() });
      const data = await apiRequest(`/api/admin/users?${qs.toString()}`);
      state.users = Array.isArray(data.users) ? data.users : [];
      if (data.stats) state.stats = data.stats;
      renderStats();
      renderFilterCounts();
      renderUsersTable();
    } catch (err) {
      if (err.status !== 401) showToast(`ច្រោះអ្នកប្រើបរាជ័យ៖ ${err.message}`, "error");
    }
  }

  async function loadWebhookInfo({ silent = false } = {}) {
    try {
      const data = await apiRequest("/api/admin/telegram/webhook-info");
      state.webhookMeta = data;
      if (Array.isArray(data.webhookLogs)) {
        state.webhookLogs = data.webhookLogs;
        renderWebhookLogs();
      }
      renderWebhookMonitor();
    } catch (err) {
      if (!silent && err.status !== 401) {
        showToast(`ត្រួតពិនិត្យ Webhook បរាជ័យ៖ ${err.message}`, "error");
      }
    }
  }

  // ==================== RENDERING ====================
  function renderStats() {
    const s = state.stats || {};
    $("stat-online-free").textContent = Number(s.onlineFreeUsersCount || 0).toLocaleString();
    $("stat-total-free").textContent = Number(s.totalFreeUsersCount || 0).toLocaleString();
    $("stat-online-total").textContent = Number(s.onlineUsersCount || 0).toLocaleString();
    $("stat-total-users").textContent = Number(s.totalUsers || 0).toLocaleString();
    $("stat-paid-users").textContent = Number(s.paidOrCreditUsersCount || 0).toLocaleString();
    $("stat-total-credits").textContent = Number(s.totalCredits || 0).toLocaleString();
    if ($("stat-total-used-credits")) {
      $("stat-total-used-credits").textContent = Number(s.totalUsedCredits || 0).toLocaleString();
    }
    if ($("stat-total-all-credits")) {
      $("stat-total-all-credits").textContent = Number(s.totalAllCredits || 0).toLocaleString();
    }
    if ($("stat-exhausted-users")) {
      $("stat-exhausted-users").textContent = Number(s.exhaustedUsersCount || 0).toLocaleString();
    }
    if ($("stat-unpurchased-credits")) {
      $("stat-unpurchased-credits").textContent = Number(s.totalUnpurchasedCredits || 0).toLocaleString();
    }
    if ($("stat-unpurchased-users")) {
      $("stat-unpurchased-users").textContent = Number(s.unpurchasedCreditUsersCount || 0).toLocaleString();
    }
    $("stat-paid-orders").textContent = Number(s.paidOrdersCount || 0).toLocaleString();
    $("stat-total-orders").textContent = Number(s.totalOrders || 0).toLocaleString();

    const freeStats = state.freeDownloadStats || {};
    const totalFreeDownloads =
      freeStats.totalFreeDownloads !== undefined
        ? Number(freeStats.totalFreeDownloads || 0)
        : Number(s.totalFreeDownloads || 0);
    const lastFreeAt = freeStats.lastFreeDownloadAt || s.lastFreeDownloadAt || "";
    if ($("stat-free-downloads")) {
      $("stat-free-downloads").textContent = totalFreeDownloads.toLocaleString();
    }
    if ($("stat-free-downloads-last")) {
      $("stat-free-downloads-last").textContent = lastFreeAt ? formatRelativeTime(lastFreeAt) : "-";
    }
  }

  function renderFilterCounts() {
    const all = state.allUsersCache || [];
    const s = state.stats || {};
    $("cnt-all").textContent = s.totalUsers ?? all.length;
    $("cnt-online").textContent = s.onlineUsersCount ?? all.filter((u) => u.isOnline).length;
    $("cnt-online-free").textContent = s.onlineFreeUsersCount ?? all.filter((u) => u.isOnline && u.isFreeUser).length;
    $("cnt-free").textContent = s.totalFreeUsersCount ?? all.filter((u) => u.isFreeUser).length;
    $("cnt-paid").textContent = s.paidOrCreditUsersCount ?? all.filter((u) => !u.isFreeUser).length;
    if ($("cnt-exhausted")) {
      $("cnt-exhausted").textContent = s.exhaustedUsersCount ?? all.filter((u) => u.isExhausted).length;
    }
    if ($("cnt-unpurchased")) {
      $("cnt-unpurchased").textContent = s.unpurchasedCreditUsersCount ?? all.filter((u) => u.hasUnpurchasedCredits).length;
    }
    if ($("cnt-free-multi")) {
      $("cnt-free-multi").textContent = s.freeMultiCardUsersCount ?? all.filter((u) => u.isSuspiciousFreeMulti).length;
    }
    if ($("cnt-unread-msg")) {
      const unreadUsers = all.filter((u) => Number(u.unreadUserMessagesCount || 0) > 0).length;
      $("cnt-unread-msg").textContent = Array.isArray(s.unreadMessageUsers) ? s.unreadMessageUsers.length : unreadUsers;
    }
  }

  function isEditingUsersTable() {
    const tbody = $("users-tbody");
    const active = document.activeElement;
    return Boolean(tbody && active && tbody.contains(active) && active.matches("input, textarea, select"));
  }

  function captureInlineDrafts() {
    const tbody = $("users-tbody");
    if (!tbody) return;
    tbody.querySelectorAll("tr[data-phone]").forEach((tr) => {
      const phone = tr.getAttribute("data-phone");
      if (!phone) return;
      const amtEl = tr.querySelector(".inline-credit-input");
      const noteEl = tr.querySelector(".inline-note-input");
      state.drafts.set(phone, {
        amount: amtEl ? amtEl.value : "",
        note: noteEl ? noteEl.value : ""
      });
    });
  }

  function renderUsersTableSafely() {
    if (isEditingUsersTable()) return;
    captureInlineDrafts();
    renderUsersTable();
  }

  function renderUsersTable() {
    const tbody = $("users-tbody");
    if (!tbody) return;
    const list = state.users || [];
    if (!list.length) {
      const emptyHtml = `<tr><td colspan="4" class="empty-cell">មិនមានអ្នកប្រើប្រាស់ត្រូវនឹងលក្ខខណ្ឌស្វែងរកទេ។</td></tr>`;
      if (state.lastUsersHtml !== emptyHtml) {
        state.lastUsersHtml = emptyHtml;
        tbody.innerHTML = emptyHtml;
      }
      return;
    }

    const nextHtml = list
      .map((u) => {
        const displayName = u.name || (u.isGuestSession ? "អ្នកទស្សនា (Guest)" : u.phone || "មិនស្គាល់");
        const initial = escapeHtml(Array.from(displayName.trim())[0] || "U");
        const phoneStr = u.phone ? escapeHtml(u.phone) : "";
        const tgUsernameRaw = String(u.telegramUsername || u.telegram || "").trim();
        const tgHandle =
          tgUsernameRaw &&
          !tgUsernameRaw.startsWith("http") &&
          !tgUsernameRaw.startsWith("tg://")
            ? tgUsernameRaw.startsWith("@")
              ? tgUsernameRaw
              : `@${tgUsernameRaw}`
            : tgUsernameRaw;
        const tgHrefRaw =
          String(u.telegramLink || "").trim() ||
          (tgHandle && tgHandle.startsWith("@")
            ? `https://t.me/${tgHandle.replace(/^@+/, "")}`
            : tgUsernameRaw.startsWith("http") || tgUsernameRaw.startsWith("tg://")
              ? tgUsernameRaw
              : "");
        const isSafeTgHref =
          /^https?:\/\/t\.me\//i.test(tgHrefRaw) || /^tg:\/\/user\?id=\d+/i.test(tgHrefRaw);
        const tgLabel = tgHandle || tgHrefRaw;
        const tgVerifiedTag = u.telegramVerified
          ? `<span class="tg-verified-chip" title="បានផ្ទៀងផ្ទាត់ Telegram">✓</span>`
          : "";
        const tgLinkHtml =
          tgHrefRaw && isSafeTgHref
            ? `<a class="user-telegram-link" href="${escapeHtml(tgHrefRaw)}" target="_blank" rel="noopener noreferrer" title="បើក Telegram របស់ ${escapeHtml(displayName)}">✈️ ${escapeHtml(tgLabel)}</a>${tgVerifiedTag}`
            : tgLabel
              ? `<span class="user-telegram-text">✈️ ${escapeHtml(tgLabel)}</span>${tgVerifiedTag}`
              : `<span class="user-telegram-empty">✈️ មិនទាន់ភ្ជាប់ Telegram</span>`;

        const onlineHtml = u.isOnline
          ? `<span class="badge badge-online"><span class="pulse-dot"></span> Online</span>`
          : `<span class="badge badge-offline">Offline</span>`;

        const viewText = u.currentView ? VIEW_LABELS[u.currentView] || u.currentView : "";
        const lastSeenText = formatRelativeTime(u.lastSeenAt);

        const remainCredits = Math.max(0, Number(u.credits) || 0);
        const usedCredits = Math.max(0, Number(u.usedCredits) || 0);
        const totalAllCredits = Math.max(0, Number(u.totalCredits ?? remainCredits + usedCredits) || 0);
        const purchasedEst = Math.max(0, Number(u.purchasedCreditsEstimated) || 0);
        const unpurchased = Math.max(0, Number(u.unpurchasedCredits) || 0);

        const tierBadge = u.isExhausted
          ? `<span class="badge badge-info">⌛ ${escapeHtml(u.tierLabel || "ប្រើអស់ Credit")}</span>`
          : u.isPaid
            ? `<span class="badge badge-paid">${escapeHtml(u.tierLabel || "បានទូទាត់ KHQR")}</span>`
            : remainCredits > 0
              ? `<span class="badge badge-credit">${escapeHtml(u.tierLabel || "មាន Credit")}</span>`
              : `<span class="badge badge-free">${escapeHtml(u.tierLabel || "ប្រើឥតគិតថ្លៃ (Free)")}</span>`;

        const anomalyBadge = u.hasUnpurchasedCredits
          ? `<span class="badge badge-danger" title="Credit សរុប (${totalAllCredits}) លើសពីការទូទាត់ KHQR PAID (${purchasedEst})">⚠️ លើសការទិញ +${unpurchased}</span>`
          : "";

        const workCount = Math.max(0, Number(u.workHistoryCount) || 0);
        const uniquePeopleCount = Math.max(0, Number(u.uniqueCardPeopleCount) || 0);
        const freeDlCount = Math.max(0, Number(u.freeDownloadsByUserCount) || 0);
        const peoplePreview = Array.isArray(u.cardPeoplePreview) ? u.cardPeoplePreview : [];
        const freeMultiBadge = u.isSuspiciousFreeMulti
          ? `<span class="badge badge-warn-free-multi" title="មិនទាន់ទិញ Order PAID / មិនធ្លាប់កាត់ Credit ប៉ុន្តែមាន ${workCount} កាត (${uniquePeopleCount} ឈ្មោះ) និងទាញយក Free ${freeDlCount} ដង (ជាប់ Watermark)">⚠️ អត់ទិញ • ធ្វើ ${workCount} កាត${uniquePeopleCount > 0 ? ` (${uniquePeopleCount} នាក់)` : ""}</span>`
          : "";

        let grantBoxHtml = "";
        const targetIdEsc = escapeHtml(u.id);
        const unreadMsgCount = Math.max(0, Number(u.unreadUserMessagesCount || 0));
        const totalMsgCount = Math.max(0, Number(u.totalMessagesCount || 0));
        const chatBtnLabel = unreadMsgCount > 0 ? `💬 សារថ្មី (${unreadMsgCount})` : "💬 ផ្ញើសារ";
        const chatBtnCls = unreadMsgCount > 0 ? "preset-btn is-chat has-unread" : "preset-btn is-chat";

        if (u.phone) {
          const draft = state.drafts.get(u.phone) || { amount: "", note: "" };
          const clearDisabled = remainCredits <= 0 ? ' disabled title="គ្មាន Credit នៅសល់សម្រាប់លុបទេ"' : ' title="លុប Credit នៅសល់ទៅ 0"';
          grantBoxHtml = `
            <div class="direct-credit-box">
              <div class="direct-presets">
                <button type="button" class="preset-btn is-test-login" data-impersonate-phone="${phoneStr}" title="ចូលតេស្តក្នុងគណនីនេះដោយផ្ទាល់នៅផ្ទាំងមេ (មិនបាច់ប្រើ Password)">🔑 ចូលតេស្ត</button>
                <button type="button" class="${chatBtnCls}" data-chat-btn-target="${targetIdEsc}" title="ផ្ញើសារទៅអេក្រង់អតិថិជន">${chatBtnLabel}</button>
                <button type="button" class="preset-btn is-warn" data-clear-credit-phone="${phoneStr}"${clearDisabled}>🗑️ លុប Credit</button>
                <button type="button" class="preset-btn is-danger" data-delete-account-id="${targetIdEsc}" title="លុបគណនីនេះចេញពីប្រព័ន្ធ">🗑️ លុប Account</button>
              </div>
              <div class="direct-input-row">
                <input type="number" class="form-control inline-credit-input" value="${escapeHtml(draft.amount)}" placeholder="ចំនួន..." min="-1000" max="10000" step="1" aria-label="ចំនួន Credit សម្រាប់ ${phoneStr}" />
                <input type="text" class="form-control inline-note-input" value="${escapeHtml(draft.note)}" placeholder="ចំណាំ..." aria-label="ចំណាំសម្រាប់ ${phoneStr}" />
                <button type="button" class="btn btn-gold btn-xs inline-grant-btn" data-phone="${phoneStr}">ផ្ដល់</button>
              </div>
            </div>
          `;
        } else {
          grantBoxHtml = `
            <div class="direct-credit-box">
              <span class="muted">ភ្ញៀវ (មិនទាន់ចុះឈ្មោះលេខទូរស័ព្ទ)</span>
              <div class="direct-presets">
                <button type="button" class="${chatBtnCls}" data-chat-btn-target="${targetIdEsc}" title="ផ្ញើសារទៅអេក្រង់ភ្ញៀវនេះ">${chatBtnLabel}</button>
                <button type="button" class="preset-btn is-danger" data-delete-account-id="${targetIdEsc}" title="លុប Session ភ្ញៀវនេះ">🗑️ លុប Account</button>
              </div>
            </div>
          `;
        }

        const chatHintHtml =
          unreadMsgCount > 0
            ? `<div class="user-chat-unread-pill">💬 សារថ្មី ${unreadMsgCount}${u.lastMessagePreview ? ` • "${escapeHtml(u.lastMessagePreview.slice(0, 32))}"` : ""}</div>`
            : totalMsgCount > 0 && u.lastMessagePreview
              ? `<div class="user-chat-hint">💬 ${escapeHtml(u.lastMessagePreview.slice(0, 36))}</div>`
              : `<div class="user-chat-hint">💬 ចុចលើឈ្មោះដើម្បីផ្ញើសារ</div>`;

        return `
          <tr data-phone="${phoneStr}" data-target-key="${targetIdEsc}">
            <td class="td-user" data-label="ឈ្មោះ &amp; គណនី">
              <div class="user-cell user-cell-clickable" data-chat-target="${targetIdEsc}" role="button" tabindex="0"
                title="ចុចលើគណនីនេះ ដើម្បីផ្ញើសារទៅអេក្រង់របស់ ${escapeHtml(displayName)}">
                <div class="user-avatar ${u.isOnline ? "is-online" : ""}">${initial}</div>
                <div class="user-cell-body">
                  <div class="user-name">${escapeHtml(displayName)}</div>
                  <div class="user-meta user-meta-stacked">
                    <div class="user-phone-row">${phoneStr ? `📞 ${phoneStr}` : "👤 Guest Session"}</div>
                    <div class="user-telegram-row">${tgLinkHtml}</div>
                  </div>
                  ${chatHintHtml}
                </div>
              </div>
            </td>
            <td class="td-status" data-label="ទម្រង់ Online &amp; សកម្មភាព">
              ${onlineHtml}
              ${viewText ? `<div class="view-chip">📍 ${escapeHtml(viewText)}</div>` : ""}
              <div class="view-chip">🕒 ${escapeHtml(lastSeenText)}</div>
            </td>
            <td class="td-credit" data-label="Credit &amp; ប្រភេទប្រើប្រាស់">
              <div class="credit-summary-grid">
                <span class="credit-stat-chip is-remain">💎 នៅសល់ <strong>${remainCredits.toLocaleString()}</strong></span>
                <span class="credit-stat-chip is-used">📤 ធ្លាប់ប្រើ <strong>${usedCredits.toLocaleString()}</strong></span>
                <span class="credit-stat-chip is-total">Σ សរុប <strong>${totalAllCredits.toLocaleString()}</strong></span>
              </div>
              <div style="margin-top:5px; display:flex; flex-wrap:wrap; gap:4px; align-items:center;">${tierBadge}${anomalyBadge}${freeMultiBadge}</div>
              <div class="view-chip">📦 ${Number(u.paidOrdersCount || 0)}/${Number(u.totalOrders || 0)} Order បានបង់ (ទិញ ~${purchasedEst} Credit)</div>
              ${peoplePreview.length ? `<div class="view-chip">👤 កាតធ្វើឱ្យ៖ ${escapeHtml(peoplePreview.slice(0, 3).join(" • "))}${peoplePreview.length > 3 ? ` +${peoplePreview.length - 3}` : ""}</div>` : ""}
              ${freeDlCount > 0 ? `<div class="view-chip">⬇️ ទាញយក Free៖ ${freeDlCount} ដង (មាន Watermark)</div>` : ""}
              ${u.lastNote ? `<div class="row-note">📝 ${escapeHtml(u.lastNote)}</div>` : ""}
              ${phoneStr ? `<div style="margin-top:5px; display:flex; flex-wrap:wrap; gap:5px;"><button type="button" class="btn btn-outline btn-xs open-credit-ledger-btn" data-ledger-phone="${phoneStr}">📜 ប្រវត្តិ Credit (${totalAllCredits})</button><button type="button" class="btn btn-outline btn-xs open-work-history-btn" data-work-history-phone="${phoneStr}">🎨 ប្រវត្តិកាត (${workCount}${uniquePeopleCount > 1 ? ` • ${uniquePeopleCount} នាក់` : ""})</button></div>` : ""}
            </td>
            <td class="td-actions" data-label="ប្រអប់ផ្ដល់ Credit ដោយផ្ទាល់">${grantBoxHtml}</td>
          </tr>
        `;
      })
      .join("");
    if (state.lastUsersHtml !== nextHtml) {
      state.lastUsersHtml = nextHtml;
      tbody.innerHTML = nextHtml;
    }
  }

  function renderWebhookMonitor() {
    const info = state.webhookMeta;
    if (!info) return;
    const wh = info.webhookInfo || {};
    const bot = info.bot || null;

    $("wh-bot-configured").innerHTML = info.botConfigured
      ? `<span class="badge badge-paid">✅ បានភ្ជាប់ Token</span>`
      : `<span class="badge badge-danger">❌ មិនទាន់កំណត់ Token</span>`;

    $("wh-bot-identity").textContent = bot
      ? `${bot.first_name || "Bot"} (@${bot.username || "-"}) • ID: ${bot.id}`
      : "-";

    const chatPart = info.chatIdConfigured ? "✅ Chat ID រួចរាល់" : "⚠️ គ្មាន Chat ID";
    const secPart = info.webhookSecretConfigured ? "🔐 Secret On" : "🔓 Secret Off";
    $("wh-chat-secret").textContent = `${chatPart} • ${secPart}`;

    if (info.telegramError) {
      $("wh-active-url").innerHTML = `<span class="badge badge-danger">មានបញ្ហាតភ្ជាប់</span>`;
      $("stat-webhook-status").textContent = "⚠️ ភ្ជាប់ Telegram មានបញ្ហា";
      $("stat-webhook-sub").textContent = info.telegramError;
    } else if (wh.url) {
      $("wh-active-url").innerHTML = `<span class="badge badge-online">✅ Active</span> ${escapeHtml(wh.url)}`;
      $("stat-webhook-status").textContent = "🟢 ភ្ជាប់ Webhook រួច";
      $("stat-webhook-sub").textContent = wh.url;
    } else {
      $("wh-active-url").innerHTML = `<span class="badge badge-offline">មិនទាន់កំណត់ URL</span>`;
      $("stat-webhook-status").textContent = info.botConfigured ? "🟡 Bot សកម្ម (គ្មាន Webhook)" : "🔴 មិនទាន់ភ្ជាប់";
      $("stat-webhook-sub").textContent = info.botConfigured ? "អាចកំណត់ HTTPS Webhook ខាងក្រោម" : "សូមដាក់ TELEGRAM_BOT_TOKEN";
    }

    $("wh-pending-conn").textContent =
      wh.url !== undefined
        ? `${Number(wh.pending_update_count || 0)} pending • max ${Number(wh.max_connections || 40)}`
        : "-";

    $("wh-ip-cert").textContent =
      wh.ip_address || wh.has_custom_certificate !== undefined
        ? `${wh.ip_address || "-"} • Custom Cert: ${wh.has_custom_certificate ? "Yes" : "No"}`
        : "-";

    if (wh.last_error_message) {
      $("wh-last-error").innerHTML = `<span class="badge badge-danger">⚠️ ${escapeHtml(wh.last_error_message)}</span> <small class="muted">(${escapeHtml(formatUnixTime(wh.last_error_date))})</small>`;
    } else if (info.botConfigured && !info.telegramError) {
      $("wh-last-error").innerHTML = `<span class="badge badge-paid">✅ គ្មាន Error</span>`;
    } else {
      $("wh-last-error").textContent = "-";
    }

    const alertBox = $("wh-api-alert");
    if (info.telegramError) {
      alertBox.textContent = `⚠️ ${info.telegramError}`;
      alertBox.classList.remove("hidden");
    } else {
      alertBox.classList.add("hidden");
    }

    const recBtn = $("btn-fill-recommended-wh");
    if (info.recommendedWebhookUrl && /^https:\/\//i.test(info.recommendedWebhookUrl)) {
      recBtn.classList.remove("hidden");
      recBtn.dataset.url = info.recommendedWebhookUrl;
    } else {
      recBtn.classList.add("hidden");
    }

    if (!$("wh-set-url-input").value && wh.url) {
      $("wh-set-url-input").value = wh.url;
    }
  }

  function renderWebhookLogs() {
    const tbody = $("webhook-logs-tbody");
    if (!tbody) return;
    const logs = state.webhookLogs || [];
    if (!logs.length) {
      const emptyHtml = `<tr><td colspan="5" class="empty-cell">មិនទាន់មានកំណត់ត្រា Webhook នៅឡើយទេ។</td></tr>`;
      if (state.lastWebhookLogsHtml !== emptyHtml) {
        state.lastWebhookLogsHtml = emptyHtml;
        tbody.innerHTML = emptyHtml;
      }
      return;
    }
    const nextHtml = logs
      .map((log) => {
        const dirBadge =
          log.direction === "incoming"
            ? `<span class="badge badge-info">⬇️ Incoming</span>`
            : `<span class="badge badge-credit">⬆️ Outgoing</span>`;
        const statusBadge = log.ok
          ? `<span class="badge badge-paid">${escapeHtml(log.status || "OK")}</span>`
          : `<span class="badge badge-danger">${escapeHtml(log.status || "ERR")}</span>`;
        return `
          <tr>
            <td data-label="ពេលវេលា">${escapeHtml(formatRelativeTime(log.timestamp))}</td>
            <td data-label="ទិសដៅ">${dirBadge}</td>
            <td class="td-stack mono-wrap" data-label="ផ្លូវ (Route)">${escapeHtml(log.route || "-")}</td>
            <td data-label="ស្ថានភាព">${statusBadge}</td>
            <td class="td-stack mono-wrap" data-label="ព័ត៌មានលម្អិត">${escapeHtml(log.detail || "-")}</td>
          </tr>
        `;
      })
      .join("");
    if (state.lastWebhookLogsHtml !== nextHtml) {
      state.lastWebhookLogsHtml = nextHtml;
      tbody.innerHTML = nextHtml;
    }
  }

  function renderChatNotifications() {
    const banner = $("chat-alert-banner");
    const titleEl = $("chat-alert-title");
    const descEl = $("chat-alert-desc");
    const unreadUsers = Array.isArray(state.stats?.unreadMessageUsers)
      ? state.stats.unreadMessageUsers
      : [];
    const candidate = unreadUsers[0] || null;
    state.latestUnreadChatTargetKey = candidate ? String(candidate.targetKey || "") : "";
    const totalUnread = Number(state.stats?.unreadUserMessagesCount || 0);
    const isDismissed = Boolean(candidate && state.dismissedChatAlertKey === candidate.targetKey);
    const show = Boolean(candidate && totalUnread > 0 && !isDismissed);

    if (banner) {
      banner.classList.toggle("hidden", !show);
    }
    if (show && candidate) {
      const phonePart = candidate.phone ? ` (${candidate.phone})` : "";
      const timePart = candidate.lastMessageAt ? ` • ${formatRelativeTime(candidate.lastMessageAt)}` : "";
      if (titleEl) {
        titleEl.textContent = `💬 មានសារតបថ្មីពីអតិថិជន (${totalUnread} សារមិនទាន់អាន)`;
      }
      if (descEl) {
        descEl.textContent = `${candidate.name}${phonePart}${timePart}៖ "${candidate.lastMessagePreview || ""}" — ចុចដើម្បីបើកឆាតតប!`;
      }
    }
  }

  function renderReceiptNotifications() {
    const orders = state.recentOrders || [];
    const pendingReceipts = orders.filter(
      (o) =>
        o &&
        o.hasReceiptSlip &&
        o.paymentStatus !== "PAID" &&
        o.paymentStatus !== "REJECTED"
    );
    const pendingPaymentOrders = orders.filter(
      (o) =>
        o &&
        o.paymentStatus !== "PAID" &&
        o.paymentStatus !== "REJECTED" &&
        (o.gateMode === "payment" || o.hasReceiptSlip)
    );
    const latestSessionOrder = state.latestAlertOrderId
      ? orders.find(
          (o) =>
            o &&
            String(o.orderId) === state.latestAlertOrderId &&
            o.paymentStatus !== "PAID" &&
            o.paymentStatus !== "REJECTED"
        ) || null
      : null;

    const latestPendingWithPhone =
      pendingPaymentOrders.find((o) => Boolean(resolveOrderContext(o).phone)) ||
      pendingPaymentOrders[0] ||
      null;

    const alertCandidate = pendingReceipts[0] || latestSessionOrder || latestPendingWithPhone || null;
    const latestReceipt = pendingReceipts[0] || orders.find((o) => o && o.hasReceiptSlip) || null;
    state.latestPendingReceiptOrderId = latestReceipt ? String(latestReceipt.orderId) : "";
    state.latestAlertOrderId = alertCandidate ? String(alertCandidate.orderId) : "";

    const badgeCount = Number(
      state.stats?.pendingReceiptCount > 0
        ? state.stats.pendingReceiptCount
        : Math.max(pendingReceipts.length, pendingPaymentOrders.length, latestSessionOrder ? 1 : 0)
    );

    const tabBadge = $("tab-orders-receipt-badge");
    if (tabBadge) {
      tabBadge.textContent = String(badgeCount);
      tabBadge.classList.toggle("hidden", badgeCount <= 0);
    }

    const banner = $("receipt-alert-banner");
    const titleEl = $("receipt-alert-title");
    const descEl = $("receipt-alert-desc");
    const viewReceiptBtn = $("btn-open-latest-receipt");
    const isDismissed =
      Boolean(alertCandidate) && state.dismissedAlertOrderId === String(alertCandidate.orderId);
    const showBanner = Boolean(alertCandidate && !isDismissed);

    if (banner) {
      banner.classList.toggle("hidden", !showBanner);
    }
    if (showBanner && alertCandidate) {
      const ctx = resolveOrderContext(alertCandidate);
      const who = ctx.payerAccountName || (ctx.name !== "-" ? ctx.name : alertCandidate.orderId);
      const phonePart = ctx.phone ? ` • 📞 ${ctx.phone}` : "";
      const creditPart = ctx.currentCredits !== null ? ` • 💎 ${ctx.currentCredits} Credit` : "";
      const timePart =
        alertCandidate.receiptSubmittedAt || alertCandidate.updatedAt || alertCandidate.createdAt
          ? formatRelativeTime(
              alertCandidate.receiptSubmittedAt || alertCandidate.updatedAt || alertCandidate.createdAt
            )
          : "ថ្មីៗនេះ";

      if (titleEl) {
        if (pendingReceipts.length > 0) {
          titleEl.textContent = `📥 មានវិក្កយបត្រ KHQR ថ្មីចំនួន ${pendingReceipts.length} — ចុចដើម្បីផ្ដល់ Credit ភ្លាម!`;
        } else if (latestSessionOrder) {
          titleEl.textContent = `🃏 មានគេផ្ញើកាត / ការបញ្ជាទិញថ្មីចូល! — ចុចដើម្បីផ្ដល់ Credit ភ្លាម!`;
        } else {
          titleEl.textContent = `🔔 មានការបញ្ជាទិញរង់ចាំផ្ទៀងផ្ទាត់ (${pendingPaymentOrders.length}) — ចុចដើម្បីផ្ដល់ Credit!`;
        }
      }
      if (descEl) {
        descEl.textContent = `${who}${phonePart}${creditPart} • ${alertCandidate.orderId} (${timePart}) — ចុចលើផ្ទាំងនេះ ឬ «⚡ ផ្ដល់ Credit ភ្លាម»`;
      }
      if (viewReceiptBtn) {
        viewReceiptBtn.classList.toggle("hidden", !ctx.hasReceipt);
      }
    }
  }

  function renderOrdersTable() {
    const tbody = $("orders-tbody");
    if (!tbody) return;
    const orders = state.recentOrders || [];
    if (!orders.length) {
      const emptyHtml = `<tr><td colspan="5" class="empty-cell">មិនទាន់មានការបញ្ជាទិញនៅឡើយទេ។</td></tr>`;
      if (state.lastOrdersHtml !== emptyHtml) {
        state.lastOrdersHtml = emptyHtml;
        tbody.innerHTML = emptyHtml;
      }
      return;
    }
    const nextHtml = orders
      .map((ord) => {
        const ctx = resolveOrderContext(ord);
        const st = ctx.paymentStatus;
        const badgeCls =
          st === "PAID"
            ? "badge-paid"
            : st === "REJECTED"
              ? "badge-danger"
              : st === "MEMBER_REGISTERED"
                ? "badge-info"
                : "badge-free";
        const amountStr = ord.payment
          ? `$${Number(ord.payment.amountUsd || 0).toFixed(2)} (${Number(ord.payment.amountKhr || 0).toLocaleString()}៛)`
          : "-";
        const custName = ctx.name;
        const custPhone = ctx.phone || "-";
        const oid = escapeHtml(ord.orderId);
        const canConfirm = ord.gateMode === "payment" && st !== "PAID";
        const hasReceipt = ctx.hasReceipt;
        const receiptAcct = ctx.payerAccountName;
        const creditChipHtml =
          ctx.currentCredits !== null
            ? `<div class="view-chip"><span class="credit-balance-pill">💎 ${ctx.currentCredits} Credit</span></div>`
            : "";
        const cardChipHtml = ctx.cardSummary
          ? `<div class="view-chip">🃏 ${escapeHtml(ctx.cardSummary)}</div>`
          : "";
        const receiptMetaHtml = hasReceipt
          ? `<div class="view-chip"><span class="badge badge-receipt">📥 មានវិក្កយបត្រចូល</span></div>
             <div class="view-chip">🧾 ${escapeHtml(receiptAcct || custName)}${ord.receiptSubmittedAt ? ` • ${escapeHtml(formatRelativeTime(ord.receiptSubmittedAt))}` : ""}</div>`
          : "";

        const alreadyCreditedHtml = ord.creditGranted
          ? `<div class="view-chip"><span class="badge badge-paid">✓ បានផ្ដល់ +${Number(ord.creditGrantedAmount || 0)} Credit រួច${ord.creditGrantedToPhone ? ` (${escapeHtml(ord.creditGrantedToPhone)})` : ""}</span></div>`
          : "";

        const actionBtns = [
          `<button type="button" class="btn ${ord.creditGranted ? "btn-outline" : "btn-gold"} btn-xs order-credit-btn" data-order-id="${oid}">${ord.creditGranted ? "✓ ផ្ដល់រួច / កែ" : "⚡ ផ្ដល់ Credit"}</button>`
        ];
        if (hasReceipt) {
          actionBtns.push(
            `<button type="button" class="btn btn-outline btn-xs order-view-receipt-btn" data-order-id="${oid}">🖼️ Load វិក្កយបត្រ</button>`
          );
        }
        if (canConfirm) {
          actionBtns.push(
            `<button type="button" class="btn btn-success-soft btn-xs order-confirm-btn" data-order-id="${oid}" data-status="PAID">✅ អនុម័ត</button>`
          );
          actionBtns.push(
            `<button type="button" class="btn btn-danger-soft btn-xs order-confirm-btn" data-order-id="${oid}" data-status="REJECTED">❌ បដិសេធ</button>`
          );
        }

        return `
          <tr class="order-clickable-row${hasReceipt && canConfirm ? " order-row-has-receipt" : ""}" data-order-id="${oid}" title="ចុចដើម្បីផ្ដល់ Credit ជូនអតិថិជននេះ">
            <td class="td-stack mono-wrap" data-label="លេខកូដ Order">${oid}<div class="view-chip">${escapeHtml(formatRelativeTime(ord.updatedAt || ord.createdAt))}</div></td>
            <td data-label="អតិថិជន"><strong>${escapeHtml(custName)}</strong><div class="view-chip">📞 ${escapeHtml(custPhone)}</div>${creditChipHtml}${cardChipHtml}</td>
            <td data-label="គម្រោង / ទឹកប្រាក់">${escapeHtml(ord.payment?.planName || ord.gateMode || "-")}<div class="view-chip">${escapeHtml(amountStr)}</div></td>
            <td class="td-stack" data-label="ស្ថានភាព &amp; វិក្កយបត្រ"><span class="badge ${badgeCls}">${escapeHtml(st)}</span>${alreadyCreditedHtml}${receiptMetaHtml}</td>
            <td class="td-stack" data-label="សកម្មភាព">
              <div class="btn-row order-action-row">${actionBtns.join("")}</div>
            </td>
          </tr>
        `;
      })
      .join("");
    if (state.lastOrdersHtml !== nextHtml) {
      state.lastOrdersHtml = nextHtml;
      tbody.innerHTML = nextHtml;
    }
  }

  function closeOrderCreditModal() {
    state.activeCreditOrderId = "";
    $("order-credit-modal")?.classList.add("hidden");
  }

  function openOrderCreditModal(orderId) {
    const cleanId = String(orderId || "").trim();
    const ord =
      (state.recentOrders || []).find((o) => o && String(o.orderId) === cleanId) ||
      (cleanId ? { orderId: cleanId } : null);
    if (!ord) return;

    const modal = $("order-credit-modal");
    if (!modal) return;
    const ctx = resolveOrderContext(ord);
    state.activeCreditOrderId = cleanId;

    const summaryEl = $("order-credit-summary");
    if (summaryEl) {
      summaryEl.innerHTML = `
        <div><span>លេខកូដ Order</span><strong class="mono-wrap">${escapeHtml(ord.orderId)}</strong></div>
        <div><span>អតិថិជន / ទូរស័ព្ទ</span><strong>${escapeHtml(ctx.name)} (${escapeHtml(ctx.phone || "មិនទាន់មានលេខ")})</strong></div>
        <div><span>គម្រោង / ទឹកប្រាក់</span><strong>${escapeHtml(ctx.planSummary)}</strong></div>
        <div><span>ស្ថានភាព / កាត</span><strong>${escapeHtml(ctx.paymentStatus)}${ctx.cardSummary ? ` • ${escapeHtml(ctx.cardSummary)}` : ""}</strong></div>
      `;
    }

    const receiptBar = $("order-credit-receipt-bar");
    const viewRcBtn = $("btn-order-credit-view-receipt");
    if (receiptBar) receiptBar.classList.toggle("hidden", !ctx.hasReceipt);
    if (viewRcBtn) viewRcBtn.dataset.orderId = ord.orderId;

    const phoneInput = $("order-credit-phone");
    const modeSelect = $("order-credit-mode");
    const amountInput = $("order-credit-amount");
    const noteInput = $("order-credit-note");
    const alsoPaidCheck = $("order-credit-also-paid");
    const pillEl = $("order-credit-balance-pill");

    if (phoneInput) phoneInput.value = ctx.phone;
    if (modeSelect) modeSelect.value = "delta";
    if (amountInput) amountInput.value = String(ctx.suggestedCredits || 1);
    if (noteInput) noteInput.value = `ផ្ដល់ Credit ពី Order ${ord.orderId}`;
    if (alsoPaidCheck) {
      alsoPaidCheck.checked = Boolean(ord.gateMode === "payment" && ctx.canMarkPaid);
      alsoPaidCheck.disabled = !ctx.canMarkPaid;
    }

    updateCreditBalancePill(pillEl, ctx.phone);
    renderQuickUserPickerChips($("order-credit-user-chips"), phoneInput, pillEl, ctx.phone);

    modal.classList.remove("hidden");
    setTimeout(() => {
      if (phoneInput && !ctx.phone) phoneInput.focus();
      else amountInput?.focus();
    }, 30);
  }

  function hydrateReceiptInlineCreditBox(combinedOrd) {
    const box = $("receipt-modal-credit-box");
    if (!box) return;
    const ctx = resolveOrderContext(combinedOrd);
    const phoneInput = $("receipt-credit-phone");
    const amountInput = $("receipt-credit-amount");
    const noteInput = $("receipt-credit-note");
    const alsoPaidCheck = $("receipt-credit-also-paid");
    const pillEl = $("receipt-credit-balance-pill");

    if (phoneInput) phoneInput.value = ctx.phone;
    if (amountInput) amountInput.value = String(ctx.suggestedCredits || 1);
    if (noteInput) noteInput.value = `ផ្ដល់ Credit ពីវិក្កយបត្រ ${ctx.orderId}`;
    if (alsoPaidCheck) {
      alsoPaidCheck.checked = ctx.canMarkPaid;
      alsoPaidCheck.disabled = !ctx.canMarkPaid;
    }
    updateCreditBalancePill(pillEl, ctx.phone);
    renderQuickUserPickerChips($("receipt-credit-user-chips"), phoneInput, pillEl, ctx.phone);
    box.classList.remove("hidden");
  }

  function closeReceiptModal() {
    state.activeReceiptOrderId = "";
    $("receipt-modal")?.classList.add("hidden");
  }

  async function openOrderReceiptModal(orderId) {
    const cleanId = String(orderId || "").trim();
    if (!cleanId) return;
    const modal = $("receipt-modal");
    const statusEl = $("receipt-modal-status");
    const metaEl = $("receipt-modal-meta");
    const imgWrap = $("receipt-modal-img-wrap");
    const imgEl = $("receipt-modal-img");
    const creditBox = $("receipt-modal-credit-box");
    const dlBtn = $("btn-receipt-download");
    const approveBtn = $("btn-receipt-approve");
    const rejectBtn = $("btn-receipt-reject");
    if (!modal) return;

    state.activeReceiptOrderId = cleanId;
    modal.classList.remove("hidden");
    if (statusEl) {
      statusEl.textContent = "⏳ កំពុង Load រូបភាពវិក្កយបត្រពីមូលដ្ឋានទិន្នន័យ...";
      statusEl.className = "muted";
      statusEl.classList.remove("hidden");
    }
    metaEl?.classList.add("hidden");
    imgWrap?.classList.add("hidden");
    creditBox?.classList.add("hidden");
    dlBtn?.classList.add("hidden");
    approveBtn?.classList.add("hidden");
    rejectBtn?.classList.add("hidden");
    if (imgEl) imgEl.removeAttribute("src");

    try {
      const res = await apiRequest(`/api/admin/orders/receipt?orderId=${encodeURIComponent(cleanId)}`);
      if (state.activeReceiptOrderId !== cleanId) return;

      const cachedOrd = (state.recentOrders || []).find((o) => o && String(o.orderId) === cleanId) || {};
      const combinedOrd = { ...cachedOrd, ...res };
      const ctx = resolveOrderContext(combinedOrd);

      const st = res.paymentStatus || "PENDING_VERIFICATION";
      const amountStr = res.payment
        ? `$${Number(res.payment.amountUsd || 0).toFixed(2)} (${Number(res.payment.amountKhr || 0).toLocaleString()}៛)`
        : "-";
      const custPhone = ctx.phone || "-";
      const acctName = res.receiptAccountName || res.customer?.payerAccountName || res.customer?.name || "-";
      const submittedTime = res.receiptSubmittedAt ? new Date(res.receiptSubmittedAt).toLocaleString() : "-";

      if (metaEl) {
        metaEl.innerHTML = `
          <div><span>លេខកូដ Order</span><strong class="mono-wrap">${escapeHtml(res.orderId)}</strong></div>
          <div><span>ឈ្មោះ Account ផ្ទេរ</span><strong>${escapeHtml(acctName)}</strong></div>
          <div><span>គណនី / ទូរស័ព្ទ</span><strong>${escapeHtml(res.customer?.name || "-")} (${escapeHtml(custPhone)})</strong></div>
          <div><span>កញ្ចប់ / ទឹកប្រាក់</span><strong>${escapeHtml(res.payment?.planName || "-")} • ${escapeHtml(amountStr)}</strong></div>
          <div><span>ម៉ោងផ្ញើវិក្កយបត្រ</span><strong>${escapeHtml(submittedTime)}</strong></div>
          <div><span>ស្ថានភាព</span><strong>${escapeHtml(st)}</strong></div>
        `;
        metaEl.classList.remove("hidden");
      }

      if (imgEl && res.receiptImageDataUrl) {
        imgEl.src = res.receiptImageDataUrl;
        imgWrap?.classList.remove("hidden");
        if (dlBtn) {
          dlBtn.href = res.receiptImageDataUrl;
          dlBtn.download = res.receiptFilename || `${res.orderId}-receipt.jpg`;
          dlBtn.classList.remove("hidden");
        }
        if (statusEl) statusEl.classList.add("hidden");
      } else if (statusEl) {
        statusEl.textContent = "⚠️ មិនមានទិន្នន័យរូបភាពវិក្កយបត្រសម្រាប់ Order នេះទេ។";
      }

      hydrateReceiptInlineCreditBox(combinedOrd);

      if (st !== "PAID") {
        if (approveBtn) {
          approveBtn.dataset.orderId = res.orderId;
          approveBtn.classList.remove("hidden");
        }
        if (rejectBtn) {
          rejectBtn.dataset.orderId = res.orderId;
          rejectBtn.classList.remove("hidden");
        }
      }
    } catch (err) {
      if (err.status === 401) {
        closeReceiptModal();
        return;
      }
      if (statusEl) {
        statusEl.textContent = `❌ មិនអាច Load វិក្កយបត្របានទេ៖ ${err.message}`;
        statusEl.className = "form-error";
        statusEl.classList.remove("hidden");
      }
    }
  }

  async function confirmKhqrOrderStatus(orderId, status, triggerBtn = null, opts = {}) {
    if (!orderId) return false;
    const cleanStatus = status === "REJECTED" ? "REJECTED" : "PAID";
    if (!opts.skipConfirm) {
      const ok = await askConfirm(
        cleanStatus === "PAID" ? "អនុម័តការទូទាត់ KHQR?" : "បដិសេធការទូទាត់ KHQR?",
        `តើអ្នកចង់កំណត់ស្ថានភាពសម្រាប់ ${orderId} ទៅជា ${cleanStatus} មែនទេ?`
      );
      if (!ok) return false;
    }
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      await apiRequest("/api/khqr/confirm", {
        method: "POST",
        body: { orderId, status: cleanStatus }
      });
      if (!opts.silentToast) {
        showToast(`✅ បានកំណត់ ${orderId} -> ${cleanStatus}`, "success");
      }
      if (!opts.skipReload) {
        await loadOverview({ silent: true });
      }
      return true;
    } catch (err) {
      if (err.status !== 401) showToast(`❌ បរាជ័យ៖ ${err.message}`, "error");
      return false;
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  function hydrateSettingsForm() {
    const s = state.settings;
    if (!s) return;

    const whForm = $("telegram-config-form");
    const whEditing = Boolean(whForm && document.activeElement && whForm.contains(document.activeElement));
    if (!whEditing) {
      if ($("wh-cfg-chat-id")) $("wh-cfg-chat-id").value = s.telegramChatId || "";
      if ($("wh-cfg-public-base")) $("wh-cfg-public-base").value = s.publicBaseUrl || "";
      if ($("wh-cfg-webhook-url")) $("wh-cfg-webhook-url").value = s.webhookUrl || "";
      if ($("wh-cfg-webhook-format")) {
        $("wh-cfg-webhook-format").value = s.webhookFormat === "multipart" ? "multipart" : "json";
      }
      if ($("wh-cfg-free-tg")) $("wh-cfg-free-tg").checked = s.freeTelegramDispatch !== false;
    }

    const tokenBadge = $("wh-cfg-token-badge");
    const tokenHint = $("wh-cfg-token-hint");
    if (tokenBadge) {
      tokenBadge.className = s.telegramBotTokenConfigured ? "badge badge-paid" : "badge badge-danger";
      tokenBadge.textContent = s.telegramBotTokenConfigured
        ? `✅ Token: ${s.telegramBotTokenMasked || "Configured"}`
        : "⚠️ មិនទាន់កំណត់ Bot Token";
    }
    if (tokenHint) {
      tokenHint.textContent = s.telegramBotTokenConfigured
        ? `ស្ថានភាព Token៖ កំពុងប្រើ (${s.telegramBotTokenMasked || "Configured"}) • Secret៖ ${s.telegramWebhookSecretConfigured ? "On" : "Off"}`
        : "ស្ថានភាព Token៖ មិនទាន់មាន Token ក្នុង .env ឬ Admin Config ទេ។";
    }

    // Do not overwrite fields if the user is actively editing the settings form
    const form = $("settings-form");
    if (!form || !document.activeElement || !form.contains(document.activeElement)) {
      if ($("set-bakong-id")) $("set-bakong-id").value = s.bakongId || "";
      if ($("set-merchant-name")) $("set-merchant-name").value = s.merchantName || "";
      if ($("set-credit-cost")) $("set-credit-cost").value = Number(s.defaultCreditCost || 1);
      if ($("set-announcement")) $("set-announcement").value = s.announcementKm || "";
      if ($("set-req-credit")) $("set-req-credit").checked = s.requireDownloadCredit !== false;
      if ($("set-maintenance")) $("set-maintenance").checked = Boolean(s.maintenanceMode);
    }

    if ($("wh-check-url-input") && !$("wh-check-url-input").value && s.webhookUrl) {
      $("wh-check-url-input").value = s.webhookUrl;
    }

    const pwStatusText = $("admin-password-status-text");
    if (pwStatusText) {
      pwStatusText.textContent = s.customAdminPasswordConfigured
        ? `បានកំណត់លេខសម្ងាត់ផ្ទាល់ខ្លួនរួចរាល់${s.adminPasswordUpdatedAt ? ` (ធ្វើបច្ចុប្បន្នភាព ${formatRelativeTime(s.adminPasswordUpdatedAt)})` : ""} — ចុច «ប្តូរលេខសម្ងាត់ Admin» ដើម្បីផ្លាស់ប្តូរ។`
        : "កំពុងប្រើលេខសម្ងាត់លំនាំដើម — ចុច «ប្តូរលេខសម្ងាត់ Admin» ដើម្បីកំណត់លេខសម្ងាត់ផ្ទាល់ខ្លួន។";
    }
  }

  function buildGrantConfirmDetails({ phone, delta, absoluteCredits, orderId = "", targetOrder = null, suggestedCredits = null }) {
    const cleanPhone = normalizePhoneKey(phone);
    const user = findUserByPhoneOrAccount(cleanPhone);
    const name = user?.name || cleanPhone;
    const curRemain = Math.max(0, Number(user?.credits) || 0);
    const curUsed = Math.max(0, Number(user?.usedCredits) || 0);
    const paidOrders = Number(user?.paidOrdersCount || 0);
    const purchasedEst = Number(user?.purchasedCreditsEstimated || 0);
    const isAbs = absoluteCredits !== undefined;
    const nextBalance = isAbs
      ? Math.max(0, Math.round(Number(absoluteCredits) || 0))
      : Math.max(0, Math.round(curRemain + (Number(delta) || 0)));
    const changeDelta = nextBalance - curRemain;

    const lines = [
      `គណនី៖ ${name} (${cleanPhone})`,
      `សមតុល្យបច្ចុប្បន្ន៖ នៅសល់ ${curRemain} • ធ្លាប់ប្រើ ${curUsed} • សរុប ${curRemain + curUsed}`,
      `ប្រវត្តិទូទាត់ KHQR PAID៖ ${paidOrders} Order (~${purchasedEst} Credit)`,
      `សកម្មភាព៖ ${isAbs ? `កំណត់សល់ថ្មី = ${nextBalance}` : `${changeDelta >= 0 ? `+${changeDelta}` : changeDelta} Credit`} -> សល់ថ្មី ${nextBalance} Credit`
    ];

    const warnings = [];
    if (changeDelta > 0 && paidOrders === 0 && !orderId) {
      warnings.push("⚠️ គណនីនេះមិនទាន់មាន Order PAID ក្នុងប្រព័ន្ធទេ!");
    }
    if (orderId && targetOrder?.paymentStatus === "REJECTED") {
      warnings.push(`🚫 Order ${orderId} ត្រូវបានបដិសេធ (REJECTED)!`);
    }
    if (orderId && targetOrder?.creditGranted) {
      warnings.push(`⚠️ Order ${orderId} បានផ្ដល់ +${targetOrder.creditGrantedAmount || "?"} Credit រួចហើយ!`);
    }
    if (orderId && !isAbs && suggestedCredits > 0 && Number(delta) > suggestedCredits) {
      warnings.push(`⚠️ Order ${orderId} ជាកញ្ចប់ ${suggestedCredits} Credit តែអ្នកកំពុងផ្ដល់ +${delta} Credit!`);
    }
    if (warnings.length) {
      lines.push("", ...warnings);
    }
    return { lines: lines.join("\n"), hasWarning: warnings.length > 0 };
  }

  function closeCreditLedgerModal() {
    $("credit-ledger-modal")?.classList.add("hidden");
  }

  async function openCreditLedgerModal(phone) {
    const cleanPhone = normalizePhoneKey(phone);
    if (!cleanPhone) return;
    const modal = $("credit-ledger-modal");
    const titleEl = $("credit-ledger-title");
    const summaryEl = $("credit-ledger-summary");
    const alertEl = $("credit-ledger-alert");
    const listEl = $("credit-ledger-list");
    const unlocksEl = $("credit-ledger-unlocks");
    if (!modal) return;

    if (titleEl) titleEl.textContent = `📜 ប្រវត្តិ Credit • ${cleanPhone}`;
    if (listEl) listEl.innerHTML = `<div class="muted">⏳ កំពុងផ្ទុកប្រវត្តិ Credit...</div>`;
    if (alertEl) alertEl.classList.add("hidden");
    if (unlocksEl) unlocksEl.classList.add("hidden");
    modal.classList.remove("hidden");

    try {
      const data = await apiRequest(`/api/admin/credits/history?phone=${encodeURIComponent(cleanPhone)}`);
      const u = data.summaryUser || {};
      const remain = Math.max(0, Number(u.credits) || 0);
      const used = Math.max(0, Number(u.usedCredits) || 0);
      const total = remain + used;
      const purchased = Math.max(0, Number(u.purchasedCreditsEstimated) || 0);
      const unpurchased = Math.max(0, total - purchased);

      if (titleEl) {
        titleEl.textContent = `📜 ប្រវត្តិ Credit • ${u.name || cleanPhone} (${cleanPhone})`;
      }
      if (summaryEl) {
        summaryEl.innerHTML = `
          <div><span>នៅសល់បច្ចុប្បន្ន</span><strong>💎 ${remain} Credit</strong></div>
          <div><span>ធ្លាប់ប្រើពីមុន</span><strong>📤 ${used} Credit</strong></div>
          <div><span>សរុបទាំងអស់ (រួមប្រើអស់)</span><strong>Σ ${total} Credit</strong></div>
          <div><span>ទូទាត់ KHQR PAID (~Credit)</span><strong>💳 ${Number(u.paidOrdersCount || 0)} Order (~${purchased} Credit)</strong></div>
        `;
      }
      if (alertEl) {
        if (unpurchased > 0) {
          alertEl.textContent = `⚠️ សម្គាល់៖ គណនីនេះមាន Credit សរុប ${total} Credit ប៉ុន្តែ Order PAID មានត្រឹម ~${purchased} Credit (លើសការទិញ +${unpurchased} Credit)។`;
          alertEl.classList.remove("hidden");
        } else {
          alertEl.classList.add("hidden");
        }
      }

      const ledger = Array.isArray(data.ledger) ? data.ledger : [];
      if (listEl) {
        if (!ledger.length) {
          listEl.innerHTML = `<div class="muted">មិនទាន់មានកំណត់ត្រាក្នុង Credit Ledger ថ្មីទេ (គណនីនេះប្រហែលប្រើ ឬផ្ដល់មុនពេលដាក់ Ledger)។ សូមពិនិត្យបញ្ជី Export ID ខាងក្រោម។</div>`;
        } else {
          listEl.innerHTML = ledger
            .map((entry) => {
              const deltaNum = Number(entry.delta || 0);
              const deltaTxt = deltaNum > 0 ? `+${deltaNum}` : `${deltaNum}`;
              const cls = deltaNum >= 0 ? "is-plus" : "is-minus";
              const typeLabel =
                entry.eventType === "use"
                  ? "📤 ប្រើប្រាស់"
                  : entry.eventType === "set"
                    ? "⚙️ កំណត់សរុប"
                    : "⚡ ផ្ដល់ Credit";
              const metaBits = [
                entry.orderId ? `Order: ${entry.orderId}` : "",
                entry.actor ? `ដោយ: ${entry.actor}` : "",
                entry.createdAt ? formatRelativeTime(entry.createdAt) : ""
              ]
                .filter(Boolean)
                .join(" • ");
              return `
                <div class="credit-ledger-item">
                  <div>
                    <div><strong>${typeLabel}</strong> ${entry.note ? `— ${escapeHtml(entry.note)}` : ""}</div>
                    <div class="view-chip">${escapeHtml(metaBits)} • សល់ក្រោយ: ${Number(entry.balanceAfter || 0)} • ប្រើសរុប: ${Number(entry.usedAfter || 0)}</div>
                  </div>
                  <div class="credit-ledger-delta ${cls}">${escapeHtml(deltaTxt)}</div>
                </div>
              `;
            })
            .join("");
        }
      }

      const unlocks = Array.isArray(data.unlockedOrderIds) ? data.unlockedOrderIds : [];
      if (unlocksEl && unlocks.length) {
        unlocksEl.innerHTML = `<strong>📤 កាតដែលធ្លាប់ទាញយកដោយកាត់ Credit (${unlocks.length}${used > unlocks.length ? ` / ប្រើសរុប ${used}` : ""})៖</strong><div class="mono-wrap" style="margin-top:4px;">${unlocks.map((id) => escapeHtml(id)).join(", ")}</div>`;
        unlocksEl.classList.remove("hidden");
      }
    } catch (err) {
      if (listEl) listEl.innerHTML = `<div class="form-error">❌ ទាញប្រវត្តិមិនបាន៖ ${escapeHtml(err.message)}</div>`;
    }
  }

  function closeUserWorkHistoryModal() {
    state.activeWorkHistoryPhone = "";
    const impBtn = $("btn-work-history-impersonate");
    if (impBtn) {
      impBtn.dataset.phone = "";
      impBtn.classList.add("hidden");
    }
    $("user-work-history-modal")?.classList.add("hidden");
  }

  async function launchAdminTestLogin(phone, historyId = "", triggerBtn = null) {
    const cleanPhone = normalizePhoneKey(phone);
    if (!cleanPhone) {
      showToast("❌ គណនីភ្ញៀវ (Guest) មិនមានគណនីសម្រាប់ចូលតេស្តទេ។", "error");
      return;
    }
    let testWin = null;
    try {
      testWin = window.open("about:blank", "_blank");
    } catch {}
    if (triggerBtn) triggerBtn.disabled = true;
    try {
      const payload = { phone: cleanPhone };
      if (historyId) payload.historyId = String(historyId).trim();
      const res = await apiRequest("/api/admin/users/impersonate", {
        method: "POST",
        body: payload
      });
      if (!res || !res.testLoginUrl) {
        throw new Error("មិនទទួលបានតំណចូលតេស្តពី Server ទេ");
      }
      if (testWin && !testWin.closed) {
        testWin.location.href = res.testLoginUrl;
        try {
          testWin.focus();
        } catch {}
      } else {
        window.location.href = res.testLoginUrl;
      }
      showToast(
        `🔑 បានបើកផ្ទាំងតេស្តគណនី ${res.name || res.phone} (${res.credits ?? 0} Credit) រួចរាល់!`,
        "success"
      );
    } catch (err) {
      if (testWin && !testWin.closed) {
        try {
          testWin.close();
        } catch {}
      }
      if (err.status !== 401) {
        showToast(`❌ បើកតេស្តគណនីបរាជ័យ៖ ${err.message}`, "error");
      }
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  async function openUserWorkHistoryModal(phone) {
    const cleanPhone = normalizePhoneKey(phone);
    if (!cleanPhone) return;
    state.activeWorkHistoryPhone = cleanPhone;
    const impHeaderBtn = $("btn-work-history-impersonate");
    if (impHeaderBtn) {
      impHeaderBtn.dataset.phone = cleanPhone;
      impHeaderBtn.classList.toggle("hidden", cleanPhone.startsWith("session:"));
    }
    const modal = $("user-work-history-modal");
    const titleEl = $("work-history-title");
    const subEl = $("work-history-subtitle");
    const summaryEl = $("work-history-summary");
    const auditEl = $("work-history-audit-banner");
    const peopleEl = $("work-history-people-chips");
    const listEl = $("work-history-cards-list");
    const freeDlsEl = $("work-history-free-dls");
    if (!modal) return;

    if (titleEl) titleEl.textContent = `🎨 ប្រវត្តិបង្កើតកាត • ${cleanPhone}`;
    if (subEl) subEl.textContent = "";
    if (summaryEl) summaryEl.innerHTML = "";
    if (auditEl) auditEl.classList.add("hidden");
    if (peopleEl) peopleEl.classList.add("hidden");
    if (freeDlsEl) freeDlsEl.classList.add("hidden");
    if (listEl) listEl.innerHTML = `<div class="muted">⏳ កំពុងផ្ទុកប្រវត្តិកាតរបស់អតិថិជន...</div>`;
    modal.classList.remove("hidden");

    try {
      const data = await apiRequest(`/api/admin/users/history?phone=${encodeURIComponent(cleanPhone)}`);
      const u = data.summaryUser || findUserByPhoneOrAccount(cleanPhone) || {};
      const cards = Array.isArray(data.cards) ? data.cards : [];
      const uniquePeople = Array.isArray(data.uniquePeople) ? data.uniquePeople : [];
      const freeDls = Array.isArray(data.freeDownloads) ? data.freeDownloads : [];
      const paidOrdersCount = Math.max(0, Number(u.paidOrdersCount) || 0);
      const usedCredits = Math.max(0, Number(u.usedCredits) || 0);
      const cleanUnlockedCount = Math.max(0, Number(data.cleanUnlockedCount) || 0);
      const isNeverPurchased = paidOrdersCount === 0 && usedCredits === 0;

      if (titleEl) {
        titleEl.textContent = `🎨 ប្រវត្តិបង្កើតកាត • ${u.name || cleanPhone}`;
      }
      if (subEl) {
        subEl.textContent = `📞 ${cleanPhone} • ស្ថានភាព៖ ${u.tierLabel || (isNeverPurchased ? "ប្រើឥតគិតថ្លៃ (Free)" : "មានការទិញ")}`;
      }
      if (summaryEl) {
        summaryEl.innerHTML = `
          <div><span>កាតក្នុងប្រវត្តិ</span><strong>🎨 ${cards.length} កាត</strong></div>
          <div><span>ឈ្មោះអ្នកធ្វើខុសៗគ្នា</span><strong>👥 ${uniquePeople.length} នាក់</strong></div>
          <div><span>ទិញ PAID / កាត់ Credit</span><strong>💳 ${paidOrdersCount} Order / 📤 ${usedCredits} Credit</strong></div>
          <div><span>ទាញយក Free (Watermark)</span><strong>⬇️ ${freeDls.length} ដង</strong></div>
        `;
      }

      if (auditEl) {
        auditEl.classList.remove("hidden", "is-warn", "is-free");
        if (isNeverPurchased) {
          if (cards.length >= 2 || uniquePeople.length >= 2 || freeDls.length >= 2) {
            auditEl.classList.add("is-warn");
            auditEl.innerHTML = `⚠️ <strong>គណនីនេះមិនទាន់បានទិញទេ (${paidOrdersCount} PAID / ${usedCredits} Credit ប្រើ)</strong> ប៉ុន្តែបានបង្កើត <strong>${cards.length} កាត</strong> (${uniquePeople.length} ឈ្មោះខុសៗគ្នា) និងទាញយក Free <strong>${freeDls.length} ដង</strong>។<br>🔒 <strong>ការផ្ទៀងផ្ទាត់ប្រព័ន្ធ៖</strong> រាល់ការទាញយក Free ទាំងអស់តែងតែ<strong>ជាប់ Watermark (alpha 0.62)</strong> ជានិច្ច មិនអាចទាញយកគ្មាន Watermark បានទេ។`;
          } else {
            auditEl.classList.add("is-free");
            auditEl.innerHTML = `🔒 <strong>គណនីនេះមិនទាន់បានទិញទេ (${paidOrdersCount} PAID / ${usedCredits} Credit ប្រើ)</strong> — រាល់ការទាញយក Free ទាំងអស់ត្រូវបានដាក់ <strong>Watermark (alpha 0.62)</strong> ជាប់លើរូបជានិច្ច។`;
          }
        } else {
          auditEl.innerHTML = `✅ គណនីនេះធ្លាប់ទូទាត់ KHQR (<strong>${paidOrdersCount} Order</strong>) ឬកាត់ Credit (<strong>${usedCredits} Credit</strong>) និងមានកាតដោះសោគ្មាន Watermark ចំនួន <strong>${cleanUnlockedCount}</strong> កាត។`;
        }
      }

      if (peopleEl) {
        if (uniquePeople.length) {
          peopleEl.innerHTML = `<span>👥 ឈ្មោះក្នុងកាត (${uniquePeople.length})៖</span>${uniquePeople
            .map((nm) => `<span class="work-history-person-pill">${escapeHtml(nm)}</span>`)
            .join("")}`;
          peopleEl.classList.remove("hidden");
        } else {
          peopleEl.classList.add("hidden");
        }
      }

      if (listEl) {
        if (!cards.length) {
          listEl.innerHTML = `<div class="muted">មិនទាន់មានកាតដែលបានរក្សាទុកក្នុងប្រវត្តិ (work_history) សម្រាប់គណនីនេះនៅឡើយទេ។${freeDls.length ? ` (ប៉ុន្តែមានកំណត់ត្រាទាញយក Free ចំនួន ${freeDls.length} ដងខាងក្រោម)` : ""}</div>`;
        } else {
          listEl.innerHTML = cards
            .map((card, idx) => {
              const titleText = card.occasionTitle || card.templateName || card.occasionId || "កាតអញ្ជើញ";
              const unlockBadge = card.unlockedClean
                ? `<span class="badge badge-paid">${card.paidOrder ? "✅ PAID គ្មាន Watermark" : "✅ កាត់ Credit គ្មាន Watermark"}</span>`
                : `<span class="badge badge-free">🔒 Free (ជាប់ Watermark)</span>`;
              const photoBadge = card.hasPhoto
                ? `<span class="badge badge-info">🖼️ មានរូបភាព</span>`
                : "";
              const timeStr = card.updatedAt || card.createdAt ? formatRelativeTime(card.updatedAt || card.createdAt) : "-";
              const parsedMs = card.updatedAt || card.createdAt ? Date.parse(card.updatedAt || card.createdAt) : NaN;
              const exactStr = Number.isFinite(parsedMs) ? new Date(parsedMs).toLocaleString() : "";
              const metaItems = [
                card.recipient ? `<span>👤 ជូនចំពោះ៖ <strong>${escapeHtml(card.recipient)}</strong></span>` : "",
                card.sender ? `<span>✍️ ផ្ញើដោយ៖ <strong>${escapeHtml(card.sender)}</strong></span>` : "",
                card.role ? `<span>🏷️ តួនាទី៖ ${escapeHtml(card.role)}</span>` : "",
                card.templateName ? `<span>🎨 គំរូ៖ ${escapeHtml(card.templateName)}</span>` : "",
                card.orderId ? `<span>🪪 Order៖ <span class="mono-wrap">${escapeHtml(card.orderId)}</span></span>` : "",
                card.freeDownloadsCount > 0 ? `<span>⬇️ ទាញយក Free៖ ${card.freeDownloadsCount} ដង</span>` : ""
              ].filter(Boolean);
              return `
                <div class="work-history-item">
                  <div class="work-history-item-head">
                    <div class="work-history-item-title">
                      <span class="free-download-index">#${idx + 1}</span>
                      <span>${escapeHtml(titleText)}</span>
                      ${unlockBadge}
                      ${photoBadge}
                    </div>
                    <div class="btn-row">
                      <span class="view-chip" title="${escapeHtml(exactStr)}">🕒 ${escapeHtml(timeStr)}</span>
                      ${!cleanPhone.startsWith("session:") ? `<button type="button" class="btn btn-outline btn-xs" data-impersonate-phone="${escapeHtml(cleanPhone)}" data-impersonate-history-id="${escapeHtml(card.id)}" title="បើកកាតនេះក្នុងគណនីគេដើម្បីតេស្តផ្ទាល់">🧪 តេស្តកាតនេះ</button>` : ""}
                    </div>
                  </div>
                  ${metaItems.length ? `<div class="work-history-item-meta">${metaItems.join("")}</div>` : ""}
                  ${card.greeting ? `<div class="work-history-greeting">💬 ${escapeHtml(card.greeting)}</div>` : ""}
                </div>
              `;
            })
            .join("");
        }
      }

      if (freeDlsEl) {
        if (freeDls.length) {
          freeDlsEl.innerHTML = `<strong>⬇️ ប្រវត្តិទាញយក Free មាន Watermark (${freeDls.length} ដង)៖</strong><div style="margin-top:4px;">${freeDls
            .slice(0, 10)
            .map((dl) => {
              const t = dl.downloadedAt ? formatRelativeTime(dl.downloadedAt) : "-";
              const parts = [t, dl.templateId ? `គំរូ ${escapeHtml(dl.templateId)}` : "", dl.orderId ? `Order ${escapeHtml(dl.orderId)}` : ""].filter(Boolean);
              return `• ${parts.join(" — ")}`;
            })
            .join("<br>")}</div>`;
          freeDlsEl.classList.remove("hidden");
        } else {
          freeDlsEl.classList.add("hidden");
        }
      }
    } catch (err) {
      if (listEl) listEl.innerHTML = `<div class="form-error">❌ ទាញប្រវត្តិកាតមិនបាន៖ ${escapeHtml(err.message)}</div>`;
    }
  }

  function closeFreeDownloadsModal() {
    $("free-downloads-modal")?.classList.add("hidden");
  }

  function renderFreeDownloadsModal() {
    const summaryEl = $("free-downloads-summary");
    const noteEl = $("free-downloads-note");
    const listEl = $("free-downloads-list");
    if (!listEl) return;

    const freeStats = state.freeDownloadStats || {};
    const total = Math.max(
      0,
      Number(freeStats.totalFreeDownloads ?? state.stats?.totalFreeDownloads ?? 0) || 0
    );
    const lastAt = freeStats.lastFreeDownloadAt || state.stats?.lastFreeDownloadAt || "";
    const logs = Array.isArray(freeStats.recentFreeDownloads) ? freeStats.recentFreeDownloads : [];

    const uniqueKeys = new Set();
    logs.forEach((entry) => {
      if (!entry) return;
      const key =
        String(entry.phone || "").trim() ||
        String(entry.name || "").trim().toLowerCase() ||
        String(entry.orderId || "").trim();
      if (key) uniqueKeys.add(key);
    });

    if (summaryEl) {
      summaryEl.innerHTML = `
        <div><span>ទាញយកឥតគិតថ្លៃសរុប</span><strong>⬇️ ${total.toLocaleString()} ដង</strong></div>
        <div><span>កំណត់ត្រាឈ្មោះថ្មីៗ</span><strong>📋 ${logs.length.toLocaleString()} ដង</strong></div>
        <div><span>ឈ្មោះ / គណនីខុសៗគ្នា</span><strong>👥 ${uniqueKeys.size.toLocaleString()} នាក់</strong></div>
        <div><span>លើកចុងក្រោយ</span><strong>🕒 ${escapeHtml(lastAt ? formatRelativeTime(lastAt) : "-")}</strong></div>
      `;
    }

    if (noteEl) {
      if (total > logs.length) {
        const missingCount = total - logs.length;
        noteEl.textContent = `ℹ️ មានការទាញយកចំនួន ${missingCount.toLocaleString()} ដងមុនពេលបន្ថែមមុខងារកត់ត្រាឈ្មោះ (រាប់តែចំនួនសរុប)។ ចាប់ពីពេលនេះទៅ រាល់ការទាញយកឥតគិតថ្លៃថ្មីៗនឹងកត់ត្រាឈ្មោះនៅខាងក្រោមនេះ។`;
        noteEl.classList.remove("hidden");
      } else {
        noteEl.classList.add("hidden");
      }
    }

    const q = String(state.freeDownloadsModalQuery || "").trim().toLowerCase();
    const filtered = logs.filter((entry) => {
      if (!entry) return false;
      if (!q) return true;
      const acc = entry.phone ? findUserByPhoneOrAccount(entry.phone) : null;
      const haystack = [
        entry.name,
        acc?.name,
        entry.phone,
        entry.orderId,
        entry.templateId,
        entry.telegram,
        acc?.telegramUsername,
        acc?.telegram
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });

    if (!logs.length) {
      listEl.innerHTML = `<div class="muted">មិនទាន់មានកំណត់ត្រាឈ្មោះអ្នកទាញយកឥតគិតថ្លៃនៅឡើយទេ។ រាល់ពេលអតិថិជនចុចទាញយករូបភាពសាកល្បងថ្មី ឈ្មោះនឹងបង្ហាញនៅទីនេះដោយស្វ័យប្រវត្តិ។</div>`;
      return;
    }

    if (!filtered.length) {
      listEl.innerHTML = `<div class="muted">មិនមានឈ្មោះ ឬទិន្នន័យត្រូវនឹងពាក្យស្វែងរក "${escapeHtml(state.freeDownloadsModalQuery)}" ទេ។</div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((entry, idx) => {
        const phone = String(entry.phone || "").trim();
        const acc = phone ? findUserByPhoneOrAccount(phone) : null;
        const rawName = String(entry.name || acc?.name || "").trim();
        const hasName = Boolean(rawName);
        const displayName = hasName ? rawName : "ភ្ញៀវ (មិនទាន់បញ្ចូលឈ្មោះ)";
        const tg = String(entry.telegram || acc?.telegramUsername || acc?.telegram || "").trim();
        const creditsVal =
          entry.credits !== null && entry.credits !== undefined
            ? Number(entry.credits)
            : acc
              ? Number(acc.credits)
              : null;
        const creditBadge =
          creditsVal !== null && Number.isFinite(creditsVal)
            ? `<span class="credit-balance-pill">💎 ${creditsVal} Credit</span>`
            : "";
        const guestBadge = !hasName ? `<span class="badge badge-free">Guest</span>` : "";

        const metaBits = [
          phone ? `📞 ${escapeHtml(phone)}` : "📞 គ្មានលេខទូរស័ព្ទ",
          tg ? `✈️ ${escapeHtml(tg)}` : "",
          entry.orderId ? `🪪 Order: ${escapeHtml(entry.orderId)}` : "",
          entry.templateId ? `🎨 គំរូ: ${escapeHtml(entry.templateId)}` : ""
        ].filter(Boolean);

        const parsedMs = entry.downloadedAt ? Date.parse(entry.downloadedAt) : NaN;
        const relTime = entry.downloadedAt ? formatRelativeTime(entry.downloadedAt) : "-";
        const exactTime = Number.isFinite(parsedMs) ? new Date(parsedMs).toLocaleString() : "";

        return `
          <div class="free-download-item">
            <div class="free-download-main">
              <div class="free-download-title-row">
                <span class="free-download-index">#${idx + 1}</span>
                <span class="free-download-name${hasName ? "" : " is-guest"}">${escapeHtml(displayName)}</span>
                ${guestBadge}
                ${creditBadge}
              </div>
              <div class="free-download-meta">
                ${metaBits.map((bit) => `<span>${bit}</span>`).join("")}
              </div>
            </div>
            <div class="free-download-side">
              <div class="free-download-time">${escapeHtml(relTime)}</div>
              ${exactTime ? `<div class="free-download-exact-time">${escapeHtml(exactTime)}</div>` : ""}
              ${
                phone
                  ? `<button type="button" class="btn btn-outline btn-xs free-dl-grant-btn" data-free-dl-phone="${escapeHtml(phone)}">⚡ ផ្ដល់ Credit</button>`
                  : ""
              }
            </div>
          </div>
        `;
      })
      .join("");
  }

  async function refreshFreeDownloadStatsOnly({ silent = false } = {}) {
    const refreshBtn = $("btn-refresh-free-downloads");
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      const freeStatsData = await apiRequest("/api/admin/downloads/free-stats");
      if (freeStatsData && freeStatsData.ok) {
        state.freeDownloadStats = {
          totalFreeDownloads: Number(freeStatsData.totalFreeDownloads ?? freeStatsData.freeDownloadsCount) || 0,
          lastFreeDownloadAt: freeStatsData.lastFreeDownloadAt || "",
          recentFreeDownloads: Array.isArray(freeStatsData.recentFreeDownloads)
            ? freeStatsData.recentFreeDownloads
            : []
        };
      }
      renderStats();
      renderFreeDownloadsModal();
    } catch (err) {
      if (!silent && err.status !== 401) {
        showToast(`❌ ទាញបញ្ជីអ្នកទាញយកឥតគិតថ្លៃបរាជ័យ៖ ${err.message}`, "error");
      }
    } finally {
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  async function openFreeDownloadsModal() {
    const modal = $("free-downloads-modal");
    if (!modal) return;
    state.freeDownloadsModalQuery = "";
    const searchInput = $("free-downloads-search-input");
    if (searchInput) searchInput.value = "";
    modal.classList.remove("hidden");
    renderFreeDownloadsModal();
    await refreshFreeDownloadStatsOnly({ silent: false });
  }

  function stopUserChatPoll() {
    if (state.userChatPollTimer) {
      clearInterval(state.userChatPollTimer);
      state.userChatPollTimer = null;
    }
  }

  function startUserChatPoll() {
    stopUserChatPoll();
    if (!state.activeChatTargetKey) return;
    state.userChatPollTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (!$("user-chat-modal") || $("user-chat-modal").classList.contains("hidden")) {
        stopUserChatPoll();
        return;
      }
      refreshActiveUserChat({ silent: true, markRead: true });
    }, 3500);
  }

  function closeUserChatModal() {
    stopUserChatPoll();
    state.activeChatTargetKey = "";
    state.activeChatMessages = [];
    $("user-chat-modal")?.classList.add("hidden");
  }

  function renderUserChatMessages(messages, summaryUser) {
    const listEl = $("user-chat-messages");
    const metaEl = $("user-chat-meta");
    const titleEl = $("user-chat-title");
    const subEl = $("user-chat-subtitle");
    const u =
      summaryUser ||
      (state.allUsersCache || []).find((row) => row.id === state.activeChatTargetKey || row.phone === state.activeChatTargetKey) ||
      null;
    const displayName = u?.name || state.activeChatTargetKey;
    const phoneLabel = u?.phone || (state.activeChatTargetKey.startsWith("session:") ? "Guest Session" : state.activeChatTargetKey);

    if (titleEl) {
      titleEl.textContent = `💬 ផ្ញើសារទៅ ${displayName}`;
    }
    if (subEl) {
      subEl.textContent = u?.isOnline
        ? `🟢 កំពុង Online (${VIEW_LABELS[u.currentView] || u.currentView || "ក្នុងកម្មវិធី"}) — សារនឹងលោតលើអេក្រង់ភ្លាមៗ`
        : `⚪ Offline (${u?.lastSeenAt ? formatRelativeTime(u.lastSeenAt) : "-"}) — សារនឹងលោតពេលគាត់បើកកម្មវិធី`;
    }
    if (metaEl) {
      metaEl.innerHTML = `
        <div><span>អតិថិជន</span><strong>${escapeHtml(displayName)}</strong></div>
        <div><span>លេខទូរស័ព្ទ / ID</span><strong>${escapeHtml(phoneLabel)}</strong></div>
        <div><span>Credit នៅសល់</span><strong>💎 ${Number(u?.credits || 0).toLocaleString()} Credit</strong></div>
        <div><span>ស្ថានភាព</span><strong>${u?.isOnline ? "🟢 កំពុងបើកកម្មវិធី" : "⚪ មិនទាន់បើក"}</strong></div>
      `;
    }

    if (!listEl) return;
    const list = Array.isArray(messages) ? messages : [];
    if (!list.length) {
      listEl.innerHTML = `<div class="muted">មិនទាន់មានប្រវត្តិសារជាមួយគណនីនេះទេ។ វាយសារខាងក្រោមដើម្បីបង្ហាញលើអេក្រង់របស់គាត់!</div>`;
      return;
    }

    const wasNearBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 60;
    const html = list
      .map((m) => {
        const isAdmin = m.senderRole !== "user";
        const cls = isAdmin ? "is-admin" : "is-user";
        const who = isAdmin ? "🛡️ Admin" : `👤 ${m.senderName || displayName}`;
        const readTag = isAdmin ? (m.readByUser ? " • ✓ បានអាន" : " • ⏳ កំពុងផ្ញើ") : "";
        const timeStr = m.createdAt ? formatRelativeTime(m.createdAt) : "";
        return `
          <div class="chat-bubble-row ${cls}">
            <div class="chat-bubble">${escapeHtml(m.message)}</div>
            <div class="chat-bubble-meta">${escapeHtml(who)}${timeStr ? ` • ${escapeHtml(timeStr)}` : ""}${readTag}</div>
          </div>
        `;
      })
      .join("");
    if (listEl.dataset.lastHtml !== html) {
      listEl.dataset.lastHtml = html;
      listEl.innerHTML = html;
      if (wasNearBottom || list.length <= 8) {
        listEl.scrollTop = listEl.scrollHeight;
      }
    }
  }

  async function refreshActiveUserChat({ silent = false, markRead = true } = {}) {
    const targetKey = state.activeChatTargetKey;
    if (!targetKey) return;
    const btn = $("btn-refresh-user-chat");
    if (!silent && btn) btn.disabled = true;
    try {
      const qs = new URLSearchParams({
        targetKey,
        markRead: markRead ? "1" : "0"
      });
      const res = await apiRequest(`/api/admin/messages?${qs.toString()}`);
      if (state.activeChatTargetKey !== targetKey) return;
      state.activeChatMessages = Array.isArray(res.messages) ? res.messages : [];
      if (res.stats) {
        state.stats = res.stats;
        renderChatNotifications();
        renderFilterCounts();
      }
      renderUserChatMessages(state.activeChatMessages, res.summaryUser);
      if (markRead) {
        // Clear unread badge on cached row immediately
        (state.allUsersCache || []).forEach((u) => {
          if (u && (u.id === targetKey || u.phone === targetKey)) {
            u.unreadUserMessagesCount = 0;
          }
        });
        renderUsersTableSafely();
      }
    } catch (err) {
      if (!silent && err.status !== 401) {
        showToast(`❌ ទាញប្រវត្តិសារបរាជ័យ៖ ${err.message}`, "error");
      }
    } finally {
      if (!silent && btn) btn.disabled = false;
    }
  }

  async function openUserChatModal(targetKey) {
    const cleanKey = String(targetKey || "").trim();
    if (!cleanKey) return;
    const modal = $("user-chat-modal");
    if (!modal) return;
    state.activeChatTargetKey = cleanKey;
    state.activeChatMessages = [];
    if ($("user-chat-messages")) {
      $("user-chat-messages").dataset.lastHtml = "";
      $("user-chat-messages").innerHTML = `<div class="muted">⏳ កំពុងផ្ទុកប្រវត្តិសារ...</div>`;
    }
    if (state.dismissedChatAlertKey === cleanKey || state.latestUnreadChatTargetKey === cleanKey) {
      state.dismissedChatAlertKey = cleanKey;
    }
    renderUserChatMessages([], null);
    modal.classList.remove("hidden");
    await refreshActiveUserChat({ silent: false, markRead: true });
    startUserChatPoll();
    setTimeout(() => {
      $("user-chat-input")?.focus();
      const listEl = $("user-chat-messages");
      if (listEl) listEl.scrollTop = listEl.scrollHeight;
    }, 30);
  }

  async function sendUserChatMessage(messageOverride = null) {
    const targetKey = state.activeChatTargetKey;
    const inputEl = $("user-chat-input");
    const sendBtn = $("btn-send-user-chat");
    const msg = String(messageOverride !== null ? messageOverride : inputEl?.value || "").trim();
    if (!targetKey || !msg) return;
    if (sendBtn) sendBtn.disabled = true;
    try {
      const res = await apiRequest("/api/admin/messages/send", {
        method: "POST",
        body: { targetKey, message: msg }
      });
      if (messageOverride === null && inputEl) {
        inputEl.value = "";
      }
      if (res.entry) {
        state.activeChatMessages.push(res.entry);
        renderUserChatMessages(state.activeChatMessages, null);
        const listEl = $("user-chat-messages");
        if (listEl) listEl.scrollTop = listEl.scrollHeight;
      }
      showToast("📤 បានផ្ញើសារទៅអេក្រង់អតិថិជនរួចរាល់!", "success");
      loadOverview({ silent: true });
    } catch (err) {
      if (err.status !== 401) {
        showToast(`❌ ផ្ញើសារបរាជ័យ៖ ${err.message}`, "error");
      }
    } finally {
      if (sendBtn) sendBtn.disabled = false;
      inputEl?.focus();
    }
  }

  // ==================== ACTIONS ====================
  async function grantCredits({
    phone,
    delta,
    absoluteCredits,
    note,
    orderId = "",
    allowDuplicateOrderGrant = false,
    skipConfirm = false,
    triggerBtn = null,
    skipReload = false
  }) {
    const cleanPhone = String(phone || "").trim();
    if (!cleanPhone) {
      showToast("សូមបញ្ចូលលេខទូរស័ព្ទ ឬ ID គណនីជាមុនសិន។", "error");
      return null;
    }

    if (!skipConfirm) {
      const targetOrd = orderId
        ? (state.recentOrders || []).find((o) => o && String(o.orderId) === String(orderId))
        : null;
      const suggestedCredits = targetOrd ? getSuggestedCreditsForOrder(targetOrd) : null;
      const { lines, hasWarning } = buildGrantConfirmDetails({
        phone: cleanPhone,
        delta,
        absoluteCredits,
        orderId,
        targetOrder: targetOrd,
        suggestedCredits
      });
      const confirmed = await askConfirm(
        hasWarning ? "⚠️ សូមពិនិត្យមុនផ្ដល់ Credit!" : "បញ្ជាក់ការផ្ដល់ / កែប្រែ Credit",
        lines
      );
      if (!confirmed) return null;
    }

    const payload = {
      phone: cleanPhone,
      note: String(note || "").trim(),
      ...(orderId ? { orderId: String(orderId).trim() } : {}),
      ...(allowDuplicateOrderGrant ? { allowDuplicateOrderGrant: true } : {})
    };
    if (absoluteCredits !== undefined) {
      payload.credits = Number(absoluteCredits);
    } else {
      payload.delta = Number(delta);
    }

    if (triggerBtn) triggerBtn.disabled = true;
    try {
      const res = await apiRequest("/api/credits/grant", { method: "POST", body: payload });
      state.drafts.delete(cleanPhone);
      showToast(`✅ បានធ្វើបច្ចុប្បន្នភាព Credit ជូន ${res.phone} -> នៅសល់ ${res.credits} Credit`, "success");
      if (!skipReload) {
        await loadOverview({ silent: true });
      }
      return res;
    } catch (err) {
      if (err.status === 409 && !allowDuplicateOrderGrant && orderId) {
        const override = await askConfirm(
          "⚠️ ការពារការផ្ដល់ Credit ជាន់គ្នា!",
          `${err.message}\n\nតើអ្នកពិតជាចង់បន្ថែម Credit ម្ដងទៀតសម្រាប់ Order ${orderId} មែនទេ?`
        );
        if (override) {
          return await grantCredits({
            phone: cleanPhone,
            delta,
            absoluteCredits,
            note,
            orderId,
            allowDuplicateOrderGrant: true,
            skipConfirm: true,
            triggerBtn,
            skipReload
          });
        }
        return null;
      }
      if (err.status !== 401) showToast(`❌ ផ្ដល់ Credit បរាជ័យ៖ ${err.message}`, "error");
      return null;
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  async function clearAccountCreditsAction(phone, triggerBtn = null) {
    const cleanPhone = String(phone || "").trim();
    if (!cleanPhone) return null;
    const user = findUserByPhoneOrAccount(cleanPhone);
    const name = user?.name || cleanPhone;
    const remain = Math.max(0, Number(user?.credits) || 0);
    const used = Math.max(0, Number(user?.usedCredits) || 0);

    const confirmed = await askConfirm(
      "🗑️ បញ្ជាក់ការលុប Credit",
      `តើអ្នកពិតជាចង់លុប Credit នៅសល់របស់ ${name} (${cleanPhone}) ទៅជា 0 មែនទេ?\n\nនៅសល់បច្ចុប្បន្ន៖ ${remain} Credit -> នឹងក្លាយជា 0 Credit\nធ្លាប់ប្រើពីមុន៖ ${used} Credit (រក្សាទុកក្នុងប្រវត្តិ Audit)`
    );
    if (!confirmed) return null;

    if (triggerBtn) triggerBtn.disabled = true;
    try {
      const res = await apiRequest("/api/credits/clear", {
        method: "POST",
        body: { phone: cleanPhone, note: `លុប Credit ពី Admin (ពី ${remain} -> 0)` }
      });
      state.drafts.delete(cleanPhone);
      showToast(`🗑️ បានលុប Credit របស់ ${cleanPhone} (ពី ${res.previousCredits ?? remain} -> 0)`, "success");
      await loadOverview({ silent: true });
      return res;
    } catch (err) {
      if (err.status !== 401) showToast(`❌ លុប Credit បរាជ័យ៖ ${err.message}`, "error");
      return null;
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  async function deleteAccountAction(targetId, triggerBtn = null) {
    const cleanId = String(targetId || "").trim();
    if (!cleanId) return null;
    const user =
      (state.allUsersCache || []).find((u) => String(u.id) === cleanId || String(u.phone) === cleanId) || null;
    const name = user?.name || cleanId;
    const isGuest = cleanId.startsWith("session:") || user?.isGuestSession;
    const remain = Math.max(0, Number(user?.credits) || 0);
    const used = Math.max(0, Number(user?.usedCredits) || 0);

    const msg = isGuest
      ? `តើអ្នកពិតជាចង់លុប Guest Session "${name}" (${cleanId}) ចេញពីប្រព័ន្ធមែនទេ?`
      : `⚠️ តើអ្នកពិតជាចង់លុបគណនី ${name} (${cleanId}) ចេញពីប្រព័ន្ធទាំងស្រុងមែនទេ?\n\n• Credit នៅសល់៖ ${remain} • ធ្លាប់ប្រើ៖ ${used}\n• សកម្មភាពនេះនឹងលុប Account, Login Session, ប្រវត្តិ Credit និងការកំណត់គណនីចេញពីប្រព័ន្ធ (មិនអាចស្ដារវិញបានទេ)។`;

    const confirmed = await askConfirm("🗑️ បញ្ជាក់ការលុប Account", msg);
    if (!confirmed) return null;

    if (triggerBtn) triggerBtn.disabled = true;
    try {
      const res = await apiRequest("/api/admin/users/delete", {
        method: "POST",
        body: { accountId: cleanId }
      });
      state.drafts.delete(cleanId);
      showToast(`🗑️ បានលុប Account "${name}" ចេញពីប្រព័ន្ធជោគជ័យ!`, "success");
      await loadOverview({ silent: true });
      return res;
    } catch (err) {
      if (err.status !== 401) showToast(`❌ លុប Account បរាជ័យ៖ ${err.message}`, "error");
      return null;
    } finally {
      if (triggerBtn) triggerBtn.disabled = false;
    }
  }

  async function executeQuickCreditForOrder({
    orderId,
    phone,
    mode = "delta",
    amount,
    note = "",
    alsoMarkPaid = false,
    triggerBtn = null,
    sourceModal = "order"
  }) {
    const cleanPhone = normalizePhoneKey(phone);
    if (!cleanPhone) {
      showToast("⚠️ សូមបញ្ចូល ឬជ្រើសរើសលេខទូរស័ព្ទអតិថិជនជាមុនសិន!", "error");
      return false;
    }
    const numericAmt = Number(amount);
    if (!Number.isFinite(numericAmt) || (mode === "delta" && numericAmt === 0)) {
      showToast("ចំនួន Credit មិនត្រឹមត្រូវទេ។", "error");
      return false;
    }
    const res = await grantCredits({
      phone: cleanPhone,
      delta: mode === "delta" ? numericAmt : undefined,
      absoluteCredits: mode === "absolute" ? numericAmt : undefined,
      note: note || `ផ្ដល់ Credit ពី Order ${orderId}`,
      orderId,
      triggerBtn,
      skipReload: true
    });
    if (!res) return false;

    const targetOrd = (state.recentOrders || []).find((o) => o && String(o.orderId) === String(orderId));
    if (alsoMarkPaid && orderId && (!targetOrd || targetOrd.paymentStatus !== "PAID")) {
      await confirmKhqrOrderStatus(orderId, "PAID", null, {
        skipConfirm: true,
        skipReload: true,
        silentToast: true
      });
    }

    if (state.latestAlertOrderId === String(orderId)) {
      state.dismissedAlertOrderId = String(orderId);
    }
    await loadOverview({ silent: true });

    if (sourceModal === "order") {
      closeOrderCreditModal();
    } else if (sourceModal === "receipt") {
      updateCreditBalancePill($("receipt-credit-balance-pill"), cleanPhone);
      if (alsoMarkPaid) {
        $("btn-receipt-approve")?.classList.add("hidden");
        $("btn-receipt-reject")?.classList.add("hidden");
      }
    }
    return true;
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === tab);
    });
    document.querySelectorAll(".dashboard-section").forEach((sec) => {
      const secName = sec.dataset.section;
      const show = tab === "all" ? secName !== "webhook" : secName === tab;
      sec.classList.toggle("hidden", !show);
    });
  }

  function setUserFilter(filterVal) {
    state.filter = filterVal || "all";
    document.querySelectorAll("#user-filter-pills .filter-pill").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.filter === state.filter);
    });
    loadFilteredUsersOnly();
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    if (!state.autoRefresh || !state.secret) return;
    state.refreshTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      loadOverview({ silent: true });
    }, AUTO_REFRESH_MS);
  }

  function stopAutoRefresh() {
    if (state.refreshTimer) {
      clearInterval(state.refreshTimer);
      state.refreshTimer = null;
    }
  }

  function updateAutoRefreshUI() {
    const pill = $("live-status-pill");
    const label = $("live-sync-label");
    const toggleBtn = $("btn-toggle-auto");
    pill.classList.toggle("is-paused", !state.autoRefresh);
    label.textContent = state.autoRefresh ? "Live 10s" : "ផ្អាក";
    toggleBtn.textContent = state.autoRefresh ? "ផ្អាក" : "បន្ត";
  }

  // ==================== EVENT BINDINGS ====================
  function bindEvents() {
    $("btn-toggle-secret-vis").addEventListener("click", () => {
      const inp = $("admin-secret-input");
      inp.type = inp.type === "password" ? "text" : "password";
    });

    $("auth-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const candidate = $("admin-secret-input").value.trim();
      if (!candidate) return;
      const loginBtn = $("btn-login");
      loginBtn.disabled = true;
      try {
        const customUrl = $("backend-base-input") ? $("backend-base-input").value.trim() : "";
        if (!state.backendConnected || customUrl) {
          await resolveBackendBase(customUrl);
        }
        await apiRequest("/api/admin/panel", {
          method: "POST",
          body: { action: "overview" },
          secretOverride: candidate
        });
        state.secret = candidate;
        saveStoredSecret(candidate, $("remember-secret-check").checked);
        $("admin-secret-input").value = "";
        unlockDashboard();
        await Promise.all([loadOverview(), loadWebhookInfo({ silent: true })]);
        showToast("✅ ចូលប្រើប្រាស់ Admin Panel ជោគជ័យ!", "success");
      } catch (err) {
        const errEl = $("auth-error");
        errEl.textContent = err.message || "លេខសម្ងាត់មិនត្រឹមត្រូវ";
        errEl.classList.remove("hidden");
      } finally {
        loginBtn.disabled = false;
      }
    });

    $("btn-logout").addEventListener("click", () => {
      lockToAuthGate("");
      showToast("🔒 បានចាក់សោ Admin Panel រួចរាល់។");
    });

    $("btn-change-password")?.addEventListener("click", openChangePasswordModal);
    $("btn-open-change-password-settings")?.addEventListener("click", openChangePasswordModal);
    $("btn-close-cp-modal")?.addEventListener("click", closeChangePasswordModal);
    $("btn-cp-cancel")?.addEventListener("click", closeChangePasswordModal);
    $("change-password-modal")?.addEventListener("click", (e) => {
      if (e.target === $("change-password-modal")) closeChangePasswordModal();
    });
    document.querySelectorAll(".cp-toggle-vis[data-toggle-pw]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const inp = $(btn.dataset.togglePw);
        if (inp) inp.type = inp.type === "password" ? "text" : "password";
      });
    });

    $("change-password-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("cp-error");
      const showCpErr = (msg) => {
        if (errEl) {
          errEl.textContent = msg;
          errEl.classList.remove("hidden");
        }
      };
      if (errEl) errEl.classList.add("hidden");

      const currentPassword = $("cp-current-password")?.value.trim() || "";
      const newPassword = $("cp-new-password")?.value.trim() || "";
      const confirmPassword = $("cp-confirm-password")?.value.trim() || "";

      if (!currentPassword) {
        showCpErr("សូមបញ្ចូលលេខសម្ងាត់បច្ចុប្បន្ន។");
        return;
      }
      if (newPassword.length < 6) {
        showCpErr("លេខសម្ងាត់ថ្មីត្រូវមានយ៉ាងតិច ៦ តួអក្សរ។");
        return;
      }
      if (newPassword !== confirmPassword) {
        showCpErr("លេខសម្ងាត់ថ្មី និងការបញ្ជាក់មិនដូចគ្នាទេ។");
        return;
      }

      const btn = $("btn-cp-submit");
      if (btn) btn.disabled = true;
      try {
        const res = await apiRequest("/api/admin/change-password", {
          method: "POST",
          body: { currentPassword, newPassword, confirmPassword }
        });
        state.secret = newPassword;
        let persistLocal = false;
        try {
          persistLocal = Boolean(localStorage.getItem(LOCAL_KEY));
        } catch { }
        saveStoredSecret(newPassword, persistLocal);
        if (res.settings) state.settings = res.settings;
        closeChangePasswordModal();
        showToast("🔑 បានប្តូរលេខសម្ងាត់ Admin ជោគជ័យ!", "success");
        await loadOverview({ silent: true });
      } catch (err) {
        showCpErr(err.message || "មិនអាចប្តូរលេខសម្ងាត់បានទេ");
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    $("btn-toggle-auto").addEventListener("click", () => {
      state.autoRefresh = !state.autoRefresh;
      updateAutoRefreshUI();
      if (state.autoRefresh) startAutoRefresh();
      else stopAutoRefresh();
    });

    $("btn-refresh-all").addEventListener("click", async () => {
      await Promise.all([loadOverview(), loadWebhookInfo({ silent: true })]);
      showToast("🔄 បានធ្វើបច្ចុប្បន្នភាពទិន្នន័យរួចរាល់!", "success");
    });

    // Section tabs & quick stat-card filter shortcuts
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    document.querySelectorAll(".stat-card[data-quick-filter]").forEach((card) => {
      const activate = () => {
        if (state.activeTab !== "all" && state.activeTab !== "users") {
          switchTab("users");
        }
        setUserFilter(card.dataset.quickFilter);
      };
      card.addEventListener("click", activate);
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          activate();
        }
      });
    });

    const freeDownloadsCard = $("stat-card-free-downloads");
    if (freeDownloadsCard) {
      freeDownloadsCard.addEventListener("click", () => {
        openFreeDownloadsModal();
      });
      freeDownloadsCard.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openFreeDownloadsModal();
        }
      });
    }

    const webhookCard = $("stat-card-webhook");
    if (webhookCard) {
      const openWebhookSection = () => {
        switchTab("webhook");
        document.querySelector('[data-section="webhook"]')?.scrollIntoView({ behavior: "smooth", block: "start" });
      };
      webhookCard.addEventListener("click", openWebhookSection);
      webhookCard.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openWebhookSection();
        }
      });
    }

    $("btn-close-webhook-section")?.addEventListener("click", () => {
      switchTab("all");
    });

    // User filters & search
    document.querySelectorAll("#user-filter-pills .filter-pill").forEach((btn) => {
      btn.addEventListener("click", () => setUserFilter(btn.dataset.filter));
    });

    $("user-search-input").addEventListener("input", (e) => {
      state.query = e.target.value;
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(() => {
        loadFilteredUsersOnly();
      }, 220);
    });

    // Prune offline sessions
    $("btn-prune-sessions").addEventListener("click", async () => {
      const btn = $("btn-prune-sessions");
      btn.disabled = true;
      try {
        const res = await apiRequest("/api/admin/commands", {
          method: "POST",
          body: { command: "prune_offline_sessions", maxAgeMs: 90000 }
        });
        showToast(`🧹 បានសម្អាត ${res.removed} Session ផុតកំណត់ (នៅសល់ ${res.remaining})`, "success");
        await loadOverview({ silent: true });
      } catch (err) {
        if (err.status !== 401) showToast(`❌ បរាជ័យ៖ ${err.message}`, "error");
      } finally {
        btn.disabled = false;
      }
    });

    $("users-tbody").addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      if (!e.target.matches(".inline-credit-input, .inline-note-input")) return;
      e.preventDefault();
      const tr = e.target.closest("tr");
      const btn = tr?.querySelector(".inline-grant-btn");
      e.target.blur();
      if (btn) btn.click();
    });

    // Delegated clicks inside Users Table (Test login + Chat + Credit ledger + Clear credit + Delete account + Inline grant)
    $("users-tbody").addEventListener("click", async (e) => {
      const impBtn = e.target.closest("[data-impersonate-phone]");
      if (impBtn) {
        await launchAdminTestLogin(
          impBtn.dataset.impersonatePhone,
          impBtn.dataset.impersonateHistoryId || "",
          impBtn
        );
        return;
      }

      const chatBtn = e.target.closest("[data-chat-btn-target]");
      if (chatBtn) {
        await openUserChatModal(chatBtn.dataset.chatBtnTarget);
        return;
      }

      const ledgerBtn = e.target.closest("[data-ledger-phone]");
      if (ledgerBtn) {
        await openCreditLedgerModal(ledgerBtn.dataset.ledgerPhone);
        return;
      }

      const workHistBtn = e.target.closest("[data-work-history-phone]");
      if (workHistBtn) {
        await openUserWorkHistoryModal(workHistBtn.dataset.workHistoryPhone);
        return;
      }

      const clearBtn = e.target.closest("[data-clear-credit-phone]");
      if (clearBtn) {
        await clearAccountCreditsAction(clearBtn.dataset.clearCreditPhone, clearBtn);
        return;
      }

      const delBtn = e.target.closest("[data-delete-account-id]");
      if (delBtn) {
        await deleteAccountAction(delBtn.dataset.deleteAccountId, delBtn);
        return;
      }

      const grantBtn = e.target.closest(".inline-grant-btn");
      if (grantBtn) {
        const phone = grantBtn.dataset.phone;
        const tr = grantBtn.closest("tr");
        const rawAmt = String(tr?.querySelector(".inline-credit-input")?.value ?? "").trim();
        const amount = Number(rawAmt);
        const note = tr?.querySelector(".inline-note-input")?.value.trim() || "";
        if (!rawAmt || !Number.isFinite(amount) || amount === 0) {
          showToast("សូមវាយបញ្ចូលចំនួន Credit ជាមុនសិន។", "error");
          tr?.querySelector(".inline-credit-input")?.focus();
          return;
        }
        await grantCredits({ phone, delta: amount, note, triggerBtn: grantBtn });
        return;
      }

      if (!e.target.closest("a, button, input, select, textarea")) {
        const chatCell = e.target.closest("[data-chat-target]");
        if (chatCell) {
          await openUserChatModal(chatCell.dataset.chatTarget);
        }
      }
    });

    $("users-tbody").addEventListener("keydown", async (e) => {
      if ((e.key === "Enter" || e.key === " ") && e.target.matches("[data-chat-target]")) {
        e.preventDefault();
        await openUserChatModal(e.target.dataset.chatTarget);
      }
    });

    // Webhook Monitor buttons
    $("btn-check-webhook-info").addEventListener("click", async () => {
      const btn = $("btn-check-webhook-info");
      btn.disabled = true;
      await loadWebhookInfo();
      btn.disabled = false;
      showToast("📡 បានត្រួតពិនិត្យស្ថានភាព Webhook រួចរាល់!", "success");
    });

    $("btn-fill-recommended-wh").addEventListener("click", (e) => {
      if (e.target.dataset.url) {
        $("wh-set-url-input").value = e.target.dataset.url;
      }
    });

    $("set-webhook-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const url = $("wh-set-url-input").value.trim();
      if (!/^https:\/\/.+/i.test(url)) {
        showToast("Webhook URL របស់ Telegram ត្រូវតែចាប់ផ្ដើមដោយ https://", "error");
        return;
      }
      const btn = $("btn-set-webhook");
      btn.disabled = true;
      try {
        const body = { url, dropPendingUpdates: $("wh-drop-pending").checked };
        const sec = $("wh-secret-input").value.trim();
        if (sec) body.secretToken = sec;
        const res = await apiRequest("/api/admin/telegram/set-webhook", { method: "POST", body });
        showToast(`🔗 បានកំណត់ Webhook ទៅ ${res.url} ជោគជ័យ!`, "success");
        await Promise.all([loadWebhookInfo({ silent: true }), loadOverview({ silent: true })]);
      } catch (err) {
        if (err.status !== 401) showToast(`❌ កំណត់ Webhook បរាជ័យ៖ ${err.message}`, "error");
      } finally {
        btn.disabled = false;
      }
    });

    $("btn-delete-webhook").addEventListener("click", async () => {
      const ok = await askConfirm(
        "លុប Telegram Webhook?",
        "តើអ្នកពិតជាចង់លុប Webhook ចេញពី Telegram Bot មែនទេ?"
      );
      if (!ok) return;
      const btn = $("btn-delete-webhook");
      btn.disabled = true;
      try {
        await apiRequest("/api/admin/telegram/delete-webhook", {
          method: "POST",
          body: { dropPendingUpdates: $("wh-drop-pending").checked }
        });
        $("wh-set-url-input").value = "";
        showToast("🗑️ បានលុប Telegram Webhook រួចរាល់!", "success");
        await Promise.all([loadWebhookInfo({ silent: true }), loadOverview({ silent: true })]);
      } catch (err) {
        if (err.status !== 401) showToast(`❌ លុប Webhook បរាជ័យ៖ ${err.message}`, "error");
      } finally {
        btn.disabled = false;
      }
    });

    $("check-url-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const url = $("wh-check-url-input").value.trim();
      const resultEl = $("wh-check-url-result");
      if (!/^https?:\/\/.+/i.test(url)) {
        showToast("សូមបញ្ចូល URL ចាប់ផ្ដើមដោយ http:// ឬ https://", "error");
        return;
      }
      const btn = $("btn-check-ext-url");
      btn.disabled = true;
      try {
        const data = await apiRequest("/api/admin/telegram/check-url", {
          method: "POST",
          body: { url },
          allowOkFalse: true
        });
        resultEl.textContent = JSON.stringify(data, null, 2);
        resultEl.classList.remove("hidden");
        showToast(
          data.ok ? `⚡ Ping ជោគជ័យ HTTP ${data.status} (${data.latencyMs}ms)` : `⚠️ Ping បរាជ័យ (${data.error || `HTTP ${data.status}`})`,
          data.ok ? "success" : "error"
        );
        await loadOverview({ silent: true });
      } catch (err) {
        if (err.status !== 401) showToast(`❌ Ping បរាជ័យ៖ ${err.message}`, "error");
      } finally {
        btn.disabled = false;
      }
    });

    $("test-telegram-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = $("btn-send-tg-test");
      btn.disabled = true;
      try {
        const res = await apiRequest("/api/telegram/test", {
          method: "POST",
          body: {
            chatId: $("tg-test-chat-input").value.trim() || undefined,
            message: $("tg-test-msg-input").value.trim() || undefined
          }
        });
        showToast(`📨 បានផ្ញើសារតេស្តជោគជ័យ (Message #${res.messageId})!`, "success");
        await loadOverview({ silent: true });
      } catch (err) {
        if (err.status !== 401) showToast(`❌ ផ្ញើសារតេស្តបរាជ័យ៖ ${err.message}`, "error");
      } finally {
        btn.disabled = false;
      }
    });

    $("btn-discover-chats").addEventListener("click", async () => {
      const btn = $("btn-discover-chats");
      const wrap = $("discovered-chats-wrap");
      btn.disabled = true;
      try {
        const data = await apiRequest("/api/telegram/chats");
        const chats = data.chats || [];
        if (!chats.length) {
          wrap.innerHTML = `<span class="muted">មិនទាន់រកឃើញ Chat ថ្មីទេ។ សូមផ្ញើ /start ទៅ Bot ជាមុនសិន។</span>`;
        } else {
          wrap.innerHTML = chats
            .map((c) => {
              const label = c.title || [c.firstName, c.lastName].filter(Boolean).join(" ") || c.username || c.id;
              return `<button type="button" class="chat-chip" data-pick-chat="${escapeHtml(c.id)}">${escapeHtml(label)} (${escapeHtml(c.id)})</button>`;
            })
            .join("");
        }
        wrap.classList.remove("hidden");
      } catch (err) {
        if (err.status === 401) return;
        const msg = String(err.message || "");
        const hint = msg.toLowerCase().includes("webhook")
          ? "មិនអាចទាញ getUpdates ខណៈ Webhook កំពុងសកម្ម (សូមលុប Webhook ជាបណ្ដោះអាសន្ន ឬវាយ Chat ID ដោយផ្ទាល់)។"
          : msg;
        showToast(`❌ ${hint}`, "error");
      } finally {
        btn.disabled = false;
      }
    });

    $("discovered-chats-wrap").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-pick-chat]");
      if (!chip) return;
      const cid = chip.dataset.pickChat || "";
      $("tg-test-chat-input").value = cid;
      if ($("wh-cfg-chat-id")) $("wh-cfg-chat-id").value = cid;
      showToast(`✅ បានជ្រើសរើស Chat ID: ${cid}`, "success");
    });

    // Telegram Bot & Webhook Configuration Form (in Webhook section)
    $("btn-toggle-wh-token-vis")?.addEventListener("click", () => {
      const inp = $("wh-cfg-bot-token");
      if (inp) inp.type = inp.type === "password" ? "text" : "password";
    });

    $("telegram-config-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = $("btn-save-wh-config");
      const statusBox = $("wh-cfg-status-msg");
      if (btn) btn.disabled = true;
      try {
        const body = {
          telegramChatId: $("wh-cfg-chat-id").value.trim(),
          publicBaseUrl: $("wh-cfg-public-base").value.trim(),
          webhookUrl: $("wh-cfg-webhook-url").value.trim(),
          webhookFormat: $("wh-cfg-webhook-format").value,
          freeTelegramDispatch: $("wh-cfg-free-tg").checked
        };
        const newTok = $("wh-cfg-bot-token").value.trim();
        const newSec = $("wh-cfg-secret").value.trim();
        if (newTok) body.telegramBotToken = newTok;
        if (newSec) body.telegramWebhookSecret = newSec;
        if ($("wh-cfg-clear-secret")?.checked) {
          body.clearTelegramWebhookSecret = true;
        }

        const res = await apiRequest("/api/admin/settings", { method: "POST", body });
        state.settings = res.settings;
        $("wh-cfg-bot-token").value = "";
        $("wh-cfg-secret").value = "";
        if ($("wh-cfg-clear-secret")) $("wh-cfg-clear-secret").checked = false;
        if (body.webhookUrl && $("wh-check-url-input")) {
          $("wh-check-url-input").value = body.webhookUrl;
        }
        if (statusBox) {
          statusBox.className = "alert-box ok";
          statusBox.textContent = "✅ បានរក្សាទុកការកំណត់ Telegram Bot & Webhook ចូលក្នុង Server Config រួចរាល់!";
          statusBox.classList.remove("hidden");
        }
        showToast("💾 បានរក្សាទុកការកំណត់ Telegram & Webhook ជោគជ័យ!", "success");
        await Promise.all([loadOverview({ silent: true }), loadWebhookInfo({ silent: true })]);
      } catch (err) {
        if (err.status !== 401) {
          if (statusBox) {
            statusBox.className = "alert-box";
            statusBox.textContent = `❌ រក្សាទុកបរាជ័យ៖ ${err.message}`;
            statusBox.classList.remove("hidden");
          }
          showToast(`❌ រក្សាទុកបរាជ័យ៖ ${err.message}`, "error");
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    $("btn-test-wh-connection")?.addEventListener("click", async () => {
      const btn = $("btn-test-wh-connection");
      const statusBox = $("wh-cfg-status-msg");
      const extUrl = $("wh-cfg-webhook-url")?.value.trim() || "";
      const chatId = $("wh-cfg-chat-id")?.value.trim() || undefined;
      const botToken = $("wh-cfg-bot-token")?.value.trim() || undefined;
      btn.disabled = true;
      if (statusBox) {
        statusBox.className = "alert-box info";
        statusBox.textContent = "⏳ កំពុងសាកល្បងភ្ជាប់ Bot & Webhook...";
        statusBox.classList.remove("hidden");
      }
      try {
        const msgs = [];
        let hasError = false;
        if (extUrl) {
          const pingRes = await apiRequest("/api/admin/telegram/check-url", {
            method: "POST",
            body: { url: extUrl },
            allowOkFalse: true
          });
          if (pingRes.ok) {
            msgs.push(`External Webhook HTTP ${pingRes.status} (${pingRes.latencyMs}ms)`);
          } else {
            hasError = true;
            msgs.push(`External Webhook បរាជ័យ (${pingRes.error || `HTTP ${pingRes.status}`})`);
          }
        }
        try {
          const tgRes = await apiRequest("/api/telegram/test", {
            method: "POST",
            body: {
              botToken,
              chatId,
              message: "✅ តេស្តភ្ជាប់ការកំណត់ Telegram Bot Webhook ពី Admin Panel ជោគជ័យ!"
            }
          });
          msgs.push(`Telegram Bot ផ្ញើសារជោគជ័យ (#${tgRes.messageId})`);
        } catch (tgErr) {
          if (tgErr.status === 401) throw tgErr;
          if (!extUrl || state.settings?.telegramBotTokenConfigured || botToken) {
            hasError = true;
            msgs.push(`Telegram Bot: ${tgErr.message}`);
          }
        }
        const summary = msgs.join(" • ") || "មិនទាន់មាន Bot Token ឬ External Webhook URL ទេ។";
        if (statusBox) {
          statusBox.className = `alert-box ${hasError ? "" : "ok"}`.trim();
          statusBox.textContent = `${hasError ? "⚠️" : "✅"} ${summary}`;
        }
        showToast(summary, hasError ? "error" : "success");
        await loadOverview({ silent: true });
      } catch (err) {
        if (err.status !== 401) {
          if (statusBox) {
            statusBox.className = "alert-box";
            statusBox.textContent = `❌ សាកល្បងភ្ជាប់បរាជ័យ៖ ${err.message}`;
          }
          showToast(`❌ ${err.message}`, "error");
        }
      } finally {
        btn.disabled = false;
      }
    });

    // Admin Controller Payload Extraction & Telegram Dispatch Tester
    $("btn-test-payload-dispatch")?.addEventListener("click", async () => {
      const btn = $("btn-test-payload-dispatch");
      const fmt = $("wh-payload-test-format")?.value === "multipart" ? "multipart" : "json";
      const outEl = $("wh-payload-test-result");
      const chatId = $("wh-cfg-chat-id")?.value.trim() || "";
      btn.disabled = true;
      try {
        const sampleOrder = {
          orderId: `LBW-TEST-${Date.now().toString(36).toUpperCase()}`,
          gateMode: "register",
          exportWatermarkStatus: "CLEAN",
          exportUnlockMethod: "telegram",
          customer: { name: "តេស្ត Admin Controller", phone: "012000000", telegram: "@admin_test" },
          cardData: {
            occasionTitle: "សួស្ដីឆ្នាំថ្មី",
            recipient: "អតិថិជនគំរូ",
            sender: "ល្អមែន BW Studio",
            role: "Admin Test"
          },
          design: { templateName: "Sample Test", bgId: "bg-royal-crimson", frameId: "frame-none" }
        };

        // Create a tiny 1x1 transparent PNG/WebP Blob so payload tests both text & image extraction
        const sampleBytes = new Uint8Array([
          137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0,
          0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 207, 192, 0, 0, 3, 1,
          1, 0, 24, 221, 141, 176, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130
        ]);
        let reqBody;
        if (fmt === "multipart") {
          const fd = new FormData();
          fd.append("order_json", JSON.stringify(sampleOrder));
          if (chatId) fd.append("chat_id", chatId);
          fd.append("card_image", new Blob([sampleBytes], { type: "image/png" }), `${sampleOrder.orderId}.png`);
          reqBody = fd;
        } else {
          let b64 = "";
          for (let i = 0; i < sampleBytes.length; i++) b64 += String.fromCharCode(sampleBytes[i]);
          reqBody = {
            order_data: sampleOrder,
            ...(chatId ? { chatId } : {}),
            card_image_base64: `data:image/png;base64,${btoa(b64)}`
          };
        }

        const res = await apiRequest("/api/admin/telegram/dispatch", {
          method: "POST",
          body: reqBody,
          allowOkFalse: true
        });
        if (outEl) {
          outEl.textContent = JSON.stringify(res, null, 2);
          outEl.classList.remove("hidden");
        }
        const okAny = Boolean(res.telegramDispatched || res.externalWebhookDispatched);
        showToast(
          okAny
            ? `🚀 Admin Controller បានទទួល Payload និងបញ្ជូនជោគជ័យ (${res.orderId})!`
            : `ℹ️ បានទទួល Payload (${res.orderId}) — ${res.telegramError || "មិនទាន់កំណត់ Bot Token / Webhook URL"}`,
          res.telegramError ? "error" : "success"
        );
        await loadOverview({ silent: true });
      } catch (err) {
        if (err.status !== 401) showToast(`❌ សាកល្បង Payload បរាជ័យ៖ ${err.message}`, "error");
      } finally {
        btn.disabled = false;
      }
    });

    $("btn-jump-webhook-tab")?.addEventListener("click", () => {
      switchTab("webhook");
      document.querySelector('[data-section="webhook"]')?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    $("btn-jump-orders-tab")?.addEventListener("click", () => {
      switchTab("orders");
      document.querySelector('[data-section="orders"]')?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    $("receipt-alert-copy-trigger")?.addEventListener("click", () => {
      if (state.latestAlertOrderId) {
        openOrderCreditModal(state.latestAlertOrderId);
      }
    });
    $("receipt-alert-copy-trigger")?.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && state.latestAlertOrderId) {
        e.preventDefault();
        openOrderCreditModal(state.latestAlertOrderId);
      }
    });
    $("btn-alert-add-credit")?.addEventListener("click", () => {
      if (state.latestAlertOrderId) {
        openOrderCreditModal(state.latestAlertOrderId);
      }
    });
    $("btn-dismiss-alert-banner")?.addEventListener("click", () => {
      if (state.latestAlertOrderId) {
        state.dismissedAlertOrderId = state.latestAlertOrderId;
      }
      renderReceiptNotifications();
    });
    $("btn-open-latest-receipt")?.addEventListener("click", () => {
      switchTab("orders");
      if (state.latestPendingReceiptOrderId) {
        openOrderReceiptModal(state.latestPendingReceiptOrderId);
      }
    });

    // Order approval / rejection / quick credit / receipt viewer
    $("orders-tbody").addEventListener("click", async (e) => {
      const creditBtn = e.target.closest(".order-credit-btn");
      if (creditBtn) {
        openOrderCreditModal(creditBtn.dataset.orderId);
        return;
      }
      const viewBtn = e.target.closest(".order-view-receipt-btn");
      if (viewBtn) {
        openOrderReceiptModal(viewBtn.dataset.orderId);
        return;
      }
      const confirmBtn = e.target.closest(".order-confirm-btn");
      if (confirmBtn) {
        const orderId = confirmBtn.dataset.orderId;
        const status = confirmBtn.dataset.status === "REJECTED" ? "REJECTED" : "PAID";
        await confirmKhqrOrderStatus(orderId, status, confirmBtn);
        return;
      }
      const clickedRow = e.target.closest("tr.order-clickable-row");
      if (clickedRow && !e.target.closest("button, a, input, select")) {
        openOrderCreditModal(clickedRow.dataset.orderId);
      }
    });

    // Quick Order Credit modal bindings
    $("btn-close-order-credit-modal")?.addEventListener("click", closeOrderCreditModal);
    $("btn-order-credit-cancel")?.addEventListener("click", closeOrderCreditModal);
    $("order-credit-modal")?.addEventListener("click", (e) => {
      if (e.target === $("order-credit-modal")) closeOrderCreditModal();
    });
    $("btn-order-credit-view-receipt")?.addEventListener("click", (e) => {
      const oid = e.currentTarget.dataset.orderId || state.activeCreditOrderId;
      closeOrderCreditModal();
      if (oid) openOrderReceiptModal(oid);
    });
    $("order-credit-phone")?.addEventListener("input", (e) => {
      updateCreditBalancePill($("order-credit-balance-pill"), e.target.value);
    });
    $("order-credit-presets")?.addEventListener("click", async (e) => {
      const presetBtn = e.target.closest("[data-order-quick-delta]");
      if (!presetBtn) return;
      const delta = Number(presetBtn.dataset.orderQuickDelta || 1);
      await executeQuickCreditForOrder({
        orderId: state.activeCreditOrderId,
        phone: $("order-credit-phone")?.value,
        mode: "delta",
        amount: delta,
        note: $("order-credit-note")?.value.trim() || `បន្ថែម +${delta} ពី Order ${state.activeCreditOrderId}`,
        alsoMarkPaid: Boolean($("order-credit-also-paid")?.checked),
        triggerBtn: presetBtn,
        sourceModal: "order"
      });
    });
    $("order-credit-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      await executeQuickCreditForOrder({
        orderId: state.activeCreditOrderId,
        phone: $("order-credit-phone")?.value,
        mode: $("order-credit-mode")?.value || "delta",
        amount: Number($("order-credit-amount")?.value),
        note: $("order-credit-note")?.value.trim() || "",
        alsoMarkPaid: Boolean($("order-credit-also-paid")?.checked),
        triggerBtn: $("btn-order-credit-submit"),
        sourceModal: "order"
      });
    });

    // User Work History modal close, impersonate & refresh bindings
    $("btn-close-work-history-modal")?.addEventListener("click", closeUserWorkHistoryModal);
    $("btn-work-history-close")?.addEventListener("click", closeUserWorkHistoryModal);
    $("btn-work-history-impersonate")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      await launchAdminTestLogin(btn.dataset.phone || state.activeWorkHistoryPhone, "", btn);
    });
    $("work-history-cards-list")?.addEventListener("click", async (e) => {
      const impBtn = e.target.closest("[data-impersonate-phone]");
      if (!impBtn) return;
      await launchAdminTestLogin(
        impBtn.dataset.impersonatePhone,
        impBtn.dataset.impersonateHistoryId || "",
        impBtn
      );
    });
    $("btn-refresh-work-history")?.addEventListener("click", () => {
      if (state.activeWorkHistoryPhone) openUserWorkHistoryModal(state.activeWorkHistoryPhone);
    });
    $("user-work-history-modal")?.addEventListener("click", (e) => {
      if (e.target === $("user-work-history-modal")) closeUserWorkHistoryModal();
    });

    // Credit Ledger modal close bindings
    $("btn-close-credit-ledger-modal")?.addEventListener("click", closeCreditLedgerModal);
    $("btn-credit-ledger-close")?.addEventListener("click", closeCreditLedgerModal);
    $("credit-ledger-modal")?.addEventListener("click", (e) => {
      if (e.target === $("credit-ledger-modal")) closeCreditLedgerModal();
    });

    // Free Downloads modal bindings
    $("btn-close-free-downloads-modal")?.addEventListener("click", closeFreeDownloadsModal);
    $("btn-free-downloads-close")?.addEventListener("click", closeFreeDownloadsModal);
    $("free-downloads-modal")?.addEventListener("click", (e) => {
      if (e.target === $("free-downloads-modal")) closeFreeDownloadsModal();
    });
    $("free-downloads-search-input")?.addEventListener("input", (e) => {
      state.freeDownloadsModalQuery = e.target.value;
      renderFreeDownloadsModal();
    });
    $("btn-refresh-free-downloads")?.addEventListener("click", () => {
      refreshFreeDownloadStatsOnly({ silent: false });
    });
    $("free-downloads-list")?.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-free-dl-phone]");
      if (!btn) return;
      const phone = btn.dataset.freeDlPhone || "";
      closeFreeDownloadsModal();
      if (state.activeTab !== "all" && state.activeTab !== "users") {
        switchTab("users");
      }
      if ($("user-search-input")) $("user-search-input").value = phone;
      state.filter = "all";
      state.query = phone;
      document.querySelectorAll("#user-filter-pills .filter-pill").forEach((pill) => {
        pill.classList.toggle("active", pill.dataset.filter === "all");
      });
      await loadFilteredUsersOnly();
      const targetRow = $("users-tbody")?.querySelector(`tr[data-phone="${CSS.escape(phone)}"]`);
      targetRow?.scrollIntoView({ behavior: "smooth", block: "center" });
      targetRow?.querySelector(".inline-credit-input")?.focus();
    });

    // Admin <-> User Chat modal & alert bindings
    $("chat-alert-copy-trigger")?.addEventListener("click", () => {
      if (state.latestUnreadChatTargetKey) openUserChatModal(state.latestUnreadChatTargetKey);
    });
    $("chat-alert-copy-trigger")?.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && state.latestUnreadChatTargetKey) {
        e.preventDefault();
        openUserChatModal(state.latestUnreadChatTargetKey);
      }
    });
    $("btn-alert-open-chat")?.addEventListener("click", () => {
      if (state.latestUnreadChatTargetKey) openUserChatModal(state.latestUnreadChatTargetKey);
    });
    $("btn-dismiss-chat-banner")?.addEventListener("click", () => {
      if (state.latestUnreadChatTargetKey) state.dismissedChatAlertKey = state.latestUnreadChatTargetKey;
      renderChatNotifications();
    });
    $("btn-close-user-chat-modal")?.addEventListener("click", closeUserChatModal);
    $("user-chat-modal")?.addEventListener("click", (e) => {
      if (e.target === $("user-chat-modal")) closeUserChatModal();
    });
    $("btn-refresh-user-chat")?.addEventListener("click", () => {
      refreshActiveUserChat({ silent: false, markRead: true });
    });
    $("user-chat-quick-chips")?.addEventListener("click", (e) => {
      const chip = e.target.closest("[data-quick-msg]");
      if (!chip) return;
      const inp = $("user-chat-input");
      if (inp) {
        inp.value = chip.dataset.quickMsg || "";
        inp.focus();
      }
    });
    $("user-chat-input")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendUserChatMessage();
      }
    });
    $("user-chat-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      sendUserChatMessage();
    });

    // Receipt Viewer modal bindings + Inline Receipt Credit Grant
    $("btn-close-receipt-modal")?.addEventListener("click", closeReceiptModal);
    $("btn-receipt-close")?.addEventListener("click", closeReceiptModal);
    $("receipt-modal")?.addEventListener("click", (e) => {
      if (e.target === $("receipt-modal")) closeReceiptModal();
    });
    $("receipt-credit-phone")?.addEventListener("input", (e) => {
      updateCreditBalancePill($("receipt-credit-balance-pill"), e.target.value);
    });
    $("receipt-quick-presets")?.addEventListener("click", async (e) => {
      const presetBtn = e.target.closest("[data-receipt-quick-delta]");
      if (!presetBtn) return;
      const delta = Number(presetBtn.dataset.receiptQuickDelta || 1);
      await executeQuickCreditForOrder({
        orderId: state.activeReceiptOrderId,
        phone: $("receipt-credit-phone")?.value,
        mode: "delta",
        amount: delta,
        note: $("receipt-credit-note")?.value.trim() || `បន្ថែម +${delta} ពីវិក្កយបត្រ ${state.activeReceiptOrderId}`,
        alsoMarkPaid: Boolean($("receipt-credit-also-paid")?.checked),
        triggerBtn: presetBtn,
        sourceModal: "receipt"
      });
    });
    $("receipt-credit-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      await executeQuickCreditForOrder({
        orderId: state.activeReceiptOrderId,
        phone: $("receipt-credit-phone")?.value,
        mode: "delta",
        amount: Number($("receipt-credit-amount")?.value),
        note: $("receipt-credit-note")?.value.trim() || "",
        alsoMarkPaid: Boolean($("receipt-credit-also-paid")?.checked),
        triggerBtn: $("btn-receipt-grant-credit"),
        sourceModal: "receipt"
      });
    });
    $("btn-receipt-approve")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const ok = await confirmKhqrOrderStatus(btn.dataset.orderId, "PAID", btn);
      if (ok) closeReceiptModal();
    });
    $("btn-receipt-reject")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const ok = await confirmKhqrOrderStatus(btn.dataset.orderId, "REJECTED", btn);
      if (ok) closeReceiptModal();
    });

    // System & KHQR Settings Form
    $("settings-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = $("btn-save-settings");
      btn.disabled = true;
      try {
        const body = {
          bakongId: $("set-bakong-id").value.trim(),
          merchantName: $("set-merchant-name").value.trim(),
          defaultCreditCost: Number($("set-credit-cost").value) || 1,
          announcementKm: $("set-announcement").value.trim(),
          requireDownloadCredit: $("set-req-credit").checked,
          maintenanceMode: $("set-maintenance").checked
        };

        const res = await apiRequest("/api/admin/settings", { method: "POST", body });
        state.settings = res.settings;
        showToast("💾 បានរក្សាទុកការកំណត់ប្រព័ន្ធជោគជ័យ!", "success");
        await Promise.all([loadOverview({ silent: true }), loadWebhookInfo({ silent: true })]);
      } catch (err) {
        if (err.status !== 401) showToast(`❌ រក្សាទុកបរាជ័យ៖ ${err.message}`, "error");
      } finally {
        btn.disabled = false;
      }
    });

    // Confirm modal actions
    $("btn-confirm-cancel").addEventListener("click", () => closeConfirm(false));
    $("btn-confirm-ok").addEventListener("click", () => closeConfirm(true));
    $("confirm-modal").addEventListener("click", (e) => {
      if (e.target === $("confirm-modal")) closeConfirm(false);
    });

    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if ($("change-password-modal") && !$("change-password-modal").classList.contains("hidden")) {
        closeChangePasswordModal();
      } else if ($("user-chat-modal") && !$("user-chat-modal").classList.contains("hidden")) {
        closeUserChatModal();
      } else if ($("user-work-history-modal") && !$("user-work-history-modal").classList.contains("hidden")) {
        closeUserWorkHistoryModal();
      } else if ($("free-downloads-modal") && !$("free-downloads-modal").classList.contains("hidden")) {
        closeFreeDownloadsModal();
      } else if ($("credit-ledger-modal") && !$("credit-ledger-modal").classList.contains("hidden")) {
        closeCreditLedgerModal();
      } else if ($("order-credit-modal") && !$("order-credit-modal").classList.contains("hidden")) {
        closeOrderCreditModal();
      } else if ($("receipt-modal") && !$("receipt-modal").classList.contains("hidden")) {
        closeReceiptModal();
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && state.secret && state.autoRefresh) {
        loadOverview({ silent: true });
      }
    });
  }

  // ==================== BOOTSTRAP ====================
  async function init() {
    bindEvents();
    const mainSiteLink = $("main-site-link");
    if (mainSiteLink && global.location && /^(localhost|127\.0\.0\.1)$/i.test(global.location.hostname || "")) {
      mainSiteLink.href = "http://localhost:3000/";
    }
    await resolveBackendBase();
    const saved = loadStoredSecret();
    if (!saved) {
      lockToAuthGate("");
      return;
    }
    try {
      await apiRequest("/api/admin/panel", {
        method: "POST",
        body: { action: "overview" },
        secretOverride: saved
      });
      state.secret = saved;
      unlockDashboard();
      await Promise.all([loadOverview({ silent: true }), loadWebhookInfo({ silent: true })]);
    } catch {
      lockToAuthGate("");
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})(window);
