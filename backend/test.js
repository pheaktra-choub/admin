"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createAdminServer } = require("./server");

function createMockPgPool() {
  const tables = {
    app_meta: new Map(),
    accounts: new Map(),
    orders: new Map(),
    presence_sessions: new Map(),
    auth_sessions: new Map(),
    telegram_connects: new Map(),
    work_history: [],
    webhook_logs: [],
    credit_ledger: [],
    direct_messages: []
  };

  const execSql = async (rawSql, params = []) => {
    const compact = String(rawSql || "").replace(/--[^\r\n]*/g, "").trim().replace(/\s+/g, " ");
    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(compact) || /^(CREATE\s+(TABLE|INDEX)|ALTER\s+TABLE)/i.test(compact)) {
      return { rows: [], rowCount: 0 };
    }
    if (/^SELECT key, value FROM app_meta$/i.test(compact)) {
      return { rows: Array.from(tables.app_meta.values()), rowCount: tables.app_meta.size };
    }
    const metaSel = compact.match(/^SELECT value FROM app_meta WHERE key = '([a-z_]+)'/i);
    if (metaSel) {
      const row = tables.app_meta.get(metaSel[1]);
      return { rows: row ? [{ value: row.value }] : [], rowCount: row ? 1 : 0 };
    }
    const metaIns = compact.match(/^INSERT INTO app_meta .* VALUES \('([a-z_]+)', \$1::jsonb/i);
    if (metaIns) {
      const key = metaIns[1];
      if (!/ON CONFLICT \(key\) DO NOTHING/i.test(compact) || !tables.app_meta.has(key)) {
        tables.app_meta.set(key, { key, value: JSON.parse(String(params[0])) });
      }
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT \* FROM accounts$/i.test(compact)) {
      return { rows: Array.from(tables.accounts.values()), rowCount: tables.accounts.size };
    }
    if (/^SELECT \* FROM accounts WHERE account_key = \$1/i.test(compact)) {
      const row = tables.accounts.get(params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/^DELETE FROM accounts WHERE account_key = \$1$/i.test(compact)) {
      const had = tables.accounts.delete(params[0]);
      return { rows: [], rowCount: had ? 1 : 0 };
    }
    if (/^INSERT INTO accounts /i.test(compact)) {
      tables.accounts.set(params[0], {
        account_key: params[0],
        name: params[1],
        telegram: params[2],
        telegram_username: params[3],
        telegram_link: params[4],
        telegram_id: params[5],
        telegram_verified: Boolean(params[6]),
        telegram_verified_at: params[7],
        pin_salt: params[8],
        pin_hash: params[9],
        credits: Number(params[10]) || 0,
        unlocked_order_ids: JSON.parse(String(params[11] || "[]")),
        last_note: params[12],
        last_seen_at: params[13],
        last_login_at: params[14],
        created_at: tables.accounts.get(params[0])?.created_at || params[15],
        updated_at: params[16],
        used_credits: Number(params[17]) || 0,
        total_granted_credits: Number(params[18]) || 0
      });
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT \* FROM credit_ledger/i.test(compact)) {
      return { rows: [...tables.credit_ledger], rowCount: tables.credit_ledger.length };
    }
    if (/^INSERT INTO credit_ledger /i.test(compact)) {
      tables.credit_ledger.unshift({
        id: params[0],
        account_key: params[1],
        event_type: params[2],
        delta: Number(params[3]) || 0,
        balance_after: Number(params[4]) || 0,
        used_after: Number(params[5]) || 0,
        order_id: params[6],
        source: params[7],
        note: params[8],
        actor: params[9],
        created_at: params[10]
      });
      return { rows: [], rowCount: 1 };
    }
    if (/^DELETE FROM credit_ledger WHERE account_key = \$1$/i.test(compact)) {
      const before = tables.credit_ledger.length;
      tables.credit_ledger = tables.credit_ledger.filter((r) => r.account_key !== params[0]);
      return { rows: [], rowCount: before - tables.credit_ledger.length };
    }
    if (/^SELECT \* FROM orders WHERE customer_phone = \$1 OR unlocked_by_phone = \$1$/i.test(compact)) {
      const needle = params[0];
      const rows = Array.from(tables.orders.values()).filter(
        (r) => r.customer_phone === needle || r.unlocked_by_phone === needle
      );
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT \* FROM orders$/i.test(compact)) {
      return { rows: Array.from(tables.orders.values()), rowCount: tables.orders.size };
    }
    if (/^SELECT \* FROM orders WHERE order_id = \$1/i.test(compact)) {
      const row = tables.orders.get(params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/^INSERT INTO orders /i.test(compact)) {
      tables.orders.set(params[0], {
        order_id: params[0],
        payment_status: params[1],
        khqr_md5: params[2],
        customer_phone: params[3],
        credit_unlocked: Boolean(params[4]),
        unlocked_by_phone: params[5],
        telegram_paid_notified: Boolean(params[6]),
        payload: JSON.parse(String(params[7] || "{}")),
        created_at: tables.orders.get(params[0])?.created_at || params[8],
        updated_at: params[9]
      });
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT \* FROM presence_sessions$/i.test(compact)) {
      return { rows: Array.from(tables.presence_sessions.values()), rowCount: tables.presence_sessions.size };
    }
    if (/^UPDATE presence_sessions SET credits = \$2 WHERE phone = \$1$/i.test(compact)) {
      for (const s of tables.presence_sessions.values()) {
        if (s.phone === params[0]) s.credits = Number(params[1]) || 0;
      }
      return { rows: [], rowCount: 0 };
    }
    if (/^DELETE FROM presence_sessions WHERE phone = \$1$/i.test(compact)) {
      for (const [sid, s] of tables.presence_sessions.entries()) {
        if (s.phone === params[0]) tables.presence_sessions.delete(sid);
      }
      return { rows: [], rowCount: 0 };
    }
    if (/^DELETE FROM presence_sessions WHERE session_id = \$1$/i.test(compact)) {
      tables.presence_sessions.delete(params[0]);
      return { rows: [], rowCount: 0 };
    }
    if (/^DELETE FROM work_history WHERE user_id = \$1$/i.test(compact)) {
      tables.work_history = tables.work_history.filter((r) => r.user_id !== params[0]);
      return { rows: [], rowCount: 0 };
    }
    if (/^DELETE FROM auth_sessions WHERE session_id = \$1$/i.test(compact)) {
      const had = tables.auth_sessions.delete(params[0]);
      return { rows: [], rowCount: had ? 1 : 0 };
    }
    if (/^DELETE FROM auth_sessions WHERE user_id = \$1$/i.test(compact)) {
      let count = 0;
      for (const [sid, s] of tables.auth_sessions.entries()) {
        if (s.user_id === params[0]) {
          tables.auth_sessions.delete(sid);
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (/^DELETE FROM auth_sessions WHERE expires_at_ms <= \$1$/i.test(compact)) {
      for (const [sid, s] of tables.auth_sessions.entries()) {
        if (Number(s.expires_at_ms || 0) <= Number(params[0] || 0)) tables.auth_sessions.delete(sid);
      }
      return { rows: [], rowCount: 0 };
    }
    if (/^SELECT \* FROM auth_sessions WHERE session_id = \$1$/i.test(compact)) {
      const row = tables.auth_sessions.get(params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (/^SELECT \* FROM auth_sessions WHERE expires_at_ms > \$1$/i.test(compact)) {
      const rows = Array.from(tables.auth_sessions.values()).filter(
        (r) => Number(r.expires_at_ms || 0) > Number(params[0] || 0)
      );
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT \* FROM auth_sessions$/i.test(compact)) {
      return { rows: Array.from(tables.auth_sessions.values()), rowCount: tables.auth_sessions.size };
    }
    if (/^INSERT INTO auth_sessions /i.test(compact)) {
      tables.auth_sessions.set(params[0], {
        session_id: params[0],
        user_id: params[1],
        created_at: params[2],
        last_used_at: params[3],
        expires_at_ms: Number(params[4] || 0)
      });
      return { rows: [], rowCount: 1 };
    }
    if (/^DELETE FROM telegram_connects/i.test(compact)) {
      return { rows: [], rowCount: 0 };
    }
    if (/^SELECT \* FROM telegram_connects/i.test(compact)) {
      return { rows: [], rowCount: 0 };
    }
    if (/^SELECT \* FROM work_history /i.test(compact)) {
      return { rows: tables.work_history, rowCount: tables.work_history.length };
    }
    if (/^INSERT INTO work_history /i.test(compact)) {
      tables.work_history.unshift({
        id: params[0],
        user_id: params[1],
        order_id: params[2],
        occasion_id: params[3],
        occasion_title: params[4],
        template_id: params[5],
        template_name: params[6],
        bg_id: params[7],
        frame_id: params[8],
        texts: JSON.parse(String(params[9] || "{}")),
        snapshot: JSON.parse(String(params[10] || "{}")),
        created_at: params[11],
        updated_at: params[12]
      });
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT .* FROM webhook_logs /i.test(compact)) {
      return { rows: tables.webhook_logs.slice(0, 30), rowCount: tables.webhook_logs.length };
    }
    if (/^INSERT INTO webhook_logs /i.test(compact)) {
      tables.webhook_logs.unshift({
        id: params[0],
        timestamp: params[1],
        direction: params[2],
        route: params[3],
        ok: Boolean(params[4]),
        status: params[5],
        detail: params[6]
      });
      return { rows: [], rowCount: 1 };
    }
    if (/^DELETE FROM webhook_logs /i.test(compact)) {
      tables.webhook_logs = tables.webhook_logs.slice(0, 30);
      return { rows: [], rowCount: 0 };
    }
    if (/^SELECT \* FROM direct_messages WHERE target_key = \$1 ORDER BY created_at ASC$/i.test(compact)) {
      const rows = tables.direct_messages
        .filter((m) => m.target_key === params[0])
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT \* FROM direct_messages ORDER BY created_at ASC$/i.test(compact)) {
      const rows = [...tables.direct_messages].sort((a, b) =>
        String(a.created_at).localeCompare(String(b.created_at))
      );
      return { rows, rowCount: rows.length };
    }
    if (/^INSERT INTO direct_messages /i.test(compact)) {
      tables.direct_messages.push({
        id: params[0],
        target_key: params[1],
        account_key: params[2],
        session_id: params[3],
        sender_role: params[4],
        sender_name: params[5],
        message: params[6],
        read_by_user: Boolean(params[7]),
        read_by_admin: Boolean(params[8]),
        created_at: params[9]
      });
      return { rows: [], rowCount: 1 };
    }
    if (/^UPDATE direct_messages SET read_by_admin = TRUE WHERE target_key = \$1/i.test(compact)) {
      let count = 0;
      for (const m of tables.direct_messages) {
        if (m.target_key === params[0] && m.sender_role === "user" && !m.read_by_admin) {
          m.read_by_admin = true;
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (/^DELETE FROM direct_messages WHERE target_key = \$1 OR account_key = \$1$/i.test(compact)) {
      const before = tables.direct_messages.length;
      tables.direct_messages = tables.direct_messages.filter(
        (m) => m.target_key !== params[0] && m.account_key !== params[0]
      );
      return { rows: [], rowCount: before - tables.direct_messages.length };
    }
    if (/^DELETE FROM direct_messages WHERE target_key = \$1$/i.test(compact)) {
      const before = tables.direct_messages.length;
      tables.direct_messages = tables.direct_messages.filter((m) => m.target_key !== params[0]);
      return { rows: [], rowCount: before - tables.direct_messages.length };
    }
    throw new Error(`Unhandled SQL in admin test mock pool: ${compact}`);
  };

  return {
    tables,
    query: (sql, params) => execSql(sql, params),
    connect: async () => ({
      query: (sql, params) => execSql(sql, params),
      release: () => {}
    }),
    end: async () => {}
  };
}

async function runTests() {
  const pgPool = createMockPgPool();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "laormen-admin-test-"));
  const { server, store, ready } = createAdminServer({
    pgPool,
    configOverrides: {
      PORT: "0",
      ADMIN_SECRET: "admin-secret-test",
      BAKONG_ID: "laormen_bw@aclb",
      MEDIA_DIR: tmpDir
    },
    fetchFn: async () => new Response(JSON.stringify({ ok: true, result: { id: 1, username: "test_bot" } }), { status: 200 })
  });

  await ready;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Static files served and sensitive files blocked
    assert.strictEqual((await fetch(`${baseUrl}/`)).status, 200);
    assert.strictEqual((await fetch(`${baseUrl}/admin.css`)).status, 200);
    assert.strictEqual((await fetch(`${baseUrl}/admin.js`)).status, 200);
    assert.strictEqual((await fetch(`${baseUrl}/controller.js`)).status, 403);
    assert.strictEqual((await fetch(`${baseUrl}/backend/config.js`)).status, 403);
    assert.strictEqual((await fetch(`${baseUrl}/api/index.js`)).status, 403);

    // 2. Health endpoint works for admin.js auto-detection
    const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    assert.strictEqual(health.ok, true);
    assert.strictEqual(health.service, "laormen-bw-backend");
    assert.strictEqual(health.databaseConnected, true);

    // 3. Unauthorized access rejected; valid X-Admin-Secret works
    assert.strictEqual(
      (await fetch(`${baseUrl}/api/admin/panel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "overview" })
      })).status,
      401
    );

    const overview = await fetch(`${baseUrl}/api/admin/panel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
      body: JSON.stringify({ action: "overview" })
    }).then((r) => r.json());
    assert.strictEqual(overview.ok, true);
    assert.strictEqual(overview.action, "overview");

    // 4. Grant credits & save settings persist to shared PostgreSQL
    const grant = await fetch(`${baseUrl}/api/credits/grant`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
      body: JSON.stringify({ phone: "012345678", delta: 5, note: "Admin grant test" })
    }).then((r) => r.json());
    assert.strictEqual(grant.ok, true);
    assert.strictEqual(grant.credits, 5);
    assert.strictEqual(store.getCredits("012345678"), 5);

    const savedSettings = await fetch(`${baseUrl}/api/admin/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
      body: JSON.stringify({ merchantName: "SHARED DB STUDIO", defaultCreditCost: 2 })
    }).then((r) => r.json());
    assert.strictEqual(savedSettings.ok, true);
    assert.strictEqual(savedSettings.settings.merchantName, "SHARED DB STUDIO");

    // 4b. KHQR receipt visibility in Admin overview + on-demand receipt loading endpoint
    {
      const sampleReceiptDataUrl =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
      await store.upsertOrder("LBW-RECEIPT-ADMIN-1", {
        gateMode: "payment",
        paymentStatus: "PENDING_VERIFICATION",
        customer: { name: "តេស្ត វិក្កយបត្រ", phone: "0972002227", payerAccountName: "Sokha ABA" },
        payment: { planId: "credit-1", planName: "១ Credit", amountUsd: 1, amountKhr: 4000 },
        receiptSubmitted: true,
        receiptSubmittedAt: new Date().toISOString(),
        receiptAccountName: "Sokha ABA",
        receiptFilename: "slip.png",
        receiptMimeType: "image/png",
        receiptImageDataUrl: sampleReceiptDataUrl
      });

      const ovWithReceipt = await fetch(`${baseUrl}/api/admin/overview`, {
        headers: { "X-Admin-Secret": "admin-secret-test" }
      }).then((r) => r.json());
      assert.strictEqual(ovWithReceipt.ok, true);
      assert.strictEqual(ovWithReceipt.stats.pendingReceiptCount, 1);
      const ordSummary = ovWithReceipt.recentOrders.find((o) => o.orderId === "LBW-RECEIPT-ADMIN-1");
      assert.ok(ordSummary, "Receipt order should appear in Admin recentOrders");
      assert.strictEqual(ordSummary.hasReceiptSlip, true);
      assert.strictEqual(ordSummary.receiptAccountName, "Sokha ABA");
      assert.strictEqual(ordSummary.receiptImageDataUrl, undefined, "Overview must strip heavy base64 payload");

      const unauthReceipt = await fetch(`${baseUrl}/api/admin/orders/receipt?orderId=LBW-RECEIPT-ADMIN-1`);
      assert.strictEqual(unauthReceipt.status, 401);

      const loadedReceipt = await fetch(`${baseUrl}/api/admin/orders/receipt?orderId=LBW-RECEIPT-ADMIN-1`, {
        headers: { "X-Admin-Secret": "admin-secret-test" }
      }).then((r) => r.json());
      assert.strictEqual(loadedReceipt.ok, true);
      assert.strictEqual(loadedReceipt.orderId, "LBW-RECEIPT-ADMIN-1");
      assert.strictEqual(loadedReceipt.receiptAccountName, "Sokha ABA");
      assert.strictEqual(loadedReceipt.receiptImageDataUrl, sampleReceiptDataUrl);

      // 4c. Incoming Order Alert Quick-Credit UI & API flow (overview stats + grant + confirm PAID)
      assert.strictEqual(ovWithReceipt.stats.pendingOrderCount >= 1, true);

      const adminHtml = await fetch(`${baseUrl}/`).then((r) => r.text());
      assert.ok(adminHtml.includes('id="receipt-alert-copy-trigger"'));
      assert.ok(adminHtml.includes('id="btn-alert-add-credit"'));
      assert.ok(adminHtml.includes('id="order-credit-modal"'));
      assert.ok(adminHtml.includes('id="receipt-modal-credit-box"'));

      const adminJsText = await fetch(`${baseUrl}/admin.js`).then((r) => r.text());
      assert.ok(adminJsText.includes("openOrderCreditModal"));
      assert.ok(adminJsText.includes("executeQuickCreditForOrder"));
      assert.ok(adminJsText.includes("knownOrderIds"));
      assert.ok(adminJsText.includes("order-clickable-row"));

      const grantFromOrder = await fetch(`${baseUrl}/api/credits/grant`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({ phone: "0972002227", delta: 3, note: "Order LBW-RECEIPT-ADMIN-1" })
      }).then((r) => r.json());
      assert.strictEqual(grantFromOrder.ok, true);
      assert.strictEqual(grantFromOrder.phone, "0972002227");

      const confirmFromOrder = await fetch(`${baseUrl}/api/khqr/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({ orderId: "LBW-RECEIPT-ADMIN-1", status: "PAID" })
      }).then((r) => r.json());
      assert.strictEqual(confirmFromOrder.ok, true);
      assert.strictEqual(confirmFromOrder.paymentStatus, "PAID");

      const ovAfterCredit = await fetch(`${baseUrl}/api/admin/overview`, {
        headers: { "X-Admin-Secret": "admin-secret-test" }
      }).then((r) => r.json());
      assert.strictEqual(ovAfterCredit.stats.pendingReceiptCount, 0);

      // 4d. Duplicate order grant protection, exhausted credit totals, and ledger endpoint
      const dupGrant = await fetch(`${baseUrl}/api/credits/grant`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({
          phone: "0972002227",
          delta: 1,
          orderId: "LBW-RECEIPT-ADMIN-1",
          note: "First time order grant"
        })
      });
      assert.strictEqual(dupGrant.status, 200);

      const dupBlocked = await fetch(`${baseUrl}/api/credits/grant`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({
          phone: "0972002227",
          delta: 1,
          orderId: "LBW-RECEIPT-ADMIN-1",
          note: "Accidental duplicate grant"
        })
      });
      assert.strictEqual(dupBlocked.status, 409, "Second grant on same orderId must return 409 conflict");
      const dupBlockedBody = await dupBlocked.json();
      assert.strictEqual(dupBlockedBody.code, "ORDER_ALREADY_CREDITED");

      // Exhaust a user's credits to verify 0-remaining users still sum into used & total all-time
      await store.grantCredits("098691689", 1, { absolute: true, note: "Test exhausted user" });
      await store.useCredits("098691689", 1, "EXPORT-EXHAUST-1");
      const ledgerResp = await fetch(`${baseUrl}/api/admin/credits/history?phone=098691689`, {
        headers: { "X-Admin-Secret": "admin-secret-test" }
      }).then((r) => r.json());
      assert.strictEqual(ledgerResp.ok, true);
      assert.strictEqual(ledgerResp.summaryUser.credits, 0);
      assert.strictEqual(ledgerResp.summaryUser.usedCredits, 1);
      assert.strictEqual(ledgerResp.summaryUser.totalCredits, 1);
      assert.strictEqual(ledgerResp.summaryUser.isExhausted, true);
      assert.ok(ledgerResp.ledger.length >= 2, "Ledger should include grant and export use entries");
      assert.strictEqual(
        ledgerResp.stats.totalAllCredits,
        ledgerResp.stats.totalCredits + ledgerResp.stats.totalUsedCredits
      );
      assert.ok(ledgerResp.stats.exhaustedUsersCount >= 1);

      // 4e. Clear credit (/api/credits/clear) & Delete account (/api/admin/users/delete)
      await store.grantCredits("077111222", 7, { absolute: true, note: "Seed to clear & delete" });
      await store.upsertOrder("LBW-DEL-ACCT-1", {
        gateMode: "payment",
        paymentStatus: "REJECTED",
        customer: { name: "Delete Me", phone: "077111222" },
        payment: { planId: "credit-1", planName: "១ Credit", amountUsd: 1, amountKhr: 4000 }
      });

      const clearResp = await fetch(`${baseUrl}/api/credits/clear`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({ phone: "077111222" })
      }).then((r) => r.json());
      assert.strictEqual(clearResp.ok, true);
      assert.strictEqual(clearResp.previousCredits, 7);
      assert.strictEqual(clearResp.credits, 0);
      assert.strictEqual(store.getCredits("077111222"), 0);

      const delResp = await fetch(`${baseUrl}/api/admin/users/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({ accountId: "077111222" })
      }).then((r) => r.json());
      assert.strictEqual(delResp.ok, true);
      assert.strictEqual(delResp.deleted, true);
      assert.strictEqual(pgPool.tables.accounts.has("077111222"), false, "Deleted account row must be removed from PG accounts table");
      assert.strictEqual(store.getCredits("077111222"), 0, "Deleted account cache must be cleared");
      const postDelSummary = store.getAdminUsersSummary();
      assert.ok(
        !postDelSummary.users.some((u) => u.phone === "077111222"),
        "Deleted user must not respawn in getAdminUsersSummary from old orders"
      );
      assert.ok(store.getOrder("LBW-DEL-ACCT-1"), "Financial order log must still be preserved");

      // 4f. Free downloads stats & recentFreeDownloads names (including fresh PG sync + enrichment)
      const incOut = await store.incrementFreeDownloadCount({
        orderId: "LBW-FREE-TEST-1",
        phone: "0972002227",
        name: "សុខ ដារ៉ា",
        templateId: "ny-royal-01"
      });
      assert.strictEqual(incOut.totalFreeDownloads, 1);
      assert.strictEqual(incOut.recentFreeDownloads.length, 1);
      assert.strictEqual(incOut.recentFreeDownloads[0].name, "សុខ ដារ៉ា");

      // Simulate main laormen BW app writing newer recentFreeDownloads directly to shared PostgreSQL app_meta
      await pgPool.query(
        `INSERT INTO app_meta (key, value, updated_at)
         VALUES ('metrics', $1::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [
          JSON.stringify({
            freeDownloadsCount: 5,
            lastFreeDownloadAt: "2026-12-31T05:00:00.000Z",
            lastFreeDownloadOrderId: "LBW-FREE-EXT-2",
            recentFreeDownloads: [
              {
                id: "fd_ext_2",
                orderId: "LBW-FREE-EXT-2",
                phone: "012888999",
                name: "ចាន់ រស្មី",
                templateId: "ny-lotus-02",
                downloadedAt: "2026-12-31T05:00:00.000Z"
              },
              {
                id: "fd_ext_1",
                orderId: "LBW-RECEIPT-ADMIN-1",
                phone: "0972002227",
                name: "",
                templateId: "ny-royal-01",
                downloadedAt: "2026-12-31T04:55:00.000Z"
              }
            ]
          })
        ]
      );

      const freeStatsResp = await fetch(`${baseUrl}/api/admin/downloads/free-stats`, {
        headers: { "X-Admin-Secret": "admin-secret-test" }
      }).then((r) => r.json());
      assert.strictEqual(freeStatsResp.ok, true);
      assert.strictEqual(freeStatsResp.totalFreeDownloads, 5);
      assert.strictEqual(freeStatsResp.recentFreeDownloads.length, 2);
      assert.strictEqual(freeStatsResp.recentFreeDownloads[0].name, "ចាន់ រស្មី");
      assert.strictEqual(freeStatsResp.recentFreeDownloads[0].phone, "012888999");
      assert.strictEqual(
        freeStatsResp.recentFreeDownloads[1].name,
        "តេស្ត វិក្កយបត្រ",
        "Missing downloader name should enrich from matching order/account"
      );

      const panelFreeStats = await fetch(`${baseUrl}/api/admin/panel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({ action: "get_free_download_stats" })
      }).then((r) => r.json());
      assert.strictEqual(panelFreeStats.ok, true);
      assert.strictEqual(panelFreeStats.recentFreeDownloads.length, 2);

      assert.ok(adminHtml.includes('id="stat-card-free-downloads"'));
      assert.ok(adminHtml.includes('id="free-downloads-modal"'));
      assert.ok(adminHtml.includes('id="stat-card-webhook"'));
      assert.ok(
        adminHtml.includes('class="panel-card dashboard-section hidden" data-section="webhook"'),
        "Telegram webhook section must be hidden by default in overview"
      );
      assert.ok(adminHtml.includes('id="btn-close-webhook-section"'));
      assert.ok(adminJsText.includes("openFreeDownloadsModal"));
      assert.ok(adminJsText.includes("renderFreeDownloadsModal"));
      assert.ok(adminJsText.includes('secName !== "webhook"'));
      assert.ok(adminJsText.includes("stat-card-webhook"));

      // 4g. Two-way Admin <-> User Live Chat (send message to user + read unread reply + UI checks)
      const sendMsgResp = await fetch(`${baseUrl}/api/admin/messages/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({
          targetKey: "0972002227",
          message: "សួស្ដី! Admin បានពិនិត្យវិក្កយបត្ររបស់អ្នកហើយ"
        })
      }).then((r) => r.json());
      assert.strictEqual(sendMsgResp.ok, true);
      assert.strictEqual(sendMsgResp.entry.senderRole, "admin");
      assert.strictEqual(sendMsgResp.entry.readByUser, false);

      // Simulate user replying directly in shared PostgreSQL
      await pgPool.query(
        `INSERT INTO direct_messages (
          id, target_key, account_key, session_id, sender_role, sender_name,
          message, read_by_user, read_by_admin, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          "dm_user_reply_1",
          "0972002227",
          "0972002227",
          "",
          "user",
          "តេស្ត វិក្កយបត្រ",
          "បាទអរគុណ Admin!",
          true,
          false,
          new Date(Date.now() + 1000).toISOString()
        ]
      );

      const ovChat = await fetch(`${baseUrl}/api/admin/overview`, {
        headers: { "X-Admin-Secret": "admin-secret-test" }
      }).then((r) => r.json());
      assert.strictEqual(ovChat.ok, true);
      assert.strictEqual(ovChat.stats.unreadUserMessagesCount, 1);
      assert.strictEqual(ovChat.stats.unreadMessageUsers[0].targetKey, "0972002227");

      const threadResp = await fetch(`${baseUrl}/api/admin/messages?targetKey=0972002227&markRead=1`, {
        headers: { "X-Admin-Secret": "admin-secret-test" }
      }).then((r) => r.json());
      assert.strictEqual(threadResp.ok, true);
      assert.strictEqual(threadResp.messages.length, 2);
      assert.strictEqual(threadResp.messages[1].message, "បាទអរគុណ Admin!");
      assert.strictEqual(threadResp.stats.unreadUserMessagesCount, 0, "Fetching with markRead=1 clears unread count");

      assert.ok(adminHtml.includes('id="user-chat-modal"'));
      assert.ok(adminHtml.includes('id="chat-alert-banner"'));
      assert.ok(adminJsText.includes("openUserChatModal"));
      assert.ok(adminJsText.includes("data-chat-target"));

      // 4h. User Card Work History + Free Multi-Person Audit + Base64 Stripping
      await pgPool.query(
        `INSERT INTO accounts (
          account_key, name, telegram, telegram_username, telegram_link, telegram_id,
          telegram_verified, telegram_verified_at, pin_salt, pin_hash, credits,
          unlocked_order_ids, last_note, last_seen_at, last_login_at, created_at, updated_at,
          used_credits, total_granted_credits
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16,$17,$18,$19)`,
        [
          "012777666",
          "អ្នកសាកល្បង Free ច្រើន",
          "",
          "",
          "",
          "",
          false,
          "",
          "",
          "",
          0,
          "[]",
          "",
          "2026-12-31T06:05:00.000Z",
          "2026-12-31T06:00:00.000Z",
          "2026-12-31T06:00:00.000Z",
          "2026-12-31T06:05:00.000Z",
          0,
          0
        ]
      );
      await store.refresh();
      await pgPool.query(
        `INSERT INTO work_history (
          id, user_id, order_id, occasion_id, occasion_title, template_id, template_name,
          bg_id, frame_id, texts, snapshot, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13)`,
        [
          "hist-free-1",
          "012777666",
          "LBW-FREE-HIST-1",
          "wedding-bless",
          "សិរីមង្គលអាពាហ៍ពិពាហ៍",
          "tpl-gold-01",
          "ស្លឹកមាស",
          "bg-1",
          "frame-none",
          JSON.stringify({ recipient: "សុខា", sender: "វណ្ណា", role: "មិត្តភក្តិ", greeting: "សូមជូនពរគូស្វាមីភរិយាថ្មី" }),
          JSON.stringify({ photoState: { src: "data:image/png;base64,HUGE_PHOTO_PAYLOAD_SHOULD_NOT_LEAK" } }),
          "2026-12-31T06:00:00.000Z",
          "2026-12-31T06:00:00.000Z"
        ]
      );
      await pgPool.query(
        `INSERT INTO work_history (
          id, user_id, order_id, occasion_id, occasion_title, template_id, template_name,
          bg_id, frame_id, texts, snapshot, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13)`,
        [
          "hist-free-2",
          "012777666",
          "LBW-FREE-HIST-2",
          "khmer-new-year",
          "សួស្ដីឆ្នាំថ្មីប្រពៃណីជាតិ",
          "tpl-lotus-02",
          "ផ្កាឈូក",
          "bg-2",
          "frame-none",
          JSON.stringify({ recipient: "ដារ៉ា", sender: "វណ្ណា", greeting: "សូមជូនពរឆ្នាំថ្មី" }),
          JSON.stringify({}),
          "2026-12-31T06:05:00.000Z",
          "2026-12-31T06:05:00.000Z"
        ]
      );

      const unauthHistRes = await fetch(`${baseUrl}/api/admin/users/history?phone=012777666`);
      assert.strictEqual(unauthHistRes.status, 401);

      const ovHist = await fetch(`${baseUrl}/api/admin/overview`, {
        headers: { "X-Admin-Secret": "admin-secret-test" }
      }).then((r) => r.json());
      assert.strictEqual(ovHist.ok, true);
      assert.ok(ovHist.stats.freeMultiCardUsersCount >= 1);
      const multiUserRow = ovHist.users.find((u) => u.phone === "012777666");
      assert.ok(multiUserRow);
      assert.strictEqual(multiUserRow.workHistoryCount, 2);
      assert.strictEqual(multiUserRow.uniqueCardPeopleCount, 2);
      assert.strictEqual(multiUserRow.isSuspiciousFreeMulti, true);

      const filteredMulti = await fetch(`${baseUrl}/api/admin/users?filter=free-multi`, {
        headers: { "X-Admin-Secret": "admin-secret-test" }
      }).then((r) => r.json());
      assert.strictEqual(filteredMulti.ok, true);
      assert.ok(filteredMulti.users.some((u) => u.phone === "012777666"));

      const histResp = await fetch(`${baseUrl}/api/admin/users/history?phone=012777666`, {
        headers: { "X-Admin-Secret": "admin-secret-test" }
      }).then((r) => r.json());
      assert.strictEqual(histResp.ok, true);
      assert.strictEqual(histResp.totalCards, 2);
      assert.strictEqual(histResp.cleanUnlockedCount, 0);
      assert.strictEqual(histResp.uniquePeople.length, 2);
      assert.strictEqual(histResp.watermarkPolicy.freeAlwaysWatermarked, true);
      assert.strictEqual(histResp.cards[0].hasPhoto || histResp.cards[1].hasPhoto, true);
      assert.ok(!JSON.stringify(histResp).includes("HUGE_PHOTO_PAYLOAD_SHOULD_NOT_LEAK"));

      const panelHistResp = await fetch(`${baseUrl}/api/admin/panel`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({ action: "get_user_work_history", phone: "012777666" })
      }).then((r) => r.json());
      assert.strictEqual(panelHistResp.ok, true);
      assert.strictEqual(panelHistResp.totalCards, 2);

      assert.ok(adminHtml.includes('id="user-work-history-modal"'));
      assert.ok(adminHtml.includes('id="btn-work-history-impersonate"'));
      assert.ok(adminHtml.includes('data-filter="free-multi"'));
      assert.ok(adminHtml.includes('id="cnt-free-multi"'));
      assert.ok(adminHtml.includes("v=20261231i"));
      assert.ok(adminHtml.includes("stat-accent-gold"), "Top KPI cards should include modern accent classes");
      assert.ok(fs.readFileSync(path.join(__dirname, "..", "admin.css"), "utf8").includes("--border-glass"));
      assert.ok(adminHtml.includes("cambodia-flag-svg"), "Admin header and auth logo must include Cambodia flag SVG emblem");
      assert.ok(adminHtml.includes("stat-sub-list") && adminHtml.includes("stat-line"), "Top 6 stat cards should render compact aligned stat rows");
      assert.ok(!adminHtml.includes('id="manual-credit-form"'), "Removed manual-credit-form must stay absent from Admin UI");
      assert.ok(
        !adminHtml.includes("ផ្ដល់ Credit ដោយផ្ទាល់តាមលេខទូរស័ព្ទ ឬ ID គណនី"),
        "Removed manual credit box heading must stay absent"
      );
      assert.ok(adminJsText.includes("openUserWorkHistoryModal"));
      assert.ok(adminJsText.includes("data-work-history-phone"));
      assert.ok(adminJsText.includes("launchAdminTestLogin"));
      assert.ok(adminJsText.includes("data-impersonate-phone"));

      // 4i. Admin One-Click Test Login (Impersonation without exposing PIN)
      const unauthImpRes = await fetch(`${baseUrl}/api/admin/users/impersonate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: "012777666" })
      });
      assert.strictEqual(unauthImpRes.status, 401);

      const guestImpRes = await fetch(`${baseUrl}/api/admin/users/impersonate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({ targetKey: "session:sess-guest-99" })
      });
      assert.strictEqual(guestImpRes.status, 400);

      const impRes = await fetch(`${baseUrl}/api/admin/users/impersonate`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({
          phone: "012777666",
          historyId: "hist-free-1",
          mainAppBaseUrl: "https://evil.example"
        })
      }).then((r) => r.json());
      assert.strictEqual(impRes.ok, true);
      assert.strictEqual(impRes.phone, "012777666");
      assert.ok(impRes.sessionId);
      assert.ok(
        impRes.testLoginUrl.startsWith("https://laormen-bw.vercel.app/#"),
        "Untrusted mainAppBaseUrl must fallback cleanly and place token in URL hash fragment"
      );
      assert.ok(impRes.testLoginUrl.includes("adminTestToken="));
      assert.ok(impRes.testLoginUrl.includes("adminTestHistoryId=hist-free-1"));
      assert.ok(pgPool.tables.auth_sessions.has(impRes.sessionId), "Impersonated session must persist to PostgreSQL auth_sessions");
      const hashQuery = new URLSearchParams(impRes.testLoginUrl.split("#")[1] || "");
      const signedTok = hashQuery.get("adminTestToken");
      const resolvedAdminTest = await store.getAuthSession(signedTok.split(".")[0]);
      assert.ok(resolvedAdminTest && resolvedAdminTest.account.accountKey === "012777666");
    }

    // 5. Vercel __api_path rewrite + vercel.json + api/index.js check
    const viaRewrite = await fetch(
      `${baseUrl}/api/index.js?__api_path=${encodeURIComponent("/api/admin/overview")}`,
      { headers: { "X-Admin-Secret": "admin-secret-test" } }
    ).then((r) => r.json());
    assert.strictEqual(viaRewrite.ok, true);
    assert.strictEqual(viaRewrite.settings.merchantName, "SHARED DB STUDIO");

    // 5b. Change Admin Password flow + PostgreSQL persistence across server reload
    {
      const unauthCp = await fetch(`${baseUrl}/api/admin/change-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword: "wrong", newPassword: "new-secret-999", confirmPassword: "new-secret-999" })
      });
      assert.strictEqual(unauthCp.status, 401);

      const badCurCp = await fetch(`${baseUrl}/api/admin/change-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({ currentPassword: "wrong-current", newPassword: "new-secret-999", confirmPassword: "new-secret-999" })
      });
      assert.strictEqual(badCurCp.status, 400);

      const mismatchCp = await fetch(`${baseUrl}/api/admin/change-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({ currentPassword: "admin-secret-test", newPassword: "new-secret-999", confirmPassword: "other-secret-999" })
      });
      assert.strictEqual(mismatchCp.status, 400);

      const okCpResp = await fetch(`${baseUrl}/api/admin/change-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Secret": "admin-secret-test" },
        body: JSON.stringify({ currentPassword: "admin-secret-test", newPassword: "new-secret-999", confirmPassword: "new-secret-999" })
      });
      assert.strictEqual(okCpResp.status, 200);
      const okCp = await okCpResp.json();
      assert.strictEqual(okCp.ok, true);
      assert.strictEqual(okCp.customAdminPasswordConfigured, true);
      assert.strictEqual(okCp.settings.adminSecretHash, undefined);
      assert.strictEqual(okCp.settings.adminSecretSalt, undefined);

      // Old secret must now fail while new secret succeeds
      const oldOverview = await fetch(`${baseUrl}/api/admin/overview`, {
        headers: { "X-Admin-Secret": "admin-secret-test" }
      });
      assert.strictEqual(oldOverview.status, 401);

      const newOverview = await fetch(`${baseUrl}/api/admin/overview`, {
        headers: { "X-Admin-Secret": "new-secret-999" }
      });
      assert.strictEqual(newOverview.status, 200);
      const newOvBody = await newOverview.json();
      assert.strictEqual(newOvBody.settings.customAdminPasswordConfigured, true);
      assert.strictEqual(newOvBody.settings.adminSecretHash, undefined);

      // Reload fresh admin server against same pgPool (simulates cold restart / Vercel serverless)
      const reloadedAdmin = createAdminServer({
        pgPool,
        configOverrides: { PORT: "0", ADMIN_SECRET: "admin-secret-test", NODE_ENV: "test" }
      });
      await reloadedAdmin.ready;
      await new Promise((resolve) => reloadedAdmin.server.listen(0, "127.0.0.1", resolve));
      const reloadedBase = `http://127.0.0.1:${reloadedAdmin.server.address().port}`;
      try {
        const reloadedOld = await fetch(`${reloadedBase}/api/admin/overview`, {
          headers: { "X-Admin-Secret": "admin-secret-test" }
        });
        assert.strictEqual(reloadedOld.status, 401);
        const reloadedNew = await fetch(`${reloadedBase}/api/admin/overview`, {
          headers: { "X-Admin-Secret": "new-secret-999" }
        });
        assert.strictEqual(reloadedNew.status, 200);
      } finally {
        reloadedAdmin.server.close();
      }

      // Frontend admin HTML & JS wiring check for change password controls
      const adminHtml = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
      const adminJs = fs.readFileSync(path.join(__dirname, "..", "admin.js"), "utf8");
      assert.ok(adminHtml.includes('id="btn-change-password"') && adminHtml.includes('id="change-password-modal"'));
      assert.ok(adminHtml.includes('id="cp-current-password"') && adminHtml.includes('id="cp-new-password"') && adminHtml.includes('id="cp-confirm-password"'));
      assert.ok(adminJs.includes("/api/admin/change-password") && adminJs.includes("openChangePasswordModal"));
    }

    const vercelCfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "vercel.json"), "utf8"));
    assert.strictEqual(vercelCfg.version, 2);
    assert.strictEqual(typeof require("../api/index.js"), "function");

    // 6. Missing DATABASE_URL does not crash admin UI serving
    const missingDb = createAdminServer({
      configOverrides: { PORT: "0", DATABASE_URL: "", POSTGRES_URL: "", PGHOST: "", PGDATABASE: "" }
    });
    await missingDb.ready.catch(() => {});
    await new Promise((resolve) => missingDb.server.listen(0, "127.0.0.1", resolve));
    const missingBase = `http://127.0.0.1:${missingDb.server.address().port}`;
    try {
      assert.strictEqual((await fetch(`${missingBase}/`)).status, 200);
      const hDown = await fetch(`${missingBase}/api/health`);
      assert.strictEqual(hDown.status, 503);
      const hBody = await hDown.json();
      assert.strictEqual(hBody.service, "laormen-bw-backend");
    } finally {
      missingDb.server.close();
    }

    console.log("ALL_ADMIN_TESTS_PASSED");
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
