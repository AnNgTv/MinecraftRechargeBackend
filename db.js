'use strict';

const mysql = require('mysql2/promise');

function parseBoolean(value, fallback = false) {
  if (value == null || value === '') return fallback;
  return ['1', 'true', 'yes', 'required', 'require'].includes(String(value).trim().toLowerCase());
}

function createPool() {
  const uri = process.env.MYSQL_URL ||
    (String(process.env.DATABASE_URL || '').startsWith('mysql') ? process.env.DATABASE_URL : '');

  const sslEnabled = parseBoolean(process.env.MYSQL_SSL, Boolean(uri));
  let ssl;
  if (sslEnabled) {
    const ca = process.env.MYSQL_SSL_CA;
    ssl = ca
      ? { ca: ca.includes('BEGIN CERTIFICATE') ? ca : Buffer.from(ca, 'base64').toString('utf8'), rejectUnauthorized: true }
      : { rejectUnauthorized: false };
  }

  let config;
  if (uri) {
    const parsed = new URL(uri);
    config = {
      host: parsed.hostname,
      port: Number(parsed.port || 3306),
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: decodeURIComponent(parsed.pathname.replace(/^\\//, '')),
      ssl
    };
  } else {
    config = {
      host: process.env.MYSQL_HOST || process.env.DB_HOST,
      port: Number(process.env.MYSQL_PORT || process.env.DB_PORT || 3306),
      user: process.env.MYSQL_USER || process.env.DB_USER,
      password: process.env.MYSQL_PASSWORD || process.env.DB_PASS,
      database: process.env.MYSQL_DATABASE || process.env.DB_NAME,
      ssl
    };
  }

  if (!config.uri && (!config.host || !config.user || !config.password || !config.database)) {
    throw new Error('MYSQL_URL or MYSQL_HOST/MYSQL_USER/MYSQL_PASSWORD/MYSQL_DATABASE (DB_* aliases supported) is required.');
  }

  const pool = mysql.createPool({
    ...config,
    waitForConnections: true,
    connectionLimit: Number(process.env.MYSQL_POOL_MAX || process.env.DB_POOL_MAX || 10),
    queueLimit: 0,
    enableKeepAlive: true,
    connectTimeout: 10000,
    charset: 'utf8mb4'
  });

  pool.on('connection', connection => {
    connection.query("SET time_zone = '+00:00'").catch(err => {
      console.error('[MySQL] Could not set session time zone:', err.code || 'DB_ERROR');
    });
  });
  pool.on('error', err => console.error('[MySQL] Pool error:', err.code || 'DB_ERROR'));
  return pool;
}

module.exports = { createPool };
