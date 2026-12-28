"use strict";

const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const SCHEMA_SQL_PATH = path.join(__dirname, "schema.sql");
const SCHEMA_SQL = fs.readFileSync(SCHEMA_SQL_PATH, "utf8");

function isLocalPgHost(host) {
  const clean = String(host || "").trim().toLowerCase();
  return !clean || clean === "localhost" || clean === "127.0.0.1" || clean === "::1";
}

function resolveSslOption(connectionString, sslSetting, hostFallback = "") {
  if (typeof sslSetting === "boolean") {
    return sslSetting ? { rejectUnauthorized: false } : false;
  }
  const flag = String(sslSetting || "").trim().toLowerCase();
  if (flag === "false" || flag === "0" || flag === "disable" || flag === "off" || flag === "no") {
    return false;
  }
  if (flag === "strict" || flag === "verify-full") {
    return { rejectUnauthorized: true };
  }
  if (flag === "true" || flag === "1" || flag === "require" || flag === "on" || flag === "yes") {
    return { rejectUnauthorized: false };
  }

  if (connectionString) {
    try {
      const parsed = new URL(connectionString);
      const sslMode = String(parsed.searchParams.get("sslmode") || "").toLowerCase();
      if (sslMode === "disable") return false;
      if (sslMode === "verify-full" || sslMode === "verify-ca") {
        return { rejectUnauthorized: true };
      }
      if (sslMode === "require" || sslMode === "prefer" || sslMode === "no-verify") {
        return { rejectUnauthorized: false };
      }
      return isLocalPgHost(parsed.hostname) ? false : { rejectUnauthorized: false };
    } catch {
      return { rejectUnauthorized: false };
    }
  }

  return isLocalPgHost(hostFallback) ? false : { rejectUnauthorized: false };
}

function hasPgConfig(options = {}) {
  if (options.pool) return true;
  if (String(options.connectionString || options.databaseUrl || "").trim()) return true;
  if (String(options.host || "").trim() && String(options.database || "").trim()) return true;
  return false;
}

/**
 * Build a node-postgres connection Pool for external PostgreSQL databases (Neon, Render, Railway, VPS, etc.).
 */
function createPgPool(options = {}) {
  const connectionString = String(options.connectionString || options.databaseUrl || "").trim();
  const host = String(options.host || "").trim();
  const database = String(options.database || "").trim();

  if (!connectionString && !(host && database)) {
    throw new Error(
      "External PostgreSQL database is required. Configure DATABASE_URL in .env (e.g. postgresql://user:pass@host:5432/dbname?sslmode=require)."
    );
  }

  const ssl = resolveSslOption(connectionString, options.ssl, host);
  const defaultMax = process.env.VERCEL ? 3 : 10;
  const poolConfig = connectionString
    ? {
        connectionString,
        ssl,
        max: Math.max(1, Number(options.max || defaultMax)),
        idleTimeoutMillis: Number(options.idleTimeoutMillis || 30000),
        connectionTimeoutMillis: Number(options.connectionTimeoutMillis || 10000)
      }
    : {
        host,
        port: Number(options.port || 5432),
        user: String(options.user || "").trim() || undefined,
        password: options.password !== undefined ? String(options.password) : undefined,
        database,
        ssl,
        max: Math.max(1, Number(options.max || defaultMax)),
        idleTimeoutMillis: Number(options.idleTimeoutMillis || 30000),
        connectionTimeoutMillis: Number(options.connectionTimeoutMillis || 10000)
      };

  return new Pool(poolConfig);
}

module.exports = {
  SCHEMA_SQL,
  SCHEMA_SQL_PATH,
  resolveSslOption,
  hasPgConfig,
  createPgPool
};
