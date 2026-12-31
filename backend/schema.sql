-- PostgreSQL Schema for Laormen BW Backend
-- Replaces local JSON file persistence (orders.json) with external PostgreSQL tables.

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS accounts (
  account_key TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  telegram TEXT NOT NULL DEFAULT '',
  telegram_username TEXT NOT NULL DEFAULT '',
  telegram_link TEXT NOT NULL DEFAULT '',
  telegram_id TEXT NOT NULL DEFAULT '',
  telegram_verified BOOLEAN NOT NULL DEFAULT FALSE,
  telegram_verified_at TEXT NOT NULL DEFAULT '',
  pin_salt TEXT NOT NULL DEFAULT '',
  pin_hash TEXT NOT NULL DEFAULT '',
  credits INTEGER NOT NULL DEFAULT 0,
  used_credits INTEGER NOT NULL DEFAULT 0,
  total_granted_credits INTEGER NOT NULL DEFAULT 0,
  unlocked_order_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_note TEXT NOT NULL DEFAULT '',
  last_seen_at TEXT NOT NULL DEFAULT '',
  last_login_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS used_credits INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS total_granted_credits INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS orders (
  order_id TEXT PRIMARY KEY,
  payment_status TEXT NOT NULL DEFAULT '',
  khqr_md5 TEXT NOT NULL DEFAULT '',
  customer_phone TEXT NOT NULL DEFAULT '',
  credit_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
  unlocked_by_phone TEXT NOT NULL DEFAULT '',
  telegram_paid_notified BOOLEAN NOT NULL DEFAULT FALSE,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_orders_khqr_md5 ON orders (khqr_md5);
CREATE INDEX IF NOT EXISTS idx_orders_updated_at ON orders (updated_at DESC);

CREATE TABLE IF NOT EXISTS presence_sessions (
  session_id TEXT PRIMARY KEY,
  phone TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  telegram TEXT NOT NULL DEFAULT '',
  credits INTEGER NOT NULL DEFAULT 0,
  is_paid BOOLEAN NOT NULL DEFAULT FALSE,
  current_view TEXT NOT NULL DEFAULT 'setup',
  first_seen_at TEXT NOT NULL DEFAULT '',
  last_seen_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  session_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  expires_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions (expires_at_ms);

CREATE TABLE IF NOT EXISTS telegram_connects (
  connect_token TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  telegram_id TEXT NOT NULL DEFAULT '',
  telegram_username TEXT NOT NULL DEFAULT '',
  telegram_link TEXT NOT NULL DEFAULT '',
  telegram_name TEXT NOT NULL DEFAULT '',
  verified_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  expires_at_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telegram_connects_expires ON telegram_connects (expires_at_ms);

CREATE TABLE IF NOT EXISTS work_history (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  order_id TEXT NOT NULL DEFAULT '',
  occasion_id TEXT NOT NULL DEFAULT '',
  occasion_title TEXT NOT NULL DEFAULT '',
  template_id TEXT NOT NULL DEFAULT '',
  template_name TEXT NOT NULL DEFAULT '',
  bg_id TEXT NOT NULL DEFAULT '',
  frame_id TEXT NOT NULL DEFAULT '',
  texts JSONB NOT NULL DEFAULT '{}'::jsonb,
  snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_work_history_user_updated ON work_history (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS webhook_logs (
  id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'outgoing',
  route TEXT NOT NULL DEFAULT '',
  ok BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'ERROR',
  detail TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_webhook_logs_created_at ON webhook_logs (created_at DESC);

CREATE TABLE IF NOT EXISTS credit_ledger (
  id TEXT PRIMARY KEY,
  account_key TEXT NOT NULL,
  event_type TEXT NOT NULL DEFAULT 'grant',
  delta INTEGER NOT NULL DEFAULT 0,
  balance_after INTEGER NOT NULL DEFAULT 0,
  used_after INTEGER NOT NULL DEFAULT 0,
  order_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_credit_ledger_account_created ON credit_ledger (account_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_credit_ledger_order_id ON credit_ledger (order_id);

CREATE TABLE IF NOT EXISTS direct_messages (
  id TEXT PRIMARY KEY,
  target_key TEXT NOT NULL,
  account_key TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  sender_role TEXT NOT NULL DEFAULT 'admin',
  sender_name TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  read_by_user BOOLEAN NOT NULL DEFAULT FALSE,
  read_by_admin BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_direct_messages_target_created ON direct_messages (target_key, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_direct_messages_unread_admin ON direct_messages (sender_role, read_by_admin, created_at DESC);
